import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import type { FeatureContributionTargetV1 } from '@bibit/feature-contracts'
import { FeaturePageHost } from '../FeaturePageHost'
import { waitForFeatureContribution } from '../FeatureContributionReady'
import { createFeatureRegistryProjection } from '../registry'
import { clearFeatureModuleCache } from '../loadFeatureModule'
import { createTestEntry } from './testRegistry'

const target = (search: FeatureContributionTargetV1['search'] = {}): FeatureContributionTargetV1 => ({
  kind: 'page',
  contributionId: 'home',
  search,
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

const renderPage = (
  page: Parameters<typeof createTestEntry>[0]['page'],
  options: {
    load?: Parameters<typeof createTestEntry>[0]['load']
    search?: Record<string, string>
  } = {}
) => {
  const registry = createFeatureRegistryProjection(
    [createTestEntry({ page, load: options.load })],
    { target: 'desktop', surface: 'main' }
  )
  return render(
    <FeaturePageHost
      registry={registry}
      featureId="store"
      routeSubpath=""
      search={options.search ?? {}}
      navigate={vi.fn()}
      back={vi.fn()}
    />
  )
}

beforeEach(() => clearFeatureModuleCache())
afterEach(() => clearFeatureModuleCache())

describe('FeatureContributionReady', () => {
  it('marks ready only after Suspense resolves the renderer', async () => {
    const gate = deferred<unknown>()
    const Page = () => <div>Ready page</div>
    const load = vi.fn(() =>
      gate.promise.then(() => ({
        default: { sdkApiVersion: 1, pages: { home: Page } },
      }))
    )
    renderPage(Page, { load })
    const waiter = waitForFeatureContribution(
      'store',
      { kind: 'page', contributionId: 'home' },
      1000
    )
    const ready = vi.fn()
    void waiter.ready.then(ready)

    // The lazy import is still pending: the fallback is rendered, the ready
    // marker is not committed, and navigation must not be acknowledged.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByText('Ready page')).toBeNull()
    expect(ready).not.toHaveBeenCalled()

    await act(async () => {
      gate.resolve(undefined)
    })
    await expect(waiter.ready).resolves.toBeUndefined()
    expect(await screen.findByText('Ready page')).toBeInTheDocument()
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
  })

  it('does not mark ready when the renderer throws inside the error boundary', async () => {
    const Broken = () => {
      throw new Error('renderer failed')
    }
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      renderPage(Broken)
      await expect(
        waitForFeatureContribution(
          'store',
          { kind: 'page', contributionId: 'home' },
          60
        ).ready
      ).rejects.toThrow('Feature contribution did not mount')
      // The real boundary caught the render error instead of acknowledging it.
      expect(await screen.findByRole('alert')).toBeInTheDocument()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('does not acknowledge a different search and matches search key order', async () => {
    const gate = deferred<unknown>()
    const Page = () => <div>Search page</div>
    const registry = createFeatureRegistryProjection(
      [
        createTestEntry({
          page: Page,
          load: () =>
            gate.promise.then(() => ({
              default: { sdkApiVersion: 1, pages: { home: Page } },
            })),
        }),
      ],
      { target: 'desktop', surface: 'main' }
    )
    const view = render(
      <FeaturePageHost
        registry={registry}
        featureId="store"
        routeSubpath=""
        search={{ providerId: 'custom:mine' }}
        navigate={vi.fn()}
        back={vi.fn()}
      />
    )
    await act(async () => {
      gate.resolve(undefined)
    })
    expect(await screen.findByText('Search page')).toBeInTheDocument()

    // A different search value must not resolve: the host is showing another
    // destination, and acknowledging it would close the request too early.
    await expect(
      waitForFeatureContribution(
        'store',
        {
          kind: 'page',
          contributionId: 'home',
          search: { providerId: 'deepseek' },
        },
        40
      ).ready
    ).rejects.toThrow('Feature contribution did not mount')

    // Key order is irrelevant; the sorted identity must match the rerender.
    const matching = waitForFeatureContribution(
      'store',
      {
        kind: 'page',
        contributionId: 'home',
        search: { focus: 'apiKey', providerId: 'custom:mine' },
      },
      500
    )
    view.rerender(
      <FeaturePageHost
        registry={registry}
        featureId="store"
        routeSubpath=""
        search={{ providerId: 'custom:mine', focus: 'apiKey' }}
        navigate={vi.fn()}
        back={vi.fn()}
      />
    )
    await expect(matching.ready).resolves.toBeUndefined()
  })

  it('removes the ready marker on unmount', async () => {
    const Page = () => <div>Unmount page</div>
    const view = renderPage(Page)
    expect(await screen.findByText('Unmount page')).toBeInTheDocument()
    await expect(
      waitForFeatureContribution('store', target(), 500).ready
    ).resolves.toBeUndefined()

    view.unmount()
    await expect(
      waitForFeatureContribution('store', target(), 40).ready
    ).rejects.toThrow('Feature contribution did not mount')
  })
})
