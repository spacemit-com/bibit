import { describe, expect, it, vi } from 'vitest'
import type {
  FeatureContributionTargetV1,
  FeatureInteractionReceiptResultV1,
  FeatureInteractionRequestV1,
} from '@bibit/feature-contracts'
import {
  FeatureInteractionController,
  type FeatureInteractionSource,
} from '../featureInteractions'

const target: FeatureContributionTargetV1 = {
  kind: 'settings',
  contributionId: 'providers',
  subpath: 'provider',
  search: { providerId: 'custom:mine' },
}

const makeRequest = (
  overrides: Partial<FeatureInteractionRequestV1> = {}
): FeatureInteractionRequestV1 => ({
  id: 'req-1',
  revision: 'rev-1',
  title: 'A provider needs a key',
  message: 'Open the provider to enter its key again.',
  primaryAction: { label: 'Open provider', target },
  ...overrides,
})

const snapshot = (requests: FeatureInteractionRequestV1[] = [makeRequest()]) => ({
  protocolVersion: 1 as const,
  requests,
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type TestSource = FeatureInteractionSource & {
  list: ReturnType<typeof vi.fn>
  respond: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
}

interface SourceOptions {
  key?: string
  featureId?: string
  name?: string
  list?: () => Promise<unknown>
  respond?: (
    receipt: import('@bibit/feature-contracts').FeatureInteractionReceiptV1
  ) => Promise<FeatureInteractionReceiptResultV1>
  open?: (target: FeatureContributionTargetV1) => Promise<void>
}

const makeSource = (options: SourceOptions = {}): TestSource => ({
  key: options.key ?? 'feature-a:instance:interaction',
  featureId: options.featureId ?? 'feature-a',
  name: options.name ?? 'Feature A',
  list: vi.fn(options.list ?? (async () => snapshot())),
  respond: vi.fn(
    options.respond ?? (async () => ({ accepted: true as const }))
  ),
  open: vi.fn(options.open ?? (async () => undefined)),
})

const buildController = (
  sources: readonly FeatureInteractionSource[],
  changed = vi.fn()
) => ({
  controller: new FeatureInteractionController(() => sources, changed),
  changed,
})

describe('FeatureInteractionController', () => {
  it('polls without a mounted page and presents a stable request only once', async () => {
    const source = makeSource()
    const { controller, changed } = buildController([source])

    await controller.poll()
    const first = controller.current
    expect(first?.request.id).toBe('req-1')
    expect(first?.source).toBe(source)
    expect(changed).toHaveBeenCalled()

    controller.present(first!)
    await controller.poll()
    expect(source.respond).toHaveBeenCalledTimes(1)
    expect(source.respond).toHaveBeenCalledWith({
      id: 'req-1',
      revision: 'rev-1',
      outcome: 'presented',
    })

    // The snapshot is stable and the dialog is still open: the next poll must
    // not present the same request again.
    const again = controller.current
    expect(again?.key).toBe(first!.key)
    controller.present(again!)
    await controller.poll()
    expect(source.respond).toHaveBeenCalledTimes(1)
  })

  it('isolates the same request id per Feature source', async () => {
    const a = makeSource({
      key: 'feature-a:instance:interaction',
      featureId: 'feature-a',
      name: 'Feature A',
      list: async () => snapshot([makeRequest({ id: 'same', revision: 'a-1' })]),
    })
    const b = makeSource({
      key: 'feature-b:instance:interaction',
      featureId: 'feature-b',
      name: 'Feature B',
      list: async () => snapshot([makeRequest({ id: 'same', revision: 'b-1' })]),
    })
    const { controller } = buildController([a, b])

    await controller.poll()
    const first = controller.current
    expect(first?.request.id).toBe('same')
    controller.dismiss(first!)
    expect(controller.current?.request.id).toBe('same')
    expect(controller.current?.source).not.toBe(first?.source)

    controller.dismiss(controller.current!)
    expect(controller.current).toBeUndefined()
    await vi.waitFor(() => {
      expect(a.respond).toHaveBeenCalledTimes(1)
      expect(b.respond).toHaveBeenCalledTimes(1)
    })
    expect(a.respond).toHaveBeenCalledWith({
      id: 'same',
      revision: 'a-1',
      outcome: 'dismissed',
    })
    expect(b.respond).toHaveBeenCalledWith({
      id: 'same',
      revision: 'b-1',
      outcome: 'dismissed',
    })
  })

  it('suppresses a dismissed request locally and retries a failed receipt on the next poll', async () => {
    const source = makeSource()
    source.respond
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ accepted: true })
    const { controller } = buildController([source])

    await controller.poll()
    const item = controller.current!
    controller.dismiss(item)
    expect(controller.current).toBeUndefined()
    await vi.waitFor(() => expect(source.respond).toHaveBeenCalledTimes(1))
    expect(source.respond).toHaveBeenCalledWith({
      id: 'req-1',
      revision: 'rev-1',
      outcome: 'dismissed',
    })

    await controller.poll()
    expect(source.respond).toHaveBeenCalledTimes(2)
    expect(source.respond).toHaveBeenLastCalledWith({
      id: 'req-1',
      revision: 'rev-1',
      outcome: 'dismissed',
    })
    // The retry acknowledges the receipt but the UI stays suppressed.
    expect(controller.current).toBeUndefined()
  })

  it('sends the opened receipt only after navigation resolves', async () => {
    const openGate = deferred<void>()
    const source = makeSource()
    source.open.mockReturnValueOnce(openGate.promise)
    const { controller } = buildController([source])

    await controller.poll()
    const item = controller.current!
    const opening = controller.open(item)
    await vi.waitFor(() => expect(source.open).toHaveBeenCalledTimes(1))

    expect(source.list).toHaveBeenCalledTimes(2) // initial poll + one authoritative click check
    expect(source.respond).not.toHaveBeenCalled() // receipts cannot block navigation
    expect(source.respond).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'opened' })
    )
    expect(source.open).toHaveBeenCalledWith({
      ...target,
      search: {
        ...target.search,
        __bibitInteraction: JSON.stringify(['req-1', 'rev-1']),
      },
    })

    openGate.resolve()
    await expect(opening).resolves.toBe('opened')
    await vi.waitFor(() =>
      expect(source.respond).toHaveBeenCalledWith({
        id: 'req-1',
        revision: 'rev-1',
        outcome: 'opened',
      })
    )
    expect(controller.current).toBeUndefined()
  })

  it('does not wait for a pending presentation receipt before routing', async () => {
    const receiptGate = deferred<{ accepted: boolean }>()
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!
    controller.present(item)
    source.respond.mockReturnValueOnce(receiptGate.promise)
    const poll = controller.poll()
    await vi.waitFor(() => expect(source.respond).toHaveBeenCalledTimes(1))

    await expect(controller.open(item)).resolves.toBe('opened')
    expect(source.open).toHaveBeenCalledTimes(1)
    expect(source.list).toHaveBeenCalledTimes(2)
    expect(source.respond.mock.calls.map(([receipt]) => receipt.outcome)).toEqual(['presented', 'opened'])
    receiptGate.resolve({ accepted: true })
    await poll
    expect(controller.current).toBeUndefined()
  })

  it('keeps a failed open retryable and never resends the business action automatically', async () => {
    const source = makeSource()
    source.open
      .mockRejectedValueOnce(new Error('navigation failed'))
      .mockResolvedValue(undefined)
    const { controller } = buildController([source])

    await controller.poll()
    const item = controller.current!
    await expect(controller.open(item)).rejects.toThrow('navigation failed')
    expect(source.open).toHaveBeenCalledTimes(1)
    expect(controller.current?.key).toBe(item.key)
    expect(source.respond).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'opened' })
    )

    await controller.poll()
    expect(source.respond).toHaveBeenCalledWith({
      id: 'req-1',
      revision: 'rev-1',
      outcome: 'failed',
    })
    // The failure receipt is retried, but the business open is not.
    expect(source.open).toHaveBeenCalledTimes(1)

    await expect(controller.open(item)).resolves.toBe('opened')
    expect(source.open).toHaveBeenCalledTimes(2)
    expect(controller.current).toBeUndefined()
  })

  it('refuses an old click after the request is withdrawn', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    source.list.mockResolvedValue(snapshot([]))
    await expect(controller.open(item)).resolves.toBe('stale')
    expect(source.open).not.toHaveBeenCalled()
    expect(source.respond).not.toHaveBeenCalled()
    expect(controller.current).toBeUndefined()
  })

  it('refuses an old click after the revision changed', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    source.list.mockResolvedValue(
      snapshot([makeRequest({ revision: 'rev-2' })])
    )
    await expect(controller.open(item)).resolves.toBe('stale')
    expect(source.open).not.toHaveBeenCalled()
    expect(source.respond).not.toHaveBeenCalled()
    expect(controller.current?.request.revision).toBe('rev-2')
  })

  it('refuses an old click after the complete action changed', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    source.list.mockResolvedValue(
      snapshot([
        makeRequest({
          primaryAction: {
            label: 'Open elsewhere',
            target: { ...target, contributionId: 'other' },
          },
        }),
      ])
    )
    await expect(controller.open(item)).resolves.toBe('stale')
    expect(source.open).not.toHaveBeenCalled()
    expect(source.respond).not.toHaveBeenCalled()
    expect(controller.current?.request.primaryAction.label).toBe(
      'Open elsewhere'
    )
  })

  it('treats a search key order change as the same action instead of stale', async () => {
    const requested = (search: Record<string, string>) =>
      makeRequest({
        primaryAction: { label: 'Open provider', target: { ...target, search } },
      })
    const source = makeSource()
    source.list.mockResolvedValueOnce(
      snapshot([requested({ providerId: 'custom:mine', focus: 'apiKey' })])
    )
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    // Same id/revision/action, only the JSON key order changed. That is not a
    // new condition and must not turn the click into a stale request.
    source.list.mockResolvedValue(
      snapshot([requested({ focus: 'apiKey', providerId: 'custom:mine' })])
    )
    await expect(controller.open(item)).resolves.toBe('opened')
    expect(source.open).toHaveBeenCalledTimes(1)
  })

  it('refuses an old click when only the target changed under the same revision', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    source.list.mockResolvedValue(
      snapshot([
        makeRequest({
          primaryAction: {
            label: 'Open provider',
            target: { ...target, contributionId: 'elsewhere' },
          },
        }),
      ])
    )
    await expect(controller.open(item)).resolves.toBe('stale')
    expect(source.open).not.toHaveBeenCalled()
    expect(controller.current?.request.primaryAction.target.contributionId).toBe(
      'elsewhere'
    )
  })

  it('does not let a late presentation overwrite a queued terminal receipt', async () => {
    const source = makeSource()
    source.open.mockRejectedValueOnce(new Error('navigation failed'))
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!
    await expect(controller.open(item)).rejects.toThrow('navigation failed')

    // The item is still current after a failed open, so a late presentation is
    // allowed to try; it must not replace the queued failure (the same guard
    // also protects an opened receipt).
    controller.present(item)
    await controller.poll()
    expect(source.respond).toHaveBeenCalledTimes(1)
    expect(source.respond).toHaveBeenLastCalledWith({
      id: 'req-1',
      revision: 'rev-1',
      outcome: 'failed',
    })
  })

  it('keeps suppressing a withdrawn request that reappears with the same revision', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!
    controller.dismiss(item)
    expect(controller.current).toBeUndefined()

    source.list.mockResolvedValueOnce(snapshot([]))
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // Back from a withdrawal with the same id/revision: still the same request
    // the user already answered, so the bounded suppression set still holds.
    source.list.mockResolvedValueOnce(snapshot())
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // A new revision is a new condition and is presented again.
    source.list.mockResolvedValueOnce(
      snapshot([makeRequest({ revision: 'rev-2' })])
    )
    await controller.poll()
    expect(controller.current?.request.revision).toBe('rev-2')
  })

  it('withdraws snapshots whose destination path the host would reject', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    for (const subpath of ['../escape', '/absolute', 'a/%2e%2e/b']) {
      source.list.mockResolvedValueOnce(
        snapshot([
          makeRequest({
            primaryAction: { label: 'Open provider', target: { ...target, subpath } },
          }),
        ])
      )
      await controller.poll()
      expect(controller.current).toBeUndefined()
    }
  })

  it('keeps a single poll in flight', async () => {
    const listGate = deferred<unknown>()
    const source = makeSource()
    source.list.mockReturnValue(listGate.promise)
    const { controller } = buildController([source])

    const first = controller.poll()
    const second = controller.poll()
    expect(second).toBe(first)
    // `poll` reaches the source through an async flush, so the call lands on a
    // microtask even though both pollers share one in-flight promise.
    await vi.waitFor(() => expect(source.list).toHaveBeenCalledTimes(1))

    listGate.resolve(snapshot())
    await first
    await second
    expect(source.list).toHaveBeenCalledTimes(1)

    await controller.poll()
    expect(source.list).toHaveBeenCalledTimes(2)
  })

  it('navigates once when the primary action is double-clicked', async () => {
    const openGate = deferred<void>()
    const source = makeSource()
    source.open.mockReturnValue(openGate.promise)
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    const first = controller.open(item)
    await vi.waitFor(() => expect(source.open).toHaveBeenCalledTimes(1))
    const second = controller.open(item)
    await expect(second).resolves.toBe('ignored')
    expect(source.open).toHaveBeenCalledTimes(1)

    openGate.resolve()
    await expect(first).resolves.toBe('opened')
    expect(source.open).toHaveBeenCalledTimes(1)
    await vi.waitFor(() =>
      expect(source.respond).toHaveBeenCalledWith({
        id: 'req-1',
        revision: 'rev-1',
        outcome: 'opened',
      })
    )
  })

  it('does not show or acknowledge a poll that resolves after dispose', async () => {
    const listGate = deferred<unknown>()
    const source = makeSource()
    source.list.mockReturnValue(listGate.promise)
    const { controller, changed } = buildController([source])

    const polling = controller.poll()
    controller.dispose()
    listGate.resolve(snapshot())
    await polling

    expect(controller.current).toBeUndefined()
    expect(changed).not.toHaveBeenCalled()
    expect(source.respond).not.toHaveBeenCalled()
  })

  it('does not respond or navigate when disposed during the pre-open snapshot', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    const listGate = deferred<unknown>()
    source.list.mockReturnValueOnce(listGate.promise)
    const opening = controller.open(item)
    controller.dispose()
    listGate.resolve(snapshot())

    await expect(opening).resolves.toBe('stale')
    expect(source.respond).not.toHaveBeenCalled()
    expect(source.open).not.toHaveBeenCalled()
    expect(controller.current).toBeUndefined()
  })

  it('does not acknowledge or display an open that resolves after dispose', async () => {
    const source = makeSource()
    const { controller } = buildController([source])
    await controller.poll()
    const item = controller.current!

    const openGate = deferred<void>()
    source.open.mockReturnValueOnce(openGate.promise)
    const opening = controller.open(item)
    await vi.waitFor(() => expect(source.open).toHaveBeenCalledTimes(1))
    controller.dispose()
    openGate.resolve()

    await expect(opening).resolves.toBe('stale')
    expect(source.respond).not.toHaveBeenCalled()
    expect(controller.current).toBeUndefined()
  })

  it('does not acknowledge an open that resolves after its source disappeared', async () => {
    const source = makeSource()
    const sources: FeatureInteractionSource[] = [source]
    const { controller } = buildController(sources)
    await controller.poll()
    const item = controller.current!

    const openGate = deferred<void>()
    source.open.mockReturnValueOnce(openGate.promise)
    const opening = controller.open(item)
    await vi.waitFor(() => expect(source.open).toHaveBeenCalledTimes(1))
    sources.splice(0)
    openGate.resolve()

    await expect(opening).resolves.toBe('stale')
    expect(source.respond).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'opened' })
    )
    await controller.poll()
    expect(controller.current).toBeUndefined()
  })

  it('withdraws empty, invalid, oversized, prototype-keyed and credential-carrying snapshots', async () => {
    const source = makeSource()
    const { controller } = buildController([source])

    await controller.poll()
    expect(controller.current).toBeDefined()

    // An empty snapshot is a valid, authoritative withdrawal.
    source.list.mockResolvedValueOnce(snapshot([]))
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // Too many requests is not a bounded V1 snapshot.
    source.list.mockResolvedValueOnce(
      snapshot(
        Array.from({ length: 17 }, (_, index) =>
          makeRequest({ id: `req-${index}` })
        )
      )
    )
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // Credential-looking query keys must never reach the renderer.
    source.list.mockResolvedValueOnce(
      snapshot([
        makeRequest({
          primaryAction: {
            label: 'Open',
            target: { ...target, search: { token: 'secret' } },
          },
        }),
      ])
    )
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // Own `__proto__` keys are rejected before any object merging.
    source.list.mockResolvedValueOnce(
      snapshot([
        makeRequest({
          primaryAction: {
            label: 'Open',
            target: {
              ...target,
              search: JSON.parse('{"__proto__":"x"}') as Record<string, string>,
            },
          },
        }),
      ])
    )
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // A transport failure withdraws instead of showing a stale action.
    source.list.mockRejectedValueOnce(new Error('offline'))
    await controller.poll()
    expect(controller.current).toBeUndefined()

    // Recovery restores a valid action.
    source.list.mockResolvedValueOnce(snapshot())
    await controller.poll()
    expect(controller.current?.request.id).toBe('req-1')
  })
})
