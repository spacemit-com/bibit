import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  navigate: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, callback) => { h.listeners.set(name, callback); return () => h.listeners.delete(name) }),
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => h.navigate }))
import { OverlayConversationLifecycle } from '../OverlayConversationLifecycle'
import { useThreads } from '@/hooks/useThreads'
import { usePrompt } from '@/hooks/usePrompt'
import { useChatAttachments } from '@/hooks/useChatAttachments'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useChatSessions } from '@/stores/chat-session-store'
import { useMessageQueue } from '@/stores/message-queue-store'
import { useOverlayConversationStore } from '@/stores/overlay-conversation-store'
import { useVoiceInputStore } from '@/stores/voice-input-store'

const MODE_STORAGE_KEY = 'voice-input-mode'
const event = (name: string, payload: unknown = {}) => act(() => h.listeners.get(name)?.({ payload }))
beforeEach(() => {
  h.listeners.clear()
  h.navigate.mockReset()
  localStorage.clear()
  useThreads.setState({ currentThreadId: 'conversation', currentThreadTargetId: 'target-a' })
  usePrompt.setState({ prompt: '' })
  useRuntimeStore.setState({ enabled: true })
  useChatSessions.setState({ sessions: {} })
  useMessageQueue.setState({ queues: {} })
  useChatAttachments.setState({ attachmentsByThread: {} })
  useOverlayConversationStore.setState({ generation: 0, busy: false, handingOff: 0, previousSessionId: undefined })
  useVoiceInputStore.setState({ mode: 'keyboard', preferredMode: 'keyboard', phase: 'idle', pending: [], error: '', failure: null, recordingSessionId: undefined, nativeVoiceRevision: undefined })
})

describe('快捷对话浮窗键盘生命周期', () => {
  it('完成交流收起后为空白，重新打开不创建会话并保留继续上次入口', async () => {
    const create = vi.spyOn(useThreads.getState(), 'createThread')
    render(<OverlayConversationLifecycle />)
    await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))
    event('voice-overlay-dismissed')
    expect(useThreads.getState().currentThreadId).toBeUndefined()
    expect(useOverlayConversationStore.getState().previousSessionId).toBe('conversation')
    event('voice-overlay-opened', { mode: 'voice' })
    expect(useVoiceInputStore.getState().mode).toBe('keyboard')
    expect(useThreads.getState().currentThreadId).toBeUndefined()
    expect(create).not.toHaveBeenCalled()
    create.mockRestore()
  })

  it.each(['voice', 'keyboard', 'screenshot'])(
    '打开来源 %s 固定键盘空闲：残留语音态与旧偏好都不能切回语音',
    async (mode) => {
      // 升级前落盘的 voice 偏好 + 一次残留的语音/录音态。
      localStorage.setItem(MODE_STORAGE_KEY, 'voice')
      useVoiceInputStore.setState({ mode: 'voice', phase: 'listening', recordingSessionId: 123 })
      render(<OverlayConversationLifecycle />)
      await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))

      event('voice-overlay-opened', { mode })

      expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'keyboard', phase: 'idle' })
      // 打开浮窗不会再按旧偏好还原语音布局，也不改写偏好。
      expect(localStorage.getItem(MODE_STORAGE_KEY)).toBe('voice')
    }
  )

  it('干净收起后回到空态，下一次打开仍是键盘', async () => {
    render(<OverlayConversationLifecycle />)
    await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))
    // 收起前有残留语音态也不影响清场。
    useVoiceInputStore.setState({ mode: 'voice', phase: 'listening' })
    event('voice-overlay-dismissed')
    expect(h.navigate).toHaveBeenCalledWith({ to: '/status-popup', replace: true })
    expect(useThreads.getState().currentThreadId).toBeUndefined()

    event('voice-overlay-opened', { mode: 'voice' })
    expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'keyboard', phase: 'idle' })
  })

  // 收起时因为未完成工作保留了现场，下一次打开不能被旧的语音偏好换掉布局：
  // 草稿/附件/排队还在键盘输入区里。
  const keepsLayoutWhenUnfinished = async (seed: () => void) => {
    render(<OverlayConversationLifecycle />)
    await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))
    localStorage.setItem(MODE_STORAGE_KEY, 'voice')
    useVoiceInputStore.setState({ mode: 'voice', phase: 'idle' })
    seed()
    event('voice-overlay-dismissed')
    // 有未完成工作时收起不清场。
    expect(h.navigate).not.toHaveBeenCalled()
    expect(useThreads.getState().currentThreadId).toBe('conversation')
    event('voice-overlay-opened', { mode: 'voice' })
    expect(useVoiceInputStore.getState().mode).toBe('keyboard')
    expect(useThreads.getState().currentThreadId).toBe('conversation')
  }

  it('有截图草稿时收起再打开保留键盘输入区', async () => {
    await keepsLayoutWhenUnfinished(() => usePrompt.setState({ prompt: '截图草稿' }))
  })

  it('有截图附件时收起再打开保留键盘输入区', async () => {
    await keepsLayoutWhenUnfinished(() =>
      useChatAttachments
        .getState()
        .setAttachments(JSON.stringify(['target-a', 'conversation']), [{ id: 'attachment' } as any])
    )
  })

  it.each(['任务', '文字', '附件', '排队', '创建中', '识别失败'])('收起时存在%s则保留当前交流', async kind => {
    if (kind === '任务') useOverlayConversationStore.setState({ busy: true })
    if (kind === '文字') usePrompt.setState({ prompt: '尚未发送' })
    if (kind === '附件') useChatAttachments.getState().setAttachments(JSON.stringify(['target-a', 'conversation']), [{ id: 'attachment' } as any])
    if (kind === '排队') useMessageQueue.getState().enqueue('conversation', { id: 'q', text: '排队输入', createdAt: 1 })
    if (kind === '创建中') useOverlayConversationStore.setState({ handingOff: 1 })
    if (kind === '识别失败') useVoiceInputStore.setState({ error: '保留转写原文' })
    render(<OverlayConversationLifecycle />)
    await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))
    event('voice-overlay-dismissed')
    event('voice-overlay-opened', { mode: 'keyboard' })
    expect(useThreads.getState().currentThreadId).toBe('conversation')
    expect(h.navigate).not.toHaveBeenCalled()
  })

  it('打开时保留空 pending 引用，但清掉残留转写', async () => {
    render(<OverlayConversationLifecycle />)
    await waitFor(() => expect(h.listeners.has('voice-overlay-opened')).toBe(true))

    // 空 pending 换新数组会让 ConversationSyncProvider 误判为“语音输入变了”，
    // 截图导入期间打开浮窗就会跳过会话选择。空数组必须保持原引用。
    const empty = useVoiceInputStore.getState().pending
    event('voice-overlay-opened', { mode: 'keyboard' })
    expect(useVoiceInputStore.getState().pending).toBe(empty)

    // 真有残留转写时仍要清掉，避免旧结果参与未完成工作判断。
    const stale = [{ id: 'stale', sessionId: 'conversation', text: '旧转写' }]
    useVoiceInputStore.setState({ pending: stale })
    event('voice-overlay-opened', { mode: 'screenshot' })
    expect(useVoiceInputStore.getState().pending).toHaveLength(0)
    expect(useVoiceInputStore.getState().pending).not.toBe(stale)
  })
})
