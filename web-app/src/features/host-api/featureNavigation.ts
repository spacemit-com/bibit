import type {
  FeatureContributionTargetV1,
  FeatureHostActionErrorCodeV1,
  FeatureHostActionResultV1,
} from '@bibit/feature-contracts'
import type { FeatureModuleV1 } from '@bibit/feature-sdk'
import {
  loadFeatureModule,
  retryFeatureModule,
} from '@/features/host/loadFeatureModule'
import type {
  FeatureNavigate,
  FeatureRegistryContribution,
  FeatureRegistryProjection,
  FeatureRegistrySourceEntry,
} from '@/features/host/registry'

/**
 * Host-side context for `feature.open`. `featureId`, `pluginVersion` and
 * `featureInstanceToken` are bound by the host from the Feature's trusted
 * manifest; a Feature never supplies them through the action input.
 */
export interface FeatureOpenContext {
  readonly navigate: FeatureNavigate
  /**
   * The calling Feature. Required by `feature.open`; conversation actions stay
   * compatible with callers that do not bind an origin.
   */
  readonly featureId?: string
  /** Version of that Feature, used to refuse a stale snapshot. */
  readonly pluginVersion?: string
  /** Native instance of that Feature, used to refuse a stale instance. */
  readonly featureInstanceToken?: string
  /**
   * Live projection override. Tests and host-owned snapshots can pass their own
   * projection; production callers omit it and the host projects the current
   * `activeFeatureRegistry` on every open.
   */
  readonly registry?: FeatureRegistryProjection
}

export interface OpenFeatureContributionOptions {
  /** Module loader seam; defaults to the host's cached loader. */
  readonly loadModule?: (
    entry: FeatureRegistrySourceEntry
  ) => Promise<FeatureModuleV1>
  /** Evicts a rejected module from the cache so a retry can succeed. */
  readonly retryModule?: (featureId: string) => void
}

export type FeatureContributionSearchV1 = Readonly<
  Record<string, string | readonly string[]>
>

/** A target that passed shape validation, with its subpath normalized. */
export interface ValidatedFeatureContributionTargetV1 {
  readonly kind: 'page' | 'settings'
  readonly contributionId: string
  readonly subpath: string
  readonly search?: FeatureContributionSearchV1
}

/** Bound so one action cannot make an arbitrarily long URL or payload. */
const MAX_CONTRIBUTION_ID_CHARS = 64
const MAX_SUBPATH_CHARS = 1024
const MAX_SUBPATH_SEGMENTS = 32
const MAX_SEARCH_ENTRIES = 32
const MAX_SEARCH_KEY_CHARS = 64
const MAX_SEARCH_VALUE_CHARS = 1024
const MAX_SEARCH_ARRAY_ITEMS = 16

const TARGET_FIELDS = new Set(['kind', 'contributionId', 'subpath', 'search'])
const SEARCH_KEYS_UNSAFE_FOR_OBJECTS = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const rejected = (
  code: FeatureHostActionErrorCodeV1,
  message: string,
  retryable?: boolean
): FeatureHostActionResultV1 => ({
  status: 'rejected',
  error: { code, message, ...(retryable === undefined ? {} : { retryable }) },
})

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const hasControlCharacter = (value: string) => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * A contribution subpath is relative to the path the Feature registered in its
 * manifest. It is never a URL: leading `/`, `:`, `?`, `#`, `\` and `%` all
 * reject, which also closes the percent-encoded (`%2e%2e`, `%2f`, `%5c`)
 * bypasses before the router ever sees them.
 */
export const validateContributionSubpath = (
  value: unknown
): { subpath?: string; rejection?: FeatureHostActionResultV1 } => {
  if (value === undefined) return {}
  if (typeof value !== 'string') {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution subpath must be a string'
      ),
    }
  }
  if (value === '') return { subpath: '' }
  if (value.length > MAX_SUBPATH_CHARS) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution subpath is too long'
      ),
    }
  }
  if (hasControlCharacter(value)) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution subpath contains control characters'
      ),
    }
  }
  if (
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes(':') ||
    value.includes('%')
  ) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution subpath must be a relative path'
      ),
    }
  }
  const segments = value.split('/')
  if (
    segments.length > MAX_SUBPATH_SEGMENTS ||
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..'
    )
  ) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution subpath escapes its contribution'
      ),
    }
  }
  return { subpath: value }
}

export const validateContributionSearch = (
  value: unknown
): {
  search?: FeatureContributionSearchV1
  rejection?: FeatureHostActionResultV1
} => {
  if (value === undefined) return {}
  if (!isPlainObject(value)) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution search must be an object'
      ),
    }
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_SEARCH_ENTRIES) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution search has too many entries'
      ),
    }
  }
  const search: Record<string, string | readonly string[]> = {}
  for (const [key, raw] of entries) {
    if (
      key === '' ||
      key.length > MAX_SEARCH_KEY_CHARS ||
      hasControlCharacter(key) ||
      SEARCH_KEYS_UNSAFE_FOR_OBJECTS.has(key)
    ) {
      return {
        rejection: rejected(
          'INVALID_INPUT',
          `Invalid feature contribution search key: ${key}`
        ),
      }
    }
    if (typeof raw === 'string') {
      if (raw.length > MAX_SEARCH_VALUE_CHARS || hasControlCharacter(raw)) {
        return {
          rejection: rejected(
            'INVALID_INPUT',
            `Invalid feature contribution search value for ${key}`
          ),
        }
      }
      search[key] = raw
      continue
    }
    if (!Array.isArray(raw) || raw.length > MAX_SEARCH_ARRAY_ITEMS) {
      return {
        rejection: rejected(
          'INVALID_INPUT',
          `Invalid feature contribution search value for ${key}`
        ),
      }
    }
    const values: string[] = []
    for (const item of raw) {
      if (
        typeof item !== 'string' ||
        item.length > MAX_SEARCH_VALUE_CHARS ||
        hasControlCharacter(item)
      ) {
        return {
          rejection: rejected(
            'INVALID_INPUT',
            `Invalid feature contribution search value for ${key}`
          ),
        }
      }
      values.push(item)
    }
    search[key] = Object.freeze(values)
  }
  return { search: Object.freeze(search) }
}

/**
 * Validates a target object. Unknown fields are refused rather than ignored:
 * that is what stops a caller from slipping a `featureId` or a `rawURL` into a
 * shape the host would otherwise resolve.
 *
 * Exported so host-owned UI (for example a global interaction snapshot) can
 * reject a malformed target before it renders anything, using the same rules
 * the open path enforces on click.
 */
export const validateFeatureContributionTarget = (
  value: unknown
): {
  target?: ValidatedFeatureContributionTargetV1
  rejection?: FeatureHostActionResultV1
} => {
  if (!isPlainObject(value)) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution target must be an object'
      ),
    }
  }
  const unknownFields = Object.keys(value).filter(
    (field) => !TARGET_FIELDS.has(field)
  )
  if (unknownFields.length > 0) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        `Unknown feature contribution target field: ${unknownFields.join(', ')}`
      ),
    }
  }
  const kind = value.kind
  if (kind !== 'page' && kind !== 'settings') {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Feature contribution target kind must be page or settings'
      ),
    }
  }
  const contributionId = value.contributionId
  if (
    typeof contributionId !== 'string' ||
    contributionId.length === 0 ||
    contributionId.length > MAX_CONTRIBUTION_ID_CHARS ||
    hasControlCharacter(contributionId)
  ) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        'Invalid feature contribution id'
      ),
    }
  }
  const subpath = validateContributionSubpath(value.subpath)
  if (subpath.rejection) return { rejection: subpath.rejection }
  const search = validateContributionSearch(value.search)
  if (search.rejection) return { rejection: search.rejection }
  return {
    target: {
      kind,
      contributionId,
      subpath: subpath.subpath ?? '',
      ...(search.search ? { search: search.search } : {}),
    },
  }
}

/**
 * Validates the `feature.open` action envelope. Only `target` is allowed, so a
 * caller cannot smuggle `featureId`, `rawURL` or any other host-only hint past
 * the typed contract with a cast.
 */
export const validateFeatureOpenInput = (
  value: unknown
): {
  target?: ValidatedFeatureContributionTargetV1
  rejection?: FeatureHostActionResultV1
} => {
  if (!isPlainObject(value)) {
    return {
      rejection: rejected('INVALID_INPUT', 'feature.open requires a target'),
    }
  }
  const unknownFields = Object.keys(value).filter((field) => field !== 'target')
  if (unknownFields.length > 0) {
    return {
      rejection: rejected(
        'INVALID_INPUT',
        `Unknown feature.open input field: ${unknownFields.join(', ')}`
      ),
    }
  }
  return validateFeatureContributionTarget(value.target)
}

const findContribution = (
  registry: FeatureRegistryProjection,
  featureId: string,
  target: ValidatedFeatureContributionTargetV1
): FeatureRegistryContribution | undefined => {
  // Look in the kind-specific list and key by Feature id instead of the shared
  // `${featureId}:${contributionId}` key: the projection keys pages and
  // settings in the same namespace, so only the list keeps the two apart.
  const contributions = target.kind === 'page' ? registry.pages : registry.settings
  return contributions.find(
    (contribution) =>
      contribution.featureId === featureId &&
      contribution.contributionId === target.contributionId
  )
}

const routeFor = (kind: 'page' | 'settings') =>
  kind === 'page'
    ? ('/features/$featureId/$' as const)
    : ('/settings/features/$featureId/$' as const)

/**
 * The registered contribution path is manifest-validated (lowercase segments
 * joined by `/`, no leading slash), so it is composed as-is; only the caller's
 * subpath needed strict validation.
 */
const buildSplat = (
  contribution: FeatureRegistryContribution,
  subpath: string
) => [contribution.contribution.path, subpath].filter(Boolean).join('/')

const openParsedContribution = async (
  context: FeatureOpenContext,
  target: ValidatedFeatureContributionTargetV1,
  options: OpenFeatureContributionOptions
): Promise<FeatureHostActionResultV1> => {
  const featureId = context.featureId
  if (!featureId) {
    return rejected(
      'NOT_GRANTED',
      'feature.open requires a trusted Feature origin'
    )
  }

  // Resolve the projection lazily and re-project the *current* active registry
  // on every open. The module-level `desktopMainFeatureRegistry` freezes its
  // input when the module is evaluated (and this module is imported before the
  // runtime registry is merged), so using it would drop dynamic plugins and
  // keep serving entries that were disabled or invalidated afterwards.
  let registry = context.registry
  if (!registry) {
    try {
      const [{ activeFeatureRegistry }, registryModule] = await Promise.all([
        import('@/features/activeFeatureRegistry'),
        import('@/features/host/registry'),
      ])
      registry = registryModule.createFeatureRegistryProjection(
        activeFeatureRegistry,
        { target: 'desktop', surface: 'main' }
      )
    } catch (cause) {
      return rejected(
        'FAILED',
        cause instanceof Error ? cause.message : String(cause),
        true
      )
    }
  }

  const contribution = findContribution(registry, featureId, target)
  if (!contribution) {
    // Covers a disabled/uninstalled Feature (absent from the active registry),
    // a contribution whose target/surface is unsupported, and a contribution
    // owned by another Feature: only the caller's own entries can be found.
    return rejected(
      'NOT_GRANTED',
      `Feature ${featureId} has no enabled ${target.kind} contribution ${target.contributionId}`
    )
  }

  // A snapshot captured before a plugin update/disable still names the Feature,
  // but it is no longer the instance the registry is serving. Refuse instead of
  // opening the new instance's surface under the old event's authority.
  const entry = contribution.entry
  if (
    context.pluginVersion !== undefined &&
    entry.manifest.version !== context.pluginVersion
  ) {
    return rejected(
      'NOT_GRANTED',
      `Feature ${featureId} is no longer at version ${context.pluginVersion}`
    )
  }
  if (
    context.featureInstanceToken !== undefined &&
    entry.featureInstanceToken !== context.featureInstanceToken
  ) {
    return rejected(
      'NOT_GRANTED',
      `Feature ${featureId} instance is no longer active`
    )
  }

  // Preload before navigating: a route is only "opened" once the destination
  // module actually provides the renderer, so a broken plugin cannot leave the
  // user on a URL that renders nothing.
  const loadModule = options.loadModule ?? loadFeatureModule
  try {
    const module = await loadModule(contribution.entry)
    const renderers = target.kind === 'page' ? module.pages : module.settings
    if (typeof renderers?.[target.contributionId] !== 'function') {
      return rejected(
        'FAILED',
        `Feature ${featureId} did not provide a renderer for ${target.contributionId}`,
        true
      )
    }
  } catch (cause) {
    // The loader caches the rejected promise by Feature id; evict it so the
    // retryable result the caller receives can actually succeed next time.
    const retryModule = options.retryModule ?? retryFeatureModule
    retryModule(featureId)
    return rejected(
      'FAILED',
      cause instanceof Error ? cause.message : String(cause),
      true
    )
  }

  try {
    await context.navigate({
      to: routeFor(target.kind),
      params: {
        featureId,
        _splat: buildSplat(contribution, target.subpath),
      },
      search: target.search,
      replace: false,
    })
    return { status: 'completed' }
  } catch (cause) {
    return rejected(
      'FAILED',
      cause instanceof Error ? cause.message : String(cause),
      true
    )
  }
}

/**
 * Reusable host entry point for opening one of a Feature's registered
 * contributions. The global host UI calls this directly; Feature code reaches
 * the same path through `feature.open`.
 *
 * The caller supplies the trusted `featureId` in `context`, never in `target`.
 * The host resolves the live registry, refuses anything the Feature did not
 * declare, preloads the module, verifies the renderer, and only then navigates.
 */
export const openFeatureContribution = async (
  context: FeatureOpenContext,
  target: FeatureContributionTargetV1,
  options: OpenFeatureContributionOptions = {}
): Promise<FeatureHostActionResultV1> => {
  const parsed = validateFeatureContributionTarget(target)
  if (parsed.rejection || !parsed.target) {
    return (
      parsed.rejection ??
      rejected('INVALID_INPUT', 'Feature contribution target is invalid')
    )
  }
  return openParsedContribution(context, parsed.target, options)
}

/** The `feature.open` action envelope around {@link openFeatureContribution}. */
export const openFeatureContributionInput = async (
  context: FeatureOpenContext,
  input: unknown,
  options: OpenFeatureContributionOptions = {}
): Promise<FeatureHostActionResultV1> => {
  const parsed = validateFeatureOpenInput(input)
  if (parsed.rejection || !parsed.target) {
    return (
      parsed.rejection ??
      rejected('INVALID_INPUT', 'feature.open requires a target')
    )
  }
  return openParsedContribution(context, parsed.target, options)
}
