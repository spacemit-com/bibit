import { vi } from 'vitest'

const h = vi.hoisted(() => {
  type Listener = (event: { payload: unknown }) => void
  let listener: Listener | undefined
  let threadState = {
    currentThreadId: undefined as string | undefined,
    threads: { 'thread-1': { id: 'thread-1' } } as Record<string, any>,
    setThreads: vi.fn((next: any[]) => {
      threadState = { ...threadState, threads: Object.fromEntries(next.map(thread => [thread.id, thread])) }
    }),
  }
  let promptState = { prompt: '' }
  const threadSubscribers = new Set<(state: any, previous: any) => void>()
  const promptSubscribers = new Set<(state: any, previous: any) => void>()
  const order: string[] = []
  const invocations: Array<{
    command: string
    args?: Record<string, unknown>
  }> = []
  const unlisten = vi.fn()
  const unlistenPopupVisibility = vi.fn()
  const navigate = vi.fn()
  const upsertLocalMessage = vi.fn()
  const removeLocalMessage = vi.fn()
  const setMessages = vi.fn()
  const syncPersistentMessage = vi.fn()
  const applyMirroredRuntimeEnvelope = vi.fn()
  const syncMirroredRuntimeProjection = vi.fn()
  const clearMirroredRuntimeProjection = vi.fn()
  const fetchThreads = vi.fn().mockResolvedValue([])
  let snapshotActiveRun: Record<string, unknown> | null = {
    runId: 'run-1',
    sessionId: 'thread-1',
    lastSequence: 1,
    content: '你',
    status: 'running',
  }

  const threads = {
    getState: () => threadState,
    setState: (partial: any) => {
      const previous = threadState
      threadState = { ...threadState, ...partial }
      threadSubscribers.forEach((subscriber) => subscriber(threadState, previous))
    },
    subscribe: (subscriber: (state: any, previous: any) => void) => {
      threadSubscribers.add(subscriber)
      return () => threadSubscribers.delete(subscriber)
    },
  }
  const prompt = {
    getState: () => promptState,
    setState: (partial: any) => {
      const previous = promptState
      promptState = { ...promptState, ...partial }
      promptSubscribers.forEach((subscriber) => subscriber(promptState, previous))
    },
    subscribe: (subscriber: (state: any, previous: any) => void) => {
      promptSubscribers.add(subscriber)
      return () => promptSubscribers.delete(subscriber)
    },
  }

  return {
    handoffListener: undefined as Listener | undefined,
    emitTo: vi.fn(),
    get listener() {
      return listener
    },
    set listener(value: Listener | undefined) {
      listener = value
    },
    popupVisibilityListener: undefined as Listener | undefined,
    threadCreatedListener: undefined as Listener | undefined,
    threadDeletedListener: undefined as Listener | undefined,
    screenshotListener: undefined as Listener | undefined,
    screenshotListeners: [] as Listener[],
    screenshotSettingsListener: undefined as Listener | undefined,
    eventListeners: new Map<string, Set<Listener>>(),
    eventUnlisteners: new Map<string, Array<ReturnType<typeof vi.fn>>>(),
    listenGate: undefined as ((name: string) => Promise<void>) | undefined,
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    screenshotFailure: null as { message: string } | null,
    screenshotFailureRead: undefined as (() => Promise<{ message: string } | null>) | undefined,
    screenshotPending: undefined as (() => Promise<Array<{ id: string; path: string; provider: string; sessionId?: string; targetId: string }>>) | undefined,
    screenshotAck: undefined as (() => Promise<void>) | undefined,
    sessionDeleted: undefined as ((args?: Record<string, unknown>) => Promise<boolean>) | undefined,
    conversationSelect: undefined as ((args?: Record<string, unknown>) => Promise<void>) | undefined,
    screenshotEnabled: true,
    screenshotStatus: undefined as (() => Promise<{ screenshot: { enabled: boolean } }>) | undefined,
    screenshotDiscard: undefined as ((paths: string[]) => Promise<void>) | undefined,
    discardFailures: new Set<string>(),
    captures: [] as Array<{ id: string; path: string; provider: string; sessionId?: string; targetId: string }>,
    windowLabel: 'main',
    sessionEvents: false,
    runtimeEpoch: 'epoch' as string | undefined,
    threads,
    prompt,
    order,
    invocations,
    unlisten,
    unlistenPopupVisibility,
    navigate,
    upsertLocalMessage,
    removeLocalMessage,
    setMessages,
    syncPersistentMessage,
    applyMirroredRuntimeEnvelope,
    syncMirroredRuntimeProjection,
    clearMirroredRuntimeProjection,
    fetchThreads,
    get snapshotActiveRun() {
      return snapshotActiveRun
    },
    set snapshotActiveRun(value: Record<string, unknown> | null) {
      snapshotActiveRun = value
    },
    reset: () => {
      listener = undefined
      threadState = {
        currentThreadId: undefined,
        threads: { 'thread-1': { id: 'thread-1' } },
        setThreads: threadState.setThreads,
      }
      promptState = { prompt: '' }
      threadSubscribers.clear()
      promptSubscribers.clear()
      order.length = 0
      invocations.length = 0
      h.popupVisibilityListener = undefined
      h.threadCreatedListener = undefined
      h.threadDeletedListener = undefined
      h.screenshotListener = undefined
      h.screenshotListeners.length = 0
      h.screenshotSettingsListener = undefined
      h.eventUnlisteners.clear()
      h.eventListeners.clear()
      h.listenGate = undefined
      h.toastError.mockReset()
      h.toastInfo.mockReset()
      h.screenshotFailure = null
      h.screenshotFailureRead = undefined
      h.screenshotPending = undefined
      h.screenshotAck = undefined
      h.conversationSelect = undefined
      h.sessionDeleted = undefined
      h.screenshotEnabled = true
      h.screenshotStatus = undefined
      h.screenshotDiscard = undefined
      h.discardFailures.clear()
      h.captures = []
      h.windowLabel = 'main'
      h.sessionEvents = false
      h.runtimeEpoch = 'epoch'
      fetchThreads.mockReset().mockResolvedValue([])
      threadState.setThreads.mockClear()
      snapshotActiveRun = {
        runId: 'run-1',
        sessionId: 'thread-1',
        lastSequence: 1,
        content: '你',
        status: 'running',
      }
    },
  }
})

vi.mock('@tauri-apps/api/event', () => ({
  emitTo: (...args: unknown[]) => h.emitTo(...args),
  listen: vi.fn(async (name: string, listener: any) => {
    h.order.push(`listen:${name}`)
    if (['voice-tool-event', 'voice-overlay-opened', 'voice-overlay-dismissed'].includes(name)) {
      const listeners = h.eventListeners.get(name) ?? new Set()
      listeners.add(listener)
      h.eventListeners.set(name, listeners)
      return () => listeners.delete(listener)
    }
    if (name === 'popup_visibility_changed') {
      h.popupVisibilityListener = listener
      return h.unlistenPopupVisibility
    }
    if (name === 'conversation-thread-created') {
      h.threadCreatedListener = listener
      return vi.fn()
    }
    if (name === 'conversation-thread-deleted') {
      h.threadDeletedListener = listener
      const unlisten = vi.fn(() => { if (h.threadDeletedListener === listener) h.threadDeletedListener = undefined })
      h.eventUnlisteners.set(name, [...(h.eventUnlisteners.get(name) ?? []), unlisten])
      await h.listenGate?.(name)
      return unlisten
    }
    if (name === 'voice-overlay-handoff') { h.handoffListener = listener; return vi.fn() }
    if (name === 'screenshot-pending') {
      h.screenshotListener = listener
      h.screenshotListeners.push(listener)
      const unlisten = vi.fn(() => {
        h.screenshotListeners = h.screenshotListeners.filter(current => current !== listener)
        if (h.screenshotListener === listener) h.screenshotListener = undefined
      })
      h.eventUnlisteners.set(name, [...(h.eventUnlisteners.get(name) ?? []), unlisten])
      await h.listenGate?.(name)
      return unlisten
    }
    if (name === 'screenshot-settings-changed') {
      h.screenshotSettingsListener = listener
      const unlisten = vi.fn(() => { if (h.screenshotSettingsListener === listener) h.screenshotSettingsListener = undefined })
      h.eventUnlisteners.set(name, [...(h.eventUnlisteners.get(name) ?? []), unlisten])
      await h.listenGate?.(name)
      return unlisten
    }
    h.listener = listener
    return h.unlisten
  }),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    h.order.push(command)
    h.invocations.push({ command, args })
    if (command === 'voice_tool_replay_events') return []
    if (command === 'runtime_target_identity') return { targetId: 'target-a' }
    if (command === 'desktop_integration_status') return h.screenshotStatus ? h.screenshotStatus() : { screenshot: { enabled: h.screenshotEnabled } }
    if (command === 'screenshot_session_deleted') return h.sessionDeleted ? h.sessionDeleted(args) : true
    if (command === 'conversation_select_session') return h.conversationSelect?.(args)
    if (command === 'screenshot_pending') return h.screenshotPending ? h.screenshotPending() : h.captures
    if (command === 'screenshot_failure') { if (h.screenshotFailureRead) return h.screenshotFailureRead(); const failure = h.screenshotFailure; h.screenshotFailure = null; return failure }
    if (command === 'screenshot_discard') {
      await h.screenshotDiscard?.(args?.paths as string[])
      const failed = (args?.paths as string[] | undefined)?.find(path => h.discardFailures.has(path))
      if (failed) throw new Error(`discard failed: ${failed}`)
      return
    }
    if (command === 'screenshot_ack') { await h.screenshotAck?.(); h.captures = h.captures.filter(item => !(args?.ids as string[]).includes(item.id)); return }
    if (command === 'conversation_snapshot') {
      h.listener?.({
        payload: {
          type: 'conversation.selected',
          ...(h.sessionEvents ? { targetId: 'target-a' } : {}),
          cursor: 2,
          originWindow: 'status-popup',
          sessionId: 'thread-1',
        },
      })
      return {
        ...(h.sessionEvents ? { targetId: 'target-a' } : {}),
        cursor: 1,
        selectedSessionId: undefined,
        drafts: { 'thread-1': '草稿' },
        messages: [],
        activeRun: h.snapshotActiveRun,
      }
    }
    return undefined
  }),
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: h.windowLabel }),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => h.navigate,
  useLocation: ({ select }: any) => select({ pathname: '/threads/thread-1' }),
}))

vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => h.toastError(...args), info: (...args: unknown[]) => h.toastInfo(...args) } }))

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({
    threads: () => ({ fetchThreads: h.fetchThreads }),
  }),
}))

vi.mock('@/stores/runtime-store', () => ({ useRuntimeStore: Object.assign((select: any) => select({ enabled: h.sessionEvents, capabilities: { sessionEvents: h.sessionEvents }, runtimeEpoch: h.sessionEvents ? h.runtimeEpoch : undefined }), { getState: () => ({ enabled: h.sessionEvents, runtimeEpoch: h.runtimeEpoch }) }) }))
vi.mock('@/hooks/useThreads', () => ({ useThreads: Object.assign((select: any) => select(h.threads.getState()), h.threads) }))
vi.mock('@/hooks/usePrompt', () => ({ usePrompt: h.prompt }))
vi.mock('@/hooks/useMessages', () => ({
  useMessages: {
    getState: () => ({
      upsertLocalMessage: h.upsertLocalMessage,
      removeLocalMessage: h.removeLocalMessage,
      setMessages: h.setMessages,
    }),
  },
}))
vi.mock('@/stores/chat-session-store', () => ({
  isSessionBusy: () => false,
  useChatSessions: {
    getState: () => ({
      sessions: {},
      syncPersistentMessage: h.syncPersistentMessage,
      applyMirroredRuntimeEnvelope: h.applyMirroredRuntimeEnvelope,
      syncMirroredRuntimeProjection: h.syncMirroredRuntimeProjection,
      clearMirroredRuntimeProjection: h.clearMirroredRuntimeProjection,
    }),
  },
}))

export { h }
