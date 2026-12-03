import type { FeatureContributionTargetV1 } from './host-actions'

/** Backend-owned requests delivered through an installed Feature's service grant. */
export interface FeatureInteractionRequestV1 {
  readonly id: string
  /** Changes whenever the business condition or its action changes. */
  readonly revision: string
  readonly title: string
  readonly message: string
  readonly primaryAction: {
    readonly label: string
    readonly target: FeatureContributionTargetV1
  }
}

export interface FeatureInteractionSnapshotV1 {
  readonly protocolVersion: 1
  /** An authoritative, bounded snapshot, including withdrawals. */
  readonly requests: readonly FeatureInteractionRequestV1[]
}

export type FeatureInteractionOutcomeV1 = 'presented' | 'opened' | 'dismissed' | 'failed'

export interface FeatureInteractionReceiptV1 {
  readonly id: string
  readonly revision: string
  readonly outcome: FeatureInteractionOutcomeV1
}

export interface FeatureInteractionReceiptResultV1 {
  readonly accepted: boolean
  readonly reason?: 'stale' | 'unknown'
}

const record = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every(key => keys.includes(key))

const text = (value: unknown, maxLength: number, multiline = false): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength &&
  !(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)

/** Validate before rendering plain text; invalid snapshots never replace trusted state. */
export function isFeatureInteractionSnapshotV1(value: unknown): value is FeatureInteractionSnapshotV1 {
  if (!record(value) || !onlyKeys(value, ['protocolVersion', 'requests']) ||
      value.protocolVersion !== 1 || !Array.isArray(value.requests) || value.requests.length > 16) return false
  const ids = new Set<string>()
  for (const request of value.requests) {
    if (!record(request) || !onlyKeys(request, ['id', 'revision', 'title', 'message', 'primaryAction']) ||
        !text(request.id, 128) || !text(request.revision, 128) || !text(request.title, 120) ||
        !text(request.message, 2000, true) || !record(request.primaryAction) ||
        !onlyKeys(request.primaryAction, ['label', 'target']) || !text(request.primaryAction.label, 80)) return false
    if (ids.has(request.id)) return false
    ids.add(request.id)
    const target = request.primaryAction.target
    if (!record(target) || !onlyKeys(target, ['kind', 'contributionId', 'subpath', 'search']) ||
        (target.kind !== 'page' && target.kind !== 'settings') || !text(target.contributionId, 64)) return false
    if (target.subpath !== undefined && (typeof target.subpath !== 'string' || target.subpath.length > 1024)) return false
    if (target.search !== undefined) {
      if (!record(target.search) || Object.keys(target.search).length > 16) return false
      for (const [key, item] of Object.entries(target.search)) {
        if (!text(key, 64) || /^(?:__proto__|prototype|constructor)$/i.test(key) ||
            /(?:api.?key|password|secret|token|authorization)/i.test(key)) return false
        const values = Array.isArray(item) ? item : [item]
        if (values.length > 16 || values.some(entry => typeof entry !== 'string' || entry.length > 1024 || /[\u0000-\u001f\u007f]/.test(entry))) return false
      }
    }
  }
  return true
}
