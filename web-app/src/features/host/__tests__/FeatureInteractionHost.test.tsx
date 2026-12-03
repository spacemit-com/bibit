import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const mocks = vi.hoisted(() => {
  const manifest = {
    manifestSchemaVersion: 1,
    sdkApiVersion: 1,
    id: 'feature-test',
    version: '1.0.0',
    owner: 'test',
    display: { titleKey: 'test:title', fallbackTitle: 'Feature Test', iconKey: 'feature' },
    targets: ['desktop'],
    requiredHostCapabilities: ['host:actions', 'service:test'],
    contributions: {
      pages: [],
      settings: [],
      conversation: [],
      interactions: [
        {
          id: 'notice',
          serviceId: 'test',
          listOperationId: 'interactions.list.v1',
          respondOperationId: 'interactions.respond.v1',
        },
      ],
      locales: ['en'],
    },
  }
  return {
    manifest,
    language: 'en',
    list: vi.fn(),
    respond: vi.fn(),
    openFeatureContribution: vi.fn(),
    navigate: vi.fn(),
    cancel: vi.fn(),
    serviceAvailable: true,
    ready: null as Promise<void> | null,
  }
})

vi.mock('@/features/activeFeatureRegistry', () => ({
  activeFeatureRegistry: [
    {
      packageName: '@bibit/feature-test',
      featureInstanceToken: 'token-1',
      manifest: mocks.manifest,
      load: async () => ({ default: { sdkApiVersion: 1, pages: {} } }),
    },
  ],
}))

vi.mock('@/features/host-api', () => ({
  createDefaultFeatureHostApi: () => ({
    sdkApiVersion: 1,
    featureId: 'feature-test',
    grantedCapabilities: ['host:actions', 'service:test'],
    getCapability: (capability: string) =>
      capability === `service:${mocks.manifest.contributions.interactions[0].serviceId}` && mocks.serviceAvailable
        ? {
            request: (input: {
              operationId: string
              params: Record<string, unknown>
            }) =>
              input.operationId === mocks.manifest.contributions.interactions[0].listOperationId
                ? mocks.list(input.params)
                : mocks.respond(input.params),
          }
        : undefined,
  }),
}))

vi.mock('@/features/host-api/featureNavigation', async importOriginal => {
  const actual =
    await importOriginal<
      typeof import('@/features/host-api/featureNavigation')
    >()
  return {
    ...actual,
    openFeatureContribution: (...args: unknown[]) =>
      mocks.openFeatureContribution(...args),
  }
})

vi.mock('@/features/host/FeatureContributionReady', () => ({
  waitForFeatureContribution: () => ({
    ready: mocks.ready ?? Promise.resolve(),
    cancel: mocks.cancel,
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
}))

import { useRuntimeStore } from '@/stores/runtime-store'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      mocks.manifest.id === 'runtime' ? translateForLanguage(mocks.language, key, options) : key,
    i18n: { language: mocks.language },
  }),
}))

import { ensureLocalesLoaded, translateForLanguage } from '@/i18n/setup'

import { FeatureInteractionHost } from '../FeatureInteractionHost'

const request = () => ({
  id: 'notice-1',
  revision: 'rev-1',
  title: 'A provider needs a key',
  message: 'Open the provider to enter its key again.',
  primaryAction: {
    label: 'Open provider',
    target: {
      kind: 'settings',
      contributionId: 'providers',
      subpath: 'provider',
      search: { providerId: 'custom:mine' },
    },
  },
})

beforeEach(() => {
  mocks.language = 'en'
  mocks.manifest.id = 'feature-test'
  mocks.manifest.requiredHostCapabilities = ['host:actions', 'service:test']
  mocks.manifest.contributions.interactions[0].serviceId = 'test'
  mocks.manifest.contributions.interactions[0].listOperationId = 'interactions.list.v1'
  useRuntimeStore.setState({ runtimeId: 'bianbu', runtimeEpoch: undefined })
  mocks.serviceAvailable = true
  mocks.ready = null
  mocks.list.mockResolvedValue({ protocolVersion: 1, requests: [request()] })
  mocks.respond.mockResolvedValue({ accepted: true })
  mocks.openFeatureContribution.mockResolvedValue({ status: 'completed' })
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

describe('FeatureInteractionHost', () => {
  const localizedReply = (locale: string) => ({
    protocolVersion: 1,
    requests: [{
      ...request(),
      title: locale === 'zh-CN' ? '先添加一个模型' : 'Add the first model',
      message: locale === 'zh-CN' ? '还没有选择全局模型。' : 'No global model is selected yet.',
      primaryAction: { ...request().primaryAction, label: locale === 'zh-CN' ? '添加模型' : 'Add model' },
    }],
  })

  async function enableLocalizedRuntime() {
    await ensureLocalesLoaded()
    mocks.language = 'zh-CN'
    mocks.manifest.id = 'runtime'
    mocks.manifest.requiredHostCapabilities = ['host:actions', 'service:runtime']
    mocks.manifest.contributions.interactions[0].serviceId = 'runtime'
    mocks.manifest.contributions.interactions[0].listOperationId = 'ui.requests.list.localized'
    mocks.list.mockImplementation(({ locale }) => Promise.resolve(localizedReply(locale)))
  }

  it('keeps the old language together until a localized snapshot arrives', async () => {
    await enableLocalizedRuntime()
    const view = render(<FeatureInteractionHost />)
    const dialog = within(await screen.findByRole('dialog', { name: '先添加一个模型' }))
    const english = deferred<unknown>()
    mocks.list.mockReturnValueOnce(english.promise)
    mocks.language = 'en'
    view.rerender(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'en' }))
    expect(dialog.getByText('来自 Feature Test')).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: '稍后处理' })).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: '关闭' })).toBeInTheDocument()
    await act(async () => english.resolve(localizedReply('en')))
    expect(await screen.findByRole('dialog', { name: 'Add the first model' })).toHaveAttribute('lang', 'en')
    expect(dialog.getByText('No global model is selected yet.')).toBeInTheDocument()
    expect(dialog.getByText('From Feature Test')).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Not now' })).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Add model' })).toBeInTheDocument()
    mocks.language = 'zh-CN'
    view.rerender(<FeatureInteractionHost />)
    expect(await screen.findByRole('dialog', { name: '先添加一个模型' })).toHaveAttribute('lang', 'zh-CN')
  })

  it('discards a late translation and does not reopen a dismissed revision', async () => {
    await enableLocalizedRuntime()
    const view = render(<FeatureInteractionHost />)
    await screen.findByRole('dialog', { name: '先添加一个模型' })
    const english = deferred<unknown>()
    mocks.list.mockReturnValueOnce(english.promise)
    mocks.language = 'en'
    view.rerender(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'en' }))
    mocks.language = 'zh-CN'
    view.rerender(<FeatureInteractionHost />)
    await act(async () => english.resolve(localizedReply('en')))
    expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'zh-CN' })
    expect(screen.queryByText('Add the first model')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '稍后处理' }))
    mocks.language = 'en'
    view.rerender(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'en' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('revalidates with the language of the button the user clicked', async () => {
    await enableLocalizedRuntime()
    const view = render(<FeatureInteractionHost />)
    await screen.findByRole('dialog', { name: '先添加一个模型' })
    const english = deferred<unknown>()
    const recheck = deferred<unknown>()
    mocks.list.mockReturnValueOnce(english.promise).mockReturnValueOnce(recheck.promise)
    mocks.language = 'en'
    view.rerender(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'en' }))
    fireEvent.click(screen.getByRole('button', { name: '添加模型' }))
    expect(mocks.list).toHaveBeenLastCalledWith({ locale: 'zh-CN' })
    await act(async () => english.resolve(localizedReply('en')))
    expect(screen.getByRole('dialog', { name: '先添加一个模型' })).toBeInTheDocument()
    await act(async () => recheck.resolve(localizedReply('zh-CN')))
    expect(mocks.openFeatureContribution).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the old Runtime list request empty', async () => {
    await enableLocalizedRuntime()
    mocks.manifest.contributions.interactions[0].listOperationId = 'ui.requests.list.v1'
    render(<FeatureInteractionHost />)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({})
  })

  it('adopts the first Runtime epoch without discarding the pending startup poll', async () => {
    const first = deferred<unknown>()
    mocks.list.mockReturnValueOnce(first.promise)
    render(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1))

    act(() => useRuntimeStore.setState({ runtimeEpoch: 'first-epoch' }))
    await act(async () => first.resolve({ protocolVersion: 1, requests: [request()] }))

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledTimes(1)
  })

  it.each(['epoch', 'runtime'])('discards in-flight results on a real %s switch', async kind => {
    useRuntimeStore.setState({ runtimeEpoch: 'first-epoch' })
    const first = deferred<unknown>()
    mocks.list.mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ protocolVersion: 1, requests: [] })
    render(<FeatureInteractionHost />)
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1))

    act(() => useRuntimeStore.setState(kind === 'epoch'
      ? { runtimeEpoch: 'second-epoch' }
      : { runtimeId: 'hermes', runtimeEpoch: undefined }))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
    await act(async () => first.resolve({ protocolVersion: 1, requests: [request()] }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('polls the main host and dismisses from the dialog button', async () => {
    render(<FeatureInteractionHost />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('A provider needs a key')).toBeInTheDocument()

    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'common:featureInteractionLater',
      })
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() =>
      expect(mocks.respond).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'dismissed' })
      )
    )
  })

  it('dismisses on Escape', async () => {
    render(<FeatureInteractionHost />)
    const dialog = await screen.findByRole('dialog')

    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() =>
      expect(mocks.respond).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'dismissed' })
      )
    )
  })

  it('reports a failed navigation and retries the same action', async () => {
    mocks.openFeatureContribution.mockRejectedValueOnce(
      new Error('navigation failed')
    )
    render(<FeatureInteractionHost />)
    const dialog = await screen.findByRole('dialog')

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Open provider' })
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'common:featureInteractionOpenFailed'
    )
    const retry = within(dialog).getByRole('button', {
      name: 'Open provider',
    }) as HTMLButtonElement
    expect(retry.disabled).toBe(false)

    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mocks.openFeatureContribution).toHaveBeenCalledTimes(2)
    // The controller adds the interaction marker to the destination search.
    expect(
      mocks.openFeatureContribution.mock.calls[0][1].search.__bibitInteraction
    ).toBe(JSON.stringify(['notice-1', 'rev-1']))
  })

  it('keeps the dialog open until the destination contribution mounts', async () => {
    const gate = deferred<void>()
    mocks.ready = gate.promise
    render(<FeatureInteractionHost />)
    const dialog = await screen.findByRole('dialog')

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Open provider' })
    )
    await vi.waitFor(() =>
      expect(mocks.openFeatureContribution).toHaveBeenCalledTimes(1)
    )
    // Navigation completed, but the destination has not signalled ready yet:
    // closing now would hand focus to a page that is still loading.
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    gate.resolve()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes the dialog when the source disappears', async () => {
    render(<FeatureInteractionHost />)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    mocks.serviceAvailable = false
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), {
      timeout: 4000,
    })
  })
})
