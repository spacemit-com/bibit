import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { toast } from 'sonner'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { VOICE_OVERLAY_CANCEL_EVENT } from '@/lib/window-surface'
import { resetScreenshotDiscardCache } from '@/lib/screenshot-drafts'
import type { Attachment } from '@/types/attachment'
const dropdownMode = vi.hoisted(() => ({ real: false }))
const agentApi = vi.hoisted(() => ({ invoke: vi.fn() }))
const eventApi = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))
const serviceApi = vi.hoisted(() => ({ open: vi.fn(), createThread: vi.fn(), navigate: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: agentApi.invoke, convertFileSrc: (path: string) => `asset:${path}` }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, listener: (event: { payload: unknown }) => void) => {
    eventApi.listeners.set(name, listener)
    return () => eventApi.listeners.delete(name)
  }),
  emit: vi.fn(async () => {}),
  emitTo: vi.fn(async () => {}),
}))
const surfaceApi = vi.hoisted(() => ({ surface: 'main' as 'main' | 'status-popup' | 'voice-overlay' | 'voice-ball' }))
vi.mock('@/lib/window-surface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/window-surface')>()
  return { ...actual, currentWindowSurface: () => surfaceApi.surface }
})
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({ dialog: () => ({ open: serviceApi.open }), threads: () => ({ createThread: serviceApi.createThread }) }),
  getServiceHub: () => ({ dialog: () => ({ open: serviceApi.open }) }),
}))

// --- Module mocks (must be declared before component import) ---------------

// Store backing state for usePrompt (settable by tests)
let promptState = ''
let promptToken = 'prompt-0'
const setPromptMock = vi.fn((val: string) => {
  promptState = val
  promptToken = `prompt-${promptToken}`
})
const addToHistoryMock = vi.fn()
const navigateHistoryMock = vi.fn()

vi.mock('@/hooks/usePrompt', () => {
  const state = () => ({
    prompt: promptState,
    draftToken: promptToken,
    setPrompt: setPromptMock,
    addToHistory: addToHistoryMock,
    navigateHistory: navigateHistoryMock,
  })
  return {
    usePrompt: Object.assign((selector: (state: Record<string, unknown>) => unknown) => selector(state()), { getState: state }),
  }
})

const updateCurrentThreadModelMock = vi.fn()
const createThreadMock = vi.fn()
const getCurrentThreadMock = vi.fn(() => undefined)
let currentThreadId: string | undefined = 'thread-1'
let currentThreadTargetId: string | undefined = 'target-a'
let threadsState: Record<string, Thread> = {}
const setThreadsMock = vi.fn((threads: Thread[]) => {
  threadsState = Object.fromEntries(threads.map(thread => [thread.id, thread]))
})

vi.mock('@/hooks/useThreads', () => ({
  useThreads: Object.assign((selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      currentThreadId,
      currentThreadTargetId,
      threads: threadsState,
      setThreads: setThreadsMock,
      getCurrentThread: getCurrentThreadMock,
      updateCurrentThreadModel: updateCurrentThreadModelMock,
      createThread: createThreadMock,
    }), { getState: () => ({ currentThreadId, currentThreadTargetId, threads: threadsState, setThreads: setThreadsMock }) }),
}))

let appStateOverrides: any = {}
vi.mock('@/hooks/useAppState', () => ({
  useAppState: (selector: any) => {
    const state = {
      abortControllers: {},
      tools: [],
      cancelToolCall: vi.fn(),
      activeModels: [],
      ...appStateOverrides,
    }
    // zustand-style: selector may be a function returned by useShallow
    if (typeof selector === 'function') return selector(state)
    return state
  },
}))

let languageOverride: any = 'zh-CN'
vi.mock('@/hooks/useGeneralSetting', () => ({
  useGeneralSetting: (selector?: any) => {
    const state = {
      spellCheckChatInput: false,
      tokenCounterCompact: false,
      currentLanguage: languageOverride,
    }
    return typeof selector === 'function' ? selector(state) : state
  },
}))

let selectedModelOverride: any = {
  id: 'model-a',
  capabilities: ['tools'],
  provider: 'llamacpp',
}
let selectedProviderOverride: any = 'llamacpp'
let runtimeEnabled = false
let sessionEvents = false
let sessionAttachments = false
let skillSelection = false
let runtimeId = 'bianbu'
let runtimeEpoch = 'epoch-1'
const getProviderByNameMock = vi.fn()
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: (selector: any) =>
    selector({
      selectedModel: selectedModelOverride,
      selectedProvider: selectedProviderOverride,
      providers: [],
      selectModelProvider: vi.fn(),
      updateProvider: vi.fn(),
      getProviderByName: getProviderByNameMock,
    }),
}))

vi.mock('@/stores/runtime-store', () => ({
  useRuntimeStore: Object.assign((selector: any) =>
    selector({ enabled: runtimeEnabled, runtimeId, runtimeEpoch, capabilities: { sessionEvents, sessionAttachments, skillSelection } }), {
    getState: () => ({ enabled: runtimeEnabled, runtimeId, runtimeEpoch, capabilities: { sessionEvents, sessionAttachments, skillSelection } }),
  }),
}))

vi.mock('@/hooks/useTokensCount', () => ({
  useTokensCount: () => ({
    maxTokens: undefined,
    configuredCtxLen: undefined,
    tokenCount: 0,
    isNearLimit: false,
    loading: false,
    fitEnabled: false,
    calculateTokens: vi.fn(),
  }),
}))

let agentModeOn = false
vi.mock('@/hooks/useAgentMode', () => ({
  useAgentMode: (selector: any) =>
    selector({
      agentThreads: agentModeOn ? { 'thread-1': true } : {},
      toggleAgentMode: vi.fn(),
    }),
}))

vi.mock('@/hooks/useMessages', () => ({
  useMessages: (selector: any) =>
    selector({
      messages: { 'thread-1': [] },
    }),
}))

vi.mock('@/hooks/useTools', () => ({
  useTools: () => undefined,
}))

let attachmentsEnabled = true
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: (selector: any) =>
    selector({
      enabled: attachmentsEnabled,
      parseMode: 'auto',
      maxFileSizeMB: 10,
    }),
}))

let attachmentsList: any[] = []
let attachmentSourceKey: string | undefined
const attachmentPartitions: Record<string, Attachment[]> = {}
const emptyAttachments: Attachment[] = []
const getAttachmentsMock = (key: string) => {
  attachmentSourceKey ??= key
  return key === attachmentSourceKey ? attachmentsList : attachmentPartitions[key] ?? emptyAttachments
}
const setAttachmentsMock = vi.fn()
const clearAttachmentsMock = vi.fn()
const transferAttachmentsMock = vi.fn()
vi.mock('@/hooks/useChatAttachments', () => ({
  NEW_THREAD_ATTACHMENT_KEY: '__new-thread__',
  useChatAttachments: Object.assign((selector: (state: Record<string, unknown>) => unknown) => selector({
    getAttachments: getAttachmentsMock,
    setAttachments: setAttachmentsMock,
    clearAttachments: clearAttachmentsMock,
    transferAttachments: transferAttachmentsMock,
  }), {
    getState: () => ({
      getAttachments: getAttachmentsMock,
      setAttachments: setAttachmentsMock,
      clearAttachments: clearAttachmentsMock,
      transferAttachments: transferAttachmentsMock,
    }),
  }),
}))

vi.mock('@/hooks/useAttachmentIngestionPrompt', () => ({
  useAttachmentIngestionPrompt: vi.fn(),
}))

// Message queue store — it's imported as a zustand hook and also invoked via
// useMessageQueue.getState() for enqueue/clear/remove. Provide both.
const queueState: Record<string, any[]> = {}
const enqueueMock = vi.fn((tid: string, msg: any) => {
  queueState[tid] = queueState[tid] || []
  queueState[tid].push(msg)
})
const removeMessageMock = vi.fn()
const clearQueueMock = vi.fn()
const getQueueMock = vi.fn((tid: string) => queueState[tid] || [])

function useMessageQueueImpl(selector?: any) {
  const state = {
    getQueue: getQueueMock,
    enqueue: enqueueMock,
    removeMessage: removeMessageMock,
    clearQueue: clearQueueMock,
  }
  if (selector) return selector(state)
  return state
}
;(useMessageQueueImpl as any).getState = () => ({
  getQueue: getQueueMock,
  enqueue: enqueueMock,
  removeMessage: removeMessageMock,
  clearQueue: clearQueueMock,
})
vi.mock('@/stores/message-queue-store', () => ({
  useMessageQueue: useMessageQueueImpl,
}))

vi.mock('@/lib/extension', () => ({
  ExtensionManager: {
    getInstance: () => ({
      get: () => undefined,
      getByName: () => undefined,
      listExtensions: () => [],
    }),
  },
}))

vi.mock('@janhq/core', () => ({
  ExtensionTypeEnum: { MCP: 'mcp', VectorDB: 'vectordb' },
  MCPExtension: class {},
  VectorDBExtension: class {},
  fs: {
    existsSync: vi.fn().mockResolvedValue(false),
    fileStat: vi.fn().mockResolvedValue({ size: 20 }),
    readFile: vi.fn().mockResolvedValue(''),
    writeFile: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: serviceApi.navigate }),
  Link: ({ children, ...props }: any) => <a {...props}>{children}</a>,
}))
vi.mock('sonner', () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}))

vi.mock('@/lib/random-id', () => ({ generateId: () => 'gen-id-1' }))

// Stub heavy children
vi.mock('@/containers/QueuedMessageBubble', () => ({
  QueuedMessageChip: ({ message }: any) => (
    <div data-testid="queued-chip">{message?.text}</div>
  ),
}))
vi.mock('@/containers/DropdownToolsAvailable', () => ({
  __esModule: true,
  default: () => <div data-testid="stub-tools" />,
}))
vi.mock('@/containers/McpExtensionToolLoader', () => ({
  McpExtensionToolLoader: () => null,
}))
vi.mock('@/containers/MovingBorder', () => ({
  MovingBorder: ({ children }: any) => <div>{children}</div>,
}))
vi.mock('@/components/TokenCounter', () => ({
  TokenCounter: () => <div data-testid="stub-token-counter" />,
}))

// Minimal dropdown/tooltip stubs (pass-throughs to keep DOM shallow)
vi.mock('@/components/ui/dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dropdown-menu')>()
  const React = await import('react')
  const DropdownState = React.createContext<{ open: boolean; change: (open: boolean) => void } | null>(null)
  const Pass = ({ children }: any) => <>{children}</>
  const DropdownMenu = ({ children, open, onOpenChange }: any) => {
    const [internalOpen, setInternalOpen] = React.useState(false)
    const isOpen = open ?? internalOpen
    const change = (next: boolean) => {
      if (open === undefined) setInternalOpen(next)
      onOpenChange?.(next)
    }
    return <DropdownState.Provider value={{ open: isOpen, change }}>{children}</DropdownState.Provider>
  }
  const DropdownMenuTrigger = ({ children }: any) => {
    const state = React.useContext(DropdownState)
    if (!React.isValidElement(children)) return children
    const trigger = children as React.ReactElement<any>
    return React.cloneElement(trigger, {
      'aria-expanded': state?.open ?? false,
      onClick: (event: any) => {
        trigger.props.onClick?.(event)
        state?.change(!state.open)
      },
    })
  }
  const stubs = {
    DropdownMenu,
    DropdownMenuContent: Pass,
    DropdownMenuItem: ({ children, onClick, onSelect, disabled }: any) => {
      const state = React.useContext(DropdownState)
      return <button disabled={disabled} onClick={(event) => {
        const select = onClick ?? onSelect
        select?.(event)
        state?.change(false)
      }}>{children}</button>
    },
    DropdownMenuTrigger,
    DropdownMenuSeparator: () => null,
    DropdownMenuSub: Pass,
    DropdownMenuSubContent: Pass,
    DropdownMenuSubTrigger: Pass,
  }
  return Object.fromEntries(Object.entries(stubs).map(([name, Stub]) => [
    name,
    (props: any) => dropdownMode.real
      ? React.createElement(actual[name as keyof typeof actual] as React.ComponentType<any>, props)
      : React.createElement(Stub, props),
  ]))
})
vi.mock('@/components/ui/tooltip', () => {
  const Pass = ({ children }: any) => <>{children}</>
  return {
    Tooltip: Pass,
    TooltipContent: Pass,
    TooltipTrigger: Pass,
    TooltipProvider: Pass,
  }
})

let nativePlatform = false
vi.mock('@/lib/platform/utils', () => ({
  isPlatformTauri: () => nativePlatform,
}))

// Import component AFTER all mocks
import ChatInput from '../ChatInput'
import i18n from '@/i18n/setup'
import { TranslationProvider } from '@/i18n/TranslationContext'

// Helpers -------------------------------------------------------------------

const resetAll = () => {
  dropdownMode.real = false
  resetScreenshotDiscardCache()
  nativePlatform = false
  surfaceApi.surface = 'main'
  promptState = ''
  promptToken = 'prompt-0'
  languageOverride = 'zh-CN'
  appStateOverrides = {}
  attachmentsList = []
  attachmentSourceKey = undefined
  for (const key of Object.keys(attachmentPartitions)) delete attachmentPartitions[key]
  threadsState = {}
  setThreadsMock.mockClear()
  localStorage.removeItem('bibit:agent:target-a')
  localStorage.removeItem('bibit:agent:pending:target-a')
  createThreadMock.mockReset()
  agentModeOn = false
  selectedModelOverride = {
    id: 'model-a',
    capabilities: ['tools'],
    provider: 'llamacpp',
  }
  selectedProviderOverride = { provider: 'llamacpp' }
  runtimeEnabled = false
  attachmentsEnabled = true
  sessionEvents = false
  sessionAttachments = true
  skillSelection = false
  currentThreadTargetId = 'target-a'
  runtimeId = 'bianbu'
  runtimeEpoch = 'epoch-1'
  setPromptMock.mockClear()
  addToHistoryMock.mockClear()
  navigateHistoryMock.mockClear()
  enqueueMock.mockClear()
  clearQueueMock.mockClear()
  for (const k of Object.keys(queueState)) delete queueState[k]
  getCurrentThreadMock.mockReturnValue(undefined)
  serviceApi.open.mockReset().mockResolvedValue(null)
  serviceApi.createThread.mockReset()
  serviceApi.navigate.mockReset()
  agentApi.invoke.mockReset().mockResolvedValue(undefined)
  eventApi.listeners.clear()
  setAttachmentsMock.mockReset().mockImplementation((key: string, update) => {
    const next = typeof update === 'function' ? update(getAttachmentsMock(key)) : update
    if (key === attachmentSourceKey) attachmentsList = next
    else attachmentPartitions[key] = next
  })
  clearAttachmentsMock.mockReset().mockImplementation((key: string) => {
    if (key === attachmentSourceKey) attachmentsList = []
    else delete attachmentPartitions[key]
  })
  transferAttachmentsMock.mockReset().mockImplementation((fromKey: string, toKey: string) => {
    const from = getAttachmentsMock(fromKey)
    if (!from.length) return
    const to = getAttachmentsMock(toKey)
    setAttachmentsMock(toKey, to.length ? to : from)
    clearAttachmentsMock(fromKey)
  })
}

const getTextarea = () =>
  screen.getByTestId('chat-input') as HTMLTextAreaElement

// Shared render helper that returns last rerender handle
const renderInput = (props: any = {}) =>
  render(<ChatInput onSubmit={props.onSubmit} onStop={props.onStop} {...props} />)

describe('ChatInput', () => {
  beforeEach(() => {
    resetAll()
    currentThreadId = 'thread-1'
  })

  it('不再提供知识库开关和启用标识，直接发送正文', async () => {
    runtimeEnabled = true
    promptState = 'K3 接口说明'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    expect(screen.queryByRole('button', { name: /SpacemiT Knowledge Base/ })).not.toBeInTheDocument()
    expect(screen.queryByText('SpacemiT Knowledge Base')).not.toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('K3 接口说明', undefined, undefined))
    expect(screen.queryByText('SpacemiT Knowledge Base')).not.toBeInTheDocument()
  })

  it('@ 与邮箱网址均按普通文本发送，不打开知识补全', async () => {
    runtimeEnabled = true
    promptState = 'K3 接口说明 @'
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    getTextarea().setSelectionRange(9, 9)
    fireEvent.select(getTextarea())
    expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('K3 接口说明 @', undefined, undefined))
    for (const value of ['a@b.com', 'https://a/@b', '名字@企业.com']) {
      promptState = value
      view.rerender(<ChatInput onSubmit={onSubmit} />)
      expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    }
  })

  it('非 Runtime 新会话建线程期间的新输入不会被旧发送清空', async () => {
    promptState = '旧正文'
    let finishCreate!: (thread: { id: string; metadata: Record<string, unknown> }) => void
    createThreadMock.mockReset().mockReturnValue(new Promise(resolve => { finishCreate = resolve }))
    const view = renderInput()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalled())
    promptState = '建线程期间的新草稿'
    promptToken = 'prompt-typed-during-create'
    view.rerender(<ChatInput />)
    await act(async () => finishCreate({ id: 'new-thread', metadata: {} }))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalled())
    expect(promptState).toBe('建线程期间的新草稿')
  })

  it('首页首发把选中的技能 ID 一并交给新会话', async () => {
    runtimeEnabled = true
    sessionEvents = true
    skillSelection = true
    currentThreadId = undefined
    promptState = '请审查这段代码'
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_skills_list') return [{ id: 'bianbu.audit/audit-guide', name: 'audit-guide', display_name: '代码审计', enabled: true, assignable: true }]
      if (name === 'runtime_agents_list') return [{ id: 'real-agent', name: '助手', available: true }]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    createThreadMock.mockResolvedValueOnce({ id: 'skill-first', metadata: { targetId: 'target-a' } })
    const user = userEvent.setup()
    renderInput()
    await user.click(await screen.findByTestId('skill-picker-trigger'))
    await user.click(await screen.findByTestId('skill-picker-item-bianbu.audit/audit-guide'))
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem('initial-message-skill-first')!)).toMatchObject({
      text: '请审查这段代码', skillIds: ['bianbu.audit/audit-guide'],
    }))
    expect(JSON.parse(sessionStorage.getItem('initial-message-skill-first')!)).not.toHaveProperty('enableKnowledge')
  })

  it('renders the textarea with placeholder and send button', () => {
    renderInput()
    const ta = getTextarea()
    expect(ta).toBeInTheDocument()
    expect(ta).toHaveAttribute('placeholder', 'What can I help you with?')
    // send button is present
    expect(document.querySelector('[data-test-id="send-message-button"]')).toBeTruthy()
  })

  it.each([
    ['zh-CN', '我可以帮你做些什么？', '调用技能'],
    ['en', 'What can I help you with?', 'Use a skill'],
  ])('%s 输入提示和技能入口使用一致的用户文案', async (language, placeholder, skillLabel) => {
    i18n.changeLanguage(language)
    runtimeEnabled = true
    sessionEvents = true
    skillSelection = true
    try {
      renderInput()
      expect(getTextarea()).toHaveAttribute('placeholder', placeholder)
      const trigger = await screen.findByTestId('skill-picker-trigger')
      expect(trigger).toHaveAccessibleName(skillLabel)
      expect(trigger).toHaveAttribute('title', skillLabel)
    } finally {
      i18n.changeLanguage('en')
    }
  })

  const agentTrigger = async () =>
    waitFor(() => {
      const node = document.querySelector('[data-slot="agent-trigger"]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })

  it.each([
    ['唯一专家自动选中时以中性色显示名称', [{ id: 'expert-a', name: 'A', available: true }], { text: 'A' }],
    ['多个专家时回退内置默认助手并只显示图标', [
      { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', available: true },
      { id: 'expert-b', name: 'B', available: true },
    ], { text: '', title: 'Bibit端侧智能助手' }],
    ['有多个专家且未选时只显示图标', [
      { id: 'expert-b', name: 'B', available: true }, { id: 'expert-c', name: 'C', available: true },
    ], { text: '', titleKey: 'chat:selectAssistant' }],
    ['只有 Legacy 端侧时仍以 Legacy 为默认并只显示图标', [
      { id: 'knowledge', origin: 'system', name: '知识助手', available: true },
      { id: 'legacy', origin: 'system', name: 'BibitEdgeAssistant-Legacy', zhName: 'Legacy端侧智能助手', available: true },
    ], { text: '', title: 'Legacy端侧智能助手' }],
  ])('新建会话的专家入口显示当前专家名称（%s）', async (_label, agents, expected: { text: string; title?: string; titleKey?: string }) => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    agentApi.invoke.mockImplementation(async (name: string) =>
      name === 'runtime_agents_list' ? agents : { targetId: 'target-a', runtimeEpoch: 'e1' }
    )
    renderInput()
    const trigger = await agentTrigger()
    const title = expected.titleKey ? i18n.t(expected.titleKey) : expected.title
    expect(trigger).toHaveAttribute('title', title === i18n.t('chat:selectAssistant')
      ? i18n.t('chat:selectAssistantTooltip')
      : i18n.t('chat:expertCurrentTooltip', { name: title ?? expected.text }))
    expect(trigger.textContent).toBe(expected.text)
    if (expected.text) {
      // 中性色专家入口保留名称，右侧独立的 X 用于恢复默认助手。
      expect(trigger.className).toContain('bg-muted')
      expect(trigger.className).toContain('text-foreground/70')
      expect(trigger.className).not.toContain('text-primary')
      expect(trigger.className).not.toContain('bg-primary/10')
      expect(trigger.querySelectorAll('svg')).toHaveLength(1)
    } else {
      // 默认端侧 / 未选：灰色图标按钮。
      expect(trigger.querySelectorAll('svg')).toHaveLength(1)
      expect(trigger.className).toContain('text-muted-foreground')
      expect(trigger.className).not.toContain('bg-primary/10')
    }
  })

  it('默认助手只显示灰色图标且不在任何菜单行，选其他专家后显示 Runtime 名称', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    agentApi.invoke.mockImplementation(async (name: string) =>
      name === 'runtime_agents_list' ? [
        { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', available: true },
        { id: 'expert-b', origin: 'user', name: '代码专家', available: true },
      ] : { targetId: 'target-a', runtimeEpoch: 'e1' }
    )
    renderInput()
    const trigger = await agentTrigger()
    // 默认助手：灰色、仅图标、不占文字，也不出现在任何菜单行。
    expect(trigger.textContent).toBe('')
    expect(trigger.querySelectorAll('svg')).toHaveLength(1)
    expect(trigger.className).toContain('text-muted-foreground')
    expect(trigger.className).not.toContain('bg-primary/10')
    expect(trigger).toHaveAttribute('title', i18n.t('chat:expertCurrentTooltip', { name: 'Bibit端侧智能助手' }))
    expect(screen.queryByText('Bibit端侧智能助手')).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('chat:expertUseDefault'))).not.toBeInTheDocument()
    // 菜单只列其他专家，内部代号不作为名称出现。
    expect(screen.queryByText('expert-b')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '代码专家' }))
    await waitFor(() => expect(trigger).toHaveTextContent('代码专家'))
    expect(trigger.className).toContain('bg-muted')
    expect(trigger.className).toContain('text-foreground/70')
    expect(trigger.className).not.toContain('text-primary')
    expect(trigger).toHaveAttribute('title', i18n.t('chat:expertCurrentTooltip', { name: '代码专家' }))
    // 手选只留内存，不写持久化：下一次新会话不能继承。
    expect(localStorage.getItem('bibit:agent:pending:target-a')).toBeNull()
    expect(localStorage.getItem('bibit:agent:target-a')).toBeNull()
  })

  it('专家名称区域仍可展开列表，点击 X 恢复默认助手', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '保留这条草稿'
    agentApi.invoke.mockImplementation(async (name: string) =>
      name === 'runtime_agents_list' ? [
        { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', available: true },
        { id: 'expert-b', origin: 'user', name: '代码专家', available: true },
      ] : { targetId: 'target-a', runtimeEpoch: 'e1' }
    )
    renderInput()
    const trigger = await agentTrigger()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('button', { name: '代码专家' }))
    await waitFor(() => expect(trigger).toHaveTextContent('代码专家'))

    // 点击名称区域仍是下拉触发区，不会被清除按钮抢走。
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    const reset = screen.getByRole('button', { name: i18n.t('chat:expertUseDefault') })
    reset.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(trigger.textContent).toBe(''))
    expect(screen.queryByTestId('agent-reset')).not.toBeInTheDocument()
    expect(trigger.className).toContain('text-muted-foreground')
    expect(trigger).toHaveFocus()
    expect(getTextarea()).toHaveValue('保留这条草稿')
    createThreadMock.mockImplementation(async (thread: any) => ({ ...thread, id: 'reset-session', metadata: { targetId: 'target-a' } }))
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'builtin', provider: 'runtime' }, '保留这条草稿', false, 'target-a'
    ))
  })

  it('真实专家菜单展开后仍可一次点击 X，关闭菜单并恢复默认', async () => {
    dropdownMode.real = true
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '保留草稿'
    agentApi.invoke.mockImplementation(async (name: string) => name === 'runtime_agents_list' ? [
      { id: 'builtin', name: 'BibitEdgeAssistant', available: true },
      { id: 'expert-b', name: '代码专家', available: true },
    ] : { targetId: 'target-a', runtimeEpoch: 'e1' })
    renderInput()
    const trigger = await agentTrigger()
    const user = userEvent.setup()
    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: '代码专家' }))
    expect(trigger).toHaveTextContent('代码专家')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(document.body.style.pointerEvents).not.toBe('none')
    await user.click(screen.getByRole('button', { name: i18n.t('chat:expertUseDefault') }))
    expect(trigger.textContent).toBe('')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-reset')).not.toBeInTheDocument()
    expect(getTextarea()).toHaveValue('保留草稿')
    expect(trigger).toHaveFocus()
  })

  it('唯一专家但无默认时 X 可取消，保留草稿并显示选择提示', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '尚未发送'
    agentApi.invoke.mockImplementation(async (name: string) => name === 'runtime_agents_list'
      ? [{ id: 'solo', name: '唯一专家', available: true }]
      : { targetId: 'target-a', runtimeEpoch: 'e1' })
    renderInput()
    const trigger = await agentTrigger()
    expect(trigger).toHaveTextContent('唯一专家')
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:expertUseDefault') }))
    expect(trigger.textContent).toBe('')
    expect(screen.queryByTestId('agent-reset')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(i18n.t('chat:selectAssistant'))
    expect(getTextarea()).toHaveValue('尚未发送')
  })

  it('未手选时以端侧助手建会话，下一轮新会话仍回到端侧', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '用默认助手回话'
    agentApi.invoke.mockImplementation(async (name: string) =>
      name === 'runtime_agents_list' ? [
        { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', available: true },
        { id: 'expert-b', origin: 'user', name: '代码专家', available: true },
      ] : { targetId: 'target-a', runtimeEpoch: 'e1' }
    )
    createThreadMock.mockImplementation(async (thread: any) => ({
      ...thread, id: `session-${thread.model.id}`, metadata: { targetId: 'target-a' },
    }))
    const first = renderInput()
    await agentTrigger()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'builtin', provider: 'runtime' }, '用默认助手回话', false, 'target-a'
    ))
    first.unmount()
    // 新的一轮新会话：手选/默认选择都不持久化，仍以端侧助手开始。
    promptState = '第二轮新会话'
    renderInput()
    await agentTrigger()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'builtin', provider: 'runtime' }, '第二轮新会话', false, 'target-a'
    ))
  })

  it.each(['builtin', 'expert-b'])('创建 %s 会话更新当前会话后仍保存首条输入并跳转', async agentId => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = 'Hello'
    let catalogCalls = 0
    let finishCatalog!: (agents: unknown[]) => void
    const agents = [
      { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: '端侧助手', available: true },
      { id: 'expert-b', origin: 'system', name: 'KnowledgeAssistant', zhName: '知识助手', available: true },
    ]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') {
        return ++catalogCalls === 1 ? agents : new Promise(resolve => { finishCatalog = resolve })
      }
      return { targetId: 'target-a', runtimeEpoch: 'epoch-1' }
    })
    let finishCreate!: (thread: Thread) => void
    createThreadMock.mockImplementation(() => new Promise(resolve => { finishCreate = resolve }))
    const view = renderInput()
    await waitFor(() => expect(screen.queryByText(i18n.t('chat:agentsLoading'))).not.toBeInTheDocument())
    if (agentId === 'expert-b') {
      fireEvent.click(document.querySelector('[data-slot="agent-trigger"]')!)
      fireEvent.click(await screen.findByRole('button', { name: '知识助手' }))
    }
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(finishCreate).toBeDefined())
    const created = { id: 'created-session', model: { id: agentId, provider: 'runtime' }, metadata: { targetId: 'target-a', agentId } } as Thread
    // 真实 useThreads.createThread 在返回前写入 currentThreadId，选择器随后按会话隔离重载目录。
    currentThreadId = created.id
    getCurrentThreadMock.mockReturnValue(created)
    view.rerender(<ChatInput className="created-state" />)
    await waitFor(() => expect(finishCatalog).toBeDefined())
    await act(async () => finishCreate(created))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: created.id } }))
    expect(JSON.parse(sessionStorage.getItem('initial-message-created-session')!)).toMatchObject({ text: 'Hello', sessionId: created.id, targetId: 'target-a' })
    expect(screen.queryByText(i18n.t('chat:agentTargetSwitched'))).not.toBeInTheDocument()
    await act(async () => finishCatalog(agents))
  })

  it('读取专家列表失败时悬浮提示仍然报原因', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    agentApi.invoke.mockRejectedValue(new Error('运行时未就绪'))
    renderInput()
    const trigger = await agentTrigger()
    expect(trigger).toHaveAttribute('title', '运行时未就绪')
  })

  it.each(['llamacpp', 'openai'])(
    'does not render legacy sampling or reasoning controls for %s',
    (provider) => {
      selectedProviderOverride = provider
      renderInput()

      expect(
        screen.queryByRole('button', { name: 'Sampling parameters' })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: /^Reasoning(?: effort)?:/ })
      ).not.toBeInTheDocument()
    }
  )

  it('disables the send button when prompt is empty', () => {
    renderInput()
    const btn = document.querySelector(
      '[data-test-id="send-message-button"]'
    ) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('enables the send button when prompt has content', () => {
    promptState = 'hello'
    renderInput()
    const btn = document.querySelector(
      '[data-test-id="send-message-button"]'
    ) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
  })

  it('keeps the send button aligned to the end when Runtime hides the toolbar', () => {
    runtimeEnabled = true
    renderInput()

    const sendButton = document.querySelector(
      '[data-test-id="send-message-button"]'
    ) as HTMLButtonElement
    expect(sendButton.parentElement).toHaveClass('ml-auto')
  })

  it('calls setPrompt on textarea change', () => {
    renderInput()
    fireEvent.change(getTextarea(), { target: { value: 'abc' } })
    expect(setPromptMock).toHaveBeenCalledWith('abc')
  })

  it('submits via onSubmit prop when Enter is pressed', () => {
    promptState = 'hello world'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('hello world', undefined, undefined)
    expect(addToHistoryMock).toHaveBeenCalledWith('hello world')
    expect(setPromptMock).toHaveBeenCalledWith('')
  })

  it('does NOT submit on Shift+Enter (newline behavior)', () => {
    promptState = 'hello'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter', shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does nothing when Enter pressed with empty/whitespace prompt', () => {
    promptState = '   '
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('submits via the send button click', () => {
    promptState = 'button submit'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    const btn = document.querySelector(
      '[data-test-id="send-message-button"]'
    ) as HTMLButtonElement
    fireEvent.click(btn)
    expect(onSubmit).toHaveBeenCalledWith('button submit', undefined, undefined)
  })

  it('shows stop button while streaming and hides the send button', () => {
    promptState = 'stream stuff'
    renderInput({ chatStatus: 'streaming' })
    expect(
      document.querySelector('[data-test-id="send-message-button"]')
    ).toBeNull()
    // The stop button has variant destructive; simply ensure some button is in the stop region.
    const btns = document.querySelectorAll('button')
    expect(btns.length).toBeGreaterThan(0)
  })

  it('忙碌时标记输入框并常驻动画层，空闲后只隐藏不卸载', () => {
    const view = renderInput({ chatStatus: 'streaming' })
    const surface = view.container.querySelector('[data-busy]') as HTMLElement
    expect(surface.getAttribute('data-busy')).toBe('true')
    expect(surface.querySelector('[aria-hidden="false"]')).not.toBeNull()
    view.rerender(<ChatInput chatStatus="ready" />)
    expect(surface.getAttribute('data-busy')).toBe('false')
    const idleLayer = surface.querySelector('[aria-hidden="true"]') as HTMLElement
    expect(idleLayer).not.toBeNull()
    expect(idleLayer.className).toContain('opacity-0')
  })

  it.each(['thread-1', undefined])('全局会话为 %s 时调用当前对话的停止回调', (selectedId) => {
    currentThreadId = selectedId
    const onStop = vi.fn()
    renderInput({ chatStatus: 'streaming', onStop })
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(clearQueueMock).not.toHaveBeenCalled()
  })

  it('queues the message when streaming with a currentThreadId', () => {
    promptState = 'queued msg'
    const onSubmit = vi.fn()
    renderInput({ onSubmit, chatStatus: 'streaming' })
    // During streaming, stop button is shown instead of send; submit path is via Enter on textarea
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(enqueueMock).toHaveBeenCalledWith(
      'thread-1',
      expect.objectContaining({ text: 'queued msg', id: 'gen-id-1' })
    )
    // onSubmit should NOT fire when queued
    expect(onSubmit).not.toHaveBeenCalled()
    expect(setPromptMock).toHaveBeenCalledWith('')
  })

  it('旧 Runtime 流式中发送截图时不静默丢附件', async () => {
    runtimeEnabled = true
    sessionEvents = false
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const onSubmit = vi.fn()
    renderInput({ onSubmit, chatStatus: 'streaming' })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(await screen.findByText('Upload anyway'))
    await act(async () => {})
    expect(onSubmit).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(setPromptMock).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalled()
    expect(attachmentsList).toContainEqual(expect.objectContaining({ id: 'shot-1', screenshot: true }))
  })

  it('Session 运行中追加交给服务端而非本地队列', () => {
    runtimeEnabled = true
    sessionEvents = true
    promptState = '追加消息'
    const onSubmit = vi.fn()
    renderInput({ onSubmit, chatStatus: 'streaming' })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('追加消息', undefined, undefined)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('异步提交失败清空输入框并显示原输入框错误（不回填）', async () => {
    promptState = '需要保留的草稿'
    const onSubmit = vi.fn().mockRejectedValue(new Error('回执未收到'))
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(screen.getByText("Couldn't send the message")).toBeInTheDocument())
    // 方案A：发送即清空；非知识库失败不回填，靠消息流 pending 重试。
    expect(setPromptMock).toHaveBeenCalledWith('')
    expect(getTextarea()).toHaveValue('')
  })

  it('发送失败只展示提交错误，保留统一的消息重试行为', async () => {
    runtimeEnabled = true
    promptState = '需要保留的问题'
    const onSubmit = vi.fn().mockRejectedValue(new Error('Runtime 不可用'))
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('需要保留的问题', undefined, undefined))
    await screen.findByText("Couldn't send the message")
    expect(screen.queryByText('Runtime 不可用')).not.toBeInTheDocument()
    expect(setPromptMock).toHaveBeenCalledWith('')
    expect(screen.queryByRole('button', { name: /SpacemiT Knowledge Base/ })).not.toBeInTheDocument()
  })

  it.each([false, true])('发送即清空，回执到达不清空提交期间新草稿，离开=%s', async (leave) => {
    promptState = '等待接收的草稿'
    let accept!: () => void
    const onSubmit = vi.fn(() => new Promise<void>(resolve => { accept = resolve }))
    const view = renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    // 方案A：发送即清空输入框。
    expect(setPromptMock).toHaveBeenCalledWith('')
    setPromptMock.mockClear()
    if (leave) view.unmount()
    await act(async () => accept())
    // 回执到达不再额外清空（避免覆盖提交期间新草稿）；unmount 后也不再触碰。
    expect(setPromptMock).not.toHaveBeenCalledWith('')
  })

  it('等待提交时不重复发送，发送即清空但不覆盖期间编辑的新草稿', async () => {
    promptState = '第一条消息'
    let accept!: () => void
    const onSubmit = vi.fn(() => new Promise<void>(resolve => { accept = resolve }))
    const view = renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    // 方案A：发送即清空输入框。
    expect(setPromptMock).toHaveBeenCalledWith('')
    promptState = '继续编辑的新草稿'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    await act(async () => accept())
    // 回执到达不应覆盖用户在等待期间输入的新草稿。
    expect(setPromptMock).not.toHaveBeenCalledWith('继续编辑的新草稿')
    expect(promptState).toBe('继续编辑的新草稿')
  })

  it('shows "please select a model" inline message when no model selected', () => {
    // With no selected model, Enter should set the inline error message
    selectedModelOverride = null
    promptState = 'hi'
    renderInput({ onSubmit: vi.fn() })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(
      screen.getByText('Please select a model to start chatting.')
    ).toBeInTheDocument()
  })

  it('submits text without a selected model in Hermes Runtime mode', () => {
    runtimeEnabled = true
    selectedModelOverride = null
    promptState = 'Hermes 消息'
    const onSubmit = vi.fn()

    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })

    expect(onSubmit).toHaveBeenCalledWith('Hermes 消息', undefined, undefined)
    expect(
      screen.queryByText('Please select a model to start chatting.')
    ).not.toBeInTheDocument()
  })

  it('creates a persistent thread with Hermes Runtime compatibility fields', async () => {
    runtimeEnabled = true
    runtimeId = 'hermes'
    selectedModelOverride = null
    selectedProviderOverride = ''
    promptState = '新 Hermes 会话'
    createThreadMock.mockResolvedValueOnce({ id: 'demo-thread' })

    renderInput()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })

    await waitFor(() => {
      expect(createThreadMock).toHaveBeenCalledWith(
        { id: 'hermes', provider: 'runtime' },
        '新 Hermes 会话'
      )
    })
  })

  it('Session 首页绑定真实 Agent 和目标，暂存首条消息的稳定身份', async () => {
    runtimeEnabled = true
    sessionEvents = true
    promptState = '首页首条消息'
    agentApi.invoke.mockImplementation(async name => name === 'runtime_agents_list'
      ? [{ id: 'real-agent', name: '助手', available: true }]
      : { targetId: 'target-a', runtimeEpoch: 'e1' })
    createThreadMock.mockResolvedValueOnce({ id: 'new-session', metadata: { targetId: 'target-a' } })
    renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'real-agent', provider: 'runtime' }, '首页首条消息', false, 'target-a'
    ))
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem('initial-message-new-session')!)).toMatchObject({
      text: '首页首条消息', targetId: 'target-a', sessionId: 'new-session', messageId: expect.any(String),
    }))
  })

  it('专家菜单显示 Runtime 名称，不拼内部 id 或重复后缀，选择后仍使用对应 Agent ID', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '显示名称验证'
    agentApi.invoke.mockImplementation(async name => name === 'runtime_agents_list'
      ? [{ id: 'agent-a', name: 'Legacy', zhName: '旧端侧助手', enName: 'Legacy Expert', available: true },
        { id: 'agent-b', name: 'Current', zhName: '当前端侧助手', enName: 'Current Expert', available: true }]
      : { targetId: 'target-duplicates', runtimeEpoch: 'e1' })
    createThreadMock.mockImplementation(async (thread: any) => ({
      ...thread, id: 'duplicate-session', metadata: { targetId: 'target-duplicates' },
    }))
    renderInput()
    const trigger = await agentTrigger()
    expect(trigger).toHaveAttribute('title', i18n.t('chat:selectAssistantTooltip'))
    // 显示名只用 Runtime 字段，不拼内部 id，也不加“（id）”尾缀。
    expect(screen.queryByText(/agent-a|agent-b/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Current Expert' }))
    expect(trigger).toHaveTextContent('Current Expert')
    expect(trigger).not.toHaveTextContent('（agent-b）')
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'agent-b', provider: 'runtime' }, '显示名称验证', false, 'target-duplicates'
    ))
  })

  it.each([
    ['agent_model_required', 'agentModelRequiredHint', 'enter'],
    ['global_model_required', 'globalModelRequiredHint', 'click'],
  ])('首页在 %s 时仍发送首条消息', async (unavailableReason, hint, action) => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '原始问题'
    agentApi.invoke.mockImplementation(async name => name === 'runtime_agents_list'
      ? [{ id: 'edge-id', name: 'BibitEdgeAssistant', available: false, unavailableReason }]
      : { targetId: 'target-a', runtimeEpoch: 'e1' })
    createThreadMock.mockResolvedValueOnce({ id: 'model-required-session', metadata: { targetId: 'target-a' } })
    const view = renderInput()
    expect(await screen.findByText(i18n.t(`chat:${hint}`))).toBeInTheDocument()
    const send = view.container.querySelector('[data-test-id="send-message-button"]')!
    expect(send).toBeEnabled()
    if (action === 'click') fireEvent.click(send)
    else fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(createThreadMock).toHaveBeenCalledWith(
      { id: 'edge-id', provider: 'runtime' }, '原始问题', false, 'target-a'
    ))
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem('initial-message-model-required-session')!)).toMatchObject({
      text: '原始问题', targetId: 'target-a', sessionId: 'model-required-session', messageId: expect.any(String),
    }))
  })

  it.each([
    { description: '空目录', agents: [] },
    { description: '助手离线', agents: [{ id: 'offline', name: '离线助手', available: false, unavailableReason: 'offline' }] },
  ])('Session 首页无可选 Agent 时按钮和回车都不能创建会话（$description）', async ({ agents }) => {
    runtimeEnabled = true
    sessionEvents = true
    promptState = '不能发送'
    agentApi.invoke.mockImplementation(async name => name === 'runtime_agents_list' ? agents : { targetId: 'target-a', runtimeEpoch: 'e1' })
    createThreadMock.mockClear()
    const view = renderInput()
    await screen.findByText('No assistants available')
    expect(view.container.querySelector('[data-test-id="send-message-button"]')).toBeDisabled()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(createThreadMock).not.toHaveBeenCalled()
  })

  it('does not submit if isComposing (IME) is true', () => {
    promptState = 'hello'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), {
      key: 'Enter',
      // jsdom supports isComposing on KeyboardEvent
      isComposing: true,
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('navigates prompt history on ArrowUp when prompt is empty', () => {
    promptState = ''
    renderInput()
    fireEvent.keyDown(getTextarea(), { key: 'ArrowUp' })
    expect(navigateHistoryMock).toHaveBeenCalledWith('up')
  })

  it('navigates prompt history on ArrowDown when cursor is at end', () => {
    promptState = 'abc'
    renderInput()
    const ta = getTextarea()
    ta.focus()
    ta.setSelectionRange(3, 3)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(navigateHistoryMock).toHaveBeenCalledWith('down')
  })

  it('adds attached image files to onSubmit payload', () => {
    promptState = 'with image'
    attachmentsList = [
      {
        type: 'image',
        dataUrl: 'data:image/png;base64,xxx',
        mimeType: 'image/png',
      },
    ]
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith(
      'with image',
      expect.arrayContaining([
        expect.objectContaining({
          type: 'file',
          mediaType: 'image/png',
          url: 'data:image/png;base64,xxx',
        }),
      ]),
      undefined
    )
    // 方案A（收敛后）：AI SDK 模式也走增量 setAttachmentsForThread，清除本次发送的附件。
    expect(clearAttachmentsMock).not.toHaveBeenCalled()
    expect(setAttachmentsMock).toHaveBeenCalled()
  })

  it('submits only uploaded Runtime file references', () => {
    runtimeEnabled = true
    promptState = 'Runtime text only'
    attachmentsList = [
      {
        type: 'document',
        mimeType: 'text/plain',
        filePath: 'attachments/aaaa.txt',
        previewUrl: '/api/v1/sessions/thread-1/attachments/aaaa.txt',
        runtimeFileType: 'file',
      },
    ]
    const onSubmit = vi.fn()

    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })

    expect(onSubmit).toHaveBeenCalledWith('Runtime text only', [
      {
        type: 'file',
        mediaType: 'text/plain',
        url: '/api/v1/sessions/thread-1/attachments/aaaa.txt',
        filePath: 'attachments/aaaa.txt',
        fileName: undefined,
        fileType: 'file',
      },
    ], undefined)
  })

  it('removes submitted Runtime attachments after acceptance and keeps newer ones', async () => {
    runtimeEnabled = true
    promptState = 'Runtime attachment'
    attachmentsList = [{ type: 'document', filePath: 'attachments/a.txt' }]
    let accept!: () => void
    const onSubmit = vi.fn(() => new Promise<void>(resolve => { accept = resolve }))
    const view = renderInput({ onSubmit })

    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    attachmentsList = [
      { type: 'document', filePath: 'attachments/a.txt' },
      { type: 'document', filePath: 'attachments/b.txt' },
    ]
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    await act(async () => accept())

    expect(attachmentsList).toEqual([{ type: 'document', filePath: 'attachments/b.txt' }])
  })

  it.each(['Runtime offline', 'Controller unavailable'])('removes an uploaded chip locally when %s', async (error) => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ type: 'document', runtime: true, filePath: 'attachments/a.txt', name: 'a.txt', processed: true }]
    agentApi.invoke.mockRejectedValue(new Error(error))
    const view = renderInput()
    agentApi.invoke.mockClear()

    fireEvent.click(view.container.querySelector('.bg-destructive.cursor-pointer')!)
    await act(async () => {})

    expect(attachmentsList).toEqual([])
    expect(agentApi.invoke).not.toHaveBeenCalled()
  })

  it('keeps a failed Runtime attachment and blocks submit until retry succeeds', () => {
    runtimeEnabled = true
    promptState = '不能丢附件'
    attachmentsList = [{
      type: 'document',
      path: '/tmp/brief.txt',
      error: '连接中断',
      processed: false,
      processing: false,
    }]
    const onSubmit = vi.fn()

    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })

    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText('Upload failed, click to retry')).toBeInTheDocument()
    expect(
      screen.getByText('Please retry or remove attachments that failed to upload')
    ).toBeInTheDocument()
  })

  it('hides Runtime attachment input when the Runtime has no attachment endpoint', () => {
    runtimeEnabled = true
    sessionAttachments = false

    renderInput({ onSubmit: vi.fn() })

    expect(
      screen.queryByRole('button', { name: 'Add attachment' })
    ).not.toBeInTheDocument()
  })

  it('blocks screenshot capture and confirmation without Runtime attachment capability and keeps drafts', async () => {
    runtimeEnabled = true
    sessionAttachments = false
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:screenshotRetake') }))
    fireEvent.click(screen.getByLabelText(i18n.t('chat:screenshotReplace')))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    await act(async () => {})
    expect(screen.queryByText('Upload these screenshots?')).not.toBeInTheDocument()
    expect(agentApi.invoke.mock.calls.some(([name]) => [
      'screenshot_capture_region', 'runtime_session_attachment_grant_screenshot', 'runtime_session_attachment_upload',
    ].includes(name))).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList.map(item => item.id)).toEqual(['shot-1'])
  })

  it('blocks screenshot upload when Runtime attachment capability disappears before confirmation', async () => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    expect(screen.getByText('Upload these screenshots?')).toBeInTheDocument()
    sessionAttachments = false
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.click(screen.getByText('Upload anyway'))
    await act(async () => {})
    expect(agentApi.invoke.mock.calls.some(([name]) => [
      'runtime_session_attachment_grant_screenshot', 'runtime_session_attachment_upload',
    ].includes(name))).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList.map(item => item.id)).toEqual(['shot-1'])
  })

  it('does not grant screenshots when Runtime attachment capability disappears during session creation', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }]
    let finishCreate!: (thread: Thread) => void
    serviceApi.createThread.mockImplementation(() => new Promise(resolve => { finishCreate = resolve }))
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [{ id: 'real-agent', name: '助手', available: true }]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finishCreate).toBeDefined())
    sessionAttachments = false
    await act(async () => finishCreate({ id: 'created-thread', metadata: { targetId: 'target-a', agentId: 'real-agent' } } as Thread))
    expect(agentApi.invoke.mock.calls.some(([name]) => [
      'runtime_session_attachment_grant_screenshot', 'runtime_session_attachment_upload',
    ].includes(name))).toBe(false)
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(attachmentsList.map(item => item.id)).toEqual(['shot-1'])
  })

  it.each(['grant', 'controller'])(
    'does not upload or send when Runtime attachment capability disappears while screenshot %s is pending',
    async stage => {
      runtimeEnabled = true
      sessionEvents = true
      attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
        path: '/run/shot.png', screenshot: true }]
      let finish!: (value: unknown) => void
      agentApi.invoke.mockImplementation(async (name: string) => {
        if (name === 'runtime_session_attachment_grant_screenshot') {
          return stage === 'grant' ? new Promise(resolve => { finish = resolve }) : { grantId: 'shot-grant' }
        }
        if (name === 'runtime_controller_acquire') {
          return stage === 'controller' ? new Promise(resolve => { finish = resolve }) : { accepted: true }
        }
        if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
      })
      const onSubmit = vi.fn()
      renderInput({ onSubmit })
      fireEvent.click(screen.getByTestId('screenshot-send'))
      fireEvent.click(screen.getByText('Upload anyway'))
      await waitFor(() => expect(finish).toBeDefined())
      sessionAttachments = false
      await act(async () => finish(stage === 'grant' ? { grantId: 'shot-grant' } : { accepted: true }))
      expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
      expect(onSubmit).not.toHaveBeenCalled()
      expect(attachmentsList.map(item => item.id)).toEqual(['shot-1'])
      expect(attachmentsList[0]).not.toHaveProperty('filePath')
    },
  )

  it('does not upload or submit when the Runtime file dialog is cancelled', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '保留草稿'
    const onSubmit = vi.fn()
    renderInput({ onSubmit })

    fireEvent.click(screen.getByText('Add documents or files'))
    await act(async () => {})

    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_select', {
      sessionId: 'thread-1',
      expectedTargetId: 'target-a',
    })
    expect(serviceApi.open).not.toHaveBeenCalled()
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps menu screenshots local until confirmation, then submits their file references', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    sessionEvents = true
    const onSubmit = vi.fn().mockResolvedValue({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: true } }
      if (name === 'screenshot_capture_region') return { id: 'shot-1', path: '/run/shot.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image', previewUrl: '/shot.png' }
      return undefined
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(await screen.findByText('Take screenshot'))
    await act(async () => {})
    await waitFor(() => expect(screen.queryByText('Got it')).not.toBeInTheDocument())
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_grant_screenshot')).toBe(false)
    expect(screen.getByTestId('screenshot-drafts')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('screenshot-send'))
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Please process the attached files.', [expect.objectContaining({ filePath: 'attachments/shot.png' })], undefined))
    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_upload', {
      sessionId: 'thread-1', grantId: 'shot-grant', expectedTargetId: 'target-a',
    })
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_grant_screenshot')).toBe(true)
    expect(attachmentsList).toEqual([])
  })

  it('submits uploaded ordinary attachments together with confirmed screenshot drafts', async () => {
    runtimeEnabled = true
    sessionEvents = true
    promptState = '混合发送'
    attachmentsList = [
      { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true },
      { id: 'doc-1', name: 'brief.txt', type: 'document', runtime: true, filePath: 'attachments/brief.txt', processed: true },
    ]
    const onSubmit = vi.fn().mockResolvedValue({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileName: 'brief.txt', filePath: 'attachments/brief.txt' }),
      expect.objectContaining({ fileName: 'shot.png', filePath: 'attachments/shot.png' }),
    ]))
  })

  it('blocks screenshot send when an ordinary attachment has no uploaded file', async () => {
    runtimeEnabled = true
    attachmentsList = [
      { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true },
      { id: 'doc-1', name: 'brief.txt', type: 'document', runtime: true, path: '/tmp/brief.txt', processed: false, error: '连接中断' },
    ]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput()
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText('Please retry or remove attachments that failed to upload')
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('initial-message-thread-1')).toBeNull()
    expect(attachmentsList.some(item => item.id === 'doc-1')).toBe(true)
  })

  it('hides the screenshot entry when desktop settings disable it', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: false } }
    })
    renderInput()
    await waitFor(() => expect(screen.queryByText('Take screenshot')).not.toBeInTheDocument())
  })

  it('hides the screenshot entry after the desktop setting is turned off', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    let enabled = true
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled } }
    })
    renderInput()
    await waitFor(() => expect(screen.getByText('Take screenshot')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('screenshot-send'))
    expect(screen.getByText('Upload these screenshots?')).toBeInTheDocument()
    enabled = false
    act(() => eventApi.listeners.get('screenshot-settings-changed')?.({ payload: { enabled: false } }))
    await waitFor(() => expect(screen.queryByText('Take screenshot')).not.toBeInTheDocument())
    expect(screen.queryByText('Upload these screenshots?')).not.toBeInTheDocument()
  })

  it('does not let a late initial settings response reopen disabled screenshots', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    let finishInitial!: (status: unknown) => void
    let reads = 0
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name !== 'desktop_integration_status') return
      if (++reads === 1) return new Promise(resolve => { finishInitial = resolve })
      return { screenshot: { noticeSeen: true, enabled: false } }
    })
    renderInput()
    await waitFor(() => expect(eventApi.listeners.has('screenshot-settings-changed')).toBe(true))
    act(() => eventApi.listeners.get('screenshot-settings-changed')?.({ payload: { enabled: false } }))
    await act(async () => finishInitial({ screenshot: { noticeSeen: true, enabled: true } }))
    expect(screen.queryByText('Take screenshot')).not.toBeInTheDocument()
    expect(reads).toBeGreaterThan(1)
  })

  it('checks native settings instead of trusting a forged disabling event', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: true } }
    })
    renderInput()
    await screen.findByText('Take screenshot')
    act(() => eventApi.listeners.get('screenshot-settings-changed')?.({ payload: { enabled: false } }))
    await act(async () => {})
    expect(screen.getByText('Take screenshot')).toBeInTheDocument()
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'desktop_integration_status')).toHaveLength(2)
  })

  it('confirms the screenshot privacy notice before the first send', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: false, enabled: true } }
      if (name === 'desktop_integration_ack_screenshot_notice') return { screenshot: { noticeSeen: true, enabled: true } }
    })
    renderInput()
    fireEvent.click(await screen.findByText('Got it'))
    await waitFor(() => expect(agentApi.invoke).toHaveBeenCalledWith('desktop_integration_ack_screenshot_notice'))
    await waitFor(() => expect(screen.queryByText('Got it')).not.toBeInTheDocument())
  })

  it('keeps the screenshot privacy notice when confirming it fails', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: false, enabled: true } }
      if (name === 'desktop_integration_ack_screenshot_notice') throw new Error('ack unavailable')
    })
    renderInput()
    fireEvent.click(await screen.findByText('Got it'))
    await waitFor(() => expect(agentApi.invoke).toHaveBeenCalledWith('desktop_integration_ack_screenshot_notice'))
    expect(screen.getByText('Got it')).toBeInTheDocument()
    expect(await screen.findByText("Couldn't save the screenshot acknowledgment")).toBeInTheDocument()
  })

  it.each(['cancelled', 'busy'])('silently ignores %s screenshot capture errors', async (kind) => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: true } }
      if (name === 'screenshot_capture_region') throw { kind, message: `capture ${kind}` }
    })
    renderInput()
    await act(async () => {})
    fireEvent.click(screen.getByText('Take screenshot'))
    await act(async () => {})
    expect(screen.queryByText(`capture ${kind}`)).not.toBeInTheDocument()
  })

  it('取消本次拍摄时保留已有截图草稿', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ id: 'shot-kept', name: 'kept.png', type: 'image', runtime: true, path: '/run/kept.png', screenshot: true }]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: true } }
      if (name === 'screenshot_capture_region') throw { kind: 'cancelled', message: 'capture cancelled' }
    })
    renderInput()
    await act(async () => {})
    fireEvent.click(screen.getByText('Take screenshot'))
    await act(async () => {})
    expect(screen.getByTestId('screenshot-drafts')).toBeInTheDocument()
    expect(attachmentsList).toContainEqual(expect.objectContaining({ id: 'shot-kept', screenshot: true }))
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_discard')).toBe(false)
  })

  it('状态弹窗不显示截图入口', async () => {
    nativePlatform = true
    runtimeEnabled = true
    sessionAttachments = true
    surfaceApi.surface = 'status-popup'
    renderInput()
    await act(async () => {})
    expect(screen.queryByText('Take screenshot')).not.toBeInTheDocument()
    surfaceApi.surface = 'main'
  })

  it('keeps text typed while a screenshot is uploading and sends the submitted draft', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    let finishUpload!: (value: { filePath: string; fileName: string; fileType: string }) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return new Promise(resolve => { finishUpload = resolve })
    })
    const onSubmit = vi.fn().mockResolvedValue({})
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finishUpload).toBeDefined())
    promptState = '上传期间的新草稿'
    promptToken = 'prompt-typed-during-upload'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    await act(async () => finishUpload({ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('看图', [expect.objectContaining({ filePath: 'attachments/shot.png' })], undefined))
    expect(promptState).toBe('上传期间的新草稿')
  })

  it('keeps screenshot drafts after upload failure and does not send a message', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') throw new Error('upload interrupted')
      return undefined
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await act(async () => {})
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList).toContainEqual(expect.objectContaining({ path: '/run/shot.png', screenshot: true }))
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_discard')).toBe(false)
  })

  it('retries a screenshot send with the submitted prompt after an unknown receipt', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    // 输入框在提交时已清空；重试必须复用原内容，否则 useSessionConversation 找不到
    // unknown 回执的旧输入，会换新 messageId 再提交一次。
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[0][0]).toBe('看这张图')
    expect(onSubmit.mock.calls[1][0]).toBe('看这张图')
  })

  it('reuses the submitted prompt when an unknown-receipt retry has edited text', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    // 回执未知时改写输入也不能换内容，否则同一条可能已被接受的截图消息会再发一次。
    promptState = '改过的文字'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0]).toBe('看这张图')
  })

  it('sends edited text after a definite screenshot send failure', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'definite', submissionDefinite: true, message: 'rejected' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    promptState = '改过的文字'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0]).toBe('改过的文字')
  })

  it('retries only the uncertain screenshot set when another draft is added', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    attachmentsList = [...attachmentsList, { id: 'shot-2', name: 'shot-2.png', type: 'image', runtime: true, path: '/run/shot-2.png', screenshot: true }]
    promptState = '改过的文字'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0]).toBe('看这张图')
    expect(onSubmit.mock.calls[1][1]).toEqual([expect.objectContaining({ fileName: 'shot.png', filePath: 'attachments/shot.png' })])
    // 旧批次只是被重试，正文“改过的文字”还没发送，不能被这次重试清空。
    expect(promptState).toBe('改过的文字')
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    expect(attachmentsList[0]).toEqual(expect.objectContaining({ id: 'shot-2', screenshot: true }))
    expect(attachmentsList[0].submitted).toBeUndefined()
  })

  it('keeps an ordinary attachment added after an unknown receipt out of the retry batch', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    // 回执未知后才追加的普通附件不属于原批次，重试不能把它算进提交再当成已发送清掉。
    attachmentsList = [...attachmentsList, { id: 'doc-1', name: 'brief.txt', type: 'document', runtime: true, filePath: 'attachments/brief.txt' }]
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][1]).toEqual([expect.objectContaining({ fileName: 'shot.png', filePath: 'attachments/shot.png' })])
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    expect(attachmentsList[0]).toEqual(expect.objectContaining({ id: 'doc-1', filePath: 'attachments/brief.txt' }))
  })

  it('keeps unknown-receipt retry content after navigating away and back', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看这张图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    promptState = '改过的文字'
    view.unmount()
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0]).toBe('看这张图')
  })

  it('does not upload screenshots while a legacy runtime is streaming', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    sessionEvents = false
    promptState = '看图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const onSubmit = vi.fn().mockResolvedValue({})
    renderInput({ onSubmit, chatStatus: 'streaming' })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await act(async () => {})
    expect(onSubmit).not.toHaveBeenCalled()
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_grant_screenshot')).toBe(false)
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(attachmentsList).toEqual([expect.objectContaining({ id: 'shot-1', screenshot: true })])
  })

  it('retries ordinary attachments together with an unknown-receipt screenshot batch', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    promptState = '看图和文档'
    const screenshot = { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }
    const document = { id: 'doc-1', name: 'brief.txt', type: 'document', runtime: true,
      filePath: 'attachments/brief.txt' }
    attachmentsList = [screenshot, document]
    const onSubmit = vi.fn()
      .mockRejectedValueOnce({ kind: 'unknown', message: 'receipt unknown' })
      .mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][1]).toEqual([
      expect.objectContaining({ filePath: 'attachments/shot.png', fileName: 'shot.png' }),
      expect.objectContaining({ filePath: 'attachments/brief.txt', fileName: 'brief.txt' }),
    ])
    // 普通附件随本次提交一起清理，不能留在草稿里再次拼进下一条消息。
    await waitFor(() => expect(attachmentsList.some(item => item.id === 'doc-1')).toBe(false))
    expect(screen.queryByTestId('screenshot-send')).not.toBeInTheDocument()
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('stops before upload when legacy streaming starts during the screenshot grant', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    sessionEvents = false
    promptState = '看图'
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }]
    let finishGrant!: (value: unknown) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return new Promise(resolve => { finishGrant = resolve })
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const onSubmit = vi.fn().mockResolvedValue({})
    const view = renderInput({ onSubmit, chatStatus: 'ready' })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finishGrant).toBeDefined())
    view.rerender(<ChatInput onSubmit={onSubmit} chatStatus="streaming" />)
    await act(async () => finishGrant({ grantId: 'shot-grant', displayName: 'shot.png', byteLength: 10 }))
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList).toEqual([expect.objectContaining({ id: 'shot-1', screenshot: true })])
  })

  it('retains accepted screenshot cleanup failures without restoring ordinary attachments', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    const screenshot = { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', filePath: 'attachments/shot.png', screenshot: true }
    attachmentsList = [screenshot, { id: 'doc-1', name: 'brief.txt', type: 'document',
      runtime: true, filePath: 'attachments/brief.txt' }]
    const onSubmit = vi.fn().mockResolvedValue({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'screenshot_discard') throw new Error('local cleanup failed')
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText("Couldn't remove the screenshot")
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(attachmentsList).toEqual([expect.objectContaining({ ...screenshot, submitted: true })])
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    expect(screen.getByTestId('screenshot-drafts')).toBeInTheDocument()
    expect(screen.getByTestId('screenshot-send')).toBeDisabled()
    fireEvent.click(screen.getByTestId('screenshot-send'))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_delete')).toBe(false)
  })

  it('reuses the screenshot session after a failed new-session upload and component remount', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    serviceApi.createThread.mockImplementation(async thread => ({ ...thread, id: 'screenshot-session' }))
    let uploads = 0
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [{ id: 'real-agent', name: '助手', available: true }]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') {
        if (++uploads === 1) throw new Error('upload interrupted')
        return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
      }
    })
    let view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText(i18n.t('common:attachmentErrors.uploadFailed'))
    expect(screen.queryByText('upload interrupted')).not.toBeInTheDocument()
    expect(threadsState['screenshot-session']).toMatchObject({
      model: { id: 'real-agent', provider: 'runtime' }, metadata: { agentId: 'real-agent', targetId: 'target-a' },
    })
    expect(attachmentsList[0].screenshotSessionId).toBe('screenshot-session')
    view.unmount()
    view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: 'screenshot-session' } }))
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(JSON.parse(sessionStorage.getItem('initial-message-screenshot-session')!)).toMatchObject({
      targetId: 'target-a', sessionId: 'screenshot-session', files: [{ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }],
    })
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'runtime_session_attachment_grant_screenshot')
      .map(([, args]) => args.sessionId)).toEqual(['screenshot-session', 'screenshot-session'])
  })

  it.each(['replace', 'remove'])('protects the original empty-text unknown screenshot from %s and retries it without consuming new drafts', async action => {
    runtimeEnabled = true
    sessionEvents = true
    attachmentsList = [{ id: 'original', name: 'original.png', type: 'image', runtime: true,
      path: '/run/original.png', screenshot: true }]
    const onSubmit = vi.fn().mockRejectedValueOnce({ message: 'receipt unknown' }).mockResolvedValueOnce({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'original-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/original.png', fileName: 'original.png', fileType: 'image' }
      if (name === 'screenshot_capture_region') return { id: 'replacement', path: '/run/replacement.png', targetId: 'target-a', sessionId: 'thread-1' }
    })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(attachmentsList[0].unknownRetryContent).toBe(i18n.t('chat:runtimeCommands.attachmentPrompt')))
    const original = { ...attachmentsList[0] }
    attachmentsList = [...attachmentsList, { id: 'new', name: 'new.png', type: 'image', runtime: true,
      path: '/run/new.png', screenshot: true }]
    fireEvent.change(getTextarea(), { target: { value: '下一批新正文' } })
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    const button = within(screen.getByAltText('original.png').closest('.relative')!.parentElement!)
      .getByLabelText(i18n.t(`chat:screenshot${action === 'replace' ? 'Replace' : 'Remove'}`))
    expect(button).toBeDisabled()
    expect(screen.getByText(i18n.t('chat:screenshotUnknownLocked'))).toBeVisible()
    expect(screen.getAllByLabelText(i18n.t('chat:screenshotReplace'))[1]).not.toBeDisabled()
    expect(screen.getAllByLabelText(i18n.t('chat:screenshotRemove'))[1]).not.toBeDisabled()
    fireEvent.click(button)
    await act(async () => {})
    expect(attachmentsList[0]).toEqual(original)
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_capture_region' || name === 'screenshot_discard')).toBe(false)
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1]).toEqual(onSubmit.mock.calls[0])
    await waitFor(() => expect(attachmentsList.map(item => item.id)).toEqual(['new']))
    expect(promptState).toBe('下一批新正文')
    expect(attachmentsList[0]).not.toHaveProperty('unknownRetryContent')
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'runtime_session_attachment_upload')).toHaveLength(1)
  })

  it.each(['replace', 'remove'])('rejects a stale enabled %s handler after the screenshot becomes unknown', async action => {
    runtimeEnabled = true
    const original = { id: 'original', name: 'original.png', type: 'image', runtime: true,
      path: '/run/original.png', filePath: 'attachments/original.png', screenshot: true }
    attachmentsList = [original]
    agentApi.invoke.mockImplementation(async name => {
      if (name === 'screenshot_capture_region') return { id: 'replacement', path: '/run/replacement.png', targetId: 'target-a', sessionId: 'thread-1' }
    })
    renderInput({ onSubmit: vi.fn() })
    const button = screen.getByLabelText(i18n.t(`chat:screenshot${action === 'replace' ? 'Replace' : 'Remove'}`))
    expect(button).not.toBeDisabled()
    // store 已写入 unknown，但这一帧 UI 尚未刷新；旧 handler 必须读取最新批次标记。
    const unknown = { ...original, unknownRetryContent: i18n.t('chat:runtimeCommands.attachmentPrompt') }
    attachmentsList = [unknown]
    fireEvent.click(button)
    await screen.findAllByText(i18n.t('chat:screenshotUnknownLocked'))
    expect(attachmentsList).toEqual([unknown])
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_capture_region' || name === 'screenshot_discard')).toBe(false)
  })

  it.each(['replace', 'remove'])('unlocks an unknown screenshot for %s after a definite rejection', async action => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'original', name: 'original.png', type: 'image', runtime: true,
      path: '/run/original.png', filePath: 'attachments/original.png', screenshotSessionId: 'thread-1',
      screenshot: true, unknownRetryContent: '原正文' }]
    const onSubmit = vi.fn().mockRejectedValue({ submissionDefinite: true, message: 'definitely rejected' })
    agentApi.invoke.mockImplementation(async name => {
      if (name === 'screenshot_capture_region') return { id: 'replacement', path: '/run/replacement.png', targetId: 'target-a', sessionId: 'thread-1' }
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(screen.getByTestId('screenshot-send')).not.toBeDisabled())
    expect(attachmentsList[0].unknownRetryContent).toBeUndefined()
    const button = screen.getByLabelText(i18n.t(`chat:screenshot${action === 'replace' ? 'Replace' : 'Remove'}`))
    expect(button).not.toBeDisabled()
    fireEvent.click(button)
    await waitFor(() => expect(attachmentsList.map(item => item.id)).toEqual(action === 'replace' ? ['replacement'] : []))
    expect(attachmentsList[0]?.unknownRetryContent).toBeUndefined()
  })

  it('creates B and reuploads the whole unsent screenshot batch after A upload fails', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    attachmentsList = ['one', 'two'].map(id => ({ id, name: `${id}.png`, type: 'image', runtime: true,
      path: `/run/${id}.png`, screenshot: true }))
    const unrelatedKey = JSON.stringify(['target-b', 'other-session'])
    attachmentPartitions[unrelatedKey] = [{ id: 'unrelated', name: 'other.png', type: 'image', screenshot: true, path: '/run/other.png' }]
    const bGrantDrafts: Attachment[][] = []
    serviceApi.createThread.mockImplementation(async thread => ({ ...thread, id: `session-${thread.model.id}` }))
    agentApi.invoke.mockImplementation(async (name: string, args?: any) => {
      if (name === 'runtime_agents_list') return [
        { id: 'A', name: '专家A', origin: 'system', available: true }, { id: 'B', name: '专家B', available: true },
      ]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_grant_screenshot') {
        if (args.sessionId === 'session-B') bGrantDrafts.push(attachmentsList.map(item => ({ ...item })))
        return { grantId: args.path }
      }
      if (name === 'runtime_session_attachment_upload') {
        if (args.sessionId === 'session-A' && args.grantId === '/run/two.png') throw new Error('A upload failed')
        return { filePath: `${args.sessionId}/${args.grantId.split('/').pop()}`, fileName: args.grantId.split('/').pop(), fileType: 'image', previewUrl: `${args.sessionId}/preview` }
      }
    })
    renderInput()
    fireEvent.click(await screen.findByRole('button', { name: '专家A' }))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveTextContent('专家A'))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText(i18n.t('common:attachmentErrors.uploadFailed'))
    expect(screen.queryByText('A upload failed')).not.toBeInTheDocument()
    const originalA = threadsState['session-A']
    expect(attachmentsList[0].filePath).toBe('session-A/one.png')
    expect(attachmentsList.every(item => item.screenshotSessionId === 'session-A')).toBe(true)
    expect(attachmentSourceKey).toBe(JSON.stringify(['target-a', '__new-thread__']))
    expect(getAttachmentsMock(JSON.stringify(['target-a', 'session-A']))).toEqual([])
    expect(getAttachmentsMock(JSON.stringify(['target-a', 'session-B']))).toEqual([])
    expect(sessionStorage.getItem('initial-message-session-A')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '专家B' }))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: 'session-B' } }))
    expect(serviceApi.createThread.mock.calls.map(([thread]) => thread.metadata.agentId)).toEqual(['A', 'B'])
    expect(threadsState['session-A']).toBe(originalA)
    expect(JSON.parse(sessionStorage.getItem('initial-message-session-B')!)).toMatchObject({
      sessionId: 'session-B', files: [{ filePath: 'session-B/one.png' }, { filePath: 'session-B/two.png' }],
    })
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'runtime_session_attachment_upload')
      .map(([, args]) => args.sessionId)).toEqual(['session-A', 'session-A', 'session-B', 'session-B'])
    expect(bGrantDrafts[0]).toEqual(['one', 'two'].map(id => expect.objectContaining({
      id, screenshotSessionId: 'session-B', filePath: undefined, previewUrl: undefined,
    })))
    expect(attachmentsList).toEqual([])
    expect(getAttachmentsMock(JSON.stringify(['target-a', 'session-A']))).toEqual([])
    expect(getAttachmentsMock(JSON.stringify(['target-a', 'session-B']))).toEqual(['one', 'two'].map(id => expect.objectContaining({
      id, filePath: `session-B/${id}.png`, submitted: true,
      screenshotPendingMessageId: JSON.parse(sessionStorage.getItem('initial-message-session-B')!).messageId,
    })))
    expect(getAttachmentsMock(unrelatedKey).map(item => item.id)).toEqual(['unrelated'])
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_delete' || name === 'screenshot_discard')).toBe(false)
  })

  it.each(['missing binding', 'unknown batch'])('retains screenshots and reports %s instead of silently sending them to A', async kind => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    attachmentsList = [{ id: 'one', name: 'one.png', type: 'image', runtime: true, path: '/run/one.png',
      screenshot: true, screenshotSessionId: 'session-A', filePath: 'session-A/one.png',
      ...(kind === 'unknown batch' ? { unknownRetryContent: '原正文' } : {}) }]
    if (kind === 'unknown batch') threadsState['session-A'] = { id: 'session-A', model: { provider: 'runtime', id: 'A' }, metadata: { targetId: 'target-a', agentId: 'A' } } as Thread
    const original = [...attachmentsList]
    agentApi.invoke.mockImplementation(async name => {
      if (name === 'runtime_agents_list') return [{ id: 'B', name: '专家B', available: true }]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    renderInput()
    // 没有端侧助手时唯一专家自动选中，带名显示但改用中性色。
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveTextContent('专家B'))
    expect(document.querySelector('[data-slot="agent-trigger"]')?.className).toContain('bg-muted')
    expect(document.querySelector('[data-slot="agent-trigger"]')?.className).not.toContain('text-primary')
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findAllByText(i18n.t(kind === 'unknown batch' ? 'chat:screenshotUnknownLocked' : 'chat:screenshotBindingUnconfirmed'))
    expect(attachmentsList).toEqual(original)
    expect(serviceApi.createThread).not.toHaveBeenCalled()
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('initial-message-session-A')).toBeNull()
  })

  it.each(['create', 'grant', 'upload'])('blocks late screenshot sending when the expert changes during %s', async stage => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '原正文'
    attachmentsList = [{ id: 'one', name: 'one.png', type: 'image', runtime: true, path: '/run/one.png', screenshot: true }]
    let finish!: (value: any) => void
    serviceApi.createThread.mockImplementation(async thread => {
      const created = { ...thread, id: 'session-A' }
      return stage === 'create' ? new Promise(resolve => { finish = () => resolve(created) }) : created
    })
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [{ id: 'A', name: '专家A', origin: 'system', available: true }, { id: 'B', name: '专家B', available: true }]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_grant_screenshot') return stage === 'grant'
        ? new Promise(resolve => { finish = resolve }) : { grantId: 'one' }
      if (name === 'runtime_session_attachment_upload') return new Promise(resolve => { finish = resolve })
    })
    renderInput()
    fireEvent.click(await screen.findByRole('button', { name: '专家A' }))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveTextContent('专家A'))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '专家B' }))
    await act(async () => finish(stage === 'grant' ? { grantId: 'one' } : { filePath: 'session-A/one.png', fileName: 'one.png', fileType: 'image' }))
    await screen.findByText(i18n.t('chat:agentTargetSwitched'))
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('initial-message-session-A')).toBeNull()
    expect(promptState).toBe('原正文')
    expect(attachmentsList).toEqual([expect.objectContaining({ id: 'one', path: '/run/one.png' })])
    expect(attachmentsList[0].submitted).toBeUndefined()
    expect(attachmentsList[0].filePath).toBeUndefined()
    if (stage !== 'upload') expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
  })

  it('does not hand off ordinary first-message text after changing the expert during creation', async () => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    promptState = '原正文'
    let finish!: (value: any) => void
    createThreadMock.mockReset().mockImplementation(() => new Promise(resolve => { finish = resolve }))
    agentApi.invoke.mockImplementation(async name => name === 'runtime_agents_list'
      ? [{ id: 'A', name: '专家A', origin: 'system', available: true }, { id: 'B', name: '专家B', available: true }]
      : { targetId: 'target-a', runtimeEpoch: 'e1' })
    renderInput()
    fireEvent.click(await screen.findByRole('button', { name: '专家A' }))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveTextContent('专家A'))
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '专家B' }))
    await act(async () => finish({ id: 'session-A', model: { id: 'A', provider: 'runtime' }, metadata: { agentId: 'A', targetId: 'target-a' } }))
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('initial-message-session-A')).toBeNull()
    expect(promptState).toBe('原正文')
  })

  it.each([false, true])('marks first screenshots as submitted and preserves independently partitioned drafts (in-flight new draft: %s)', async addDuringUpload => {
    runtimeEnabled = true
    sessionEvents = true
    currentThreadId = undefined
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    serviceApi.createThread.mockImplementation(async thread => ({ ...thread, id: 'screenshot-session' }))
    const destinationKey = JSON.stringify(['target-a', 'screenshot-session'])
    attachmentPartitions[JSON.stringify(['target-b', 'other-session'])] = [
      { id: 'unrelated', name: 'other.png', type: 'image', screenshot: true, path: '/run/other.png' },
    ]
    let finishUpload!: (value: unknown) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [{ id: 'real-agent', name: '助手', available: true }]
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'e1' }
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return new Promise(resolve => { finishUpload = resolve })
    })
    renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finishUpload).toBeDefined())
    if (addDuringUpload) attachmentsList = [...attachmentsList,
      { id: 'fresh', name: 'fresh.png', type: 'image', screenshot: true, path: '/run/fresh.png' }]
    await act(async () => finishUpload({ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: 'screenshot-session' } }))
    expect(getAttachmentsMock(destinationKey)).toEqual([expect.objectContaining({
      id: 'shot-1', screenshot: true, submitted: true, filePath: 'attachments/shot.png',
      screenshotPendingMessageId: JSON.parse(sessionStorage.getItem('initial-message-screenshot-session')!).messageId,
    })])
    expect(attachmentSourceKey).toBe(JSON.stringify(['target-a', '__new-thread__']))
    expect(attachmentsList.map(item => item.id)).toEqual(addDuringUpload ? ['fresh'] : [])
    expect(attachmentsList[0]?.submitted).toBeUndefined()
    expect(attachmentSourceKey).toBe(JSON.stringify(['target-a', '__new-thread__']))
    expect(attachmentPartitions[JSON.stringify(['target-b', 'other-session'])][0].id).toBe('unrelated')
  })

  it.each(['replace', 'remove'])('locks a handed-off first screenshot against %s while its input is still pending', async action => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'first', name: 'first.png', type: 'image', runtime: true, screenshot: true,
      path: '/run/first.png', filePath: 'attachments/first.png', submitted: true, screenshotPendingMessageId: 'first-message' }]
    renderInput({ onSubmit: vi.fn() })
    const button = screen.getByLabelText(i18n.t(`chat:screenshot${action === 'replace' ? 'Replace' : 'Remove'}`))
    expect(button).toBeDisabled()
    fireEvent.click(button)
    await act(async () => {})
    expect(attachmentsList[0].id).toBe('first')
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_capture_region' || name === 'screenshot_discard')).toBe(false)
  })

  it.each([{ paths: ['attachments/old.png'] }, { paths: [] }])('keeps new screenshots and ordinary attachments outside the accepted batch %j', async ({ paths: acceptedPaths }) => {
    runtimeEnabled = true
    sessionEvents = true
    attachmentsList = [{ id: 'fresh', name: 'fresh.png', type: 'image', runtime: true, screenshot: true,
      path: '/run/fresh.png', filePath: 'attachments/fresh.png' },
      { id: 'fresh-document', name: 'fresh.pdf', type: 'document', runtime: true, filePath: 'attachments/fresh.pdf' }]
    const onSubmit = vi.fn().mockResolvedValue({ skillIds: [], attachmentFilePaths: acceptedPaths })
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(attachmentsList.map(item => item.id)).toEqual(['fresh', 'fresh-document'])
    expect(attachmentsList[0].submitted).toBeUndefined()
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'screenshot_discard')).toBe(false)
    view.unmount()
  })

  it('does not upload screenshots when an ordinary attachment is still processing', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [
      { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true },
      { id: 'doc-1', name: 'brief.pdf', type: 'document', runtime: true, path: '/tmp/brief.pdf' },
    ]
    const onSubmit = vi.fn().mockResolvedValue({})
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'desktop_integration_status') return { screenshot: { noticeSeen: true, enabled: true } }
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText('Please retry or remove attachments that failed to upload')
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList).toHaveLength(2)
  })

  it.each([
    ['target', () => { currentThreadTargetId = 'target-b' }],
    ['runtime epoch', () => { runtimeEpoch = 'epoch-2' }],
    ['runtime', () => { runtimeId = 'hermes' }],
    ['session', () => { currentThreadId = 'thread-2' }],
  ])('does not upload or send when the %s changes while screenshot authorization is pending', async (_label, change) => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    let authorize!: (value: { grantId: string }) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return new Promise(resolve => { authorize = resolve })
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }
    })
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(authorize).toBeDefined())
    change()
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    await act(async () => authorize({ grantId: 'shot-grant' }))
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList[0]).not.toHaveProperty('filePath')
  })

  it.each([
    ['target', () => { currentThreadTargetId = 'target-b' }],
    ['runtime epoch', () => { runtimeEpoch = 'epoch-2' }],
    ['runtime', () => { runtimeId = 'hermes' }],
    ['session', () => { currentThreadId = 'thread-2' }],
  ])('does not send when the %s changes while screenshot upload is pending', async (_label, change) => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    let upload!: (value: { filePath: string; fileName: string; fileType: string }) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return new Promise(resolve => { upload = resolve })
    })
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(upload).toBeDefined())
    change()
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    await act(async () => upload({ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(attachmentsList[0]).not.toHaveProperty('submitted')
  })

  it('replaces a partially uploaded screenshot locally without deleting the ordinary Runtime attachment', async () => {
    runtimeEnabled = true
    const old = { id: 'old-shot', name: 'old.png', type: 'image', runtime: true, path: '/run/old.png',
      screenshot: true, filePath: 'attachments/old.png', screenshotSessionId: 'thread-1' }
    attachmentsList = [old]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'screenshot_capture_region') return { id: 'new-shot', path: '/run/new.png', provider: 'grim-slurp', targetId: 'target-a', sessionId: 'thread-1' }
    })
    renderInput({ onSubmit: vi.fn() })
    fireEvent.click(screen.getByLabelText(i18n.t('chat:screenshotReplace')))
    await waitFor(() => expect(attachmentsList[0]?.id).toBe('new-shot'))
    expect(attachmentsList[0]).not.toHaveProperty('filePath')
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_delete')).toBe(false)
    expect(agentApi.invoke).toHaveBeenCalledWith('screenshot_discard', { paths: [old.path] })
  })

  it('keeps the new screenshot when replacing an old draft that cannot be deleted', async () => {
    runtimeEnabled = true
    const old = { id: 'old-shot', name: 'old.png', type: 'image', runtime: true, path: '/run/old.png', screenshot: true }
    attachmentsList = [old]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'screenshot_capture_region') return { id: 'new-shot', path: '/run/new.png', provider: 'grim-slurp', targetId: 'target-a', sessionId: 'thread-1' }
      if (name === 'screenshot_discard') throw new Error('old cleanup failed')
    })
    renderInput({ onSubmit: vi.fn() })
    fireEvent.click(screen.getByLabelText(i18n.t('chat:screenshotReplace')))
    await screen.findByText("Couldn't remove the screenshot")
    expect(attachmentsList.map(item => item.id)).toEqual(['old-shot', 'new-shot'])
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'screenshot_discard')).toEqual([
      ['screenshot_discard', { paths: ['/run/old.png'] }],
    ])
  })

  it.each([
    ['target', () => { currentThreadTargetId = 'target-b' }],
    ['session', () => { currentThreadId = 'thread-2' }],
  ])('discards the new capture and old key draft when the %s changes during replacement', async (_kind, switchTarget) => {
    runtimeEnabled = true
    const old = { id: 'old-shot', name: 'old.png', type: 'image', runtime: true, path: '/run/old.png', screenshot: true }
    attachmentsList = [old]
    let finishDiscard!: () => void
    const discards: string[][] = []
    agentApi.invoke.mockImplementation(async (name: string, args?: { paths?: string[] }) => {
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'screenshot_capture_region') return { id: 'new-shot', path: '/run/new.png', provider: 'grim-slurp', targetId: 'target-a', sessionId: 'thread-1' }
      if (name === 'screenshot_discard') {
        discards.push(args!.paths!)
        if (args?.paths?.[0] === '/run/old.png') return new Promise<void>(resolve => { finishDiscard = resolve })
      }
    })
    const view = renderInput({ onSubmit: vi.fn() })
    fireEvent.click(screen.getByLabelText(i18n.t('chat:screenshotReplace')))
    await waitFor(() => expect(discards).toContainEqual(['/run/old.png']))
    switchTarget()
    view.rerender(<ChatInput onSubmit={vi.fn()} />)
    await act(async () => finishDiscard())
    await waitFor(() => expect(discards).toContainEqual(['/run/new.png']))
    // 旧文件已经删掉，必须从捕获时的草稿 key 移除；否则切回来会剩下无效缩略图。
    expect(setAttachmentsMock).toHaveBeenCalledWith(
      JSON.stringify(['target-a', 'thread-1']),
      expect.any(Function),
    )
    expect(attachmentsList).toEqual([])
  })

  it('keeps a screenshot draft when the user cannot delete its local file', async () => {
    runtimeEnabled = true
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true,
      path: '/run/shot.png', screenshot: true }]
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'screenshot_discard') throw new Error('manual cleanup failed')
    })
    renderInput({ onSubmit: vi.fn() })
    fireEvent.click(screen.getByLabelText(i18n.t('chat:screenshotRemove')))
    await screen.findByText("Couldn't remove the screenshot")
    expect(attachmentsList).toHaveLength(1)
  })

  it('caps screenshot drafts at five and disables another capture', async () => {
    runtimeEnabled = true
    attachmentsList = Array.from({ length: 5 }, (_, index) => ({
      id: `shot-${index + 1}`, name: `shot-${index + 1}.png`, type: 'image', runtime: true,
      path: `/run/shot-${index + 1}.png`, screenshot: true,
    }))
    renderInput({ onSubmit: vi.fn() })
    const capped = screen.getByRole('button', { name: i18n.t('chat:screenshotRetake') })
    expect(capped).toBeDisabled()
    expect(screen.getByText(i18n.t('chat:screenshotLimit'))).toBeInTheDocument()
    fireEvent.click(capped)
    await act(async () => {})
    expect(attachmentsList).toHaveLength(5)
    expect(agentApi.invoke).not.toHaveBeenCalledWith('screenshot_capture_region', expect.anything())
  })

  it('cleans successful screenshots and keeps a failed one without resending it', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [
      { id: 'shot-1', name: 'shot-1.png', type: 'image', runtime: true, path: '/run/shot-1.png', screenshot: true },
      { id: 'shot-2', name: 'shot-2.png', type: 'image', runtime: true, path: '/run/shot-2.png', screenshot: true },
    ]
    let uploads = 0
    agentApi.invoke.mockImplementation(async (name: string, args?: { paths?: string[] }) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: `grant-${++uploads}` }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return { filePath: `/attachments/shot-${uploads}.png`, fileName: 'shot.png', fileType: 'image' }
      if (name === 'screenshot_discard' && args?.paths?.[0] === '/run/shot-2.png') throw new Error('cleanup failed')
    })
    const onSubmit = vi.fn().mockResolvedValue({})
    const view = renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await screen.findByText("Couldn't remove the screenshot")
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(attachmentsList).toEqual([expect.objectContaining({ id: 'shot-2', submitted: true })])
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    expect(screen.getByTestId('screenshot-send')).toBeDisabled()
    fireEvent.click(screen.getByTestId('screenshot-send'))
    await act(async () => {})
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(agentApi.invoke.mock.calls.filter(([name]) => name === 'runtime_session_attachment_upload')).toHaveLength(2)
  })

  it('excludes an ordinary attachment removed while screenshot upload is pending', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsList = [
      { id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true },
      { id: 'doc-1', name: 'brief.txt', type: 'document', runtime: true, filePath: 'attachments/brief.txt' },
    ]
    let finishUpload!: (value: { filePath: string; fileName: string; fileType: string }) => void
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_grant_screenshot') return { grantId: 'shot-grant' }
      if (name === 'runtime_controller_acquire') return { accepted: true }
      if (name === 'runtime_session_attachment_upload') return new Promise(resolve => { finishUpload = resolve })
    })
    const onSubmit = vi.fn().mockResolvedValue({})
    renderInput({ onSubmit })
    fireEvent.click(screen.getByTestId('screenshot-send'))
    fireEvent.click(screen.getByText('Upload anyway'))
    await waitFor(() => expect(finishUpload).toBeDefined())
    attachmentsList = attachmentsList.filter(item => item.id !== 'doc-1')
    await act(async () => finishUpload({ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][1]).toEqual([
      expect.objectContaining({ filePath: 'attachments/shot.png' }),
    ])
  })

  const setupNewAttachmentSession = () => {
    sessionStorage.removeItem('initial-message-attachment-first')
    runtimeEnabled = true
    sessionAttachments = true
    sessionEvents = true
    currentThreadId = undefined
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [{ id: 'real-agent', name: '助手', available: true }]
      if (name === 'runtime_session_attachment_select') return { grantId: 'file-grant', displayName: 'brief.txt', byteLength: 20 }
      if (name === 'runtime_session_attachment_upload') return { filePath: 'attachments/brief.txt', fileName: 'brief.txt', fileType: 'file' }
      if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    serviceApi.createThread.mockResolvedValue({ id: 'attachment-first', model: { id: 'real-agent', provider: 'runtime' }, metadata: { targetId: 'target-a', agentId: 'real-agent' } })
  }

  it('新会话选择附件只保留草稿，首发才创建会话并上传', async () => {
    setupNewAttachmentSession()
    promptState = '请阅读附件'
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    expect(screen.getByRole('button', { name: i18n.t('chat:addAttachment') })).toBeEnabled()
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_select', { sessionId: '__new-thread__', expectedTargetId: 'target-a' })
    expect(serviceApi.createThread).not.toHaveBeenCalled()
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: 'attachment-first' } }))
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_upload', { sessionId: 'attachment-first', grantId: 'file-grant', expectedTargetId: 'target-a' })
    expect(JSON.parse(sessionStorage.getItem('initial-message-attachment-first')!)).toMatchObject({
      text: '请阅读附件', sessionId: 'attachment-first', targetId: 'target-a',
      files: [{ filePath: 'attachments/brief.txt', fileName: 'brief.txt', fileType: 'file' }],
    })
    expect(attachmentsList).toEqual([])
    expect(promptState).toBe('')
  })

  it('新会话仅附件也可首发，创建失败保留草稿', async () => {
    setupNewAttachmentSession()
    serviceApi.createThread.mockRejectedValueOnce(new Error('会话创建失败'))
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    view.rerender(<ChatInput />)
    const button = document.querySelector('[data-test-id="send-message-button"]')!
    expect(button).toBeEnabled()
    fireEvent.click(button)
    await screen.findByText("Couldn't create the conversation")
    expect(screen.queryByText('会话创建失败')).not.toBeInTheDocument()
    expect(attachmentsList).toContainEqual(expect.objectContaining({ runtimeFileGrantId: 'file-grant' }))
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
    fireEvent.click(button)
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalled())
    expect(JSON.parse(sessionStorage.getItem('initial-message-attachment-first')!)).toMatchObject({ text: i18n.t('chat:runtimeCommands.attachmentPrompt'), files: [expect.objectContaining({ filePath: 'attachments/brief.txt' })] })
  })

  it('新会话取消文件选择或移除草稿不会创建会话或上传', async () => {
    setupNewAttachmentSession()
    promptState = '保留正文'
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => name === 'runtime_session_attachment_select' ? null : previous(name, ...args))
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByText('Add documents or files'))
    await act(async () => {})
    expect(attachmentsList).toEqual([])
    agentApi.invoke.mockImplementation(previous)
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    view.rerender(<ChatInput />)
    fireEvent.click(document.querySelector('.absolute.-top-1')!)
    await waitFor(() => expect(attachmentsList).toEqual([]))
    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_discard', { sessionId: '__new-thread__', grantId: 'file-grant', expectedTargetId: 'target-a' })
    expect(promptState).toBe('保留正文')
    expect(serviceApi.createThread).not.toHaveBeenCalled()
    expect(agentApi.invoke.mock.calls.some(([name]) => name === 'runtime_session_attachment_upload')).toBe(false)
  })

  it('过期授权仍能删除本地草稿，拒绝授权错误保留草稿', async () => {
    setupNewAttachmentSession()
    attachmentsList = [{ id: 'expired', runtime: true, runtimeFileGrantId: 'expired', name: 'expired.txt', type: 'document' }]
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => {
      if (name === 'runtime_session_attachment_discard') throw { code: 'security_denied', message: '不匹配' }
      return previous(name, ...args)
    })
    const view = renderInput()
    fireEvent.click(document.querySelector('.absolute.-top-1')!)
    await waitFor(() => expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_discard', expect.anything()))
    expect(attachmentsList).toHaveLength(1)
    agentApi.invoke.mockImplementation(async (name, ...args) => {
      if (name === 'runtime_session_attachment_discard') throw { code: 'session_conflict', message: '附件授权已失效' }
      return previous(name, ...args)
    })
    view.rerender(<ChatInput />)
    fireEvent.click(document.querySelector('.absolute.-top-1')!)
    await waitFor(() => expect(attachmentsList).toEqual([]))
  })

  it('并发删除草稿的回包乱序不会删错附件', async () => {
    setupNewAttachmentSession()
    attachmentsList = ['a', 'b', 'c'].map(id => ({ id, runtime: true, runtimeFileGrantId: id, name: `${id}.txt`, type: 'document' }))
    const finishes: Record<string, () => void> = {}
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, args) => {
      if (name === 'runtime_session_attachment_discard') return new Promise<void>(resolve => { finishes[(args as { grantId: string }).grantId] = resolve })
      return previous(name, args)
    })
    renderInput()
    const buttons = document.querySelectorAll('.absolute.-top-1')
    fireEvent.click(buttons[0])
    fireEvent.click(buttons[1])
    await act(async () => finishes.a())
    await act(async () => finishes.b())
    expect(attachmentsList.map(item => item.id)).toEqual(['c'])
  })

  it('首发上传期间删掉最后一个附件也不能绕过发送锁', async () => {
    setupNewAttachmentSession()
    promptState = '本次正文'
    attachmentsList = [{ id: 'a', runtime: true, runtimeFileGrantId: 'a', name: 'a.txt', type: 'document' }]
    let finishUpload!: (reply: unknown) => void
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => name === 'runtime_session_attachment_upload'
      ? new Promise(resolve => { finishUpload = resolve }) : previous(name, ...args))
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(finishUpload).toBeDefined())
    attachmentsList = []
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    await act(async () => finishUpload({ filePath: 'attachments/a.txt', fileName: 'a.txt', fileType: 'file' }))
  })

  it('新会话部分上传失败后重选附件并复用原会话与已上传文件', async () => {
    setupNewAttachmentSession()
    promptState = '一起阅读'
    let selections = 0
    let uploads = 0
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => {
      if (name === 'runtime_session_attachment_select') return { grantId: `grant-${++selections}`, displayName: selections === 1 ? 'first.txt' : 'second.txt', byteLength: 20 }
      if (name === 'runtime_session_attachment_upload') {
        uploads++
        if (uploads === 2) throw new Error('连接中断')
        return { filePath: `attachments/${uploads === 1 ? 'first' : 'second'}.txt`, fileName: uploads === 1 ? 'first.txt' : 'second.txt', fileType: 'file' }
      }
      return previous(name, ...args)
    })
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(2))
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await screen.findByText(i18n.t('common:attachmentErrors.uploadFailed'))
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(serviceApi.navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('initial-message-attachment-first')).toBeNull()
    expect(attachmentsList).toEqual([
      expect.objectContaining({ filePath: 'attachments/first.txt', screenshotSessionId: 'attachment-first' }),
      expect.objectContaining({ error: i18n.t('common:attachmentErrors.uploadFailed'), screenshotSessionId: 'attachment-first', runtimeFileGrantId: undefined }),
    ])
    expect(promptState).toBe('一起阅读')
    // 原始错误串不进界面：持久错误只展示本地化回退（描述符在 operation-failure 中单测）。
    expect(screen.queryByText('连接中断')).not.toBeInTheDocument()
    view.rerender(<ChatInput />)
    fireEvent.click(screen.getByText('Upload failed, click to retry'))
    await waitFor(() => expect(selections).toBe(3))
    await waitFor(() => expect(attachmentsList[1].runtimeFileGrantId).toBe('grant-3'))
    expect(uploads).toBe(2)
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalled())
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(uploads).toBe(3)
    expect(JSON.parse(sessionStorage.getItem('initial-message-attachment-first')!)).toMatchObject({
      text: '一起阅读', files: [
        { filePath: 'attachments/first.txt', fileName: 'first.txt', fileType: 'file' },
        { filePath: 'attachments/second.txt', fileName: 'second.txt', fileType: 'file' },
      ],
    })
  })

  it('新会话选择文件期间切换目标不会把授权放进新目标草稿', async () => {
    setupNewAttachmentSession()
    let finishSelect!: (grant: unknown) => void
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => name === 'runtime_session_attachment_select'
      ? new Promise(resolve => { finishSelect = resolve }) : previous(name, ...args))
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(finishSelect).toBeDefined())
    currentThreadTargetId = 'target-b'
    runtimeEpoch = 'epoch-2'
    view.rerender(<ChatInput />)
    await act(async () => finishSelect({ grantId: 'old-grant', displayName: 'old.txt', byteLength: 10 }))
    expect(attachmentsList).toEqual([])
    expect(Object.values(attachmentPartitions).flat()).toEqual([])
    expect(serviceApi.createThread).not.toHaveBeenCalled()
    expect(agentApi.invoke).toHaveBeenCalledWith('runtime_session_attachment_discard', {
      sessionId: '__new-thread__', grantId: 'old-grant', expectedTargetId: 'target-a',
    })
  })

  it('新会话上传期间的新正文和新附件保留，重复发送不会重复创建', async () => {
    setupNewAttachmentSession()
    promptState = '本次正文'
    let finishUpload!: (reply: unknown) => void
    const previous = agentApi.invoke.getMockImplementation()!
    agentApi.invoke.mockImplementation(async (name, ...args) => name === 'runtime_session_attachment_upload'
      ? new Promise(resolve => { finishUpload = resolve }) : previous(name, ...args))
    const view = renderInput()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveAttribute('title', expect.stringContaining('助手')))
    fireEvent.click(screen.getByText('Add documents or files'))
    await waitFor(() => expect(attachmentsList).toHaveLength(1))
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(finishUpload).toBeDefined())
    promptState = '下一次正文'
    promptToken = 'next-prompt'
    attachmentsList.push({ id: 'next-file', runtime: true, runtimeFileGrantId: 'next-grant', name: 'next.txt', type: 'document' })
    view.rerender(<ChatInput />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await act(async () => finishUpload({ filePath: 'attachments/brief.txt', fileName: 'brief.txt', fileType: 'file' }))
    await waitFor(() => expect(serviceApi.navigate).toHaveBeenCalled())
    expect(serviceApi.createThread).toHaveBeenCalledTimes(1)
    expect(promptState).toBe('下一次正文')
    expect(JSON.parse(localStorage.getItem('bibit:session-draft:["target-a","attachment-first"]')!)).toEqual({ content: '下一次正文', draftToken: 'next-prompt' })
    expect(attachmentsList.map(item => item.id)).toEqual(['next-file'])
    expect(JSON.parse(sessionStorage.getItem('initial-message-attachment-first')!)).toMatchObject({ text: '本次正文', preserveDraft: true, files: [expect.objectContaining({ filePath: 'attachments/brief.txt' })] })
  })

  it('retains a failed Runtime upload and retries even when the legacy attachment setting is disabled', async () => {
    runtimeEnabled = true
    sessionAttachments = true
    attachmentsEnabled = false
    let attempts = 0
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_session_attachment_select') {
        return {
          grantId: `grant-${attempts + 1}`,
          displayName: 'brief.txt',
          byteLength: 20,
        }
      }
      if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
      if (name === 'runtime_session_attachment_upload') {
        attempts += 1
        if (attempts === 1) throw new Error('连接中断')
        return {
          filePath: 'attachments/aaaa.txt',
          fileName: 'brief.txt',
          fileType: 'file',
          previewUrl: '/api/v1/sessions/thread-1/attachments/aaaa.txt',
        }
      }
      return undefined
    })
    const view = renderInput({ onSubmit: vi.fn() })

    fireEvent.click(screen.getByText('Add documents or files'))
    await screen.findByText('Upload failed, click to retry')
    fireEvent.click(screen.getByText('Upload failed, click to retry'))
    await waitFor(() => expect(attempts).toBe(2))
    view.rerender(<ChatInput onSubmit={vi.fn()} />)

    expect(screen.queryByText('上传失败，点击重试')).not.toBeInTheDocument()
    expect(attachmentsList).toContainEqual(expect.objectContaining({
      filePath: 'attachments/aaaa.txt',
      runtimeFileType: 'file',
      processed: true,
      error: undefined,
    }))
    const uploads = agentApi.invoke.mock.calls.filter(([name]) => name === 'runtime_session_attachment_upload')
    expect(uploads).toHaveLength(2)
    expect(uploads[0][1]).toEqual({
      sessionId: 'thread-1',
      grantId: 'grant-1',
      expectedTargetId: 'target-a',
    })
    expect(uploads[1][1]).toEqual({
      sessionId: 'thread-1',
      grantId: 'grant-2',
      expectedTargetId: 'target-a',
    })
  })

  it('shows the queued-message chips from the message queue', () => {
    queueState['thread-1'] = [
      { id: 'q1', text: 'queued one', createdAt: 1 },
      { id: 'q2', text: 'queued two', createdAt: 2 },
    ]
    renderInput()
    const chips = screen.getAllByTestId('queued-chip')
    expect(chips).toHaveLength(2)
    expect(chips[0]).toHaveTextContent('queued one')
  })

  it('renders the inline error message with dismiss button', () => {
    selectedModelOverride = null
    promptState = 'x'
    const { container } = renderInput({ onSubmit: vi.fn() })
    act(() => {
      fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    })
    const errorNode = screen.getByText('Please select a model to start chatting.')
    expect(errorNode).toBeInTheDocument()
    // dismiss icon (svg) sits alongside
    const svg = container.querySelector('.text-destructive svg')
    expect(svg).toBeTruthy()
  })

  describe('token counter visibility', () => {
    // Regression: llama.cpp is a string provider ('llamacpp') and loads lazily,
    // so it is never present in `activeModels` during a chat turn. The counter
    // must still render off model selection + prompt/messages alone.
    it('renders for llama.cpp even when activeModels is empty', () => {
      selectedProviderOverride = { provider: 'llamacpp' }
      appStateOverrides = { activeModels: [] }
      promptState = 'hello'
      renderInput()
      expect(screen.getByTestId('stub-token-counter')).toBeInTheDocument()
    })

    it('renders for a remote provider (openai) with a selected model', () => {
      selectedProviderOverride = 'openai'
      appStateOverrides = { activeModels: [] }
      promptState = 'hello'
      renderInput()
      expect(screen.getByTestId('stub-token-counter')).toBeInTheDocument()
    })

    it('does not render when no model is selected', () => {
      selectedModelOverride = null
      promptState = 'hello'
      renderInput()
      expect(screen.queryByTestId('stub-token-counter')).not.toBeInTheDocument()
    })

    it('does not render with no messages and an empty prompt', () => {
      promptState = ''
      renderInput()
      expect(screen.queryByTestId('stub-token-counter')).not.toBeInTheDocument()
    })
  })
})

describe('ChatInput 临时技能选择', () => {
  const skills = [
    { id: 's1', name: 's1', display_name: '技能一', description: '第一个技能', enabled: true, assignable: true },
    { id: 's2', name: 's2', display_name: '技能二', description: '第二个技能', enabled: false, assignable: true },
  ]
  beforeEach(() => {
    resetAll()
    currentThreadId = 'thread-1'
    runtimeEnabled = true
    sessionEvents = true
    skillSelection = true
    agentApi.invoke.mockImplementation(async (name: string) =>
      name === 'runtime_skills_list' ? skills : undefined)
  })

  it('能力位关闭时不显示技能入口', () => {
    skillSelection = false
    renderInput()
    expect(screen.queryByTestId('skill-picker-trigger')).not.toBeInTheDocument()
  })

  it('选择技能后以 chips 展示，提交携带 skillIds 并在成功后清空', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    await user.click(screen.getByTestId('skill-picker-trigger'))
    const item = await screen.findByTestId('skill-picker-item-s1')
    // enabled:false 的技能不出现在可选列表
    expect(screen.queryByTestId('skill-picker-item-s2')).not.toBeInTheDocument()
    await user.click(item)
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    promptState = '带技能的消息'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('带技能的消息', undefined, ['s1']))
    await waitFor(() => expect(screen.queryByTestId('skill-chip-s1')).not.toBeInTheDocument())
  })

  it('移除 chip 后提交不带 skillIds', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const view = renderInput({ onSubmit })
    await user.click(screen.getByTestId('skill-picker-trigger'))
    await user.click(await screen.findByTestId('skill-picker-item-s1'))
    await user.click(screen.getByTestId('skill-chip-s1').querySelector('button')!)
    promptState = '不带技能的消息'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('不带技能的消息', undefined, undefined))
  })

  it('手打 /skills 仍然打开技能选择器并清空输入', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    promptState = '/skills'
    const view = renderInput({ onSubmit })
    expect(screen.getByTestId('slash-menu')).toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    expect(setPromptMock).toHaveBeenCalledWith('')
    expect(await screen.findByTestId('skill-picker-item-s1')).toBeInTheDocument()
    // 选中后再提交，验证命令打开的选择器与按钮入口共享同一状态
    await user.click(screen.getByTestId('skill-picker-item-s1'))
    promptState = '命令入口选技能'
    view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('命令入口选技能', undefined, ['s1']))
  })
})


describe('ChatInput 直接选择技能与草稿消费', () => {
  const skills = [
    { id: 's1', name: 'summarize', display_name: '文档总结', description: '整理文档要点', enabled: true, assignable: true },
    { id: 's2', name: 'review', display_name: '代码审查', description: '检查代码问题', enabled: true, assignable: true },
  ]
  beforeEach(() => {
    resetAll(); currentThreadId = 'thread-1'; runtimeEnabled = true; sessionEvents = true; skillSelection = true
    agentApi.invoke.mockImplementation(async name => name === 'runtime_skills_list' ? skills : undefined)
  })
  it('斜杠直接列出技能，方向键和 Tab 只添加标签不发送', async () => {
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-s1')).toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'ArrowDown' })
    fireEvent.keyDown(getTextarea(), { key: 'Tab' })
    expect(screen.getByTestId('skill-chip-s2')).toBeInTheDocument()
    expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    expect(setPromptMock).toHaveBeenLastCalledWith('')
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('在正文中搜索描述并选择技能，只移除光标所在斜杠词', async () => {
    const onSubmit = vi.fn(); promptState = '请 /要点 总结附件'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(5, 5)
    fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-s1')).toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    expect(setPromptMock).toHaveBeenLastCalledWith('请  总结附件')
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('Esc 保留正文；网址和路径不打开面板', async () => {
    const onSubmit = vi.fn(); promptState = '/'
    const view = renderInput({ onSubmit })
    await screen.findByTestId('slash-skill-s1')
    fireEvent.keyDown(getTextarea(), { key: 'Escape' })
    expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    expect(setPromptMock).not.toHaveBeenCalled()
    for (const value of ['https://example.com/a', '/etc/hosts', '查看 /tmp/a.txt', '文件 ./foo']) {
      promptState = value; view.rerender(<ChatInput onSubmit={onSubmit} />)
      expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    }
  })
  it('没有匹配项时回车仍然发送，Enter 不被菜单吞掉', async () => {
    const onSubmit = vi.fn(); promptState = '/etc'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(4, 4); fireEvent.select(getTextarea())
    expect(await screen.findByText('No matching skills')).toBeInTheDocument()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('/etc', undefined, undefined)
  })
  it('Tab 与 Enter 一样选中技能，并只移除光标所在的斜杠词', async () => {
    // Tab 过去只补全命令文本、不选中；菜单里只剩技能之后，Tab 就是「选中当前项」。
    const onSubmit = vi.fn(); promptState = '请 /sum 后续正文'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(6, 6); fireEvent.select(getTextarea())
    await screen.findByTestId('slash-skill-s1')
    fireEvent.keyDown(getTextarea(), { key: 'Tab' })
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    expect(setPromptMock).toHaveBeenLastCalledWith('请  后续正文')
    expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('插件技能在菜单与已选标签里显示 插件id:技能名，standalone 技能不变', async () => {
    agentApi.invoke.mockImplementation(async name => name === 'runtime_skills_list' ? [
      { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
      { id: 'summarize', name: 'summarize', display_name: '文档总结', description: '整理文档要点', origin: 'standalone', plugin_id: null, enabled: true, assignable: true },
    ] : undefined)
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    const pluginOption = await screen.findByTestId('slash-skill-spacemit-power/markdown-maker')
    expect(pluginOption).toHaveTextContent('spacemit-power:PDF 转 Markdown')
    const standaloneOption = screen.getByTestId('slash-skill-summarize')
    expect(standaloneOption).toHaveTextContent('文档总结')
    expect(standaloneOption.textContent).not.toContain('spacemit-power:')
    expect(pluginOption.textContent).not.toContain('把 PDF 转成 Markdown')
    expect(standaloneOption.textContent).not.toContain('整理文档要点')
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(screen.getByTestId('skill-chip-spacemit-power/markdown-maker'))
      .toHaveTextContent('spacemit-power:PDF 转 Markdown')
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('临时技能面板也只列名字，不显示技能描述', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    await screen.findByTestId('slash-skill-s1')
    await user.click(screen.getByTestId('skill-picker-trigger'))
    const item = await screen.findByTestId('skill-picker-item-s1')
    expect(item).toHaveTextContent('文档总结')
    expect(item.textContent).not.toContain('整理文档要点')
  })
  it('专家选中的 Plugin 名下技能也算专家已有，不出现在候选里', async () => {
    // Plugin 一被选中，它名下的 Skill 就随 Plugin 一起进会话：再列出来只会让用户
    // 白选一次，所以候选里只剩这个专家真正没有的技能。
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'real-agent', name: '助手', available: true, skills: ['summarize'], plugins: ['spacemit-power'] },
      ]
      if (name === 'runtime_skills_list') return [
        { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
        { id: 'summarize', name: 'summarize', display_name: '文档总结', description: '整理文档要点', enabled: true, assignable: true },
        { id: 'vibe-coder', name: 'vibe-coder', display_name: 'vibe-coder', description: '离线 HTML/CSS/JS 应用', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-vibe-coder')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('slash-skill-summarize')).not.toBeInTheDocument())
    expect(screen.queryByTestId('slash-skill-spacemit-power/markdown-maker')).not.toBeInTheDocument()
  })
  it('专家点名了插件成员时，该插件名下其它技能同样不出现', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'real-agent', name: '助手', available: true, skills: ['spacemit-power/k3-media-pipeline'] },
      ]
      if (name === 'runtime_skills_list') return [
        { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
        { id: 'spacemit-power/k3-media-pipeline', name: 'k3-media-pipeline', display_name: 'K3 媒体管线', description: '媒体管线', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
        { id: 'vibe-coder', name: 'vibe-coder', display_name: 'vibe-coder', description: '离线 HTML/CSS/JS 应用', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-vibe-coder')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('slash-skill-spacemit-power/markdown-maker')).not.toBeInTheDocument())
    expect(screen.queryByTestId('slash-skill-spacemit-power/k3-media-pipeline')).not.toBeInTheDocument()
  })
  it('专家点名的插件工具也会把该 Plugin 拉进来，名下技能同样不出现', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'real-agent', name: '助手', available: true, tools: ['spacemit-power/k3-media-tool'] },
      ]
      if (name === 'runtime_skills_list') return [
        { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
        { id: 'vibe-coder', name: 'vibe-coder', display_name: 'vibe-coder', description: '离线 HTML/CSS/JS 应用', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-vibe-coder')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('slash-skill-spacemit-power/markdown-maker')).not.toBeInTheDocument())
  })
  it('skills 通配符只覆盖普通技能，插件技能仍可临时添加', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'real-agent', name: '助手', available: true, skills: ['*'] },
      ]
      if (name === 'runtime_skills_list') return [
        { id: 'summarize', name: 'summarize', display_name: '文档总结', description: '整理文档要点', enabled: true, assignable: true },
        { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    // 普通技能全开 → 隐藏；插件没被选中 → 该插件技能其实没在跑，仍然可选。
    expect(await screen.findByTestId('slash-skill-spacemit-power/markdown-maker')).toBeInTheDocument()
    expect(screen.queryByTestId('slash-skill-summarize')).not.toBeInTheDocument()
  })
  it('plugins 通配符只覆盖插件技能，普通技能仍可临时添加', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'real-agent', name: '助手', available: true, plugins: ['*'] },
      ]
      if (name === 'runtime_skills_list') return [
        { id: 'summarize', name: 'summarize', display_name: '文档总结', description: '整理文档要点', enabled: true, assignable: true },
        { id: 'spacemit-power/markdown-maker', name: 'markdown-maker', display_name: 'PDF 转 Markdown', description: '把 PDF 转成 Markdown', origin: 'plugin', plugin_id: 'spacemit-power', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-summarize')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('slash-skill-spacemit-power/markdown-maker')).not.toBeInTheDocument())
  })
  it('只有描述命中时才补一行描述解释', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return []
      if (name === 'runtime_skills_list') return [
        { id: 'summarize', name: 'summarize', display_name: '文档总结', description: '整理文档要点', enabled: true, assignable: true },
        { id: 'review', name: 'review', display_name: '代码审查', description: '总结代码问题', enabled: true, assignable: true },
      ]
      return { targetId: 'target-a', runtimeEpoch: 'e1' }
    })
    const onSubmit = vi.fn(); promptState = '/总结'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(3, 3); fireEvent.select(getTextarea())
    const nameHit = await screen.findByTestId('slash-skill-summarize')
    const descriptionHit = screen.getByTestId('slash-skill-review')
    expect(nameHit.textContent).not.toContain('整理文档要点')
    expect(descriptionHit).toHaveTextContent('总结代码问题')
  })
  it('菜单打开时 /skills 就是普通技能查询，别名只在菜单关掉后生效', async () => {
    // 菜单里已经没有命令项：/skills 命中的技能会被选中，而不是被当成"完整命令"
    // 去抢 Enter。手打 /skills 仍能打开选择器，但要先让菜单让位（见下一条）。
    agentApi.invoke.mockImplementation(async name => name === 'runtime_skills_list'
      ? [{ ...skills[0], description: 'Create skills' }] : undefined)
    const onSubmit = vi.fn(); promptState = '/skills'
    renderInput({ onSubmit })
    getTextarea().setSelectionRange(7, 7); fireEvent.select(getTextarea())
    await screen.findByTestId('slash-skill-s1')
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    expect(screen.queryByTestId('skill-picker-search')).not.toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('/vi 把名字命中的技能排在只命中描述的技能前面', async () => {
    // 本机目录里 /vi 会命中一打"描述里恰好带 vi"的技能，vibe-coder 以前排在最后，
    // 用户只能多打一个字母用 /vib 找它。
    agentApi.invoke.mockImplementation(async (name: string) => name === 'runtime_skills_list' ? [
      { id: 'frontend-design', name: 'frontend-design', display_name: 'frontend-design', description: 'Visual design guidance.', enabled: true, assignable: true },
      { id: 'receiving-code-review', name: 'receiving-code-review', display_name: 'receiving-code-review', description: 'Use when receiving review feedback.', enabled: true, assignable: true },
      { id: 'vibe-coder', name: 'vibe-coder', display_name: 'vibe-coder', description: 'Offline native HTML/CSS/JS applications.', enabled: true, assignable: true },
    ] : undefined)
    promptState = '/vi'
    renderInput({ onSubmit: vi.fn() })
    getTextarea().setSelectionRange(3, 3); fireEvent.select(getTextarea())
    const menu = await screen.findByTestId('slash-menu')
    const options = await within(menu).findAllByTestId(/^slash-skill-/)
    expect(options.map(option => option.getAttribute('data-testid'))).toEqual([
      'slash-skill-vibe-coder',
      'slash-skill-receiving-code-review',
      'slash-skill-frontend-design',
    ])
    expect(options[0].getAttribute('data-active')).toBe('true')
  })
  it('「临时使用技能」只列出这个专家还没有的技能', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'epoch-1' }
      if (name === 'runtime_agents_list') return [{ id: 'writer', name: 'writer', available: true, skills: ['s1'] }]
      if (name === 'runtime_skills_list') return skills
      return undefined
    })
    promptState = '/'
    renderInput({ onSubmit: vi.fn() })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-s2')).toBeInTheDocument()
    // s1 已经在这个专家的 selectors 里：临时再选一次不可能生效，不该出现在候选里。
    await waitFor(() => expect(screen.queryByTestId('slash-skill-s1')).not.toBeInTheDocument())
  })
  it('专家已启用全部技能时不提供临时技能候选', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'epoch-1' }
      if (name === 'runtime_agents_list') return [{ id: 'writer', name: 'writer', available: true, skills: ['*'] }]
      if (name === 'runtime_skills_list') return skills
      return undefined
    })
    promptState = '/'
    renderInput({ onSubmit: vi.fn() })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByText('No matching skills')).toBeInTheDocument()
    expect(screen.queryByTestId('slash-skill-s1')).not.toBeInTheDocument()
  })
  it('预设技能不出现在临时技能候选里', async () => {
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_target_identity') return { targetId: 'target-a', runtimeEpoch: 'epoch-1' }
      if (name === 'runtime_agents_list') return [{ id: 'writer', name: 'writer', available: true, skills: [] }]
      if (name === 'runtime_skills_list') return [{ ...skills[0], preset: true }, skills[1]]
      return undefined
    })
    promptState = '/'
    renderInput({ onSubmit: vi.fn() })
    getTextarea().setSelectionRange(1, 1); fireEvent.select(getTextarea())
    expect(await screen.findByTestId('slash-skill-s2')).toBeInTheDocument()
    // preset 技能对每个专家都固定启用，选它不会改变任何东西。
    await waitFor(() => expect(screen.queryByTestId('slash-skill-s1')).not.toBeInTheDocument())
  })
  it('组合态 Enter 不选技能，重复添加不取消，重开刷新目录', async () => {
    const user = userEvent.setup(); renderInput({ onSubmit: vi.fn() })
    await user.click(screen.getByTestId('skill-picker-trigger'))
    const item = await screen.findByTestId('skill-picker-item-s1')
    fireEvent.keyDown(screen.getByTestId('skill-picker-search'), { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(screen.queryByTestId('skill-chip-s1')).not.toBeInTheDocument()
    await user.click(item); await user.click(item)
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    const calls = agentApi.invoke.mock.calls.filter(c => c[0] === 'runtime_skills_list').length
    await user.click(screen.getByTestId('skill-picker-trigger')); await user.click(screen.getByTestId('skill-picker-trigger'))
    await waitFor(() => expect(agentApi.invoke.mock.calls.filter(c => c[0] === 'runtime_skills_list').length).toBeGreaterThan(calls))
  })
  it('回执只消费提交时的技能，保留等待期间新增的选择', async () => {
    let complete!: () => void
    const onSubmit = vi.fn(() => new Promise<void>(resolve => { complete = resolve }))
    const user = userEvent.setup(); const view = renderInput({ onSubmit })
    await user.click(screen.getByTestId('skill-picker-trigger')); await user.click(await screen.findByTestId('skill-picker-item-s1'))
    await user.click(screen.getByTestId('skill-picker-trigger'))
    promptState = '第一条'; view.rerender(<ChatInput onSubmit={onSubmit} />); fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('第一条', undefined, ['s1'])
    promptState = '第二条'; view.rerender(<ChatInput onSubmit={onSubmit} />)
    await user.click(screen.getByTestId('skill-picker-trigger')); await user.click(await screen.findByTestId('skill-picker-item-s2'))
    await act(async () => complete())
    expect(screen.queryByTestId('skill-chip-s1')).not.toBeInTheDocument()
    expect(screen.getByTestId('skill-chip-s2')).toBeInTheDocument()
    expect(promptState).toBe('第二条')
  })
  it('未知回执重试只消费实际接受的技能，不消费未提交的新选择', async () => {
    const onSubmit = vi.fn().mockResolvedValue({ skillIds: ['s1'] })
    const user = userEvent.setup(); const view = renderInput({ onSubmit })
    await user.click(screen.getByTestId('skill-picker-trigger')); await user.click(await screen.findByTestId('skill-picker-item-s2'))
    await user.click(screen.getByTestId('skill-picker-trigger'))
    promptState = '重试原消息'; view.rerender(<ChatInput onSubmit={onSubmit} />)
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('重试原消息', undefined, ['s2']))
    expect(screen.getByTestId('skill-chip-s2')).toBeInTheDocument()
  })
  it('发送失败后保留技能但清空正文（方案A：不回填）', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('未接收'))
    const user = userEvent.setup(); const view = renderInput({ onSubmit })
    await user.click(screen.getByTestId('skill-picker-trigger')); await user.click(await screen.findByTestId('skill-picker-item-s1'))
    await user.click(screen.getByTestId('skill-picker-trigger'))
    promptState = '重试正文'; view.rerender(<ChatInput onSubmit={onSubmit} />); fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    // 方案A：技能仅在成功时消费，故失败保留；正文发送即清空且不回填。
    expect(screen.getByTestId('skill-chip-s1')).toBeInTheDocument()
    expect(promptState).toBe('')
  })
})

describe('Runtime Console input behavior parity', () => {
  beforeEach(() => { resetAll(); currentThreadId = 'thread-1'; runtimeEnabled = true; sessionEvents = true })
  it('submits attachment-only input with the Runtime default prompt', () => {
    attachmentsList = [{ type: 'document', mimeType: 'text/plain', filePath: 'attachments/a.txt', previewUrl: '/resources/a' }]
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('Please process the attached files.', [expect.objectContaining({ filePath: 'attachments/a.txt' })], undefined)
  })
  it('opens the skill picker for /skills after Escape closes suggestions', async () => {
    skillSelection = true; promptState = '/skills'
    agentApi.invoke.mockImplementation(async name => name === 'runtime_skills_list' ? [] : undefined)
    const onSubmit = vi.fn()
    renderInput({ onSubmit })
    fireEvent.keyDown(getTextarea(), { key: 'Escape' })
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(await screen.findByTestId('skill-picker-search')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('ChatInput 浮窗键盘焦点', () => {
  beforeEach(() => {
    resetAll()
  })

  it('浮窗截图草稿有界滚动，主窗口不裁切草稿', () => {
    attachmentsList = [{ id: 'shot-1', name: 'shot.png', type: 'image', runtime: true, path: '/run/shot.png', screenshot: true }]
    const overlay = renderInput({ surface: 'overlay' })
    expect(screen.getByTestId('screenshot-drafts')).toHaveClass('max-h-40', 'overflow-y-auto', 'overscroll-contain')
    overlay.unmount()

    const main = renderInput({ surface: 'main' })
    expect(screen.getByTestId('screenshot-drafts')).not.toHaveClass('max-h-40', 'overflow-y-auto', 'overscroll-contain')
    main.unmount()
  })

  it('浮窗固定键盘：打开/重新聚焦都把焦点交给输入框，无视残留语音态', async () => {
    renderInput({ surface: 'overlay' })
    const ta = getTextarea()
    // 升级前持久化的 voice 态（或迟到的语音事件）不能把键盘输入藏起来或拒绝焦点。
    act(() => useVoiceInputStore.setState({ mode: 'voice' }))
    ta.blur()

    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(document.activeElement).toBe(ta))

    ta.blur()
    act(() => eventApi.listeners.get('voice-overlay-opened')?.({ payload: {} }))
    await waitFor(() => expect(document.activeElement).toBe(ta))
    expect(ta).toBeEnabled()
  })

  it('浮窗键盘输入可编辑并通过 Enter 发送', () => {
    promptState = '快速对话草稿'
    const onSubmit = vi.fn()
    renderInput({ surface: 'overlay', onSubmit })
    const ta = getTextarea()
    expect(ta).toHaveValue('快速对话草稿')

    fireEvent.change(ta, { target: { value: '快速对话草稿（已编辑）' } })
    expect(setPromptMock).toHaveBeenCalledWith('快速对话草稿（已编辑）')

    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('快速对话草稿（已编辑）', undefined, undefined)
  })

  it('主窗口不接管浮窗的重新聚焦', async () => {
    renderInput({ surface: 'main' })
    const ta = getTextarea()
    ta.blur()
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(document.activeElement).not.toBe(ta)
  })
})

// 技能名随界面语言：v2 展示字段必须真的接到面板、`/` 菜单和 chips 上。
describe('ChatInput 技能名随界面语言', () => {
  const skills = [
    {
      id: 'using-apm',
      name: 'using-apm',
      display_name: 'using-apm',
      description: 'Manage Powers with APM.',
      name_zh: 'APM 使用手册',
      name_en: 'APM Agent Handbook',
      description_zh: '使用 APM 管理 Power 资源。',
      enabled: true,
      assignable: true,
    },
    {
      id: 'no-english-description',
      name: 'no-english-description',
      display_name: '无英文描述',
      // 模型侧 description 为空、只有中文描述：命中说明仍必须给出来。
      description: '',
      description_zh: '只有中文描述',
      enabled: true,
      assignable: true,
    },
  ]
  const page = () => (
    <TranslationProvider>
      <ChatInput onSubmit={vi.fn()} />
    </TranslationProvider>
  )

  beforeEach(() => {
    resetAll()
    currentThreadId = 'thread-1'
    runtimeEnabled = true
    sessionEvents = true
    skillSelection = true
    agentApi.invoke.mockImplementation(async name =>
      name === 'runtime_skills_list' ? skills : undefined)
  })

  it('切换语言后面板、chip 与 / 菜单一起换名', async () => {
    const user = userEvent.setup()
    const view = render(page())

    await user.click(await screen.findByTestId('skill-picker-trigger'))
    const item = await screen.findByTestId('skill-picker-item-using-apm')
    expect(item).toHaveTextContent('APM 使用手册')
    await user.click(item)
    expect(screen.getByTestId('skill-chip-using-apm')).toHaveTextContent('APM 使用手册')

    languageOverride = 'en'
    view.rerender(page())
    await waitFor(() =>
      expect(screen.getByTestId('skill-chip-using-apm')).toHaveTextContent('APM Agent Handbook'))
    expect(screen.getByTestId('skill-picker-item-using-apm')).toHaveTextContent('APM Agent Handbook')

    promptState = '/'
    view.rerender(page())
    getTextarea().setSelectionRange(1, 1)
    fireEvent.select(getTextarea())
    await waitFor(() =>
      expect(screen.getByTestId('slash-skill-using-apm')).toHaveTextContent('APM Agent Handbook'))
  })

  it('模型侧描述为空、只有中文描述时，面板仍给出命中理由', async () => {
    const user = userEvent.setup()
    render(page())
    await user.click(await screen.findByTestId('skill-picker-trigger'))
    await user.type(screen.getByTestId('skill-picker-search'), '只有中文描述')
    const item = await screen.findByTestId('skill-picker-item-no-english-description')
    expect(item).toHaveTextContent('只有中文描述')
  })
})

describe('ChatInput 浮窗工具栏生命周期与窄宽布局', () => {
  beforeEach(() => {
    resetAll()
    surfaceApi.surface = 'voice-overlay'
  })

  it('浮窗收起时关闭已打开的附件菜单状态', async () => {
    const user = userEvent.setup()
    renderInput({ surface: 'overlay' })
    const trigger = screen.getByRole('button', { name: i18n.t('chat:addAttachment') })

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    act(() => window.dispatchEvent(new Event(VOICE_OVERLAY_CANCEL_EVENT)))

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('长专家名与附件、技能同时出现时保留可滚动工具区并固定发送组', async () => {
    runtimeEnabled = true
    sessionEvents = true
    skillSelection = true
    const longName = '端侧智能助手超长名称用于窄宽布局验证'
    agentApi.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_agents_list') return [
        { id: 'builtin', origin: 'system', name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', available: true },
        { id: 'long-expert', name: 'long-expert', zhName: longName, available: true },
      ]
      if (name === 'runtime_skills_list') return []
      return { targetId: 'target-a', runtimeEpoch: 'epoch-1' }
    })
    renderInput({ surface: 'overlay' })

    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]'))
      .toHaveAttribute('title', expect.stringContaining('Bibit端侧智能助手')))
    fireEvent.click(await screen.findByRole('button', { name: longName }))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-trigger"]')).toHaveTextContent(longName))
    const tools = screen.getByTestId('chat-input-tool-actions')
    expect(tools).toHaveClass('min-w-0', 'overflow-x-auto')
    expect(tools.parentElement).toHaveClass('min-w-12')
    expect(screen.getByTestId('chat-input-send-actions')).toHaveClass('shrink-0')
    expect(screen.getByRole('button', { name: i18n.t('chat:addAttachment') })).toBeInTheDocument()
    expect(screen.getByTestId('skill-picker-trigger')).toBeInTheDocument()
  })
})
