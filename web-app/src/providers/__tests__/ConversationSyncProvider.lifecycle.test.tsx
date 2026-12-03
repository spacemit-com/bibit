import { h } from './conversation-sync-harness'
import React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { ConversationSyncProvider } from '@/providers/ConversationSyncProvider'
import { NEW_THREAD_ATTACHMENT_KEY, useChatAttachments } from '@/hooks/useChatAttachments'
import { resetScreenshotDiscardCache } from '@/lib/screenshot-drafts'

it('Session 快速窗选择只接受同target且不写入旧纯文本投影', async () => {
  h.reset()
  h.sessionEvents = true
  h.windowLabel = 'status-popup'
  h.navigate.mockClear()
  h.syncPersistentMessage.mockClear()
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-1'))
  expect(h.invocations).toContainEqual({ command: 'conversation_snapshot', args: expect.objectContaining({ expectedTargetId: 'target-a' }) })
  h.navigate.mockClear()
  act(() => h.listener?.({ payload: { type: 'conversation.selected', targetId: 'target-other', cursor: 3, originWindow: 'main', sessionId: 'wrong' } }))
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  expect(h.navigate).not.toHaveBeenCalled()
  act(() => h.threads.setState({ currentThreadId: 'next', currentThreadTargetId: 'target-a' }))
  await waitFor(() => expect(h.invocations).toContainEqual({ command: 'conversation_select_session', args: { originWindow: 'status-popup', sessionId: 'next', expectedTargetId: 'target-a' } }))
  await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({
    to: '/threads/$threadId',
    params: { threadId: 'next' },
    replace: true,
  }))
  expect(h.syncPersistentMessage).not.toHaveBeenCalled()
})

it('Session 草稿只在同一 Runtime target 的窗口间同步', async () => {
  h.reset()
  h.sessionEvents = true
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-1'))

  act(() => h.prompt.setState({ prompt: '本地草稿' }))
  await waitFor(() => expect(h.invocations).toContainEqual({
    command: 'conversation_update_draft',
    args: {
      originWindow: 'main',
      sessionId: 'thread-1',
      draft: '本地草稿',
      expectedTargetId: 'target-a',
    },
  }))

  act(() => h.listener?.({ payload: {
    type: 'conversation.draft_changed',
    targetId: 'target-other',
    cursor: 4,
    originWindow: 'voice-overlay',
    sessionId: 'thread-1',
    draft: '串线草稿',
  } }))
  expect(h.prompt.getState().prompt).toBe('本地草稿')

  act(() => h.listener?.({ payload: {
    type: 'conversation.draft_changed',
    targetId: 'target-a',
    cursor: 5,
    originWindow: 'voice-overlay',
    sessionId: 'thread-1',
    draft: '语音草稿',
  } }))
  expect(h.prompt.getState().prompt).toBe('语音草稿')
})

it('does not navigate a stale remote selection over a newer local selection', async () => {
  h.reset()
  h.sessionEvents = true
  h.threads.setState({ threads: { 'thread-1': { id: 'thread-1' }, next: { id: 'next' } } })
  let finish!: (threads: any[]) => void
  h.fetchThreads.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-1'))
  h.navigate.mockClear()

  act(() => h.listener?.({ payload: { type: 'conversation.selected', targetId: 'target-a', cursor: 3, originWindow: 'other', sessionId: 'slow' } }))
  await waitFor(() => expect(h.fetchThreads).toHaveBeenCalledOnce())
  act(() => h.threads.setState({ currentThreadId: 'next', currentThreadTargetId: 'target-a' }))
  finish([{ id: 'slow' }, { id: 'next' }])

  await waitFor(() => expect(h.invocations).toContainEqual({ command: 'conversation_select_session', args: { originWindow: 'main', sessionId: 'next', expectedTargetId: 'target-a' } }))
  expect(h.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ params: { threadId: 'slow' } }))
})

it('重复远程选择当前 Session 不覆盖当前及持久草稿，返回首页仍清空输入框', async () => {
  h.reset()
  h.sessionEvents = true
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-1'))
  act(() => h.prompt.setState({ prompt: 'print("hello")' }))
  let savedDraft = h.prompt.getState().prompt
  const unsubscribe = h.prompt.subscribe(state => {
    if (h.threads.getState().currentThreadId === 'thread-1') savedDraft = state.prompt
  })
  act(() => h.listener?.({ payload: { type: 'conversation.selected', targetId: 'target-a', cursor: 5, originWindow: 'status-popup', sessionId: 'thread-1' } }))
  expect(h.prompt.getState().prompt).toBe('print("hello")')
  expect(savedDraft).toBe('print("hello")')
  act(() => h.threads.setState({ currentThreadId: undefined }))
  expect(h.prompt.getState().prompt).toBe('')
  expect(savedDraft).toBe('print("hello")')
  unsubscribe()
})

it.each(['matching', 'different-text', 'corrupt', 'other-target'])('草稿同步按目标和正文隔离：%s', async kind => {
  h.reset()
  h.sessionEvents = true
  const key = `bibit:session-draft:${JSON.stringify([kind === 'other-target' ? 'target-b' : 'target-a', 'thread-1'])}`
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-1'))
  localStorage.setItem(key, kind === 'corrupt' ? '{bad' : JSON.stringify({ content: kind === 'different-text' ? '旧正文' : '同步正文', draftToken: 'draft-v1' }))
  act(() => h.listener?.({ payload: { type: 'conversation.draft_changed', targetId: 'target-a', cursor: 20, originWindow: 'voice-overlay', sessionId: 'thread-1', draft: '同步正文' } }))
  expect(h.prompt.getState().prompt).toBe('同步正文')
  localStorage.removeItem(key)
})

it('浮窗冷启动从原生收件箱恢复截图，确认后不重复追加', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.captures = [{ id: 'shot-1', path: '/run/shot.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }]
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  await waitFor(() => expect(h.captures).toEqual([]))
  const key = JSON.stringify(['target-a', 'thread-1'])
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([expect.objectContaining({ id: 'shot-1', path: '/run/shot.png', screenshot: true })])
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  await waitFor(() => expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/threads/$threadId', params: { threadId: 'thread-1' }, replace: true,
  }))
  act(() => h.screenshotListener?.({ payload: {} }))
  await act(async () => {})
  expect(useChatAttachments.getState().getAttachments(key)).toHaveLength(1)
})

it('runtime epoch 切换后丢弃旧 screenshot_pending 请求的结果', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.runtimeEpoch = 'epoch-1'
  let finishPending!: (captures: Array<{ id: string; path: string; provider: string; sessionId?: string; targetId: string }>) => void
  const pending = new Promise<Array<{ id: string; path: string; provider: string; sessionId?: string; targetId: string }>>(resolve => { finishPending = resolve })
  h.screenshotPending = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([])
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotPending).toHaveBeenCalledOnce())

  h.runtimeEpoch = 'epoch-2'
  view.rerender(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotPending).toHaveBeenCalledTimes(2))
  finishPending([{ id: 'stale-shot', path: '/run/stale.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }])
  await act(async () => {})

  expect(h.invocations.some(({ command }) => command === 'screenshot_discard' || command === 'screenshot_ack')).toBe(false)
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([])
  expect(h.threads.getState().currentThreadId).toBeUndefined()
})

it.each(['epoch 切换', '卸载'])('等待 screenshot_failure 期间%s后不处理旧截图或旧错误', async (change) => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  let resume!: (failure: { message: string }) => void
  const gate = new Promise<{ message: string }>(resolve => { resume = resolve })
  const readFailure = vi.fn().mockReturnValueOnce(gate).mockResolvedValue(null)
  h.screenshotPending = async () => {
    h.screenshotFailureRead = readFailure
    return [{ id: 'stale-error-shot', path: '/run/stale-error.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a' }]
  }
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(readFailure).toHaveBeenCalledOnce())

  if (change === 'epoch 切换') {
    h.runtimeEpoch = 'epoch-2'
    h.screenshotPending = undefined
    view.rerender(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
    await waitFor(() => expect(h.order.filter(command => command === 'screenshot_pending')).toHaveLength(2))
  } else view.unmount()
  const beforeResume = h.invocations.length
  const beforeNavigation = h.navigate.mock.calls.length
  await act(async () => { resume({ message: '旧 Runtime 的截图错误' }); await gate })

  expect(h.invocations.slice(beforeResume).some(({ command }) =>
    ['screenshot_discard', 'screenshot_ack', 'conversation_select_session'].includes(command))).toBe(false)
  expect(useChatAttachments.getState().attachmentsByThread).toEqual({})
  expect(h.navigate).toHaveBeenCalledTimes(beforeNavigation)
  expect(h.toastError).not.toHaveBeenCalledWith('旧 Runtime 的截图错误')
  if (change === 'epoch 切换') {
    h.captures = [{ id: 'fresh', path: '/run/fresh.png', provider: 'grim', targetId: 'target-a' }]
    act(() => h.screenshotListener?.({ payload: {} }))
    await waitFor(() => expect(h.invocations).toContainEqual({ command: 'screenshot_ack', args: { ids: ['fresh'] } }))
  }
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it('已达截图上限时丢弃新截图并提示用户', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const key = JSON.stringify(['target-a', 'thread-1'])
  useChatAttachments.setState({
    attachmentsByThread: {
      [key]: Array.from({ length: 5 }, (_, i) => ({
        id: `shot-${i}`, name: `shot-${i}.png`, type: 'image', runtime: true,
        path: `/run/shot-${i}.png`, screenshot: true,
      })),
    },
  })
  h.captures = [{ id: 'shot-6', path: '/run/shot-6.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }]
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.captures).toEqual([]))
  expect(useChatAttachments.getState().getAttachments(key)).toHaveLength(5)
  expect(h.invocations.some(({ command, args }) => command === 'screenshot_discard' && (args?.paths as string[])?.includes('/run/shot-6.png'))).toBe(true)
  expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('5'))
})

it('无 sessionEvents 的 Runtime 仍把截图草稿送进浮窗', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = false
  h.captures = [{ id: 'shot-legacy', path: '/run/legacy.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }]
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.captures).toEqual([]))
  const key = JSON.stringify(['target-a', 'thread-1'])
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([expect.objectContaining({ id: 'shot-legacy', path: '/run/legacy.png', screenshot: true })])
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  await waitFor(() => expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/threads/$threadId', params: { threadId: 'thread-1' }, replace: true,
  }))
})

it('浮窗不继承主窗口选择，清空后远端选择也不会拉回旧会话', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.prompt.setState({ prompt: '尚未提交的草稿' })
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBeGreaterThan(0))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.prompt.getState().prompt).toBe('尚未提交的草稿')
  act(() => h.listener?.({ payload: {
    type: 'conversation.selected', cursor: 99, originWindow: 'main', sessionId: 'thread-1',
  } }))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.navigate).not.toHaveBeenCalled()
})

it('浮窗选择同步到自己的原生分区，主窗口仍不会被拉走', async () => {
vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBeGreaterThan(0))
  h.invocations.length = 0

  // 用户在浮窗里挑了一个目标会话。
  act(() => h.threads.setState({ currentThreadId: 'thread-7' }))

  // 原生需要记住浮窗选择，但主窗口监听不会跟随浮窗的 origin。
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBe('thread-7'))
  expect(h.invocations.filter(i => i.command === 'conversation_select_session')).toEqual([
    { command: 'conversation_select_session', args: { originWindow: 'voice-overlay', sessionId: 'thread-7' } },
  ])
})

it('主窗口收到浮窗的选择广播时不会被拉走', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'main'
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBeGreaterThan(0))
  h.navigate.mockClear()

  act(() => h.listener?.({ payload: {
    type: 'conversation.selected', cursor: 777, originWindow: 'voice-overlay', sessionId: 'thread-voice',
  } }))

  expect(h.threads.getState().currentThreadId).not.toBe('thread-voice')
  expect(h.navigate).not.toHaveBeenCalled()
})

it('主窗口切会话照旧广播（隔离只针对浮窗）', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'main'
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBeGreaterThan(0))
  h.invocations.length = 0

  act(() => h.threads.setState({ currentThreadId: 'thread-9' }))

  await waitFor(() => expect(
    h.invocations.filter(i => i.command === 'conversation_select_session'),
  ).not.toEqual([]))
})

it('主窗口导航失败返回错误 ACK，不把失败交接报告为成功', async () => {
  vi.clearAllMocks()
  h.reset()
  h.sessionEvents = true
  h.handoffListener = undefined
  h.fetchThreads.mockRejectedValueOnce(new Error('会话不可用'))
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.handoffListener).toBeDefined())
  act(() => h.handoffListener?.({ payload: {
    id: 'handoff-failure', sessionId: 'missing', targetId: 'target-a', runtimeEnabled: true,
    draft: '保留输入', attachments: [],
  } }))
  await waitFor(() => expect(h.emitTo).toHaveBeenCalledWith('voice-overlay', 'voice-overlay-handoff-ack', {
    id: 'handoff-failure', error: expect.stringContaining('The main window could not open the target conversation'),
  }))
  expect(h.emitTo).not.toHaveBeenCalledWith('voice-overlay', 'voice-overlay-handoff-ack', { id: 'handoff-failure' })
})

it('尚无会话的草稿直接交给主窗口，确认后仍不创建会话', async () => {
  vi.clearAllMocks()
  h.reset()
  h.sessionEvents = true
  h.handoffListener = undefined
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.handoffListener).toBeDefined())
  act(() => h.handoffListener?.({ payload: {
    id: 'blank-handoff', targetId: 'target-a', runtimeEnabled: true,
    draft: '没有提交的草稿', attachments: [],
  } }))
  await waitFor(() => expect(h.emitTo).toHaveBeenCalledWith('voice-overlay', 'voice-overlay-handoff-ack', { id: 'blank-handoff' }))
  expect(h.prompt.getState().prompt).toBe('没有提交的草稿')
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  expect(h.invocations.some(call => /create/.test(call.command))).toBe(false)
})

it('浮窗创建会话后刷新主窗口列表但不改变主窗口选择', async () => {
  vi.clearAllMocks()
  h.reset()
  h.threads.setState({ currentThreadId: 'thread-1' })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threadCreatedListener).toBeDefined())
  h.fetchThreads.mockClear()
  h.fetchThreads.mockResolvedValueOnce([{ id: 'thread-new' }])

  await act(async () => { h.threadCreatedListener?.({ payload: { sessionId: 'thread-new' } }) })

  await waitFor(() => expect(h.fetchThreads).toHaveBeenCalled())
  expect(h.threads.getState().setThreads).toHaveBeenCalledWith([{ id: 'thread-new' }])
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  expect(h.navigate).not.toHaveBeenCalled()
  view.unmount()
})

it('关闭截图设置时只清理截图草稿并保留普通附件', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  useChatAttachments.getState().setAttachments('thread-1', [
    { id: 'shot-settings', name: 'shot.png', type: 'image', path: '/run/shot-settings.png', screenshot: true },
    { id: 'doc-settings', name: 'brief.txt', type: 'document', path: '/tmp/brief-settings.txt' },
  ])
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))

  act(() => { h.screenshotEnabled = false; h.screenshotSettingsListener?.({ payload: { enabled: false } }) })

  await waitFor(() => expect(h.invocations.some(({ command }) => command === 'screenshot_discard')).toBe(true))
  await waitFor(() => expect(useChatAttachments.getState().getAttachments('thread-1').map(item => item.id)).toEqual(['doc-settings']))
  useChatAttachments.getState().setAttachments('thread-1', [])
})

it('Runtime 切换时清理旧 target 下未发送的截图草稿', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.sessionEvents = true
  const key = JSON.stringify(['target-a', 'thread-1'])
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-old', name: 'shot.png', type: 'image', path: '/run/shot-old.png', screenshot: true },
  ])
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))

  act(() => h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-b' }))

  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key)).toEqual([]))
  expect(h.invocations.some(call => call.command === 'screenshot_discard' &&
    (call.args?.paths as string[]).includes('/run/shot-old.png'))).toBe(true)
  expect(h.toastInfo).toHaveBeenCalledWith(expect.any(String))
})

it('Runtime 目标变为未定义时仍清理旧 target 的截图草稿', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.sessionEvents = true
  const key = JSON.stringify(['target-a', 'thread-1'])
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-undefined', name: 'shot.png', type: 'image', path: '/run/shot-undefined.png', screenshot: true },
  ])
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))

  act(() => h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: undefined }))

  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key)).toEqual([]))
  expect(h.invocations.some(call => call.command === 'screenshot_discard' &&
    (call.args?.paths as string[]).includes('/run/shot-undefined.png'))).toBe(true)

  act(() => h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' }))
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([])
})

it('列表临时缺项后恢复的会话仍同步正文并接收截图', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const threads = { 'thread-1': { id: 'thread-1', metadata: { targetId: 'target-a' } } }
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a', threads })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('screenshot_pending'))
  act(() => {
    h.threads.setState({ threads: {} })
    h.threads.setState({ threads })
    h.prompt.setState({ prompt: '恢复的会话草稿' })
    h.captures = [{ id: 'restored', path: '/run/restored.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a' }]
    h.screenshotListener?.({ payload: {} })
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 180)) })

  expect.soft(h.invocations).toContainEqual({
    command: 'conversation_update_draft',
    args: { originWindow: 'voice-overlay', sessionId: 'thread-1', draft: '恢复的会话草稿', expectedTargetId: 'target-a' },
  })
  expect.soft(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1'])))
    .toEqual([expect.objectContaining({ id: 'restored' })])
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it('删除会话时清理该会话的截图草稿，失败项保留并提示', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  const key = JSON.stringify(['target-a', 'thread-1'])
  h.threads.setState({ threads: { 'thread-1': { id: 'thread-1', metadata: { targetId: 'target-a' } } } })
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-deleted', name: 'shot.png', type: 'image', path: '/run/shot-deleted.png', screenshot: true },
    { id: 'shot-stuck', name: 'stuck.png', type: 'image', path: '/run/shot-stuck.png', screenshot: true },
    { id: 'doc-deleted', name: 'brief.txt', type: 'document', path: '/tmp/brief-deleted.txt' },
  ])
  h.discardFailures.add('/run/shot-stuck.png')
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))

  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))

  await waitFor(() => expect(h.invocations.filter(({ command }) => command === 'screenshot_discard')).toHaveLength(2))
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key).map(item => item.id)).toEqual(['shot-stuck', 'doc-deleted']))
  expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot")
  useChatAttachments.getState().setAttachments(key, [])
})

it('浮窗收到会话删除事件时清理草稿并退出已删除会话', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  const key = JSON.stringify(['target-a', 'thread-1'])
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-overlay-deleted', name: 'shot.png', type: 'image', path: '/run/shot-overlay-deleted.png', screenshot: true },
    { id: 'doc-overlay', name: 'brief.txt', type: 'document', path: '/tmp/brief-overlay.txt' },
  ])
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threadDeletedListener).toBeDefined())

  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))

  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key).map(item => item.id)).toEqual(['doc-overlay']))
  expect(h.invocations.some(call => call.command === 'screenshot_discard' &&
    (call.args?.paths as string[]).includes('/run/shot-overlay-deleted.png'))).toBe(true)
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.navigate).toHaveBeenCalled()
  useChatAttachments.getState().setAttachments(key, [])
})

it.each(['pending', 'ack'])('会话删除使等待截图 %s 的回调失效', async (phase) => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  const capture = { id: 'shot-race', path: '/run/shot-race.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a' }
  const key = JSON.stringify(['target-a', 'thread-1'])
  useChatAttachments.getState().setAttachments(key, [])
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  if (phase === 'pending') h.screenshotPending = async () => { await gate; return [capture] }
  else { h.captures = [capture]; h.screenshotAck = () => gate }
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain(phase === 'pending' ? 'screenshot_pending' : 'screenshot_ack'))
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(h.threads.getState().currentThreadId).toBeUndefined())
  const afterDelete = h.invocations.length
  await act(async () => { resume(); await gate })
  await waitFor(() => expect(h.invocations.some(call => call.command === 'screenshot_discard' &&
    (call.args?.paths as string[]).includes(capture.path))).toBe(true))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.invocations.slice(afterDelete).some(call => call.command === 'conversation_select_session' && call.args?.sessionId === 'thread-1')).toBe(false)
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([])
  view.unmount()
})

it('删除会话后待发送的正文不回写', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('screenshot_pending'))
  act(() => {
    h.prompt.setState({ prompt: '删除前的草稿' })
    h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } })
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 180)) })
  expect(h.invocations.some(call => call.command === 'conversation_update_draft')).toBe(false)
  view.unmount()
})

it('删除当前会话不取消另一会话待同步的正文草稿', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('screenshot_pending'))

  act(() => {
    h.prompt.setState({ prompt: '会话 A 的草稿' })
    h.threads.setState({ currentThreadId: 'thread-2', currentThreadTargetId: 'target-a' })
    h.threadDeletedListener?.({ payload: { sessionId: 'thread-2', targetId: 'target-a' } })
  })

  await waitFor(() => expect(h.invocations).toContainEqual({
    command: 'conversation_update_draft',
    args: {
      originWindow: 'voice-overlay',
      sessionId: 'thread-1',
      draft: '会话 A 的草稿',
      expectedTargetId: 'target-a',
    },
  }))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  expect(h.invocations.some(call => call.command === 'conversation_update_draft' &&
    call.args?.sessionId === 'thread-2')).toBe(false)
  view.unmount()
})

it('截图清理失败只保留失败项 ACK 其余，并在下次事件重试', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.captures = [
    { id: 'shot-a', path: '/run/shot-a.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-b' },
    { id: 'shot-b', path: '/run/shot-b.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-b' },
  ]
  h.discardFailures.add('/run/shot-a.png')
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)

  await waitFor(() => expect(h.captures.map(item => item.id)).toEqual(['shot-a']))
  expect(h.invocations.filter(call => call.command === 'screenshot_ack')).toEqual([
    { command: 'screenshot_ack', args: { ids: ['shot-b'] } },
  ])
  expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot")

  h.discardFailures.clear()
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.captures).toEqual([]))
  expect(h.invocations.filter(call => call.command === 'screenshot_ack').at(-1)).toEqual({
    command: 'screenshot_ack', args: { ids: ['shot-a'] },
  })
})

it('截图关闭后到达的待导入截图只清理不建草稿', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)

  await waitFor(() => expect(h.screenshotSettingsListener).toBeDefined())
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  act(() => { h.screenshotEnabled = false; h.screenshotSettingsListener?.({ payload: { enabled: false } }) })
  h.captures = [{ id: 'shot-off', path: '/run/shot-off.png', provider: 'grim-slurp', sessionId: 'thread-1', targetId: 'target-a' }]
  act(() => h.screenshotListener?.({ payload: {} }))

  await waitFor(() => expect(h.captures).toEqual([]))
  expect(h.invocations.some(call => call.command === 'screenshot_discard' &&
    (call.args?.paths as string[]).includes('/run/shot-off.png'))).toBe(true)
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([])
})

it('关闭截图设置时单张清理失败仍继续清理其余草稿', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  resetScreenshotDiscardCache()
  useChatAttachments.getState().setAttachments('thread-1', [
    { id: 'shot-fail', name: 'shot-fail.png', type: 'image', path: '/run/shot-fail.png', screenshot: true },
    { id: 'shot-ok', name: 'shot-ok.png', type: 'image', path: '/run/shot-ok.png', screenshot: true },
    { id: 'doc-settings', name: 'brief.txt', type: 'document', path: '/tmp/brief-settings.txt' },
  ])
  h.discardFailures.add('/run/shot-fail.png')
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)

  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))
  act(() => { h.screenshotEnabled = false; h.screenshotSettingsListener?.({ payload: { enabled: false } }) })

  await waitFor(() => expect(useChatAttachments.getState().getAttachments('thread-1').map(item => item.id)).toEqual(['shot-fail', 'doc-settings']))
  expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot")
  useChatAttachments.getState().setAttachments('thread-1', [])
})

it('浮窗收到 screenshot-pending 时提示截图失败原因', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.screenshotFailure = { message: '截图工具不可用' }
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)

  await waitFor(() => expect(h.screenshotListeners.length).toBeGreaterThanOrEqual(2))
  expect(h.toastError).toHaveBeenCalledWith("Couldn't take the screenshot")
  h.screenshotFailure = { message: '截图工具不可用' }
  act(() => h.screenshotListeners[0]?.({ payload: {} }))
  await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(2))
})

it('收件箱清理失效截图失败时仍导入正常截图并提示错误', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.captures = [{ id: 'healthy', path: '/run/healthy.png', provider: 'test', targetId: 'target-a' }]
  h.screenshotPending = async () => {
    h.screenshotFailure = { message: '已删除会话截图清理失败' }
    return h.captures
  }
  render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)

  await waitFor(() => expect(h.invocations).toContainEqual({
    command: 'screenshot_ack', args: { ids: ['healthy'] },
  }))
  expect(h.toastError).toHaveBeenCalledWith("Couldn't take the screenshot")
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY]))).toEqual([
    expect.objectContaining({ id: 'healthy', path: '/run/healthy.png', screenshot: true }),
  ])
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it.each([
  ['epoch 切换', false], ['epoch 切换', true], ['卸载', false], ['卸载', true],
] as const)('等待失效截图清理期间%s后不导入或 ACK 旧批次（失败=%s）', async (change, fails) => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const healthy = { id: 'healthy-after-discard', path: '/run/healthy-after-discard.png', provider: 'grim', sessionId: 'thread-2', targetId: 'target-a' }
  let resume!: () => void
  let reject!: (error: Error) => void
  const gate = new Promise<void>((resolve, fail) => { resume = resolve; reject = fail })
  h.screenshotDiscard = paths => paths.includes('/run/deleted-before-discard.png') ? gate : Promise.resolve()
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'deleted', targetId: 'target-a' } }))
  h.captures = [
    { id: 'deleted-before-discard', path: '/run/deleted-before-discard.png', provider: 'grim', sessionId: 'deleted', targetId: 'target-a' }, healthy,
  ]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.invocations).toContainEqual({ command: 'screenshot_discard', args: { paths: ['/run/deleted-before-discard.png'], cleanupOnly: true } }))
  if (change === 'epoch 切换') {
    h.captures = []
    h.runtimeEpoch = 'epoch-2'
    view.rerender(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
    await waitFor(() => expect(h.order.filter(command => command === 'screenshot_pending')).toHaveLength(3))
  } else view.unmount()
  const beforeResume = h.invocations.length
  const beforeNavigation = h.navigate.mock.calls.length
  await act(async () => {
    if (fails) reject(new Error('旧 Runtime 清理失败'))
    else resume()
    await gate.catch(() => {})
  })
  expect(h.invocations.slice(beforeResume).some(({ command }) => ['screenshot_ack', 'conversation_select_session'].includes(command))).toBe(false)
  expect(useChatAttachments.getState().attachmentsByThread).toEqual({})
  expect(h.navigate).toHaveBeenCalledTimes(beforeNavigation)
  expect(h.toastError).not.toHaveBeenCalledWith(expect.stringContaining('旧 Runtime 清理失败'))
  if (change === 'epoch 切换') {
    h.captures = [healthy]
    act(() => h.screenshotListener?.({ payload: {} }))
    await waitFor(() => expect(h.invocations).toContainEqual({ command: 'screenshot_ack', args: { ids: [healthy.id] } }))
    expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-2']))).toEqual([
      expect.objectContaining({ id: healthy.id, path: healthy.path, screenshot: true }),
    ])
  }
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it.each(['无新选择', '其它会话', '新草稿'])('ACK 期间删除最后截图会话仍保留有效截图和%s', async choice => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ threads: { 'thread-1': { id: 'thread-1' }, 'thread-2': { id: 'thread-2' }, chosen: { id: 'chosen' } } })
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  act(() => h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' }))
  h.screenshotAck = () => gate
  h.captures = [
    { id: 'kept-before-deleted', path: '/run/kept-before-deleted.png', provider: 'grim', sessionId: 'thread-2', targetId: 'target-a' },
    { id: 'deleted-last', path: '/run/deleted-last.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a' },
  ]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain('screenshot_ack'))
  act(() => {
    h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } })
    if (choice !== '无新选择') h.threads.setState({ currentThreadId: 'chosen', currentThreadTargetId: 'target-a' })
    if (choice === '新草稿') h.threads.setState({ currentThreadId: undefined, currentThreadTargetId: 'target-a' })
  })
  const afterDelete = h.invocations.length
  const afterDeleteNavigation = h.navigate.mock.calls.length
  await act(async () => { resume(); await gate })
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-2']))).toEqual([
    expect.objectContaining({ id: 'kept-before-deleted', path: '/run/kept-before-deleted.png', screenshot: true }),
  ])
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([])
  expect(h.threads.getState().currentThreadId).toBe(choice === '无新选择' ? 'thread-2' : choice === '其它会话' ? 'chosen' : undefined)
  expect(h.invocations.slice(afterDelete).some(call => call.command === 'conversation_select_session' && call.args?.sessionId === 'thread-1')).toBe(false)
  if (choice === '无新选择') {
    await waitFor(() => expect(h.navigate).toHaveBeenLastCalledWith({
      to: '/threads/$threadId', params: { threadId: 'thread-2' }, replace: true,
    }))
    expect(h.invocations.slice(afterDelete)).toContainEqual({
      command: 'conversation_select_session',
      args: { originWindow: 'voice-overlay', sessionId: 'thread-2', expectedTargetId: 'target-a' },
    })
  } else expect(h.navigate).toHaveBeenCalledTimes(afterDeleteNavigation)
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it.each(['pending', 'ack'] as const)('删除原生核实晚于截图 %s 回包时不迟到复活删除会话', async stage => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ threads: { 'thread-1': { id: 'thread-1' }, 'thread-2': { id: 'thread-2' } } })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  act(() => h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' }))
  let release!: () => void
  let confirm!: (deleted: boolean) => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const captures = [
    { id: 'valid-after-check', path: '/run/valid-after-check.png', provider: 'grim', sessionId: 'thread-2', targetId: 'target-a' },
    { id: 'deleted-after-check', path: '/run/deleted-after-check.png', provider: 'grim', sessionId: 'thread-1', targetId: 'target-a' },
  ]
  h.sessionDeleted = () => new Promise(resolve => { confirm = resolve })
  if (stage === 'pending') h.screenshotPending = async () => { await gate; return captures }
  else { h.captures = captures; h.screenshotAck = () => gate }
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain(stage === 'pending' ? 'screenshot_pending' : 'screenshot_ack'))
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(confirm).toBeDefined())
  const afterNotification = h.invocations.length
  const navigations = h.navigate.mock.calls.length
  await act(async () => { release(); await gate })
  expect(h.invocations.slice(afterNotification).some(call => call.command === 'conversation_select_session' && call.args?.sessionId === 'thread-1')).toBe(false)
  expect(h.navigate).toHaveBeenCalledTimes(navigations)
  await act(async () => confirm(true))
  await waitFor(() => expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/threads/$threadId', params: { threadId: 'thread-2' }, replace: true,
  }))
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([])
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-2'])).map(item => item.id)).toEqual(['valid-after-check'])
  view.unmount()
})

it('列表暂时缺项不清理截图，主窗口仅在删除成功通知后清理', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  resetScreenshotDiscardCache()
  h.sessionEvents = true
  const thread = { id: 'thread-1', metadata: { targetId: 'target-a' } }
  h.threads.setState({ threads: { 'thread-1': thread } })
  const key = JSON.stringify(['target-a', 'thread-1'])
  const shot = { id: 'list-kept', path: '/run/list-kept.png', name: 'list-kept.png', type: 'image' as const, screenshot: true }
  useChatAttachments.getState().setAttachments(key, [shot])
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('listen:screenshot-settings-changed'))
  await act(async () => { h.threads.setState({ threads: {} }); await Promise.resolve() })
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([shot])
  expect(h.invocations.some(call => call.command === 'screenshot_discard')).toBe(false)
  act(() => {
    h.threads.setState({ threads: { 'thread-1': thread } })
    h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } })
  })
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key)).toEqual([]))
  view.unmount()
})

it('关闭功能后重挂载仍清理收件箱截图而不重新导入', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.screenshotEnabled = false
  h.captures = [{ id: 'disabled-remount', path: '/run/disabled-remount.png', provider: 'grim', targetId: 'target-a' }]
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.order).toContain('screenshot_ack'))
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY]))).toEqual([])
  expect(h.invocations).toContainEqual({ command: 'screenshot_discard', args: { paths: ['/run/disabled-remount.png'], cleanupOnly: true } })
  view.unmount()
})

it('ACK 等待期间关闭功能并清完草稿后不再导航旧截图会话', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  resetScreenshotDiscardCache()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  h.threads.setState({ threads: { 'thread-2': { id: 'thread-2' } } })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  h.screenshotAck = () => gate
  h.captures = [{ id: 'disabled-ack', path: '/run/disabled-ack.png', provider: 'grim', targetId: 'target-a', sessionId: 'thread-2' }]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain('screenshot_ack'))
  act(() => { h.screenshotEnabled = false; h.screenshotSettingsListener?.({ payload: { enabled: false } }) })
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-2']))).toEqual([]))
  const beforeNavigation = h.navigate.mock.calls.length
  const beforeSelection = h.invocations.length
  await act(async () => { resume(); await gate })
  expect(h.navigate).toHaveBeenCalledTimes(beforeNavigation)
  expect(h.invocations.slice(beforeSelection).some(call => call.command === 'conversation_select_session')).toBe(false)
  view.unmount()
})

it('截图选择 IPC 等待期间用户改选会话后不被迟到空草稿导航覆盖', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  h.conversationSelect = args => args?.sessionId === undefined ? gate : Promise.resolve()
  h.captures = [{ id: 'late-select', path: '/run/late-select.png', provider: 'grim', targetId: 'target-a' }]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.invocations).toContainEqual({ command: 'conversation_select_session', args: expect.objectContaining({ sessionId: undefined }) }))
  act(() => h.threads.setState({ currentThreadId: 'chosen', currentThreadTargetId: 'target-a' }))
  const beforeNavigation = h.navigate.mock.calls.length
  await act(async () => { resume(); await gate })
  expect(h.threads.getState().currentThreadId).toBe('chosen')
  expect(h.navigate).toHaveBeenCalledTimes(beforeNavigation)
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it('epoch 切换和卸载释放截图、设置与会话删除监听器', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListeners).toHaveLength(2))
  const retired = [...h.eventUnlisteners.values()].flat()
  const oldSettings = h.screenshotSettingsListener!
  h.runtimeEpoch = 'epoch-2'
  view.rerender(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListeners).toHaveLength(2))
  for (const unlisten of retired) expect(unlisten).toHaveBeenCalledOnce()
  const shot = { id: 'new-effect', name: 'new.png', type: 'image' as const, path: '/run/new-effect.png', screenshot: true }
  useChatAttachments.getState().setAttachments('new-effect', [shot])
  await act(async () => { oldSettings({ payload: { enabled: false } }); await Promise.resolve() })
  expect(useChatAttachments.getState().getAttachments('new-effect')).toEqual([shot])
  view.unmount()
  for (const unlisten of [...h.eventUnlisteners.values()].flat()) expect(unlisten).toHaveBeenCalledOnce()
  expect(h.screenshotListeners).toEqual([])
  expect(h.screenshotSettingsListener).toBeUndefined()
  expect(h.threadDeletedListener).toBeUndefined()
  useChatAttachments.setState({ attachmentsByThread: {} })
})

it.each(['conversation-thread-deleted', 'screenshot-settings-changed', 'screenshot-pending'])('卸载后才注册完成的 %s 监听器立即释放', async name => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  h.listenGate = event => event === name ? gate : Promise.resolve()
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.eventUnlisteners.get(name)).toHaveLength(1))
  view.unmount()
  await act(async () => { resume(); await gate })
  for (const unlisten of [...h.eventUnlisteners.values()].flat()) expect(unlisten).toHaveBeenCalledOnce()
})
