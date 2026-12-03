import { beforeEach, describe, expect, it } from 'vitest'

import { useCliHandoffStore } from '@/stores/cli-handoff-store'

describe('cli-handoff-store', () => {
  beforeEach(() => {
    useCliHandoffStore.setState({ bySession: {} })
  })

  it('records a handoff per session', () => {
    useCliHandoffStore.getState().begin('session-a', 42)
    useCliHandoffStore.getState().begin('session-b', 43)

    expect(useCliHandoffStore.getState().bySession['session-a']?.pid).toBe(42)
    expect(useCliHandoffStore.getState().bySession['session-b']?.pid).toBe(43)
  })

  it('clears only the session that finished', () => {
    useCliHandoffStore.getState().begin('session-a', 42)
    useCliHandoffStore.getState().begin('session-b', 43)

    useCliHandoffStore.getState().finish('session-a')

    expect(useCliHandoffStore.getState().bySession['session-a']).toBeUndefined()
    expect(useCliHandoffStore.getState().bySession['session-b']?.pid).toBe(43)
  })

  it('ignores a finish for an unknown session', () => {
    useCliHandoffStore.getState().begin('session-a', 42)
    const before = useCliHandoffStore.getState().bySession

    useCliHandoffStore.getState().finish('session-missing')

    expect(useCliHandoffStore.getState().bySession).toBe(before)
  })
})
