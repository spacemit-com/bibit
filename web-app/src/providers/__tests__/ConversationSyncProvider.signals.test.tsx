import { h } from './conversation-sync-harness'
import React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { ConversationSyncProvider } from '@/providers/ConversationSyncProvider'
import { NEW_THREAD_ATTACHMENT_KEY, useChatAttachments } from '@/hooks/useChatAttachments'
import { resetScreenshotDiscardCache } from '@/lib/screenshot-drafts'

it('设置读取失败时不删除未确认的截图，恢复读取后仍可导入', async () => {
  vi.clearAllMocks()
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const capture = { id: 'status-unavailable', path: '/run/status-unavailable.png', provider: 'grim', targetId: 'target-a' }
  h.captures = [capture]
  h.screenshotStatus = vi.fn().mockRejectedValue(new Error('设置暂不可用'))
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListeners).toHaveLength(2))
  await act(async () => { await Promise.resolve() })
  expect(h.captures).toEqual([capture])
  expect(h.invocations.some(call => call.command === 'screenshot_discard')).toBe(false)
  h.screenshotStatus = undefined
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.captures).toEqual([]))
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY]))).toEqual([
    expect.objectContaining({ id: capture.id, screenshot: true }),
  ])
  view.unmount()
  useChatAttachments.setState({ attachmentsByThread: {} })
})


it.each(['main', 'voice-overlay'] as const)('伪造删除和关闭事件不删除 %s 的有效截图', async windowLabel => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = windowLabel
  h.sessionEvents = true
  h.sessionDeleted = async () => false
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  const key = JSON.stringify(['target-a', 'thread-1'])
  const draft = { id: 'valid-event-proof', name: 'valid.png', type: 'image' as const,
    path: '/run/valid-event-proof.png', screenshot: true }
  useChatAttachments.getState().setAttachments(key, [draft])
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotSettingsListener).toBeDefined())
  await waitFor(() => expect(h.order).toContain('desktop_integration_status'))
  const readCount = h.order.filter(command => command === 'desktop_integration_status').length
  act(() => {
    h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } })
    h.screenshotSettingsListener?.({ payload: { enabled: false } })
  })
  await act(async () => { await Promise.resolve() })
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([draft])
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  await waitFor(() => expect(h.order.filter(command => command === 'desktop_integration_status').length).toBeGreaterThan(readCount))
  expect(h.invocations).toContainEqual({ command: 'screenshot_session_deleted',
    args: { sessionId: 'thread-1', targetId: 'target-a' } })
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([draft])
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  expect(h.invocations.some(call => call.command === 'screenshot_discard')).toBe(false)
  view.unmount()
})

it('删除核实回包在卸载后不清理截图或导航', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  let confirm!: (deleted: boolean) => void
  h.sessionDeleted = () => new Promise(resolve => { confirm = resolve })
  const key = JSON.stringify(['target-a', 'thread-1'])
  const draft = { id: 'late-delete-check', name: 'late.png', type: 'image' as const,
    path: '/run/late-delete-check.png', screenshot: true }
  useChatAttachments.getState().setAttachments(key, [draft])
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(confirm).toBeDefined())
  view.unmount()
  const navigations = h.navigate.mock.calls.length
  await act(async () => confirm(true))
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([draft])
  expect(h.navigate.mock.calls).toHaveLength(navigations)
  expect(h.invocations.some(call => call.command === 'screenshot_discard')).toBe(false)
})

it.each(['pending', 'failure'] as const)('设置核实晚于 %s 回包时保留有效截图并在核实后导入', async stage => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  const capture = { id: 'settings-in-flight', path: '/run/settings-in-flight.png', provider: 'grim', targetId: 'target-a' }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let confirm!: (status: { screenshot: { enabled: boolean } }) => void
  const statusGate = new Promise<{ screenshot: { enabled: boolean } }>(resolve => { confirm = resolve })
  if (stage === 'pending') h.screenshotPending = async () => { await gate; return [capture] }
  else { h.captures = [capture]; h.screenshotFailureRead = async () => { await gate; return null } }
  h.order.length = 0
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain(stage === 'pending' ? 'screenshot_pending' : 'screenshot_failure'))
  h.screenshotStatus = () => statusGate
  act(() => h.screenshotSettingsListener?.({ payload: { enabled: true } }))
  await act(async () => { release(); await gate })
  expect(h.invocations.some(call => call.command === 'screenshot_discard')).toBe(false)
  expect(h.order).not.toContain('screenshot_ack')
  await act(async () => confirm({ screenshot: { enabled: true } }))
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY]))).toEqual([
    expect.objectContaining({ id: capture.id }),
  ]))
  view.unmount()
})

it('删除成功清理首页分区中已绑定该Session的截图，不影响其它草稿', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.sessionEvents = true
  const key = JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY])
  const shot = { id: 'bound-home', name: 'home.png', type: 'image' as const, screenshot: true, path: '/run/bound-home.png', screenshotSessionId: 'thread-1' }
  const other = { ...shot, id: 'other', path: '/run/other.png', screenshotSessionId: 'thread-2' }
  useChatAttachments.getState().setAttachments(key, [shot, other])
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.threadDeletedListener).toBeDefined())
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key)).toEqual([other]))
  expect(h.invocations).toContainEqual({ command: 'screenshot_discard', args: { paths: [shot.path] } })
  view.unmount()
})

it('epoch重建订阅时清理旧target截图，失败项保留，新target草稿不动', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotSettingsListener).toBeDefined())
  const oldKey = JSON.stringify(['target-old', 'thread-old'])
  const currentKey = JSON.stringify(['target-a', 'thread-1'])
  const old = { id: 'old', name: 'old.png', type: 'image' as const, screenshot: true, path: '/run/old.png' }
  const failed = { ...old, id: 'failed', path: '/run/failed.png' }
  const current = { ...old, id: 'current', path: '/run/current.png' }
  useChatAttachments.getState().setAttachments(oldKey, [old, failed])
  useChatAttachments.getState().setAttachments(currentKey, [current])
  h.discardFailures.add(failed.path)
  await act(async () => { h.runtimeEpoch = 'next-epoch'; view.rerender(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>) })
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(oldKey)).toEqual([failed]))
  expect(useChatAttachments.getState().getAttachments(currentKey)).toEqual([current])
  expect(h.toastError).toHaveBeenCalled()
  view.unmount()
})

it('删除核实失败时不导入或ACK该Session，后续唤醒核实恢复', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  h.sessionDeleted = async () => { throw new Error('删除核实暂不可用') }
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(h.toastError).toHaveBeenCalled())
  const before = h.invocations.length
  h.captures = [{ id: 'unverified-delete', path: '/run/unverified-delete.png', provider: 'grim', targetId: 'target-a', sessionId: 'thread-1' }]
  act(() => h.screenshotListener?.({ payload: {} }))
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  expect(h.invocations.slice(before).some(call => call.command === 'screenshot_ack' || call.command === 'conversation_select_session')).toBe(false)
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([])
  h.sessionDeleted = async () => true
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.captures).toEqual([]))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  view.unmount()
})

it('放弃其它target的收件箱截图使用只清理模式，删除失败不ACK', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const capture = { id: 'abandoned', path: '/run/abandoned.png', provider: 'grim', targetId: 'target-old' }
  h.captures = [capture]
  h.discardFailures.add(capture.path)
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.toastError).toHaveBeenCalled())
  expect(h.invocations).toContainEqual({ command: 'screenshot_discard', args: { paths: [capture.path], cleanupOnly: true } })
  expect(h.captures).toEqual([capture])
  expect(h.order).not.toContain('screenshot_ack')
  expect(useChatAttachments.getState().attachmentsByThread).toEqual({})
  view.unmount()
})

it('截图ACK等待期间用户开始新录音，迟到回包不切换输入或会话', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const { useVoiceInputStore } = await import('@/stores/voice-input-store')
  useVoiceInputStore.setState({ mode: 'keyboard', phase: 'idle', pending: [], readyId: undefined })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  h.screenshotAck = () => gate
  h.captures = [{ id: 'before-recording', path: '/run/before-recording.png', provider: 'grim', targetId: 'target-a' }]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain('screenshot_ack'))
  act(() => useVoiceInputStore.setState({ mode: 'voice', phase: 'listening' }))
  const before = h.invocations.length
  const navigations = h.navigate.mock.calls.length
  await act(async () => { release(); await gate })
  expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'voice', phase: 'listening' })
  expect(h.invocations.slice(before).some(call => call.command === 'conversation_select_session')).toBe(false)
  expect(h.navigate).toHaveBeenCalledTimes(navigations)
  expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY]))).toEqual([
    expect.objectContaining({ id: 'before-recording' }),
  ])
  view.unmount()
})

it('原生拒绝主窗口会话选择时返回错误ACK并保留当前输入和附件', async () => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.handoffListener).toBeDefined())
  const draft = '当前窗口未提交正文'
  h.prompt.setState({ prompt: draft })
  const key = JSON.stringify(['target-a', NEW_THREAD_ATTACHMENT_KEY])
  const shot = { id: 'keep-handoff', name: 'keep.png', type: 'image' as const, path: '/run/keep.png', screenshot: true }
  useChatAttachments.getState().setAttachments(key, [shot])
  h.conversationSelect = async () => { throw new Error('会话已删除') }
  act(() => h.handoffListener?.({ payload: { id: 'rejected-selection', sessionId: 'deleted', targetId: 'target-a', runtimeEnabled: true,
    draft: '外部交接正文', attachments: [] } }))
  await waitFor(() => expect(h.emitTo).toHaveBeenCalledWith('voice-overlay', 'voice-overlay-handoff-ack', {
    id: 'rejected-selection', error: expect.stringContaining('The main window could not open the target conversation'),
  }))
  expect(h.emitTo).not.toHaveBeenCalledWith('voice-overlay', 'voice-overlay-handoff-ack', { id: 'rejected-selection' })
  expect(h.prompt.getState().prompt).toBe(draft)
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([shot])
  expect(h.threads.getState().currentThreadId).not.toBe('deleted')
  view.unmount()
})

it.each(['ack', 'select'] as const)('删除核实在截图%s期间失败后，新的唤醒仍核实并退出旧会话', async stage => {
  h.reset()
  resetScreenshotDiscardCache()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  if (stage === 'ack') h.screenshotAck = () => gate
  else h.conversationSelect = () => gate
  const capture = { id: 'late-delete', path: '/run/late-delete.png', provider: 'grim', targetId: 'target-a', sessionId: 'thread-1' }
  h.captures = [capture]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(h.order).toContain(stage === 'ack' ? 'screenshot_ack' : 'conversation_select_session'))
  h.sessionDeleted = async () => { throw new Error('删除核实暂不可用') }
  act(() => h.threadDeletedListener?.({ payload: { sessionId: 'thread-1', targetId: 'target-a' } }))
  await waitFor(() => expect(h.toastError).toHaveBeenCalled())
  await act(async () => { release(); await gate })
  h.sessionDeleted = async () => true
  h.screenshotAck = undefined
  h.conversationSelect = undefined
  h.captures = []
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(JSON.stringify(['target-a', 'thread-1']))).toEqual([]))
  expect(h.threads.getState().currentThreadId).toBeUndefined()
  view.unmount()
})

it('新录音作废在途截图的原生选择，UI与原生都留在录音会话', async () => {
  h.reset()
  useConversationSyncStore.getState().reset()
  useChatAttachments.setState({ attachmentsByThread: {} })
  h.windowLabel = 'voice-overlay'
  h.sessionEvents = true
  const { useVoiceInputStore } = await import('@/stores/voice-input-store')
  useVoiceInputStore.setState({ mode: 'keyboard', phase: 'idle', pending: [], readyId: undefined })
  const view = render(<ConversationSyncProvider enabled><div /></ConversationSyncProvider>)
  await waitFor(() => expect(h.screenshotListener).toBeDefined())
  h.threads.setState({ currentThreadId: 'thread-1', currentThreadTargetId: 'target-a' })
  let request = 0
  let nativeSelected = 'thread-1'
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  h.conversationSelect = async args => {
    const current = ++request
    if (args?.sessionId === 'thread-2') await gate
    if (current === request) nativeSelected = args?.sessionId as string
  }
  h.captures = [{ id: 'other-session', path: '/run/other.png', provider: 'grim', sessionId: 'thread-2', targetId: 'target-a' }]
  act(() => h.screenshotListener?.({ payload: {} }))
  await waitFor(() => expect(request).toBe(1))
  act(() => useVoiceInputStore.setState({ mode: 'voice', phase: 'listening' }))
  await act(async () => { release(); await gate })
  expect(nativeSelected).toBe('thread-1')
  expect(h.threads.getState().currentThreadId).toBe('thread-1')
  expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'voice', phase: 'listening' })
  view.unmount()
})
