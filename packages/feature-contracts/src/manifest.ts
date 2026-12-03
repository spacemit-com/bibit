import type { FeatureHostCapability } from './capabilities'
import type {
  FeatureDeclaredIconKey,
  FeaturePageNavigationV1,
  FeatureSettingsNavigationV1,
} from './navigation'
import { isSameOperation } from './operation-id'

export const FEATURE_MANIFEST_SCHEMA_VERSION = 1 as const
export const FEATURE_SDK_API_VERSION = 1 as const

export const FEATURE_TARGETS = ['desktop'] as const
export const FEATURE_SURFACES = ['main'] as const
// Only wired kinds belong here. The host renders permission presenters; it has
// no entry point for the other conversation shapes, so declaring them used to
// validate and then silently render nothing. Add a kind only together with its
// host renderer and an element-tag assertion in the trusted plugin loader.
export const FEATURE_CONVERSATION_KINDS = ['permission-presenter'] as const

/**
 * A single Feature may declare a bounded number of host interaction channels.
 * Each channel costs the host two background operations per poll, so the cap is
 * part of the contract rather than an implementation detail.
 */
export const MAX_FEATURE_INTERACTIONS = 8 as const

/**
 * Business operation ids are forwarded to the external-service gateway, so the
 * manifest pins the same shape as `feature_capabilities::valid_operation` in
 * the native host: one ASCII alphanumeric leading byte, at least one `.`, and
 * only alphanumerics, `.`, `_` or `-`, up to 128 bytes.
 */
export const FEATURE_INTERACTION_OPERATION_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9._-]*$/

export const isValidFeatureInteractionOperation = (
  operationId: string
): boolean =>
  operationId.length <= 128 &&
  FEATURE_INTERACTION_OPERATION_PATTERN.test(operationId)

export type FeatureTarget = (typeof FEATURE_TARGETS)[number]
export type FeatureSurface = (typeof FEATURE_SURFACES)[number]
export type FeatureConversationKind =
  (typeof FEATURE_CONVERSATION_KINDS)[number]

type FeatureDisplayDescriptionV1 =
  | {
      descriptionKey: string
      fallbackDescription: string
    }
  | {
      descriptionKey?: never
      fallbackDescription?: never
    }

export type FeatureDisplayMetadataV1 = {
  titleKey: string
  fallbackTitle: string
  iconKey: FeatureDeclaredIconKey
} & FeatureDisplayDescriptionV1

export interface FeaturePageContributionV1 {
  id: string
  path: string
  surfaces: readonly FeatureSurface[]
  navigation?: FeaturePageNavigationV1
}

export interface FeatureSettingsContributionV1 {
  id: string
  path: string
  surfaces: readonly FeatureSurface[]
  navigation?: FeatureSettingsNavigationV1
}

export interface FeatureConversationContributionV1 {
  id: string
  kind: FeatureConversationKind
  surfaces: readonly FeatureSurface[]
  order?: number
}

/**
 * A host interaction channel. The host polls `listOperationId` on
 * `service:<serviceId>` and answers through `respondOperationId`, reusing the
 * existing external-service gateway instead of adding a second transport.
 *
 * Declaring a service here never grants access on its own: the contribution
 * must also request `host:actions` and `service:<serviceId>`, and the existing
 * capability gateway still decides whether the grant is live.
 */
export interface FeatureInteractionContributionV1 {
  id: string
  serviceId: string
  listOperationId: string
  respondOperationId: string
}

export interface FeatureContributionsV1 {
  pages: FeaturePageContributionV1[]
  settings: FeatureSettingsContributionV1[]
  conversation: FeatureConversationContributionV1[]
  interactions?: FeatureInteractionContributionV1[]
  locales: string[]
}

export interface FeatureManifestV1 {
  manifestSchemaVersion: typeof FEATURE_MANIFEST_SCHEMA_VERSION
  sdkApiVersion: typeof FEATURE_SDK_API_VERSION
  id: string
  version: string
  owner: string
  display: FeatureDisplayMetadataV1
  targets: FeatureTarget[]
  requiredHostCapabilities: FeatureHostCapability[]
  contributions: FeatureContributionsV1
}

export interface FeatureManifestSemanticIssue {
  code:
    | 'duplicate-contribution-id'
    | 'overlapping-contribution-path'
    | 'too-many-interactions'
    | 'missing-interaction-capability'
    | 'invalid-interaction-operation'
    | 'duplicate-interaction-operation'
  path: string
  message: string
}

type RoutedContribution =
  | FeaturePageContributionV1
  | FeatureSettingsContributionV1

const pathsOverlap = (left: string, right: string) =>
  left === right ||
  left === '' ||
  right === '' ||
  left.startsWith(`${right}/`) ||
  right.startsWith(`${left}/`)

const findPathOverlaps = (
  kind: 'pages' | 'settings',
  contributions: readonly RoutedContribution[]
): FeatureManifestSemanticIssue[] => {
  const issues: FeatureManifestSemanticIssue[] = []
  for (let leftIndex = 0; leftIndex < contributions.length; leftIndex += 1) {
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < contributions.length;
      rightIndex += 1
    ) {
      const left = contributions[leftIndex]
      const right = contributions[rightIndex]
      const sharesSurface = left.surfaces.some((surface) =>
        right.surfaces.includes(surface)
      )
      if (sharesSurface && pathsOverlap(left.path, right.path)) {
        issues.push({
          code: 'overlapping-contribution-path',
          path: `contributions.${kind}`,
          message: `${left.id} and ${right.id} own overlapping paths`,
        })
      }
    }
  }
  return issues
}

export const validateFeatureManifestSemantics = (
  manifest: FeatureManifestV1
): FeatureManifestSemanticIssue[] => {
  const issues: FeatureManifestSemanticIssue[] = []
  const contributionIds = new Set<string>()
  const interactions = manifest.contributions.interactions ?? []
  const contributions: Array<{ id: string }> = [
    ...manifest.contributions.pages,
    ...manifest.contributions.settings,
    ...manifest.contributions.conversation,
    ...interactions,
  ]

  for (const contribution of contributions) {
    if (contributionIds.has(contribution.id)) {
      issues.push({
        code: 'duplicate-contribution-id',
        path: 'contributions',
        message: `duplicate contribution id: ${contribution.id}`,
      })
    }
    contributionIds.add(contribution.id)
  }

  if (interactions.length > MAX_FEATURE_INTERACTIONS) {
    issues.push({
      code: 'too-many-interactions',
      path: 'contributions.interactions',
      message: `at most ${MAX_FEATURE_INTERACTIONS} interactions are allowed`,
    })
  }

  const declaredCapabilities = new Set(manifest.requiredHostCapabilities)
  for (const [index, interaction] of interactions.entries()) {
    const path = `contributions.interactions[${index}]`
    if (
      !declaredCapabilities.has('host:actions') ||
      !declaredCapabilities.has(`service:${interaction.serviceId}`)
    ) {
      issues.push({
        code: 'missing-interaction-capability',
        path,
        message: `interaction ${interaction.id} requires host:actions and service:${interaction.serviceId}`,
      })
    }
    const listValid = isValidFeatureInteractionOperation(
      interaction.listOperationId
    )
    const respondValid = isValidFeatureInteractionOperation(
      interaction.respondOperationId
    )
    if (!listValid || !respondValid) {
      issues.push({
        code: 'invalid-interaction-operation',
        path: `${path}.listOperationId`,
        message: `invalid interaction operation for ${interaction.id}`,
      })
    } else if (
      isSameOperation(
        interaction.listOperationId,
        interaction.respondOperationId
      )
    ) {
      issues.push({
        code: 'duplicate-interaction-operation',
        path: `${path}.respondOperationId`,
        message: `interaction ${interaction.id} reuses its list operation for respond`,
      })
    }
  }

  issues.push(
    ...findPathOverlaps('pages', manifest.contributions.pages),
    ...findPathOverlaps('settings', manifest.contributions.settings)
  )
  return issues
}
