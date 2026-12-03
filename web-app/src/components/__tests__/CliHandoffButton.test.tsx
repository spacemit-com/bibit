import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => h.invoke(...args) }))
vi.mock('@tauri-apps/api/event', () => ({ emit: (...args: unknown[]) => h.emit(...args) }))
vi.mock('sonner', () => ({ toast: { error: h.error, info: h.info } }))
vi.mock('@/lib/window-surface', () => ({ currentWindowSurface: () => 'main' }))

import { CliHandoffButton } from '@/components/CliHandoffButton'
import { usePrompt } from '@/hooks/usePrompt'
import { useThreads } from '@/hooks/useThreads'
import { useCliHandoffStore } from '@/stores/cli-handoff-store'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useSessionExecutionStore } from '@/stores/session-execution-store'

const executionKey = (sessionId: string) => JSON.stringify(['target-a', sessionId, 'epoch-a'])

beforeEach(() => {
  vi.clearAllMocks()
  h.invoke.mockResolvedValue(7)
  h.emit.mockResolvedValue(undefined)
  useThreads.setState({ currentThreadId: 'session-a', currentThreadTargetId: 'target-a' })
  usePrompt.setState({ prompt: '未发送草稿' })
  useCliHandoffStore.setState({ bySession: {} })
  useSessionExecutionStore.setState({ executions: {} })
  useRuntimeStore.setState({
    runtimeEpoch: 'epoch-a',
    capabilities: {
      durableSessions: true,
      detachedRuns: true,
      replayableEvents: true,
      runtimeOwnedApprovals: true,
      sessionEvents: true,
    },
  })
})

it('persists the draft, records the handoff per session and broadcasts it', async () => {
  render(<CliHandoffButton />)
  fireEvent.click(screen.getByRole('button', { name: 'Continue in CLI' }))

  await waitFor(() => expect(h.invoke).toHaveBeenCalledTimes(2))
  expect(h.invoke.mock.calls).toEqual([
    ['conversation_update_draft', {
      originWindow: 'main',
      sessionId: 'session-a',
      draft: '未发送草稿',
      expectedTargetId: 'target-a',
    }],
    ['runtime_cli_handoff', {
      sessionId: 'session-a',
      targetId: 'target-a',
      runtimeEpoch: 'epoch-a',
      draft: '未发送草稿',
    }],
  ])
  expect(h.emit).toHaveBeenCalledWith('cli-handoff-changed', {
    sessionId: 'session-a',
    state: 'active',
    pid: 7,
  })
  expect(useCliHandoffStore.getState().bySession['session-a']?.pid).toBe(7)
})

it('keeps the running state active after a successful handoff instead of disabling forever', async () => {
  render(<CliHandoffButton />)
  const button = screen.getByRole('button', { name: 'Continue in CLI' })
  fireEvent.click(button)

  await waitFor(() => expect(button).toHaveAttribute('data-handoff-state', 'active'))
  expect(button).toBeEnabled()

  // 再次点击只提示，不再拉起第二个终端。
  fireEvent.click(button)
  expect(h.info).toHaveBeenCalled()
  expect(h.invoke).toHaveBeenCalledTimes(2)
})

it('stays available after a failed launch so GUI control can recover', async () => {
  h.invoke.mockImplementation(async (command: string) => {
    if (command === 'runtime_cli_handoff') throw new Error('terminal missing')
  })
  render(<CliHandoffButton />)
  fireEvent.click(screen.getByRole('button', { name: 'Continue in CLI' }))

  await waitFor(() => expect(h.error).toHaveBeenCalled())
  const button = screen.getByRole('button', { name: 'Continue in CLI' })
  expect(button).toBeEnabled()
  expect(button).toHaveAttribute('data-handoff-state', 'idle')
})

it('blocks the handoff while a reply is being generated', () => {
  useSessionExecutionStore.setState({
    executions: {
      [executionKey('session-a')]: { phase: 'running', source: 'runtime-view', enteredAt: 0, sawView: true },
    },
  })
  render(<CliHandoffButton />)
  expect(screen.getByRole('button', { name: 'Continue in CLI' })).toBeDisabled()
})

it('blocks the handoff while an approval is pending', () => {
  useSessionExecutionStore.setState({
    executions: {
      [executionKey('session-a')]: { phase: 'waiting_approval', source: 'runtime-view', enteredAt: 0, sawView: true },
    },
  })
  render(<CliHandoffButton />)
  expect(screen.getByRole('button', { name: 'Continue in CLI' })).toBeDisabled()
})

it('does not leak the running state into another session', async () => {
  const { rerender } = render(<CliHandoffButton sessionId="session-a" />)
  fireEvent.click(screen.getByRole('button', { name: 'Continue in CLI' }))
  await waitFor(() => expect(useCliHandoffStore.getState().bySession['session-a']).toBeDefined())

  rerender(<CliHandoffButton sessionId="session-b" />)
  expect(screen.getByRole('button', { name: 'Continue in CLI' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Continue in CLI' })).toHaveAttribute('data-handoff-state', 'idle')
})

it('restores the button when the CLI process exit is reported', async () => {
  render(<CliHandoffButton />)
  fireEvent.click(screen.getByRole('button', { name: 'Continue in CLI' }))
  await waitFor(() => expect(useCliHandoffStore.getState().bySession['session-a']).toBeDefined())

  act(() => useCliHandoffStore.getState().finish('session-a'))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Continue in CLI' })).toHaveAttribute('data-handoff-state', 'idle')
  )
})

it('falls back to a process probe when the exit event was missed', async () => {
  h.invoke.mockImplementation(async (command: string) => {
    if (command === 'runtime_cli_handoff_status') return null
    return 7
  })
  useCliHandoffStore.setState({ bySession: { 'session-a': { pid: 7, startedAt: 1 } } })
  render(<CliHandoffButton />)

  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })

  await waitFor(() => expect(useCliHandoffStore.getState().bySession['session-a']).toBeUndefined())
  expect(screen.getByRole('button', { name: 'Continue in CLI' })).toHaveAttribute('data-handoff-state', 'idle')
})

it('keeps the running state while the process probe still finds the CLI', async () => {
  h.invoke.mockImplementation(async (command: string) => {
    if (command === 'runtime_cli_handoff_status') return 7
    return 7
  })
  useCliHandoffStore.setState({ bySession: { 'session-a': { pid: 7, startedAt: 1 } } })
  render(<CliHandoffButton />)

  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })

  await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('runtime_cli_handoff_status', { sessionId: 'session-a' }))
  expect(useCliHandoffStore.getState().bySession['session-a']?.pid).toBe(7)
})
