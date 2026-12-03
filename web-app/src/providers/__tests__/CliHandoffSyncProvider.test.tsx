import { render, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    h.handlers.set(name, handler)
    return Promise.resolve(() => {})
  },
}))

import { CliHandoffSyncProvider } from '@/providers/CliHandoffSyncProvider'
import { useCliHandoffStore } from '@/stores/cli-handoff-store'

beforeEach(() => {
  h.handlers.clear()
  useCliHandoffStore.setState({ bySession: {} })
})

it('mirrors a handoff started in another window', async () => {
  render(<CliHandoffSyncProvider />)
  await waitFor(() => expect(h.handlers.has('cli-handoff-changed')).toBe(true))

  h.handlers.get('cli-handoff-changed')?.({
    payload: { sessionId: 'session-a', state: 'active', pid: 9 },
  })

  expect(useCliHandoffStore.getState().bySession['session-a']?.pid).toBe(9)
})

it('clears the handoff when the CLI process exit arrives', async () => {
  useCliHandoffStore.setState({ bySession: { 'session-a': { pid: 9, startedAt: 1 } } })
  render(<CliHandoffSyncProvider />)
  await waitFor(() => expect(h.handlers.has('cli-handoff-finished')).toBe(true))

  h.handlers.get('cli-handoff-finished')?.({
    payload: { sessionId: 'session-a', pid: 9, exitCode: 0 },
  })

  expect(useCliHandoffStore.getState().bySession['session-a']).toBeUndefined()
})
