import { validateFeatureContributionTarget } from '@/features/host-api/featureNavigation'
import type { ResolvedLanguage } from '@/i18n/supportedLanguages'
import {
  isFeatureInteractionSnapshotV1,
  type FeatureContributionTargetV1,
  type FeatureInteractionOutcomeV1,
  type FeatureInteractionReceiptV1,
  type FeatureInteractionReceiptResultV1,
  type FeatureInteractionRequestV1,
  type FeatureInteractionSnapshotV1,
} from '@bibit/feature-contracts'

export interface FeatureInteractionSource {
  /** Includes the installed instance and contribution, never supplied by a backend. */
  readonly key: string
  readonly featureId: string
  readonly name: string
  /** The list call is bound to this locale, including when reused on click. */
  readonly locale?: ResolvedLanguage
  isLatestLocale?(): boolean
  list(): Promise<unknown>
  respond(receipt: FeatureInteractionReceiptV1): Promise<FeatureInteractionReceiptResultV1>
  open(target: FeatureContributionTargetV1): Promise<void>
}

export interface PendingFeatureInteraction {
  readonly key: string
  readonly source: FeatureInteractionSource
  readonly request: FeatureInteractionRequestV1
}

const requestKey = (source: FeatureInteractionSource, request: FeatureInteractionRequestV1) =>
  JSON.stringify([source.key, request.id, request.revision])

const requestIdentity = (request: FeatureInteractionRequestV1) => JSON.stringify([
  request.id, request.revision, request.title, request.message, request.primaryAction.label,
  request.primaryAction.target.kind, request.primaryAction.target.contributionId,
  request.primaryAction.target.subpath ?? '',
  Object.entries(request.primaryAction.target.search ?? {}).sort(([left], [right]) => left.localeCompare(right)),
])
const sameRequest = (left: FeatureInteractionRequestV1, right: FeatureInteractionRequestV1) =>
  requestIdentity(left) === requestIdentity(right)

/** A global controller: transport, deduplication and receipts do not belong to a page. */
export class FeatureInteractionController {
  private snapshots = new Map<string, { source: FeatureInteractionSource; requests: readonly FeatureInteractionRequestV1[] }>()
  private sources = new Map<string, FeatureInteractionSource>()
  private suppressed = new Set<string>()
  private presented = new Set<string>()
  private receipts = new Map<string, { source: FeatureInteractionSource; receipt: FeatureInteractionReceiptV1 }>()
  private polling: Promise<void> | undefined
  private disposed = false
  private acting = false
  private actionEpoch = 0

  constructor(
    private readonly getSources: () => readonly FeatureInteractionSource[],
    private readonly changed: () => void,
  ) {}

  get current(): PendingFeatureInteraction | undefined {
    for (const [sourceKey, { source, requests }] of this.snapshots) {
      if (!this.sources.has(sourceKey)) continue
      for (const request of requests) {
        const key = requestKey(source, request)
        if (!this.suppressed.has(key)) return { key, source, request }
      }
    }
    return undefined
  }

  dispose() {
    this.disposed = true
    this.snapshots.clear()
    this.sources.clear()
    this.receipts.clear()
  }

  poll(): Promise<void> {
    if (this.disposed || this.acting) return Promise.resolve()
    if (this.polling) return this.polling
    this.polling = this.pollSources().finally(() => { this.polling = undefined })
    return this.polling
  }

  private async snapshot(source: FeatureInteractionSource): Promise<FeatureInteractionSnapshotV1> {
    const result = await source.list()
    if (!isFeatureInteractionSnapshotV1(result) ||
        result.requests.some(request => validateFeatureContributionTarget(request.primaryAction.target).rejection)) {
      throw new Error('Invalid Feature interaction snapshot')
    }
    return result
  }

  private liveSource(source: FeatureInteractionSource) {
    return !this.disposed && this.getSources().some(item => item.key === source.key)
  }

  private async pollSources() {
    const live = this.getSources()
    const epoch = this.actionEpoch
    const canApply = (source: FeatureInteractionSource) =>
      !this.acting && this.actionEpoch === epoch && this.liveSource(source) && source.isLatestLocale?.() !== false
    this.sources = new Map(live.map(source => [source.key, source]))
    for (const key of this.snapshots.keys()) if (!this.sources.has(key)) this.snapshots.delete(key)
    for (const [key, pending] of this.receipts) if (!this.sources.has(pending.source.key)) this.receipts.delete(key)
    const results = await Promise.allSettled(live.map(async source => {
      await this.flushReceipts(source)
      return this.snapshot(source)
    }))
    // Commit and notify together, so a click never sees a newer translation
    // in the controller while the GUI is still waiting on another source.
    for (const [index, result] of results.entries()) {
      const source = live[index]
      if (!canApply(source)) continue
      if (result.status === 'fulfilled') {
        this.snapshots.set(source.key, { source, requests: result.value.requests })
      } else {
        // Offline, denied and invalid sources withdraw their old actions.
        this.snapshots.delete(source.key)
      }
    }
    if (!this.disposed) this.changed()
  }

  private enqueue(item: PendingFeatureInteraction, outcome: FeatureInteractionOutcomeV1) {
    const receipt = { id: item.request.id, revision: item.request.revision, outcome }
    // Outcomes are ordered by user intent. A late presentation must not overwrite
    // an opened/dismissed receipt which is still waiting for the backend.
    const previous = this.receipts.get(item.key)?.receipt.outcome
    if (outcome === 'presented' && previous && previous !== 'presented') return
    this.receipts.set(item.key, { source: item.source, receipt })
    if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value!)
  }

  private async flushReceipts(source: FeatureInteractionSource) {
    for (const [key, pending] of this.receipts) {
      if (pending.source.key !== source.key || !this.liveSource(source)) continue
      const result = await source.respond(pending.receipt)
      if (typeof result?.accepted !== 'boolean') throw new Error('Invalid Feature interaction receipt')
      // An authoritative stale/unknown response also ends retries for this receipt.
      if (this.receipts.get(key) === pending) this.receipts.delete(key)
    }
  }

  present(item: PendingFeatureInteraction) {
    if (this.disposed || this.presented.has(item.key) || this.current?.key !== item.key) return
    this.presented.add(item.key)
    this.enqueue(item, 'presented')
    if (this.presented.size > 2048) this.presented.delete(this.presented.values().next().value!)
  }

  dismiss(item: PendingFeatureInteraction) {
    if (this.disposed || this.acting || this.current?.key !== item.key) return
    this.consume(item, 'dismissed')
  }

  private consume(item: PendingFeatureInteraction, outcome: 'opened' | 'dismissed') {
    this.suppressed.add(item.key)
    if (this.suppressed.size > 2048) this.suppressed.delete(this.suppressed.values().next().value!)
    this.enqueue(item, outcome)
    this.changed()
    // Retry a lost acknowledgement on the next poll without reopening the dialog.
    void this.flushReceipts(item.source).catch(() => undefined)
  }

  async open(item: PendingFeatureInteraction): Promise<'opened' | 'stale' | 'ignored'> {
    if (this.disposed || this.acting || this.current?.key !== item.key) return 'ignored'
    this.acting = true
    this.actionEpoch++
    try {
      // One fresh authoritative list rechecks both the business condition and the full action.
      // Presentation receipts are telemetry, not a second navigation gate.
      const snapshot = await this.snapshot(item.source)
      const fresh = snapshot.requests.find(request => request.id === item.request.id && request.revision === item.request.revision)
      if (!this.liveSource(item.source)) return 'stale'
      const current = this.current
      if (current?.key !== item.key || !sameRequest(current.request, item.request)) return 'stale'
      if (!fresh || !sameRequest(fresh, item.request)) {
        if (item.source.isLatestLocale?.() !== false) {
          this.snapshots.set(item.source.key, { source: item.source, requests: snapshot.requests })
        } else {
          // A changed or withdrawn request must not leave an old-language
          // action available while waiting for the next localized snapshot.
          this.snapshots.delete(item.source.key)
        }
        this.changed()
        return 'stale'
      }
      await item.source.open({
        ...fresh.primaryAction.target,
        search: { ...fresh.primaryAction.target.search, __bibitInteraction: JSON.stringify([fresh.id, fresh.revision]) },
      })
      if (!this.liveSource(item.source)) return 'stale'
      this.consume(item, 'opened')
      return 'opened'
    } catch (error) {
      if (this.liveSource(item.source)) this.enqueue(item, 'failed')
      throw error
    } finally {
      this.acting = false
    }
  }
}
