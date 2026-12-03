import { h } from './conversation-sync-harness'
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ConversationSyncProvider } from '../ConversationSyncProvider'
import { OverlayConversationLifecycle } from '@/components/OverlayConversationLifecycle'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { useOverlayConversationStore } from '@/stores/overlay-conversation-store'
import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { useChatAttachments } from '@/hooks/useChatAttachments'

vi.mock('@/hooks/useModelProvider', () => ({ useModelProvider: { getState: () => ({}) } }))
let nextSessionId = 99200
const emit = (name: string, payload: unknown) => act(() => {
  h.eventListeners.get(name)?.forEach(listener => listener({ payload }))
})

// 真实快捷对话浮窗只挂 ConversationSyncProvider + OverlayConversationLifecycle：
// VoiceOverlayBridge 已从挂载点断开。迟到的语音事件不能切回语音、排队转写或取消截图导入。
it.each([[false, false], [true, false], [false, true], [true, true]])('迟到截图定稿%s、晚语音事件%s不会切回语音或自动提交转写', async (finalFirst, wakeAfterVoice) => {
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  useOverlayConversationStore.setState({ busy: false, handingOff: 0, generation: 0 })
  useVoiceInputStore.setState({ mode: 'keyboard', phase: 'idle', error: '', pending: [], readyId: undefined,
    recordingSessionId: undefined, nativeVoiceRevision: undefined })
  h.sessionEvents = true
  h.windowLabel = 'voice-overlay'
  const view = render(<ConversationSyncProvider enabled><OverlayConversationLifecycle /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  // 浮窗初始没有选中会话；截图导入后必须由 provider 选中 capture 的会话。
  h.threads.setState({ currentThreadId: undefined, currentThreadTargetId: 'target-a' })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  h.screenshotPending = async () => { await gate; return [{ id: 'delayed-shot', path: '/run/delayed-shot.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a', voiceInputRevision: '1:1' }] }
  if (!wakeAfterVoice) act(() => h.screenshotListener?.({ payload: {} }))
  const sessionId = ++nextSessionId
  // 没有 VoiceOverlayBridge 消费这些旧事件，输入区必须保持键盘空闲。
  emit('voice-tool-event', { event: 'asr_state', state: 'started', reason: 'manual', session_id: sessionId, voiceInputRevision: '1:2' })
  if (wakeAfterVoice) act(() => h.screenshotListener?.({ payload: {} }))
  const final = () => emit('voice-tool-event', { event: 'asr_final', session_id: sessionId, text: '新录音正文', voiceInputRevision: '1:2' })
  if (finalFirst) final()
  emit('voice-overlay-opened', { mode: 'screenshot', voiceInputRevision: '1:1' })
  expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'keyboard', phase: 'idle', pending: [] })
  await act(async () => { release(); await gate })
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toHaveLength(1))
  // 截图导入期间打开浮窗不能改写 voiceInputVersion，否则这里会跳过选会话，
  // 表现为“截图选区后快速对话空态、无附件”。
  await waitFor(() => expect(h.invocations.some(call =>
    call.command === 'conversation_select_session' && call.args?.sessionId === 'thread-1')).toBe(true))
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  expect(h.navigate).toHaveBeenCalledWith({
    to: '/threads/$threadId',
    params: { threadId: 'thread-1' },
    replace: true,
  })
  expect(useVoiceInputStore.getState().mode).toBe('keyboard')
  final()
  // 迟到的转写结果没有自动提交的挂载点，store 里也不会出现待发送输入。
  expect(useVoiceInputStore.getState().pending).toHaveLength(0)
  expect(useVoiceInputStore.getState().phase).toBe('idle')
  expect(h.invocations.some(call => ['voice_tool_cancel_current', 'voice_tool_cancel'].includes(call.command))).toBe(false)
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([expect.objectContaining({ id: 'delayed-shot' })])
  view.unmount()
})
