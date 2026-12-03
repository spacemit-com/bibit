import { act, renderHook } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({ invoke: vi.fn(), epoch: 'e1' }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('@/stores/runtime-store', () => ({ useRuntimeStore: (select: any) => select({ runtimeEpoch: h.epoch, runtimeId: 'bianbu' }) }))
import { useRuntimeAgents } from '../useRuntimeAgents'
import { writeSelectedRuntimeAgent } from '@/lib/runtimeAgentSelection'
import type { RuntimeAgent } from '@/lib/runtime-contract'

const agent = (id: string, available = true, extra: Partial<RuntimeAgent> = {}): RuntimeAgent => ({
  id, name: id, zhName: '', origin: 'user', available,
  unavailableReason: available ? '' : '离线', ...extra,
})
const edge = (available = true, extra: Partial<RuntimeAgent> = {}) =>
  agent('edge', available, { name: 'BibitEdgeAssistant', origin: 'system', ...extra })
const legacyEdge = (id = 'legacy-edge', origin = 'system') =>
  agent(id, true, { name: 'BibitEdgeAssistant-Legacy', origin })
const pendingKey = (targetId: string) => `bibit:agent:pending:${targetId}`
const respond = (agents: RuntimeAgent[], targetId = 't1', epoch = h.epoch) => {
  h.invoke.mockImplementation(async (name: string) =>
    name === 'runtime_agents_list' ? agents : { targetId, runtimeEpoch: epoch })
}

beforeEach(() => {
  localStorage.clear()
  h.epoch = 'e1'
  h.invoke.mockReset()
  respond([agent('a')])
})

it('禁用不请求；唯一可用 Agent 自动选中但不是默认助手', async () => {
  const view = renderHook(({ enabled }) => useRuntimeAgents(enabled), { initialProps: { enabled: false } })
  await act(async () => {})
  expect(h.invoke).not.toHaveBeenCalled()
  view.rerender({ enabled: true })
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('a')
  // 没有端侧助手时不冒充默认：唯一专家只是被自动选中，仍按自选专家呈现。
  expect(view.result.current.defaultAgent).toBeUndefined()
  expect(view.result.current.usingDefault).toBe(false)
  expect(view.result.current.experts.map(item => item.id)).toEqual(['a'])
  expect(view.result.current.targetId).toBe('t1')
})

it('目录里有多个 system 专家时仍以端侧助手为默认，而不是取第一个', async () => {
  respond([agent('knowledge', true, { origin: 'system' }), edge(), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.defaultAgent?.id).toBe('edge')
  expect(view.result.current.usingDefault).toBe(true)
  expect(view.result.current.experts.map(item => item.id)).toEqual(['knowledge', 'expert-b'])
})

it('用户覆盖端侧助手后 origin 变成 user，仍按 name 识别为默认', async () => {
  respond([edge(true, { origin: 'user' }), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.defaultAgent?.id).toBe('edge')
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.experts.map(item => item.id)).toEqual(['expert-b'])
})

it('同名 user legacy 与 system 端侧并存时优先 system', async () => {
  respond([
    agent('legacy', true, { name: 'BibitEdgeAssistant', origin: 'user' }),
    agent('builtin', true, { name: 'BibitEdgeAssistant', origin: 'system' }),
    agent('knowledge', true, { origin: 'system' }),
    agent('expert-b'),
  ])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.defaultAgent?.id).toBe('builtin')
  expect(view.result.current.selected?.id).toBe('builtin')
  // 同名 legacy 不是默认，仍留在可选专家里。
  expect(view.result.current.experts.map(item => item.id)).toEqual(['legacy', 'knowledge', 'expert-b'])
})

it('只有 Legacy 端侧时仍以它为默认，知识助手在前也不例外', async () => {
  respond([
    agent('knowledge', true, { origin: 'system' }),
    legacyEdge('legacy-user', 'user'),
    legacyEdge('legacy-system'),
    agent('expert-b'),
  ])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  // Legacy 端侧兼容；同名时仍 system 来源优先。
  expect(view.result.current.defaultAgent?.id).toBe('legacy-system')
  expect(view.result.current.selected?.id).toBe('legacy-system')
  expect(view.result.current.usingDefault).toBe(true)
  expect(view.result.current.experts.map(item => item.id)).toEqual(['knowledge', 'legacy-user', 'expert-b'])
})

it('当前端侧与 Legacy 端侧并存时取当前端侧，Legacy 留在可选专家里', async () => {
  respond([legacyEdge(), edge(), agent('knowledge', true, { origin: 'system' })])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.defaultAgent?.id).toBe('edge')
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.experts.map(item => item.id)).toEqual(['legacy-edge', 'knowledge'])
})

it('没有端侧助手且多个可用专家时不默认取第一个 system 专家', async () => {
  respond([agent('system-a', true, { origin: 'system' }), agent('system-b', true, { origin: 'system' })])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.defaultAgent).toBeUndefined()
  expect(view.result.current.selected).toBeUndefined()
  expect(view.result.current.usingDefault).toBe(true)
  expect(view.result.current.reason).toBe('Select an assistant')
})

it('忽略旧版历史偏好，端侧助手仍是默认', async () => {
  respond([edge(), agent('expert-b')])
  localStorage.setItem('bibit:agent:t1', 'expert-b')
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  // 旧 key 既不读取也不清除，只是不再参与选助手。
  expect(localStorage.getItem('bibit:agent:t1')).toBe('expert-b')
})

it('手选只留在当前会话，不写存储也不跨新会话', async () => {
  respond([edge(), agent('expert-b')])
  const view = renderHook(
    ({ conversationKey }) => useRuntimeAgents(true, { conversationKey }),
    { initialProps: { conversationKey: 'thread-1' } }
  )
  await act(async () => {})
  act(() => view.result.current.select('expert-b'))
  expect(view.result.current.selected?.id).toBe('expert-b')
  expect(localStorage.getItem(pendingKey('t1'))).toBeNull()
  // 普通新会话（另一个 scope）重新从默认助手开始。
  view.rerender({ conversationKey: 'thread-2' })
  expect(view.result.current.selected).toBeUndefined()
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
})

it('手动挑选的专家不会被下一次新会话继承', async () => {
  respond([edge(), agent('expert-b')])
  const first = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  act(() => first.result.current.select('expert-b'))
  expect(first.result.current.selected?.id).toBe('expert-b')
  first.unmount()
  // 新的会话入口重新挂载：没有存储的偏好可继承。
  const next = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(next.result.current.selected?.id).toBe('edge')
})

it('选择范围变化（epoch/目标切换）后重置为默认', async () => {
  respond([edge(), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  act(() => view.result.current.select('expert-b'))
  expect(view.result.current.selected?.id).toBe('expert-b')
  h.epoch = 'e2'
  respond([edge(), agent('expert-b')], 't2', 'e2')
  view.rerender()
  expect(view.result.current.selected).toBeUndefined()
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.targetId).toBe('t2')
})

it('宿主动作的显式指定只消费一次，只读目录不消费', async () => {
  respond([edge(), agent('expert-b')])
  writeSelectedRuntimeAgent('t1', 'expert-b')
  // 会话头部/仅技能模式只读目录：不读取也不消费指定。
  const catalog = renderHook(() => useRuntimeAgents(true, { selectionEnabled: false }))
  await act(async () => {})
  expect(catalog.result.current.selected?.id).toBe('edge')
  expect(localStorage.getItem(pendingKey('t1'))).toBe('expert-b')
  catalog.unmount()
  // composer 读到下一次新会话的指定并消费。
  const composer = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(composer.result.current.selected?.id).toBe('expert-b')
  expect(localStorage.getItem(pendingKey('t1'))).toBeNull()
  composer.unmount()
  // 指定只对一次新会话生效。
  const next = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(next.result.current.selected?.id).toBe('edge')
})

it('已有会话不读取显式指定', async () => {
  respond([edge(), agent('expert-b')])
  writeSelectedRuntimeAgent('t1', 'expert-b')
  const view = renderHook(() => useRuntimeAgents(true, { conversationKey: 'thread-1' }))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  expect(localStorage.getItem(pendingKey('t1'))).toBe('expert-b')
})

it('刷新保留当前手选，不回落到默认助手', async () => {
  respond([edge(), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  act(() => view.result.current.select('expert-b'))
  act(() => view.result.current.refresh())
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('expert-b')
  expect(view.result.current.usingDefault).toBe(false)
  expect(localStorage.getItem(pendingKey('t1'))).toBeNull()
})

it('端侧助手不可用时不悄悄自动选其他专家，保持安全提示', async () => {
  respond([edge(false), agent('expert-a'), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.defaultAgent?.id).toBe('edge')
  expect(view.result.current.selected).toBeUndefined()
  expect(view.result.current.usingDefault).toBe(true)
  expect(view.result.current.experts.map(item => item.id)).toEqual(['expert-a', 'expert-b'])
  expect(view.result.current.reason).toBe('Select an assistant')
})

it('列表读取途中身份变化拒绝使用列表；刷新可恢复', async () => {
  let calls = 0
  h.invoke.mockImplementation(async name => name === 'runtime_agents_list' ? [agent('a')] : { targetId: ++calls === 1 ? 'old' : 'new', runtimeEpoch: 'e1' })
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected).toBeUndefined()
  expect(view.result.current.reason).toContain('The service changed')
  act(() => view.result.current.refresh())
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('a')
  expect(view.result.current.targetId).toBe('new')
})

it('无可用 Agent 保留不可用原因，禁止选中', async () => {
  h.invoke.mockImplementation(async name => name === 'runtime_agents_list' ? [agent('a', false)] : { targetId: 't1', runtimeEpoch: 'e1' })
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.reason).toBe('No assistants available')
  expect(view.result.current.agents[0].unavailableReason).toBe('离线')
  expect(view.result.current.selected).toBeUndefined()
})

it.each([
  ['agent_model_required', 'This assistant has no model configured yet. Configure one on the Experts page in Settings.'],
  ['global_model_required', 'No global model is selected. Go to Settings → Management → Models to add and select one.'],
])('允许选择缺模型的默认助手并提示 %s', async (unavailableReason, hint) => {
  respond([edge(false, { unavailableReason }), agent('expert')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.reason).toBe(hint)
  act(() => view.result.current.select('expert'))
  expect(view.result.current.selected?.id).toBe('expert')
  expect(view.result.current.reason).toBe('')
})

it('目标切换后旧列表迟到不能覆盖新目标的选择', async () => {
  let finishOld!: (value: unknown) => void
  let listCalls = 0
  h.invoke.mockImplementation(async name => name === 'runtime_agents_list'
    ? ++listCalls === 1 ? new Promise(resolve => { finishOld = resolve }) : [agent('new-agent')]
    : { targetId: h.epoch === 'e1' ? 'old-target' : 'new-target', runtimeEpoch: h.epoch })
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  h.epoch = 'e2'
  view.rerender()
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('new-agent')
  await act(async () => finishOld([agent('old-agent')]))
  expect(view.result.current.selected?.id).toBe('new-agent')
  expect(view.result.current.targetId).toBe('new-target')
})

it('选择专家后默认条目仍按默认助手呈现，可恢复默认', async () => {
  respond([edge(), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.usingDefault).toBe(true)
  act(() => view.result.current.select('expert-b'))
  expect(view.result.current.selected?.id).toBe('expert-b')
  expect(view.result.current.usingDefault).toBe(false)
  act(() => view.result.current.useDefault())
  expect(view.result.current.selected?.id).toBe('edge')
  expect(view.result.current.usingDefault).toBe(true)
})


it('取消唯一专家后缺少默认助手时保持未选，刷新也不会自动选回专家', async () => {
  respond([agent('solo')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  expect(view.result.current.selected?.id).toBe('solo')
  act(() => view.result.current.useDefault())
  expect(view.result.current.selected).toBeUndefined()
  expect(view.result.current.reason).toBe('Select an assistant')
  act(() => view.result.current.refresh())
  await act(async () => {})
  expect(view.result.current.selected).toBeUndefined()
  // 用户仍可重新选择同一专家。
  act(() => view.result.current.select('solo'))
  expect(view.result.current.selected?.id).toBe('solo')
})

it('取消专家后默认助手离线时不重新选回专家', async () => {
  respond([edge(false), agent('expert-b')])
  const view = renderHook(() => useRuntimeAgents(true))
  await act(async () => {})
  act(() => view.result.current.select('expert-b'))
  expect(view.result.current.selected?.id).toBe('expert-b')
  act(() => view.result.current.useDefault())
  expect(view.result.current.selected).toBeUndefined()
  expect(view.result.current.usingDefault).toBe(true)
  act(() => view.result.current.refresh())
  await act(async () => {})
  expect(view.result.current.selected).toBeUndefined()
})
