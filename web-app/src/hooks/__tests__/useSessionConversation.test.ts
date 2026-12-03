import { useVoiceSubmission } from '../useVoiceSubmission'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { SessionFeed } from '../useSessionFeed'

const h = vi.hoisted(() => ({ invoke: vi.fn(), toastError: vi.fn(), loadOlder: vi.fn(), observe: vi.fn(), feed: undefined as SessionFeed | undefined, epoch: 'e1', selection: {} as Record<string, unknown> }))
vi.mock('../useThreads', () => ({ useThreads: { setState: (value: object) => Object.assign(h.selection, value), getState: () => h.selection } }))
vi.mock('@/features/conversation/runtimePermissionController', () => ({ observeRuntimePermission: h.observe }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('sonner', () => ({ toast: { error: h.toastError } }))
vi.mock('@/stores/runtime-store', () => ({ useRuntimeStore: (select: any) => select({ runtimeEpoch: h.epoch, runtimeId: 'bianbu' }) }))
vi.mock('../useSessionFeed', () => ({ useSessionFeed: (_id: string, _epoch: string, enabled: boolean) => ({ feed: enabled ? h.feed : undefined, error: '', loadOlder: h.loadOlder, retry: vi.fn() }) }))
import { useSessionConversation } from '../useSessionConversation'
import { sessionUnread } from '../useSessionReadState'
import type { RuntimeSession } from '@/lib/runtime-contract'
import { usePrompt } from '../usePrompt'
import { sessionTitleKey, sessionTitleRequests } from '@/lib/session-title'
import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { saveSessionKnowledge } from '@/lib/session-knowledge'
import { useSessionExecutionStore } from '@/stores/session-execution-store'
import { useChatAttachments } from '@/hooks/useChatAttachments'
import { resetScreenshotDiscardCache } from '@/lib/screenshot-drafts'
import i18n from '@/i18n/setup'

beforeEach(() => {
  resetScreenshotDiscardCache()
  localStorage.clear()
  sessionStorage.clear()
  useChatAttachments.setState({ attachmentsByThread: {} })
  useSessionExecutionStore.setState({ executions: {} })
  sessionTitleRequests.clear()
  usePrompt.getState().resetPrompt()
  useConversationSyncStore.getState().reset()
  h.selection = {}
  h.loadOlder.mockReset().mockResolvedValue(true)
  h.observe.mockReset()
  h.toastError.mockReset()
  h.epoch = 'e1'
  h.feed = { targetId: 'target-a', runtimeEpoch: 'e1', sessionId: 's1', events: [], hiddenRunIds: [], baseSeq: 0, lastSeq: 0, hasMore: false, connectionStatus: 'connected' }
  h.invoke.mockReset().mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    return { accepted: true, status: 'claimed' }
  })
})

it('旧会话的全局模型缺失只显示配置引导，仍按明确未提交处理', async () => {
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit') throw {
      code: 'session_conflict', message: 'Raw diagnostics',
      details: { backendCode: 'global_model_required', httpStatus: 409, backendDetails: { agent_id: 'expert-1' } },
    }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {
    await expect(view.result.current.send('保留原消息')).rejects.toMatchObject({ submissionDefinite: true })
  })
  expect(view.result.current.error).toBe('')
  expect(view.result.current.pending).toEqual([expect.objectContaining({
    content: '保留原消息', status: 'failed', failure: expect.objectContaining({ fallback: 'chat:sessionGlobalModelRequired' })
  })])
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
})

it('发送端确认会话不存在时保留失败消息、禁用原样重试并释放本地忙碌状态', async () => {
  const originalInvoke = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') throw {
      code: 'run_failed', message: 's1',
      details: { backendCode: 'not_found', httpStatus: 404, backendDetails: {} },
    }
    return originalInvoke(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {
    await expect(view.result.current.send('保留未发送的消息')).rejects.toMatchObject({ submissionDefinite: true })
  })
  expect(view.result.current.pending).toEqual([expect.objectContaining({
    content: '保留未发送的消息', status: 'failed', retryUnavailable: true,
    failure: expect.objectContaining({ fallback: 'chat:sessionSendNotFound' }),
  })])
  expect(view.result.current.messages).toEqual([])
  expect(view.result.current.error).toBe('')
  expect(view.result.current.status).toBe('ready')
  expect(localStorage.getItem(`bibit:session-input:${JSON.stringify(['target-a', 's1'])}`)).toBeNull()
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
})

it('Runtime 执行视图报告运行中时，没有助手事件也保持 streaming', async () => {
  // 钩子阶段：Runtime 已认领但没有正文/思考事件，摘要帧是唯一的忙碌依据。
  h.feed = { ...h.feed!, summary: { sessions: [{ id: 's1', running: true, waiting: false, active_run_id: 'run-1' }] } }
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(view.result.current.status).toBe('streaming')
})

it('权威视图空闲且无未认领输入后回到 ready', async () => {
  h.feed = { ...h.feed!, summary: { sessions: [{ id: 's1', running: false, waiting: false, active_run_id: null }] } }
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(view.result.current.status).toBe('ready')
})

it('提交回执先到时不能释放仍在生成标题的窗口租约', async () => {
  let held = false
  let finishSubmit!: (value: unknown) => void
  let finishTitle!: () => void
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') {
      const duplicate = held
      held = true
      return { accepted: true, duplicate }
    }
    if (name === 'runtime_controller_release') { held = false; return }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit') return new Promise(resolve => { finishSubmit = resolve })
    if (name === 'runtime_session_generate_title') {
      await new Promise<void>(resolve => { finishTitle = resolve })
      if (!held) throw new Error('controller_required')
      return { accepted: true }
    }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  let sending!: Promise<unknown>
  await act(async () => { sending = view.result.current.send('并发标题验证') })
  const input = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  h.feed = { ...h.feed!, events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: input.messageId, content: input.content } }] }
  view.rerender()
  await act(async () => {})
  await act(async () => { finishSubmit({ accepted: true, status: 'claimed' }); await sending })
  const heldDuringTitle = held
  await act(async () => { finishTitle() })
  expect(heldDuringTitle).toBe(true)
  expect(held).toBe(false)
})

it('首条输入持久化后生成标题；重开不重复生成', async () => {
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => view.result.current.send('给项目起名'))
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_generate_title')).toBe(false)
  const input = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  h.feed = { ...h.feed!, events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: input.messageId, content: input.content } }] }
  view.rerender()
  await act(async () => {})
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_generate_title', { expectedTargetId: 'target-a', sessionId: 's1', messageId: input.messageId, content: input.content })
  view.unmount()
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_generate_title')).toHaveLength(1)
})

it('手动改名标记阻止迟到输入事件触发自动标题', async () => {
  localStorage.setItem(sessionTitleKey('target-a', 's1'), JSON.stringify({ messageId: 'm1', content: '首条消息', manual: true }))
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'm1', content: '首条消息' } }]
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_generate_title')).toBe(false)
})

it('首条消息仅在绑定目标发送一次，接受后清理暂存', async () => {
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-1', text: '首页消息' }))
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  view.rerender()
  await act(async () => {})
  const calls = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(calls).toHaveLength(1)
  expect(calls[0][1].request).toMatchObject({ targetId: 'target-a', sessionId: 's1', messageId: 'first-1', content: '首页消息' })
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  expect(usePrompt.getState().prompt).toBe('')
})

it('新会话首条输入携带已确认上传的截图引用，不丢图片', async () => {
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-shot', text: '看这张图',
    files: [{ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }] }))
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_submit', { request: expect.objectContaining({
    sessionId: 's1', content: '看这张图', attachments: [{ filePath: 'attachments/shot.png', fileName: 'shot.png', fileType: 'image' }],
  }) })
})

it.each([
  { targetId: 'target-b', sessionId: 's1', messageId: 'first-1', text: '其他目标' },
  { text: '未绑定的旧输入' },
])('不自动发送其他目标或未绑定的首条消息 %j', async payload => {
  sessionStorage.setItem('initial-message-s1', JSON.stringify(payload))
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
  expect(sessionStorage.getItem('initial-message-s1')).not.toBeNull()
})

it('首条消息回执丢失后重开保留草稿，手动重试使用原 ID', async () => {
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-1', text: '首页消息' }))
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit') throw new Error('回执丢失')
  })
  const first = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  first.unmount()
  const second = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
  expect(usePrompt.getState().prompt).toBe('首页消息')
  expect(sessionStorage.getItem('initial-message-s1')).not.toBeNull()
  await act(async () => { await expect(second.result.current.send('首页消息')).rejects.toThrow('回执丢失') })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit').map(([, args]) => args.request)
  expect(requests[0]).toEqual(requests[1])
})

it.each(['下一次正文', ''])('首发交接保留上传期间的新草稿 %j，发送回执不清空它', async content => {
  localStorage.setItem('bibit:session-draft:["target-a","s1"]', JSON.stringify({ content, draftToken: 'next-draft' }))
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-1', text: '本次正文', preserveDraft: true }))
  renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(true))
  await act(async () => {})
  expect(usePrompt.getState()).toMatchObject({ prompt: content, draftToken: 'next-draft' })
  expect(JSON.parse(localStorage.getItem('bibit:session-draft:["target-a","s1"]')!)).toEqual({ content, draftToken: 'next-draft' })
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request.content).toBe('本次正文')
})

it('首条消息已有持久化事件时只清暂存，不再次发送', async () => {
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-1', text: '首页消息' }))
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'first-1', content: '首页消息' } }]
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
})

it('禁用时不发送命令；会话或 epoch 不匹配时不暴露消息', async () => {
  const { result, rerender } = renderHook(({ enabled }) => useSessionConversation('s1', enabled), { initialProps: { enabled: false } })
  await act(async () => {})
  expect(h.invoke).not.toHaveBeenCalled()
  h.feed = { ...h.feed!, sessionId: 'old', events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'old', content: '旧消息' } }] }
  rerender({ enabled: true })
  expect(result.current.messages).toEqual([])
  expect(result.current.ready).toBe(false)
})

it('未知回执原样重试复用 message ID，成功后同内容可作为新消息', async () => {
  let failed = true
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit' && failed) { failed = false; throw new Error('回执丢失') }
    return { accepted: true, status: 'claimed' }
  })
  const { result, rerender } = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => { await expect(result.current.send('测试', undefined, [], ['skill-1', 'skill-1'])).rejects.toThrow('回执丢失') })
  h.epoch = 'e2'
  h.feed = { ...h.feed!, runtimeEpoch: 'e2' }
  rerender()
  await act(async () => {})
  await act(async () => { expect(await result.current.send('测试', undefined, [], ['skill-2'])).toEqual({ skillIds: ['skill-1'], attachmentFilePaths: [] }) })
  const submitted = () => h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit').map(([, args]) => args.request)
  expect(submitted()[0]).toEqual(submitted()[1])
  expect(submitted()[0]).toMatchObject({ targetId: 'target-a', sessionId: 's1', content: '测试', skillIds: ['skill-1'] })
  await act(async () => { await result.current.send('测试', undefined, [], ['skill-2']) })
  expect(submitted()[2].skillIds).toEqual(['skill-2'])
  expect(submitted()[2].messageId).not.toBe(submitted()[0].messageId)
})

it('仅确定未提交的发送错误标记 submissionDefinite', async () => {
  const run = async (mode: 'definite' | 'unknown') => {
    h.invoke.mockReset()
    h.invoke.mockImplementation(async (name: string) => {
      if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
      if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
      if (name === 'runtime_session_submit') {
        if (mode === 'unknown') throw new Error('回执丢失')
        return { accepted: false, status: 'rejected' }
      }
      return { accepted: true, status: 'claimed' }
    })
    const view = renderHook(() => useSessionConversation('s1', true))
    await act(async () => {})
    let cause: Record<string, unknown> | undefined
    await act(async () => { await view.result.current.send('测试').catch(error => { cause = error as Record<string, unknown> }) })
    view.unmount()
    return cause
  }
  expect((await run('definite'))?.submissionDefinite).toBe(true)
  expect((await run('unknown'))?.submissionDefinite).toBeUndefined()
})

it('附件引用随未知回执持久化，重试沿用原引用和 message ID', async () => {
  let failed = true
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit' && failed) { failed = false; throw new Error('回执丢失') }
    return { accepted: true, status: 'claimed' }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => {
    await expect(view.result.current.send('读取附件', undefined, [{ filePath: 'attachments/a.txt' }])).rejects.toThrow('回执丢失')
  })
  await act(async () => { await view.result.current.send('读取附件') })
  const requests = h.invoke.mock.calls
    .filter(([name]) => name === 'runtime_session_submit')
    .map(([, args]) => args.request)
  expect(requests).toHaveLength(2)
  expect(requests[1]).toEqual(requests[0])
  expect(requests[0]).toMatchObject({
    messageId: expect.any(String),
    attachments: [{ filePath: 'attachments/a.txt' }],
  })
})

it('提交前按 workspace 路径去重附件引用', async () => {
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    return { accepted: true, status: 'claimed' }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => {
    await view.result.current.send('读取附件', undefined, [
      { filePath: 'attachments/a.txt' },
      { filePath: 'attachments/a.txt' },
    ])
  })

  const request = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')?.[1].request
  expect(request.attachments).toEqual([{ filePath: 'attachments/a.txt' }])
})

it('从 Session 投影正文并按当前 Run 取消，不调用旧 Run 发送接口', async () => {
  h.feed!.events = [{ seq: 1, time: 1, type: 'assistant/text.delta', run_id: 'r1', data: { text: '正在输出' } }]
  const { result } = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(result.current.messages[0].parts).toContainEqual(expect.objectContaining({ type: 'text', text: '正在输出' }))
  expect(result.current.status).toBe('streaming')
  await act(async () => { await result.current.stop() })
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_cancel', { sessionId: 's1', runId: 'r1', expectedTargetId: 'target-a' })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_run_start')).toBe(false)
})

it.each([['reject', 'deny'], ['approve', 'allow_once']] as const)('恢复审批时遵守服务端允许的决定，并显示解决结果 %s', async (decision, expectedDecision) => {
  h.feed!.events = [{ seq: 1, time: 1788600000, type: 'approval/requested', run_id: 'r1', data: {
    approval_id: 'approval-1', tool_call_id: 'tool-1', title: '文件访问',
    actions: [{ kind: 'filesystem', name: 'read', allowed_decisions: ['reject'], arguments: { path: '/tmp/test', token: 'secret-value' } }],
  } }]
  const { result, rerender } = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.observe).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'target-a', sessionId: 's1', requestId: 'approval-1', runId: 'r1', canAllowOnce: false, canDeny: true, status: 'pending' }))
  expect(h.observe.mock.calls[0][0].actions[0].summary).not.toContain('secret-value')
  expect(result.current.messages[0].parts[0]).toMatchObject({ type: 'data-runtime-permission', data: h.observe.mock.calls[0][0] })
  await act(async () => { await expect(result.current.send('继续')).rejects.toThrow('Wait for the approval to be resolved') })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
  h.feed = { ...h.feed!, events: [...h.feed!.events, { seq: 2, time: 1788600001, type: 'approval/resolved', run_id: 'r1', data: { approval_id: 'approval-1', decision } }] }
  rerender()
  await act(async () => {})
  expect(h.observe).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'approval-1', status: 'resolved', decision: expectedDecision }))
  expect(result.current.messages[0].parts[0]).toMatchObject({ type: 'data-runtime-permission', data: h.observe.mock.calls.at(-1)![0] })
  expect(result.current.waiting).toBe(false)
})

it('草稿跨重开恢复，按目标隔离，导航造成的清空不能覆盖旧会话草稿', async () => {
  const first = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  act(() => usePrompt.getState().setPrompt('目标 A 草稿'))
  h.selection.currentThreadId = 's2'
  act(() => usePrompt.getState().setPrompt(''))
  first.unmount()
  const next = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('目标 A 草稿')
  h.feed = { ...h.feed!, targetId: 'target-b' }
  next.rerender()
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('')
  act(() => usePrompt.getState().setPrompt('目标 B 草稿'))
  h.feed = { ...h.feed!, targetId: 'target-a' }
  next.rerender()
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('目标 A 草稿')
})

it('窗口同步草稿在 Session 页面挂载时优先于本地旧值并持久化', async () => {
  const key = 'bibit:session-draft:["target-a","s1"]'
  localStorage.setItem(key, JSON.stringify({ content: '旧草稿' }))
  useConversationSyncStore.setState({ drafts: { s1: '你好，我是语音自测' } })

  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})

  expect(usePrompt.getState().prompt).toBe('你好，我是语音自测')
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ content: '你好，我是语音自测', draftToken: expect.any(String) })
})


it('历史操作缺少前页目标时先加载依赖，不显示错误分支且不允许发送', async () => {
  const change = { seq: 5, time: 5, type: 'conversation/changed', data: {
    action: 'edit', operation_id: 'edit', message_id: 'u', content: '修订问题' } }
  h.feed = { ...h.feed!, baseSeq: 5, lastSeq: 5, hasMore: true, events: [change] }
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.loadOlder).toHaveBeenCalledTimes(1)
  expect(view.result.current.ready).toBe(false)
  expect(view.result.current.messages).toEqual([])
  view.rerender()
  await act(async () => {})
  expect(h.loadOlder).toHaveBeenCalledTimes(1)
  h.feed = { ...h.feed!, baseSeq: 0, hasMore: false, events: [
    { seq: 0, time: 0, type: 'user/message', run_id: 'r', data: { message_id: 'u', content: '原问题' } }, change] }
  view.rerender()
  await act(async () => {})
  expect(view.result.current.ready).toBe(true)
  expect(view.result.current.messages[0].parts).toContainEqual({ type: 'text', text: '修订问题' })
})

it('生成缺少历史操作时补页，加载失败不循环请求或发送', async () => {
  h.loadOlder.mockResolvedValue(false)
  h.feed = { ...h.feed!, baseSeq: 8, lastSeq: 9, hasMore: true, events: [
    { seq: 8, time: 8, type: 'user/message', run_id: 'r2', data: { message_id: 'u', content: '原问题',
      request: { metadata: { history_operation_id: 'continue-op' } } } },
    { seq: 9, time: 9, type: 'run/completed', run_id: 'r2', data: { content: '新增正文' } }] }
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await expect(view.result.current.send('不能误发')).rejects.toThrow('Session is not ready yet')
  view.rerender()
  await act(async () => {})
  expect(h.loadOlder).toHaveBeenCalledTimes(1)
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
  expect(view.result.current.messages).toEqual([])
  h.feed = { ...h.feed!, hasMore: false }
  view.rerender()
  expect(view.result.current.error).toContain('has no history action')
  expect(view.result.current.ready).toBe(false)
})

it('历史命令未知回执重开后复用操作 ID，原事件确认后清理', async () => {
  h.feed = { ...h.feed!, lastSeq: 99, events: [
    { seq: 0, time: 0, type: 'user/message', run_id: 'r', data: { message_id: 'u', content: '原问题' } },
    { seq: 2, time: 2, type: 'run/completed', run_id: 'r', data: { content: '回答' } }] }
  h.invoke.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_history') throw new Error('连接中断')
    return { accepted: true }
  })
  let view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => { await expect(view.result.current.changeHistory('edit', 'u', '新问题')).rejects.toThrow() })
  const first = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_history')![1].request
  expect(first).toMatchObject({ targetId: 'target-a', sessionId: 's1', expectedSeq: 2, action: 'edit', messageId: 'u', content: '新问题' })
  view.unmount()
  view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(view.result.current.pendingHistory?.operationId).toBe(first.operationId)
  await act(async () => { await expect(view.result.current.retryHistory()).rejects.toThrow() })
  const calls = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_history')
  expect(calls[1][1].request).toEqual(first)
  h.feed = { ...h.feed!, lastSeq: 3, events: [...h.feed!.events, { seq: 3, time: 3, type: 'conversation/changed', data: {
    operation_id: first.operationId, action: 'edit', message_id: 'u', content: '新问题' } }] }
  view.rerender()
  await act(async () => {})
  expect(localStorage.getItem('bibit:session-history:' + JSON.stringify(['target-a', 's1']))).toBeNull()
})

it('历史事件先确认后网络才报错时保留成功结果', async () => {
  h.feed = { ...h.feed!, events: [{ seq: 0, time: 0, type: 'user/message', run_id: 'r', data: { message_id: 'u', content: '原问题' } }] }
  let rejectRequest!: (error: Error) => void
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_history') return new Promise((_resolve, reject) => { rejectRequest = reject })
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  let pending!: Promise<void>
  await act(async () => { pending = view.result.current.changeHistory('edit', 'u', '修订') })
  const request = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_history')![1].request
  h.feed = { ...h.feed!, events: [...h.feed!.events, { seq: 1, time: 1, type: 'conversation/changed', data: {
    operation_id: request.operationId, action: 'edit', message_id: 'u', content: '修订' } }] }
  view.rerender()
  await act(async () => { rejectRequest(new Error('迟到的网络错误')); await pending })
  expect(view.result.current.error).toBe('')
  expect(view.result.current.pendingHistory).toBeNull()
  expect(view.result.current.messages[0].parts).toContainEqual({ type: 'text', text: '修订' })
})

it('版本切换提交相邻版本 ID，越界不提交', async () => {
  h.feed = { ...h.feed!, events: [
    { seq: 0, time: 0, type: 'user/message', data: { message_id: 'u', content: '原问题' } },
    { seq: 1, time: 1, type: 'conversation/changed', data: { operation_id: 'edit', action: 'edit', message_id: 'u', content: '修订' } }] }
  h.invoke.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_history') return { accepted: true, operationId: args.request.operationId }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  expect(view.result.current.versions['history:edit']).toMatchObject({ index: 2, count: 2 })
  await act(async () => view.result.current.switchVersion('history:edit', 1))
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_history')).toBe(false)
  await act(async () => view.result.current.switchVersion('history:edit', -1))
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_history')![1].request).toMatchObject({ action: 'switch_version', messageId: 'u' })
})

it('旧首页知识标记被忽略，保留输入ID并原样提交正文', async () => {
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'knowledge_retrieve') return { status: 'succeeded', data: { code: 0, data: { chunks: [{ id: 'c1', content: '测试参考内容', document_id: 'd1', document_keyword: '手册' }] } } }
    return fallback(name, args)
  })
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'kb-first', text: '问题', enableKnowledge: true }))
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  const request = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  expect(request.messageId).toBe('kb-first')
  expect(request.content).toBe('问题')
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: request.messageId, content: request.content } }]
  view.unmount()
  const restored = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(restored.result.current.messages[0].parts).toContainEqual({ type: 'text', text: '问题' })
  expect(restored.result.current.messages[0].metadata).not.toHaveProperty('knowledgeContext')
})

it('截图首次发送收到接受回执后才删除本地截图，提交期间保留草稿', async () => {
  const filePath = 'attachments/0123456789abcdef0123456789abcdef.png'
  const key = JSON.stringify(['target-a', 's1'])
  useChatAttachments.getState().setAttachments(key, [{ id: 'shot-1', name: 'shot.png', type: 'image', screenshot: true,
    path: '/run/shot.png', filePath, screenshotSessionId: 's1' }])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-shot',
    text: '查看截图', files: [{ filePath, fileName: 'shot.png', fileType: 'image' }] }))
  const fallback = h.invoke.getMockImplementation()!
  let accept!: (receipt: unknown) => void
  h.invoke.mockImplementation(async (name, args) => name === 'runtime_session_submit'
    ? new Promise(resolve => { accept = resolve }) : fallback(name, args))
  renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(accept).toBeDefined())
  expect(useChatAttachments.getState().getAttachments(key)).toHaveLength(1)
  expect(h.invoke.mock.calls.some(([name]) => name === 'screenshot_discard')).toBe(false)
  await act(async () => accept({ accepted: true, status: 'claimed' }))
  await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('screenshot_discard', { paths: ['/run/shot.png'] }))
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([])
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
})

it('首发截图 unknown 保留原批次锁定与重试正文，不消费后来新增的图', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/initial.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'initial', name: 'initial.png', type: 'image', screenshot: true,
    path: '/run/initial.png', filePath, screenshotSessionId: 's1', submitted: true }])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'initial-message',
    text: '原正文', files: [{ filePath, fileName: 'initial.png', fileType: 'image' }] }))
  const fallback = h.invoke.getMockImplementation()!
  let submissions = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit' && ++submissions === 1) throw new Error('回执未知')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(view.result.current.pending[0]?.status).toBe('unknown'))
  expect(useChatAttachments.getState().getAttachments(key)[0]).toMatchObject({
    submitted: false, screenshotPendingMessageId: 'initial-message', unknownRetryContent: '原正文',
  })
  useChatAttachments.getState().setAttachments(key, current => [...current,
    { id: 'new', name: 'new.png', type: 'image', screenshot: true, path: '/run/new.png', filePath: 'attachments/new.png' }])
  await act(async () => { await view.result.current.send('原正文', undefined, [{ filePath: 'attachments/new.png' }]) })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit').map(([, args]) => args.request)
  expect(requests[1]).toEqual(requests[0])
  await waitFor(() => expect(useChatAttachments.getState().getAttachments(key).map(item => item.id)).toEqual(['new']))
  expect(h.invoke.mock.calls.filter(([name]) => name === 'screenshot_discard').map(([, args]) => args.paths)).toEqual([['/run/initial.png']])
})

it('首发明确拒绝后恢复原图编辑和发送，重开不自动重放被拒绝的首发', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/initial.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'initial', name: 'initial.png', type: 'image', screenshot: true,
    path: '/run/initial.png', filePath, screenshotSessionId: 's1', submitted: true }])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'initial-message',
    text: '原正文', files: [{ filePath }] }))
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') throw { code: 'input_rejected', message: '明确拒绝' }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(view.result.current.pending[0]?.status).toBe('failed'))
  expect(useChatAttachments.getState().getAttachments(key)[0]).toMatchObject({ submitted: false })
  expect(useChatAttachments.getState().getAttachments(key)[0].unknownRetryContent).toBeUndefined()
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  view.unmount()
  const reopened = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
  h.invoke.mockImplementation(fallback)
  const editable = useChatAttachments.getState().getAttachments(key).filter(item => !item.submitted)
  await act(async () => reopened.result.current.send('修改后的正文', undefined, editable.map(item => ({ filePath: item.filePath! }))))
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')[1][1].request).toMatchObject({
    content: '修改后的正文', attachments: [{ filePath }],
  })
})

it.each([
  ['agent_model_required', 'agentModelRequiredHint'],
  ['global_model_required', 'sessionGlobalModelRequired'],
])('首条消息提交后收到 %s，保留原草稿并可在同一会话重试', async (backendCode, hint) => {
  const key = JSON.stringify(['target-a', 's1'])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'initial-message', text: '原始问题' }))
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') throw { code: 'session_conflict', details: { httpStatus: 409, backendCode } }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(view.result.current.error).toBe(i18n.t(`chat:${hint}`)))
  expect(view.result.current.pending).toEqual([])
  expect(usePrompt.getState().prompt).toBe('原始问题')
  expect(JSON.parse(localStorage.getItem(`bibit:session-draft:${key}`)!).content).toBe('原始问题')
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  expect(localStorage.getItem(`bibit:session-input:${key}`)).toBeNull()
  view.unmount()
  const reopened = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('原始问题')
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
  h.invoke.mockImplementation(fallback)
  await act(async () => { await reopened.result.current.send('原始问题') })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit').map(([, args]) => args.request)
  expect(requests).toHaveLength(2)
  for (const request of requests) expect(request).toMatchObject({ targetId: 'target-a', sessionId: 's1', content: '原始问题' })
  expect(usePrompt.getState().prompt).toBe('')
})

it.each([false, true])('会话页把拒绝绑定原消息并保留原 ID（有新草稿=%s）', async edited => {
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  const fallback = h.invoke.getMockImplementation()!
  let reject!: (error: unknown) => void
  h.invoke.mockImplementation(async (name, args) => name === 'runtime_session_submit'
    ? new Promise((_, fail) => { reject = fail }) : fallback(name, args))
  let outcome!: Promise<unknown>
  act(() => { outcome = view.result.current.send('原稿').catch(() => undefined) })
  await waitFor(() => expect(reject).toBeTypeOf('function'))
  if (edited) act(() => usePrompt.getState().setPrompt('下条消息的草稿'))
  await act(async () => {
    reject({ code: 'session_conflict', details: { httpStatus: 409, backendCode: 'global_model_required' } })
    await outcome
  })
  expect(usePrompt.getState().prompt).toBe(edited ? '下条消息的草稿' : '')
  expect(view.result.current.pending).toHaveLength(1)
  expect(view.result.current.status).toBe('ready')
  const failed = view.result.current.pending[0]
  expect(failed).toMatchObject({ content: '原稿', status: 'failed', failure: { fallback: 'chat:sessionGlobalModelRequired' } })
  h.invoke.mockImplementation(fallback)
  await act(async () => { await view.result.current.send('原稿', failed) })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit').map(([, args]) => args.request)
  expect(requests).toHaveLength(2)
  expect(requests[1]).toEqual(requests[0])
  expect(view.result.current.pending).toHaveLength(1)
  expect(usePrompt.getState().prompt).toBe(edited ? '下条消息的草稿' : '')
})

it('首页首发确定未发送时解锁原图并清除未知重试缓存', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/initial.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'initial', name: 'initial.png', type: 'image', screenshot: true,
    path: '/run/initial.png', filePath, submitted: true }])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'initial-not-sent',
    text: '原正文', files: [{ filePath }] }))
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') throw { details: { submissionState: 'not_sent' }, message: '尚未发送' }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(view.result.current.pending[0]?.status).toBe('failed'))
  expect(useChatAttachments.getState().getAttachments(key)[0]).toMatchObject({ submitted: false })
  expect(useChatAttachments.getState().getAttachments(key)[0].screenshotPendingMessageId).toBeUndefined()
  expect(useChatAttachments.getState().getAttachments(key)[0].unknownRetryContent).toBeUndefined()
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  expect(localStorage.getItem(`bibit:session-input:${key}`)).toBeNull()
})

it.each(['unmount', 'epoch'] as const)('首发明确拒绝在 %s 后到达仍解锁原会话截图，不影响新目标', async transition => {
  const key = JSON.stringify(['target-a', 's1'])
  const otherKey = JSON.stringify(['target-b', 's1'])
  const filePath = 'attachments/initial.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'initial', name: 'initial.png', type: 'image', screenshot: true,
    path: '/run/initial.png', filePath, submitted: true, screenshotPendingMessageId: 'initial-message' }])
  const other = { id: 'other', name: 'other.png', type: 'image' as const, screenshot: true, path: '/run/other.png' }
  useChatAttachments.getState().setAttachments(otherKey, [other])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'initial-message',
    text: '原正文', files: [{ filePath }] }))
  const fallback = h.invoke.getMockImplementation()!
  let reject!: (cause: unknown) => void
  h.invoke.mockImplementation(async (name, args) => name === 'runtime_session_submit'
    ? new Promise((_resolve, fail) => { reject = fail }) : fallback(name, args))
  const view = renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(reject).toBeDefined())
  await act(async () => {
    if (transition === 'unmount') view.unmount()
    else { h.epoch = 'e2'; view.rerender() }
  })
  await act(async () => reject({ code: 'input_rejected', message: '明确拒绝' }))
  expect(useChatAttachments.getState().getAttachments(key)[0]).toMatchObject({ submitted: false })
  expect(useChatAttachments.getState().getAttachments(key)[0].screenshotPendingMessageId).toBeUndefined()
  expect(useChatAttachments.getState().getAttachments(key)[0].unknownRetryContent).toBeUndefined()
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  expect(localStorage.getItem(`bibit:session-input:${key}`)).toBeNull()
  expect(useChatAttachments.getState().getAttachments(otherKey)).toEqual([other])
  expect(h.invoke.mock.calls.some(([name]) => name === 'screenshot_discard')).toBe(false)
})

it('已有会话失败消息原样重试接受后只清理一次截图，删除失败保留可清理草稿', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/retry-shot.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'shot-retry', name: 'retry.png', type: 'image', screenshot: true,
    path: '/run/retry.png', filePath, screenshotSessionId: 's1' }])
  const fallback = h.invoke.getMockImplementation()!
  let accepting = false
  h.invoke.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    if (name === 'runtime_session_submit' && !accepting) throw { code: 'input_rejected', message: '暂时失败' }
    if (name === 'runtime_session_submit' && accepting) return { accepted: true, status: 'claimed' }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => {
    await expect(view.result.current.send('查看截图', undefined, [{ filePath }])).rejects.toThrow('暂时失败')
  })
  const failed = view.result.current.pending.find(input => input.status === 'failed')!
  accepting = true
  await act(async () => { await view.result.current.send(failed.content, failed) })
  await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('screenshot_discard', { paths: ['/run/retry.png'] }))
  expect(h.invoke.mock.calls.filter(([name]) => name === 'screenshot_discard')).toHaveLength(1)
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([])
})

it('已有会话失败消息原样重试本地删除失败时保留截图且不改判已接受消息', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/retry-shot.png'
  useChatAttachments.getState().setAttachments(key, [{ id: 'shot-retry', name: 'retry.png', type: 'image', screenshot: true,
    path: '/run/retry.png', filePath, screenshotSessionId: 's1' }])
  const fallback = h.invoke.getMockImplementation()!
  let accepting = false
  h.invoke.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    if (name === 'runtime_session_submit' && !accepting) throw { code: 'input_rejected', message: '暂时失败' }
    if (name === 'runtime_session_submit' && accepting) return { accepted: true, status: 'claimed' }
    if (name === 'screenshot_discard') throw new Error('截图清理失败')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => {
    await expect(view.result.current.send('查看截图', undefined, [{ filePath }])).rejects.toThrow('暂时失败')
  })
  const failed = view.result.current.pending.find(input => input.status === 'failed')!
  accepting = true
  await act(async () => { await view.result.current.send(failed.content, failed) })
  await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot"))
  expect(view.result.current.error).toBe('')
  expect(useChatAttachments.getState().getAttachments(key)).toHaveLength(1)
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(2)
})

it('首次发送后逐张清理截图，单张删除失败只保留对应草稿', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const firstPath = 'attachments/first-shot.png'
  const secondPath = 'attachments/second-shot.png'
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-1', name: 'first.png', type: 'image', screenshot: true,
      path: '/run/first.png', filePath: firstPath, screenshotSessionId: 's1' },
    { id: 'shot-2', name: 'second.png', type: 'image', screenshot: true,
      path: '/run/second.png', filePath: secondPath, screenshotSessionId: 's1' },
  ])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-shots',
    text: '查看两张截图', files: [
      { filePath: firstPath, fileName: 'first.png', fileType: 'image' },
      { filePath: secondPath, fileName: 'second.png', fileType: 'image' },
    ] }))
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'screenshot_discard' && (args?.paths as string[]).includes('/run/second.png')) throw new Error('第二张清理失败')
    return fallback(name, args)
  })
  renderHook(() => useSessionConversation('s1', true))
  await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1))
  expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot")
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([
    expect.objectContaining({ id: 'shot-2', submitted: true }),
  ])
  const discards = h.invoke.mock.calls.filter(([name]) => name === 'screenshot_discard')
  expect(discards).toHaveLength(2)
  expect(discards.map(([, args]) => args.paths)).toEqual(expect.arrayContaining([['/run/first.png'], ['/run/second.png']]))
})

it('首发已接受但本地截图清理失败时提示错误并保留可删除的草稿，不误判发送失败', async () => {
  const key = JSON.stringify(['target-a', 's1'])
  const filePath = 'attachments/shot.png'
  useChatAttachments.getState().setAttachments(key, [
    { id: 'shot-1', name: 'shot.png', type: 'image', screenshot: true,
      path: '/run/shot.png', filePath, screenshotSessionId: 's1' },
    { id: 'doc-1', name: 'brief.txt', type: 'document', filePath: 'attachments/brief.txt' },
  ])
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'first-shot',
    text: '查看截图', files: [
      { filePath, fileName: 'shot.png', fileType: 'image' },
      { filePath: 'attachments/brief.txt', fileName: 'brief.txt', fileType: 'file' },
    ] }))
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'screenshot_discard') throw new Error('截图清理失败')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(useChatAttachments.getState().getAttachments(key)).toEqual([
    expect.objectContaining({ id: 'shot-1', submitted: true }),
  ])
  expect(h.toastError).toHaveBeenCalledWith("Couldn't remove the screenshot")
  expect(view.result.current.error).toBe('')
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
})

it('旧调用启用知识时服务离线也不阻断 Runtime 原文提交', async () => {
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'knowledge_retrieve') throw new Error('离线')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  usePrompt.setState({ prompt: '问题' })
  await act(async () => view.result.current.send('问题', undefined, [], [], true))
  expect(usePrompt.getState().prompt).toBe('')
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request.content).toBe('问题')
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
})

it('忽略旧知识标记，未知回执重试保持正文、ID、附件技能', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let retrieved = 0
  let submissions = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'knowledge_retrieve') return { status: 'succeeded', data: { code: 0, data: { chunks: [{ id: 'c1', content: `参考版本${++retrieved}`, document_id: 'd1', document_keyword: '手册' }] } } }
    if (name === 'runtime_session_submit' && ++submissions === 1) throw new Error('回执丢失')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => { await expect(view.result.current.send('问题', undefined, [{ filePath: 'attachments/a.txt' }], ['skill-a'], true)).rejects.toThrow('回执丢失') })
  await act(async () => view.result.current.send('问题', undefined, [], [], true))
  const calls = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(calls).toHaveLength(2)
  expect(calls[1][1].request).toEqual(calls[0][1].request)
  expect(calls[1][1].request).toMatchObject({ attachments: [{ filePath: 'attachments/a.txt' }], skillIds: ['skill-a'] })
  expect(retrieved).toBe(0)
  expect(calls[1][1].request.content).toBe('问题')
})

it.each(['stop', 'switch'] as const)('带旧知识标记等待控制权期间%s，回执到达后不能发送', async action => {
  const fallback = h.invoke.getMockImplementation()!
  let finish!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { finish = resolve })
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let request!: Promise<unknown>
  await act(async () => { request = view.result.current.send('问题', undefined, [], [], true).catch(error => error) })
  expect(view.result.current.messages.some(message => (message.metadata as any)?.knowledgeRetrieving)).toBe(false)
  await act(async () => {
    if (action === 'stop') await view.result.current.stop()
    else { h.epoch = 'e2'; view.rerender() }
  })
  await act(async () => { finish({ accepted: true, duplicate: false }); await request })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
})

it('知识库缓存不覆盖编辑后的正文，也不跨目标恢复引用', async () => {
  localStorage.setItem('bibit:session-knowledge:["target-a","s1","m1"]', JSON.stringify({
    version: 1, originalInput: '原问题', question: '原问题', prompt: '旧正文参考',
    context: { type: 'knowledge_retrieval', status: 'empty', chunks: [] },
  }))
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'm1', content: '已编辑的正文' } }]
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(view.result.current.messages[0].parts).toContainEqual({ type: 'text', text: '已编辑的正文' })
  expect(view.result.current.messages[0].metadata).not.toHaveProperty('knowledgeContext')
  h.feed = { ...h.feed!, targetId: 'target-b', events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'm1', content: '旧正文参考' } }] }
  await act(async () => view.rerender())
  expect(view.result.current.messages[0].metadata).not.toHaveProperty('knowledgeContext')
})

it('取消旧首页知识标记的控制权等待后重开不自动发送', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let grant!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { grant = resolve })
    return fallback(name, args)
  })
  sessionStorage.setItem('initial-message-s1', JSON.stringify({ targetId: 'target-a', sessionId: 's1', messageId: 'kb-first', text: '问题', enableKnowledge: true }))
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => view.result.current.stop())
  await act(async () => { grant({ accepted: true, duplicate: false }) })
  expect(sessionStorage.getItem('initial-message-s1')).toBeNull()
  view.unmount()
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('问题')
  expect(h.invoke.mock.calls.filter(([name]) => name === 'knowledge_retrieve')).toHaveLength(0)
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
})

it('控制权回执迟到时已取消的输入不能提交', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let grant!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { grant = resolve })
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let request!: Promise<unknown>
  await act(async () => { request = view.result.current.send('问题').catch(error => error) })
  await act(async () => view.result.current.stop())
  await act(async () => { grant({ accepted: true, duplicate: false }); await request })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_controller_release')).toBe(true)
  expect(view.result.current.pending.every(input => input.status !== 'unknown')).toBe(true)
})

it('迟到的知识库输入事件确认后清理原草稿', async () => {
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'knowledge_retrieve') return { status: 'succeeded', data: { code: 0, data: { chunks: [{ id: 'c', content: '实际资料', document_id: 'd', document_keyword: '手册' }] } } }
    if (name === 'runtime_session_submit') throw new Error('未知回执')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  usePrompt.setState({ prompt: '@kb:kb1 问题' })
  await act(async () => { await view.result.current.send('@kb:kb1 问题').catch(() => {}) })
  const input = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: input.messageId, content: input.content } }]
  await act(async () => view.rerender())
  expect(usePrompt.getState().prompt).toBe('')
})

it.each(['回执先到', '输入事件先到'])('提交后切换会话，%s再返回仍保留会话归属', async order => {
  const fallback = h.invoke.getMockImplementation()!
  let resolveSubmit!: (receipt: unknown) => void
  h.invoke.mockImplementation(async (name, args) => name === 'runtime_session_submit'
    ? new Promise(resolve => { resolveSubmit = resolve }) : fallback(name, args))
  const first = h.feed!
  const second = { ...first, sessionId: 's2', events: [] }
  const view = renderHook(({ id }) => useSessionConversation(id, true), { initialProps: { id: 's1' } })
  await act(async () => {})
  usePrompt.getState().setPrompt('K3 接口原文')
  let sending!: Promise<unknown>
  await act(async () => {
    sending = view.result.current.send('K3 接口原文', undefined,
      [{ filePath: 'attachments/manual.txt' }], ['skill-a'])
  })
  const input = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  h.feed = second
  await act(async () => view.rerender({ id: 's2' }))
  usePrompt.getState().setPrompt('第二会话新草稿')
  const secondToken = usePrompt.getState().draftToken
  expect(view.result.current.pending).toEqual([])
  if (order === '回执先到') {
    await act(async () => { resolveSubmit({ accepted: true, status: 'claimed' }); await sending })
  }
  expect(usePrompt.getState()).toMatchObject({ prompt: '第二会话新草稿', draftToken: secondToken })
  h.feed = { ...first, lastSeq: 1, events: [{ seq: 1, time: 1, type: 'user/message',
    data: { message_id: input.messageId, content: input.content, request: {
      skill_ids: input.skillIds, attachments: input.attachments,
    } } }] }
  await act(async () => view.rerender({ id: 's1' }))
  if (order === '输入事件先到') {
    await act(async () => { resolveSubmit({ accepted: true, status: 'claimed' }); await sending })
  }
  expect(usePrompt.getState().prompt).toBe('')
  expect(view.result.current.pending).toEqual([])
  expect(view.result.current.messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect(view.result.current.messages[0].parts).toContainEqual({ type: 'text', text: 'K3 接口原文' })
  expect(view.result.current.messages[0].metadata).toMatchObject({ citedSkillIds: ['skill-a'] })
  expect(h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')).toHaveLength(1)
  expect(input).toMatchObject({ sessionId: 's1', content: 'K3 接口原文',
    skillIds: ['skill-a'], attachments: [{ filePath: 'attachments/manual.txt' }] })
  expect(localStorage.getItem('bibit:session-input:["target-a","s1"]')).toBeNull()
  h.feed = second
  await act(async () => view.rerender({ id: 's2' }))
  expect(usePrompt.getState()).toMatchObject({ prompt: '第二会话新草稿', draftToken: secondToken })
  expect(view.result.current.pending).toEqual([])
})

it.each(['重新输入同文', '保留键盘草稿', '损坏缓存'])('跨会话迟到成功不清除%s', async scenario => {
  const fallback = h.invoke.getMockImplementation()!
  let resolveSubmit!: (receipt: unknown) => void
  h.invoke.mockImplementation(async (name, args) => name === 'runtime_session_submit'
    ? new Promise(resolve => { resolveSubmit = resolve }) : fallback(name, args))
  const first = h.feed!
  const view = renderHook(({ id }) => useSessionConversation(id, true), { initialProps: { id: 's1' } })
  await act(async () => {})
  usePrompt.getState().setPrompt('同文草稿')
  let sending!: Promise<unknown>
  await act(async () => {
    sending = view.result.current.send('同文草稿', undefined, [], { preserveDraft: scenario === '保留键盘草稿' })
  })
  const key = 'bibit:session-draft:["target-a","s1"]'
  const original = localStorage.getItem(key)!
  h.feed = { ...first, sessionId: 's2', events: [] }
  await act(async () => view.rerender({ id: 's2' }))
  usePrompt.getState().setPrompt('第二会话草稿')
  const cached = scenario === '重新输入同文'
    ? JSON.stringify({ content: '同文草稿', draftToken: 'later-draft' })
    : scenario === '损坏缓存' ? 'invalid-json' : original
  localStorage.setItem(key, cached)
  await act(async () => { resolveSubmit({ accepted: true, status: 'claimed' }); await sending })
  expect(localStorage.getItem(key)).toBe(cached)
  expect(usePrompt.getState().prompt).toBe('第二会话草稿')
  expect(view.result.current.pending).toEqual([])
})

it('未知输入的重试在控制权阶段失败，仍保留原身份和正文', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let retrievals = 0
  let acquire = 0
  let submissions = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'knowledge_retrieve') { retrievals++; return { status: 'succeeded', data: { code: 0, data: { chunks: [{ id: 'c', content: '实际资料', document_id: 'd', document_keyword: '手册' }] } } } }
    if (name === 'runtime_controller_acquire' && ++acquire === 2) return { accepted: false }
    if (name === 'runtime_session_submit' && ++submissions === 1) throw new Error('未知回执')
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => { await expect(view.result.current.send('问题', undefined, [], [], true)).rejects.toThrow('未知回执') })
  await act(async () => { await expect(view.result.current.send('问题', undefined, [], [], true)).rejects.toThrow('Another Bibit client is using this workbench') })
  expect(view.result.current.pending[0].status).toBe('unknown')
  await act(async () => view.result.current.send('问题', undefined, [], [], true))
  const sent = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(sent).toHaveLength(2)
  expect(sent[0][1].request).toEqual(sent[1][1].request)
  expect(retrievals).toBe(0)
})

it('旧版本未知输入没有开关字段时也必须原样重试', async () => {
  const input = { targetId: 'target-a', sessionId: 's1', messageId: 'old-input', content: '原文', skillIds: [], attachments: [] }
  localStorage.setItem('bibit:session-input:["target-a","s1"]', JSON.stringify(input))
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => view.result.current.send(input.content))
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request).toEqual(input)
})

it.each(['context', 'originalInput', 'question'] as const)('旧未知回执通过%s识别原问题，原样重试冻结请求', async source => {
  const content = '  @someone 说明 K3 接口\n'
  const prompt = `${content}\n历史检索片段：不应重新发送`
  const input = { targetId: 'target-a', sessionId: 's1', messageId: 'old-input', content: prompt,
    skillIds: ['skill-a'], attachments: [{ filePath: 'attachments/manual.txt' }, { filePath: 'attachments/manual.txt' }], enableKnowledge: true,
    ...(source === 'context' ? {} : { [source]: content }) }
  localStorage.setItem('bibit:session-input:["target-a","s1"]', JSON.stringify(input))
  if (source === 'context') saveSessionKnowledge('target-a', 's1', input.messageId, {
    version: 1, originalInput: content, question: content.trim(), prompt,
    context: { type: 'knowledge_retrieval', status: 'succeeded', question: content.trim(), chunks: [], total: 0 },
  })
  const frozen = { targetId: input.targetId, sessionId: input.sessionId, messageId: input.messageId,
    content: prompt, skillIds: input.skillIds, attachments: input.attachments }
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') {
      expect(args.request).toEqual(frozen)
      return { accepted: true, status: 'claimed' }
    }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => view.result.current.send(content, undefined, [], { enableKnowledge: true }))
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request).toEqual(frozen)
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
})

it('提交开始后换 epoch 再失败，保留未知回执并原样重试', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let rejectSubmit!: (reason: unknown) => void
  let attempts = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit' && ++attempts === 1) {
      return new Promise((_resolve, reject) => { rejectSubmit = reject })
    }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let sending!: Promise<unknown>
  await act(async () => {
    sending = view.result.current.send('K3 接口', undefined,
      [{ filePath: 'attachments/manual.txt' }], ['skill-a']).catch(() => undefined)
  })
  const original = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  expect(view.result.current.pending[0].status).toBe('sending')
  h.epoch = 'e2'
  view.rerender()
  await act(async () => {})
  await act(async () => { rejectSubmit(new Error('receipt lost')); await sending })
  expect(view.result.current.pending[0]).toMatchObject({ ...original, status: 'unknown' })
  expect(view.result.current.error).toBe('')
  const retry = view.result.current.pending[0]
  await act(async () => { await view.result.current.send(retry.content, retry) })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(requests).toHaveLength(2)
  expect(requests[1][1].request).toEqual(original)
  expect(view.result.current.pending[0].status).toBe('claimed')
})

it('旧知识上下文随历史消息恢复，历史展示不触发检索', async () => {
  const prompt = 'K3 接口\n历史参考内容'
  saveSessionKnowledge('target-a', 's1', 'old-kb', {
    version: 1, originalInput: 'K3 接口', question: 'K3 接口', prompt,
    context: { type: 'knowledge_retrieval', status: 'succeeded', question: 'K3 接口', total: 1,
      chunks: [{ id: 'c', content: 'USB 接口', documentId: 'd', documentName: 'K3.md', similarity: 1 }] },
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  h.feed!.events = [
    { seq: 1, time: 1, type: 'user/message', run_id: 'r', data: { message_id: 'old-kb', content: prompt } },
    { seq: 2, time: 2, type: 'llm/response', run_id: 'r', data: { content: '接口回答' } },
  ]
  await act(async () => view.rerender())
  expect((view.result.current.messages[0].metadata as any).knowledgeContext.chunks[0].content).toBe('USB 接口')
  view.unmount()
  const restored = renderHook(() => useSessionConversation('s1', true))
  expect((restored.result.current.messages[0].metadata as any).knowledgeContext.chunks[0].content).toBe('USB 接口')
  expect(restored.result.current.messages[0].parts).toContainEqual({ type: 'text', text: 'K3 接口' })
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
})

it('技能引用取自 Runtime 回执，重挂载后仍随消息显示', async () => {
  h.feed!.events = [
    { seq: 2, time: 2, type: 'user/message', run_id: 'r1', data: { message_id: 'm1', content: '审查这段代码', request: { skill_ids: ['bianbu.audit/audit-guide'] } } },
    { seq: 3, time: 3, type: 'llm/response', run_id: 'r1', data: { content: '结论' } },
  ]
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect((view.result.current.messages[0].metadata as any).citedSkillIds).toEqual(['bianbu.audit/audit-guide'])
  // 引用只标在用户消息上，助手回复不带这份元数据。
  expect(view.result.current.messages.filter(message => (message.metadata as any)?.citedSkillIds).map(message => message.id))
    .toEqual(['m1'])
  view.unmount()
  const restored = renderHook(() => useSessionConversation('s1', true))
  expect((restored.result.current.messages[0].metadata as any).citedSkillIds).toEqual(['bianbu.audit/audit-guide'])
  await act(async () => {})
})

it('GUI 不先判定知识未命中，原始问题交给 Runtime 决策', async () => {
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => name === 'knowledge_retrieve'
    ? { status: 'succeeded', data: { code: 0, data: { chunks: [] } } } : fallback(name, args))
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  usePrompt.setState({ prompt: '问题' })
  await act(async () => view.result.current.send('问题', undefined, [], [], true))
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request.content).toBe('问题')
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
  expect(view.result.current.error).toBe('')
})

it('旧回执到达时不清除用户重新输入的同文草稿', async () => {
  const fallback = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name, args) => { if (name === 'runtime_session_submit') throw new Error('未知回执'); return fallback(name, args) })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  usePrompt.getState().setPrompt('同一个问题')
  await act(async () => { await view.result.current.send('同一个问题').catch(() => {}) })
  const input = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  usePrompt.getState().setPrompt('另一个问题')
  usePrompt.getState().setPrompt('同一个问题')
  h.feed!.events = [{ seq: 1, time: 1, type: 'user/message', data: { message_id: input.messageId, content: input.content } }]
  await act(async () => view.rerender())
  expect(usePrompt.getState().prompt).toBe('同一个问题')
})

it('首次语音输入携带原 ID，明确未发送时不误判为未知回执', async () => {
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit') throw { details: { submissionState: 'not_sent' }, message: '尚未发送' }
    return { accepted: true }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => { await expect(view.result.current.send('语音内容', undefined, [], { messageId: 'voice-input-1', preserveDraft: true })).rejects.toMatchObject({ message: '尚未发送' }) })
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_submit', { request: expect.objectContaining({ messageId: 'voice-input-1', content: '语音内容' }) })
  expect(view.result.current.pending[0].status).toBe('failed')
  expect(localStorage.getItem('bibit:session-input:["target-a","s1"]')).toBeNull()
})

it('语音队列通过共享会话提交且不清除同内容的键盘草稿', async () => {
  const base = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name: string, args: unknown) => name === 'runtime_target_identity' ? { targetId: 'target-a', runtimeEpoch: 'e1' } : base(name, args))
  const input = { id: crypto.randomUUID(), sessionId: 's1', targetId: 'target-a', runtimeEpoch: 'e1', text: '同样文字' }
  useConversationSyncStore.setState({ drafts: { s1: input.text } })
  useVoiceInputStore.setState({ pending: [input], readyId: input.id })
  renderHook(() => {
    const session = useSessionConversation('s1', true)
    useVoiceSubmission('s1', session.ready, (text, id) => session.send(text, undefined, [], { messageId: id, preserveDraft: true }))
  })
  await act(async () => {})
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_submit', { request: expect.objectContaining({ messageId: input.id, content: input.text, attachments: [] }) })
  expect(useVoiceInputStore.getState().pending).toHaveLength(0)
  expect(usePrompt.getState().prompt).toBe(input.text)
})

it('语音输入事件先于 HTTP 回执时也保留键盘草稿', async () => {
  let resolveSubmit!: (receipt: unknown) => void
  const base = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (name: string, args: unknown) => name === 'runtime_session_submit'
    ? new Promise(resolve => { resolveSubmit = resolve }) : base(name, args))
  useConversationSyncStore.setState({ drafts: { s1: '保留草稿' } })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let sending!: Promise<void>
  await act(async () => { sending = view.result.current.send('保留草稿', undefined, [], { messageId: 'voice-early', preserveDraft: true }) })
  h.feed = { ...h.feed!, events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: 'voice-early', content: '保留草稿' } }] }
  view.rerender()
  await act(async () => {})
  expect(usePrompt.getState().prompt).toBe('保留草稿')
  await act(async () => { resolveSubmit({ accepted: true, status: 'claimed' }); await sending })
  expect(usePrompt.getState().prompt).toBe('保留草稿')
})

it('查看并聚焦会话时，把当前 feed 的终态水位推进到已读', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  // 会话已完整送达：终态事件在 feed 里，latestRun 也已终态
  h.feed = { ...h.feed!, lastSeq: 5, events: [
    { seq: 1, time: 1, type: 'user/message', run_id: 'r1', data: { message_id: 'u', content: '问题' } },
    { seq: 5, time: 5, type: 'run/completed', run_id: 'r1', data: { content: '回答' } },
  ] }
  // 会话列表接口返回带 latestRun 的会话，使 useSessionReadState 拿到 sessions 参数
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending') return []
    if (name === 'runtime_sessions_list') return [{ id: 's1', title: '会话', agentId: 'a', metadata: {}, createdAt: 1, updatedAt: 2, latestRun: { id: 'r1', sessionId: 's1', agentId: 'a', status: 'completed', content: '回答', pendingActions: [], eventCursor: 5, createdAt: 1, updatedAt: 5 } }]
    return { accepted: true, status: 'claimed' }
  })
  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => {})
  const saved = JSON.parse(localStorage.getItem('bibit:session-read:["target-a","s1"]') ?? 'null')
  expect(saved).not.toBeNull()
  // markRead 用当前 feed 的 renderedSeq 推进已读进度与最新终态 run
  expect(saved.readSeq).toBe(5)
  expect(saved.readRunId).toBe('r1')
  // 已读后（readRunId = 最新终态 run），侧栏不应再判定为“完成未读”
  expect(sessionUnread('target-a', { id: 's1', title: '会话', agentId: 'a', metadata: {}, createdAt: 1, updatedAt: 2, latestRun: { id: 'r1', sessionId: 's1', agentId: 'a', status: 'completed', content: '回答', pendingActions: [], eventCursor: 5, createdAt: 1, updatedAt: 5 } } as RuntimeSession)).toBe(false)
  vi.restoreAllMocks()
})

it('重连保留旧快照时，退役 epoch 的审批不得按当前 epoch 重新登记', async () => {
  h.feed = { ...h.feed!, events: [
    { seq: 1, time: 1, run_id: 'r1', type: 'user/message', data: { message_id: 'm1', content: '重启前的正文' } },
    { seq: 2, time: 2, run_id: 'r1', type: 'approval/requested', data: { approval_id: 'a1', actions: [{ name: 'write', allowed_decisions: ['approve', 'reject'] }] } },
  ] }
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(h.observe.mock.calls.map(([data]) => data.runtimeEpoch)).toEqual(['e1'])
  h.observe.mockClear()
  // Runtime 重启：epoch 前进，但同一会话的旧快照仍被保留。
  h.epoch = 'e2'
  view.rerender()
  await act(async () => {})
  // 快照里的审批必须仍带自己的 e1，否则会绕过 controller 的退役 epoch 守卫。
  expect(h.observe.mock.calls.map(([data]) => data.runtimeEpoch)).toEqual(['e1'])
  expect(view.result.current.projection.messages.map(message => message.content)).toContain('重启前的正文')
})
it('会话流重订阅不取消带旧知识标记的在途提交', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let finishRetrieval!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { finishRetrieval = resolve })
    return fallback(name, args)
  })
  const ready = h.feed!
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  usePrompt.setState({ prompt: 'K3 的 DDR 带宽怎么测？' })
  let sending!: Promise<unknown>
  await act(async () => { sending = view.result.current.send('K3 的 DDR 带宽怎么测？', undefined, [], [], true).catch(() => undefined) })
  expect(view.result.current.messages.some(message => (message.metadata as any)?.knowledgeRetrieving)).toBe(false)

  // 控制权未返回时会话流重订阅：useSessionFeed 每次订阅都先 installFeed(undefined)。
  h.feed = undefined
  view.rerender()
  await act(async () => {})
  h.feed = ready
  view.rerender()
  await act(async () => {})

  await act(async () => {
    finishRetrieval({ accepted: true, duplicate: false })
    await sending
  })

  const submit = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')
  expect({
    submitted: submit?.[1].request.content ?? null,
    pending: view.result.current.pending.length,
    error: view.result.current.error,
    draftKept: usePrompt.getState().prompt,
  }).toEqual({ submitted: 'K3 的 DDR 带宽怎么测？', pending: 1, error: '', draftKept: '' })
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
})

it('换会话取消带旧知识标记的控制权等待', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let finishRetrieval!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { finishRetrieval = resolve })
    return fallback(name, args)
  })
  const view = renderHook((id: string) => useSessionConversation(id, true), { initialProps: 's1' })
  await act(async () => {})
  let sending!: Promise<unknown>
  await act(async () => { sending = view.result.current.send('K3 的 DDR 带宽怎么测？', undefined, [], [], true).catch(() => undefined) })
  view.rerender('s2')
  await act(async () => {})
  await act(async () => {
    finishRetrieval({ accepted: true, duplicate: false })
    await sending
  })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)
})

it('控制权到达时订阅身份漂移仍按原会话提交原文', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let finishRetrieval!: (value: unknown) => void
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') return new Promise(resolve => { finishRetrieval = resolve })
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let sending!: Promise<unknown>
  await act(async () => { sending = view.result.current.send('K3 的 DDR 带宽怎么测？', undefined, [], [], true).catch(() => undefined) })

  // 控制权未返回时会话流归零（重订阅、能力位抖动都会这样）：身份只是订阅态的派生量，
  // 结果到达后仍要按原计划提交，否则用户看到的就是“消息没发出去”的空会话。
  h.feed = undefined
  view.rerender()
  await act(async () => {})
  await act(async () => {
    finishRetrieval({ accepted: true, duplicate: false })
    await sending
  })
  const submit = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')
  expect(submit?.[1].request).toMatchObject({ targetId: 'target-a', sessionId: 's1' })
  expect(submit?.[1].request.content).toBe('K3 的 DDR 带宽怎么测？')
})

it('换 epoch 取消控制权等待，旧知识标记不影响原文重试', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let finishRetrieval!: (value: unknown) => void
  let retrievals = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_controller_acquire') {
      if (++retrievals > 1) return { accepted: true, duplicate: false }
      return new Promise(resolve => { finishRetrieval = resolve })
    }
    return fallback(name, args)
  })
  const ready = h.feed!
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  let sending!: Promise<unknown>
  await act(async () => { sending = view.result.current.send('K3 的 DDR 带宽怎么测？', undefined, [], [], true).catch(() => undefined) })

  // epoch 是真正的生命周期变化：旧 Runtime 已经不在，提交必须放弃，但要用可见的
  // 失败态把正文和重试入口还给用户，不能像以前那样静默丢掉。
  h.epoch = 'e2'
  view.rerender()
  await act(async () => {})
  await act(async () => {
    finishRetrieval({ accepted: true, duplicate: false })
    await sending
  })
  expect(h.invoke.mock.calls.some(([name]) => name === 'runtime_session_submit')).toBe(false)

  h.epoch = 'e1'
  view.rerender()
  await act(async () => {})
  expect(h.feed).toEqual(ready)
  // 之后再重订阅一次：pending 重建（runtime_session_pending）不能抹掉这个重试入口。
  h.feed = undefined
  view.rerender()
  await act(async () => {})
  h.feed = { ...ready, events: [] }
  view.rerender()
  await act(async () => {})

  expect(view.result.current.pending).toHaveLength(1)
  const retry = view.result.current.pending[0]
  expect(retry).toMatchObject({ status: 'failed', content: 'K3 的 DDR 带宽怎么测？' })

  await act(async () => { await view.result.current.send(retry.content, retry).catch(() => undefined) })
  expect(h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')?.[1].request.content).toBe('K3 的 DDR 带宽怎么测？')
  expect(h.invoke.mock.calls.some(([name]) => name === 'knowledge_retrieve')).toBe(false)
})

// 增量路径要求前缀引用不变：这里刻意只重建尾部折叠组，与 mergeSessionFeed 的追加方式一致。
const streamingUser = { seq: 0, time: 0, type: 'user/message', data: { message_id: 'u1', content: '问题' } }
const streamingFeed = (text: string, seqRange?: [number, number]): SessionFeed => ({
  targetId: 'target-a', runtimeEpoch: 'e1', sessionId: 's1', hiddenRunIds: [], baseSeq: 0, hasMore: false,
  connectionStatus: 'connected', lastSeq: 1, events: [
    streamingUser,
    { seq: 1, time: 1, type: 'assistant/text.delta', run_id: 'r1', data: seqRange ? { text, seq_range: seqRange } : { text } },
  ],
})

it('纯尾部 delta 增量更新时历史消息的 UIMessage 保持同一对象', async () => {
  h.feed = streamingFeed('前')
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  const before = view.result.current.messages
  h.feed = streamingFeed('前半', [1, 2])
  view.rerender()
  await act(async () => {})
  const after = view.result.current.messages
  expect(after[0]).toBe(before[0])
  expect(after.at(-1)).not.toBe(before.at(-1))
  expect((after.at(-1)!.parts[0] as { text: string }).text).toBe('前半')
})

it('知识上下文后到时按原文换键重建，历史消息不停在旧内容', async () => {
  h.feed = streamingFeed('前')
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  const before = view.result.current.messages
  saveSessionKnowledge('target-a', 's1', 'u1', { version: 1, originalInput: '问题', question: '带知识的问法', prompt: '问题',
    context: { type: 'knowledge_retrieval', status: 'succeeded', question: '带知识的问法', total: 1,
      chunks: [{ id: 'c1', content: '参考', documentName: '手册', similarity: 0.9 }] } })
  h.feed = streamingFeed('前半', [1, 2])
  view.rerender()
  await act(async () => {})
  const after = view.result.current.messages
  expect(after[0]).not.toBe(before[0])
  expect((after[0].parts[0] as { text: string }).text).toBe('带知识的问法')
})

it('父问题正文被修订后，未变化的助手消息也移除过期知识引用', async () => {
  saveSessionKnowledge('target-a', 's1', 'u1', { version: 1, originalInput: '问题', question: '原问题', prompt: '问题',
    context: { type: 'knowledge_retrieval', status: 'empty', question: '原问题', total: 0, chunks: [] } })
  h.feed = streamingFeed('回答')
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  const before = view.result.current.messages.at(-1)!
  expect(before.metadata).toHaveProperty('knowledgeContext')
  h.feed = { ...h.feed!, events: [
    { ...streamingUser, data: { message_id: 'u1', content: '修改的问题' } }, h.feed!.events[1],
  ] }
  await act(async () => view.rerender())
  const after = view.result.current.messages.at(-1)!
  expect(after).not.toBe(before)
  expect(after.metadata).not.toHaveProperty('knowledgeContext')
})

it('会话挂载先清理旧版文件总结缓存，同时保留普通草稿与标题', async () => {
  const raw = 'BIBIT_FILE_SUMMARY_V1\n' +
    JSON.stringify({ device_id: 'private-device', path: '/docs/report.txt', version: 'private-version' })
  const currentInput = 'bibit:session-input:' + JSON.stringify(['target-a', 's1'])
  const ordinaryInput = 'bibit:session-input:' + JSON.stringify(['target-a', 'other'])
  localStorage.setItem(currentInput, JSON.stringify({
    targetId: 'target-a', sessionId: 's1', messageId: 'm1', content: raw, skillIds: [], attachments: [],
  }))
  localStorage.setItem(sessionTitleKey('target-a', 's1'), JSON.stringify({ messageId: 'm1', content: raw, manual: true }))
  localStorage.setItem(ordinaryInput, JSON.stringify({ content: '普通草稿' }))

  renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})

  expect(localStorage.getItem(currentInput)).toBeNull()
  expect(JSON.parse(localStorage.getItem(sessionTitleKey('target-a', 's1'))!)).toEqual({
    messageId: 'm1', content: i18n.t('chat:fileResults.summaryTitle'), manual: true,
  })
  expect(JSON.parse(localStorage.getItem(ordinaryInput)!)).toEqual({ content: '普通草稿' })
  const dump = Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index)!
    return `${key}\n${localStorage.getItem(key) ?? ''}`
  }).join('\n')
  for (const secret of ['BIBIT_FILE_SUMMARY_V1', 'private-device', '/docs/report.txt', 'private-version'])
    expect(dump).not.toContain(secret)
})

it('文件总结 marker 使用原会话提交、保持草稿并能取消原 run', async () => {
  const { submitFileSummary } = await import('@/lib/file-summary')
  const view = renderHook(() => useSessionConversation('s1', true))
  usePrompt.setState({ prompt: '保留草稿', draftToken: 'draft-file' })
  await act(async () => {
    await submitFileSummary({ targetId: 'target-a', sessionId: 's1', runtimeId: 'bianbu' },
      { targetId: 'target-a', sessionId: 's1', runtimeId: 'bianbu' },
      { device_id: 'd1', path: '/docs/a.txt', version: 'v1' }, view.result.current.send)
  })
  const request = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_submit')![1].request
  expect(request).toEqual({ targetId: 'target-a', sessionId: 's1', messageId: expect.any(String),
    content: 'BIBIT_FILE_SUMMARY_V1\n{"device_id":"d1","path":"/docs/a.txt","version":"v1"}', skillIds: [], attachments: [], requestKind: 'file_summary' })
  expect(usePrompt.getState().prompt).toBe('保留草稿')
  h.feed = { ...h.feed!, events: [{ seq: 1, time: 1, type: 'assistant/text.delta', run_id: 'file-run', data: { text: '正在总结' } }] }
  view.rerender()
  await act(async () => view.result.current.stop())
  expect(h.invoke).toHaveBeenCalledWith('runtime_session_cancel', { sessionId: 's1', runId: 'file-run', expectedTargetId: 'target-a' })
})


it('总结展示不改变发送中持久化、失败重试和重开历史的原协议', async () => {
  const { submitFileSummary, fileSummaryDisplayText } = await import('@/lib/file-summary')
  const raw = 'BIBIT_FILE_SUMMARY_V1\n{"device_id":"private-device","path":"/docs/report.txt","version":"private-version"}'
  let rejectSubmit!: (cause: unknown) => void
  let retrying = false
  h.invoke.mockImplementation(async (name: string) => {
    if (name === 'runtime_controller_acquire') return { accepted: true, duplicate: false }
    if (name === 'runtime_session_pending' || name === 'runtime_sessions_list') return []
    if (name === 'runtime_session_submit' && !retrying) return new Promise((_, reject) => { rejectSubmit = reject })
    return { accepted: true, status: 'claimed' }
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  let sending!: Promise<unknown>
  await act(async () => {
    sending = submitFileSummary({ targetId: 'target-a', sessionId: 's1', runtimeId: 'bianbu' },
      { targetId: 'target-a', sessionId: 's1', runtimeId: 'bianbu' },
      { device_id: 'private-device', path: '/docs/report.txt', version: 'private-version' }, view.result.current.send).catch(() => undefined)
  })
  const pending = view.result.current.pending[0]
  expect(pending).toMatchObject({ status: 'sending', content: raw, requestKind: 'file_summary' })
  expect(pending).not.toHaveProperty('enableKnowledge')
  const cached = () => Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index)!
    return `${key}\n${localStorage.getItem(key) ?? ''}`
  }).join('\n')
  for (const secret of ['BIBIT_FILE_SUMMARY_V1', 'private-device', '/docs/report.txt', 'private-version']) {
    expect(cached()).not.toContain(secret)
  }
  expect(localStorage.getItem('bibit:session-input:' + JSON.stringify(['target-a', 's1']))).toBeNull()
  expect(JSON.parse(localStorage.getItem(sessionTitleKey('target-a', 's1'))!).content).toBe(i18n.t('chat:fileResults.summaryTitle'))
  expect(fileSummaryDisplayText(pending.content)).not.toContain('BIBIT_FILE_SUMMARY_V1')
  await act(async () => { rejectSubmit({ code: 'input_rejected', message: '暂未接受' }); await sending })
  const retry = view.result.current.pending[0]
  expect(retry).toMatchObject({ status: 'failed', content: raw })
  expect(fileSummaryDisplayText(retry.content)).not.toContain('private-device')
  retrying = true
  await act(async () => { await view.result.current.send(retry.content, retry) })
  const submits = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(submits).toHaveLength(2)
  expect(submits[1][1].request).toMatchObject({ messageId: pending.messageId, content: raw, requestKind: 'file_summary' })
  h.feed = { ...h.feed!, events: [{ seq: 1, time: 1, type: 'user/message', data: { message_id: pending.messageId, content: raw } }] }
  view.rerender()
  await act(async () => {})
  const title = h.invoke.mock.calls.find(([name]) => name === 'runtime_session_generate_title')
  expect(title?.[1].content).toBe(i18n.t('chat:fileResults.summaryTitle'))
  for (const secret of ['BIBIT_FILE_SUMMARY_V1', 'private-device', '/docs/report.txt', 'private-version']) {
    expect(cached()).not.toContain(secret)
  }
  view.unmount()
  const reopened = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  expect(reopened.result.current.projection.inputs[pending.messageId].content).toBe(raw)
  const text = (reopened.result.current.messages[0].parts[0] as { text: string }).text
  expect(text).toBe(raw)
  expect(fileSummaryDisplayText(text)).not.toContain('private-version')
})

it('真正未知回执重试遇not_sent时仍保留原消息和附件锁', async () => {
  const fallback = h.invoke.getMockImplementation()!
  let submissions = 0
  h.invoke.mockImplementation(async (name, args) => {
    if (name === 'runtime_session_submit') {
      if (++submissions === 1) throw new Error('未知回执')
      throw { details: { submissionState: 'not_sent' }, message: '本次重试未发送' }
    }
    return fallback(name, args)
  })
  const view = renderHook(() => useSessionConversation('s1', true))
  await act(async () => {})
  await act(async () => { await view.result.current.send('原文', undefined, [{ filePath: 'attachments/original.png' }]).catch(() => {}) })
  const original = view.result.current.pending[0]
  expect(original.status).toBe('unknown')
  await act(async () => { await view.result.current.send(original.content, original).catch(() => {}) })
  expect(view.result.current.pending[0]).toMatchObject({ ...original, status: 'unknown' })
  const requests = h.invoke.mock.calls.filter(([name]) => name === 'runtime_session_submit')
  expect(requests[1][1].request).toEqual(requests[0][1].request)
  expect(localStorage.getItem('bibit:session-input:["target-a","s1"]')).not.toBeNull()
  view.unmount()
})
