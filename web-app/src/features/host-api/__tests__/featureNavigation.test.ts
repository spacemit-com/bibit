import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeatureManifestV1 } from '@bibit/feature-contracts'
import type { FeatureModuleV1 } from '@bibit/feature-sdk'
import {
  createFeatureRegistryProjection,
  type FeatureRegistryProjection,
  type FeatureRegistrySourceEntry,
} from '@/features/host/registry'
import { clearFeatureModuleCache } from '@/features/host/loadFeatureModule'
import {
  openFeatureContribution,
  openFeatureContributionInput,
  validateFeatureContributionTarget,
  type FeatureOpenContext,
  type OpenFeatureContributionOptions,
} from '../featureNavigation'

const Page = () => null
const Settings = () => null

interface ContributionSpec {
  id: string
  path: string
}

interface EntrySpec {
  id: string
  pages?: ContributionSpec[]
  settings?: ContributionSpec[]
  targets?: FeatureManifestV1['targets']
  module?: FeatureModuleV1
  load?: () => Promise<unknown>
}

const entry = ({
  id,
  pages = [],
  settings = [],
  targets = ['desktop'],
  module,
  load,
}: EntrySpec): FeatureRegistrySourceEntry => {
  const manifest: FeatureManifestV1 = {
    manifestSchemaVersion: 1,
    sdkApiVersion: 1,
    id,
    version: '1.0.0',
    owner: `${id}-team`,
    display: {
      titleKey: `${id}:title`,
      fallbackTitle: id,
      iconKey: 'feature',
    },
    targets,
    requiredHostCapabilities: [],
    contributions: {
      pages: pages.map(({ id: contributionId, path }) => ({
        id: contributionId,
        path,
        surfaces: ['main'],
      })),
      settings: settings.map(({ id: contributionId, path }) => ({
        id: contributionId,
        path,
        surfaces: ['main'],
      })),
      conversation: [],
      locales: ['en'],
    },
  }
  const loadedModule: FeatureModuleV1 = module ?? {
    sdkApiVersion: 1,
    pages: Object.fromEntries(pages.map(({ id: contributionId }) => [contributionId, Page])),
    settings: Object.fromEntries(
      settings.map(({ id: contributionId }) => [contributionId, Settings])
    ),
  }
  return {
    packageName: `@bibit/feature-${id}`,
    manifest,
    featureInstanceToken: `instance-${id}`,
    load: load ?? (() => Promise.resolve({ default: loadedModule })),
  }
}

const projection = (
  ...entries: FeatureRegistrySourceEntry[]
): FeatureRegistryProjection =>
  createFeatureRegistryProjection(entries, {
    target: 'desktop',
    surface: 'main',
  })

const navigate = vi.fn()

const runOpen = (
  registry: FeatureRegistryProjection,
  target: unknown,
  context: Partial<FeatureOpenContext> = {},
  options: OpenFeatureContributionOptions = {}
) =>
  openFeatureContribution(
    { navigate, registry, ...context },
    target as never,
    options
  )

beforeEach(() => {
  navigate.mockReset()
  clearFeatureModuleCache()
})

describe('feature.open target shape', () => {
  it('composes the registered contribution path with subpath and search', async () => {
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: 'settings/providers' }],
    })
    const registry = projection(providers)
    const loadModule = vi.fn(async () => ({
      sdkApiVersion: 1 as const,
      pages: { providers: Page },
    }))

    await expect(
      runOpen(
        registry,
        {
          kind: 'page',
          contributionId: 'providers',
          subpath: 'models',
          search: { tab: 'local', tags: ['a', 'b'] },
        },
        {
          featureId: 'providers',
          pluginVersion: '1.0.0',
          featureInstanceToken: 'instance-providers',
        },
        { loadModule }
      )
    ).resolves.toEqual({ status: 'completed' })

    expect(loadModule).toHaveBeenCalledWith(providers)
    expect(navigate).toHaveBeenCalledTimes(1)
    const options = navigate.mock.calls[0][0]
    expect(options).toMatchObject({
      to: '/features/$featureId/$',
      params: {
        featureId: 'providers',
        _splat: 'settings/providers/models',
      },
      replace: false,
    })
    expect(options.search).toEqual({ tab: 'local', tags: ['a', 'b'] })
  })

  it('opens a settings contribution at its registered root', async () => {
    const providers = entry({
      id: 'providers',
      settings: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)

    await expect(
      runOpen(
        registry,
        { kind: 'settings', contributionId: 'providers' },
        { featureId: 'providers' }
      )
    ).resolves.toEqual({ status: 'completed' })

    expect(navigate.mock.calls[0][0]).toMatchObject({
      to: '/settings/features/$featureId/$',
      params: { featureId: 'providers', _splat: '' },
      search: undefined,
      replace: false,
    })
  })

  it('loads and verifies the renderer before navigating', async () => {
    const order: string[] = []
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        {
          featureId: 'providers',
          navigate: () => {
            order.push('navigate')
          },
        },
        {
          loadModule: async () => {
            order.push('load')
            return { sdkApiVersion: 1, pages: { providers: Page } }
          },
        }
      )
    ).resolves.toEqual({ status: 'completed' })
    expect(order).toEqual(['load', 'navigate'])
  })

  it('exposes the same shape validation for host-owned snapshots', () => {
    expect(
      validateFeatureContributionTarget({
        kind: 'page',
        contributionId: 'providers',
        subpath: 'models/local',
      })
    ).toMatchObject({
      target: {
        kind: 'page',
        contributionId: 'providers',
        subpath: 'models/local',
      },
    })
    expect(
      validateFeatureContributionTarget({
        kind: 'page',
        contributionId: 'providers',
        featureId: 'other',
      })
    ).toMatchObject({
      rejection: { status: 'rejected', error: { code: 'INVALID_INPUT' } },
    })
  })
})

describe('feature.open authorization', () => {
  it('refuses without a trusted Feature origin', async () => {
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)
    const loadModule = vi.fn()

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        {},
        { loadModule }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(loadModule).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it("refuses another Feature's contribution", async () => {
    const owner = entry({
      id: 'owner',
      pages: [{ id: 'home', path: 'home' }],
    })
    const caller = entry({
      id: 'caller',
      pages: [{ id: 'dashboard', path: 'dashboard' }],
    })
    const registry = projection(owner, caller)
    const loadModule = vi.fn()

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'home' },
        { featureId: 'caller' },
        { loadModule }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(loadModule).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses a target that smuggles a featureId or rawURL', async () => {
    const registry = projection(
      entry({ id: 'providers', pages: [{ id: 'providers', path: '' }] })
    )
    const loadModule = vi.fn()

    for (const target of [
      { kind: 'page', contributionId: 'providers', featureId: 'other' },
      { kind: 'page', contributionId: 'providers', rawURL: '/features/other' },
      { kind: 'page', contributionId: 'providers', url: 'https://evil.example' },
    ]) {
      await expect(
        runOpen(registry, target, { featureId: 'providers' }, { loadModule })
      ).resolves.toMatchObject({
        status: 'rejected',
        error: { code: 'INVALID_INPUT' },
      })
    }
    expect(loadModule).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses a feature.open envelope that carries host-only hints', async () => {
    await expect(
      openFeatureContributionInput(
        { navigate, featureId: 'providers' },
        {
          target: { kind: 'page', contributionId: 'providers' },
          featureId: 'other',
        }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'INVALID_INPUT' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses a stale plugin version or feature instance', async () => {
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        { featureId: 'providers', pluginVersion: '0.9.0' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        { featureId: 'providers', featureInstanceToken: 'expired' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('feature.open availability', () => {
  it('refuses a disabled or uninstalled Feature', async () => {
    const registry = projection(
      entry({ id: 'enabled', pages: [{ id: 'home', path: '' }] })
    )

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'home' },
        { featureId: 'disabled' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses a Feature whose target is unsupported', async () => {
    const unavailable = entry({
      id: 'unavailable',
      pages: [{ id: 'home', path: '' }],
      targets: [],
    })
    const registry = projection(unavailable)

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'home' },
        { featureId: 'unavailable' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses a missing contribution or the wrong kind', async () => {
    const registry = projection(
      entry({ id: 'providers', pages: [{ id: 'providers', path: '' }] })
    )

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'missing' },
        { featureId: 'providers' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    await expect(
      runOpen(
        registry,
        { kind: 'settings', contributionId: 'providers' },
        { featureId: 'providers' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('feature.open subpath hardening', () => {
  const invalidSubpaths = [
    '/absolute',
    '../escape',
    'a/../b',
    './a',
    'a/./b',
    'a//b',
    'a/',
    'https://evil.example',
    'javascript:alert(1)',
    '//evil.example',
    '%2e%2e',
    'a/%2e%2e/b',
    'a%2fb',
    'a?tab=1',
    'a#fragment',
    'a\\b',
    'a\u0000b',
    'a\u001fb',
  ]

  it.each(invalidSubpaths)(
    'rejects the escaping subpath %j',
    async (subpath) => {
      const registry = projection(
        entry({ id: 'providers', pages: [{ id: 'providers', path: 'providers' }] })
      )
      const loadModule = vi.fn()

      await expect(
        runOpen(
          registry,
          { kind: 'page', contributionId: 'providers', subpath },
          { featureId: 'providers' },
          { loadModule }
        )
      ).resolves.toMatchObject({
        status: 'rejected',
        error: { code: 'INVALID_INPUT' },
      })
      expect(loadModule).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
    }
  )

  it('bounds subpath length and segment count', async () => {
    const registry = projection(
      entry({ id: 'providers', pages: [{ id: 'providers', path: '' }] })
    )
    const tooLong = 'x'.repeat(1025)
    const tooManySegments = Array.from(
      { length: 33 },
      (_, index) => `s${index}`
    ).join('/')

    for (const subpath of [tooLong, tooManySegments]) {
      await expect(
        runOpen(
          registry,
          { kind: 'page', contributionId: 'providers', subpath },
          { featureId: 'providers' }
        )
      ).resolves.toMatchObject({
        status: 'rejected',
        error: { code: 'INVALID_INPUT' },
      })
    }
    expect(navigate).not.toHaveBeenCalled()
  })

  it('keeps a normal relative subpath', async () => {
    const registry = projection(
      entry({ id: 'providers', pages: [{ id: 'providers', path: 'providers' }] })
    )
    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers', subpath: 'detail/42' },
        { featureId: 'providers' }
      )
    ).resolves.toEqual({ status: 'completed' })
    expect(navigate.mock.calls[0][0].params).toEqual({
      featureId: 'providers',
      _splat: 'providers/detail/42',
    })
  })
})

describe('feature.open search hardening', () => {
  const invalidSearches = [
    { tab: 1 },
    { tab: { nested: 'x' } },
    { tab: null },
    { ['__proto__']: 'x' },
    { tab: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q'] },
    { tab: 'x'.repeat(1025) },
    { tab: 'a\u0000b' },
    Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`k${index}`, 'v'])
    ),
  ]

  it.each(invalidSearches)('rejects the malformed search %#', async (search) => {
    const registry = projection(
      entry({ id: 'providers', pages: [{ id: 'providers', path: '' }] })
    )
    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers', search },
        { featureId: 'providers' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'INVALID_INPUT' },
    })
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('feature.open module preload', () => {
  it('returns a retryable failure and evicts the module when loading fails', async () => {
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)
    const retryModule = vi.fn()
    const loadModule = vi.fn(async () => {
      throw new Error('module exploded')
    })

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        { featureId: 'providers' },
        { loadModule, retryModule }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'FAILED', retryable: true },
    })
    expect(retryModule).toHaveBeenCalledWith('providers')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses when the preloaded module has no renderer for the target', async () => {
    const providers = entry({
      id: 'providers',
      pages: [{ id: 'providers', path: '' }],
    })
    const registry = projection(providers)

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        { featureId: 'providers' },
        {
          loadModule: async () => ({
            sdkApiVersion: 1,
            pages: { somethingElse: Page },
          }),
        }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'FAILED', retryable: true },
    })
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('feature.open contribution identity', () => {
  it('does not confuse duplicate contribution ids across Features', async () => {
    const first = entry({
      id: 'first',
      pages: [{ id: 'providers', path: 'first/providers' }],
    })
    const second = entry({
      id: 'second',
      pages: [{ id: 'providers', path: 'second/providers' }],
    })
    const registry = projection(first, second)

    await expect(
      runOpen(
        registry,
        { kind: 'page', contributionId: 'providers' },
        { featureId: 'second' }
      )
    ).resolves.toEqual({ status: 'completed' })
    expect(navigate.mock.calls[0][0].params).toEqual({
      featureId: 'second',
      _splat: 'second/providers',
    })
  })

  it('does not confuse a page and a settings contribution with the same id', async () => {
    const registry = projection(
      entry({
        id: 'dup',
        pages: [{ id: 'providers', path: 'p' }],
        settings: [{ id: 'providers', path: 's' }],
      })
    )

    await runOpen(
      registry,
      { kind: 'page', contributionId: 'providers' },
      { featureId: 'dup' }
    )
    expect(navigate.mock.calls[0][0]).toMatchObject({
      to: '/features/$featureId/$',
      params: { featureId: 'dup', _splat: 'p' },
    })

    navigate.mockClear()
    await runOpen(
      registry,
      { kind: 'settings', contributionId: 'providers' },
      { featureId: 'dup' }
    )
    expect(navigate.mock.calls[0][0]).toMatchObject({
      to: '/settings/features/$featureId/$',
      params: { featureId: 'dup', _splat: 's' },
    })
  })
})

describe('feature.open live registry', () => {
  it('projects the current active registry on every open', async () => {
    vi.resetModules()
    const liveNavigate = vi.fn()
    const dynamicEntry = entry({
      id: 'dynamic-providers',
      pages: [{ id: 'providers', path: 'providers' }],
    })
    const { setRuntimeFeatureRegistry } = await import(
      '@/features/activeFeatureRegistry'
    )
    setRuntimeFeatureRegistry([dynamicEntry])
    const { openFeatureContribution: openLive } = await import(
      '../featureNavigation'
    )

    await expect(
      openLive(
        { navigate: liveNavigate, featureId: 'dynamic-providers' },
        { kind: 'page', contributionId: 'providers' }
      )
    ).resolves.toEqual({ status: 'completed' })
    expect(liveNavigate).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          featureId: 'dynamic-providers',
          _splat: 'providers',
        },
      })
    )

    // Disabling it at runtime must be visible to the next open, not frozen in
    // the projection built when the registry module was first imported.
    setRuntimeFeatureRegistry([])
    liveNavigate.mockClear()
    await expect(
      openLive(
        { navigate: liveNavigate, featureId: 'dynamic-providers' },
        { kind: 'page', contributionId: 'providers' }
      )
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'NOT_GRANTED' },
    })
    expect(liveNavigate).not.toHaveBeenCalled()
  })
})
