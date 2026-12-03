import { useEffect, type ReactNode } from 'react'
import type { FeatureContributionTargetV1 } from '@bibit/feature-contracts'

type ReadyIdentity = {
  featureId: string
  kind: 'page' | 'settings'
  contributionId: string
  subpath: string
  search: Readonly<Record<string, unknown>>
}

const mounted = new Map<string, symbol>()
const listeners = new Set<() => void>()
const identityKey = (identity: ReadyIdentity) => JSON.stringify([
  identity.featureId, identity.kind, identity.contributionId, identity.subpath,
  Object.entries(identity.search).sort(([left], [right]) => left.localeCompare(right)),
])

/** Mounted inside Suspense and the error boundary, so loading/error shells never acknowledge opening. */
export function FeatureContributionReady({ children, ...identity }: ReadyIdentity & { children: ReactNode }) {
  const key = identityKey(identity)
  useEffect(() => {
    const token = Symbol(key)
    mounted.set(key, token)
    for (const listener of listeners) listener()
    return () => { if (mounted.get(key) === token) mounted.delete(key) }
  }, [key])
  return children
}

export function waitForFeatureContribution(featureId: string, target: FeatureContributionTargetV1, timeoutMs = 8000) {
  const key = identityKey({ featureId, kind: target.kind, contributionId: target.contributionId, subpath: target.subpath ?? '', search: target.search ?? {} })
  let cancel = () => {}
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      listeners.delete(check)
      if (error) reject(error)
      else resolve()
    }
    const check = () => { if (mounted.has(key)) finish() }
    const timer = setTimeout(() => finish(new Error('Feature contribution did not mount')), timeoutMs)
    cancel = () => finish(new Error('Feature navigation cancelled'))
    listeners.add(check)
    check()
  })
  // Routing can fail before the caller starts awaiting the mount promise.
  void ready.catch(() => undefined)
  return { ready, cancel }
}
