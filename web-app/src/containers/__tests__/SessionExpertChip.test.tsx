import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

const h = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('@/stores/runtime-store', () => ({
  useRuntimeStore: (select: any) => select({ runtimeEpoch: 'e1', runtimeId: 'bianbu' }),
}))

import { SessionExpertChip } from '../SessionExpertChip'
import i18n from '@/i18n/setup'

type Agent = {
  id: string
  name: string
  zhName: string
  enName?: string
  origin: string
  available: boolean
  unavailableReason: string
}
const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id, name: id, zhName: '', origin: 'user', available: true, unavailableReason: '', ...extra,
})
const edge = (id = 'builtin', origin = 'system', extra: Partial<Agent> = {}) =>
  agent(id, { name: 'BibitEdgeAssistant', zhName: 'Bibit端侧智能助手', origin, ...extra })
const legacyEdge = (id = 'legacy', origin = 'system', extra: Partial<Agent> = {}) =>
  agent(id, { name: 'BibitEdgeAssistant-Legacy', zhName: 'Legacy端侧智能助手', origin, ...extra })
const respond = (agents: Agent[]) => {
  h.invoke.mockImplementation(async (name: string) =>
    name === 'runtime_agents_list' ? agents : { targetId: 't1', runtimeEpoch: 'e1' })
}

beforeEach(() => {
  localStorage.clear()
  i18n.changeLanguage('en')
  h.invoke.mockReset()
  respond([agent('bianbu.audit', { zhName: '代码审查专家' })])
})

afterEach(() => {
  i18n.changeLanguage('en')
})

it('显示会话绑定专家的当前语言名称', async () => {
  render(<SessionExpertChip agentId="bianbu.audit" enabled />)
  await act(async () => {})
  const chip = screen.getByTestId('session-expert-chip')
  expect(chip).toHaveTextContent('代码审查专家')
  expect(chip).toHaveAttribute('title', expect.stringContaining('代码审查专家'))
  // 顶部专家标签用中性色，不再沿用主题绿色。
  expect(chip.className).toContain('bg-muted')
  expect(chip.className).toContain('text-foreground/70')
  expect(chip.className).not.toContain('text-primary')
  expect(chip.className).not.toContain('bg-primary/10')
})

it('默认端侧助手不占标签位', async () => {
  respond([edge(), agent('expert-b', { zhName: '代码专家' })])
  render(<SessionExpertChip agentId="builtin" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
})

it('用户覆盖端侧助手后 origin 变成 user，仍按端侧默认隐藏', async () => {
  respond([edge('builtin', 'user')])
  render(<SessionExpertChip agentId="builtin" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
})

it('目录 fallback 的唯一其他专家顶部继续显示', async () => {
  respond([agent('solo', { zhName: '独立专家' })])
  render(<SessionExpertChip agentId="solo" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('独立专家')
})

it('只有 Legacy 名称的端侧也作为默认隐藏', async () => {
  respond([legacyEdge('legacy'), agent('knowledge', { zhName: '知识助手' })])
  render(<SessionExpertChip agentId="legacy" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
})

it('当前端侧与 Legacy 并存时只隐藏当前端侧，Legacy 绑定保留', async () => {
  respond([edge('builtin'), legacyEdge('legacy')])
  const hidden = render(<SessionExpertChip agentId="builtin" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
  hidden.unmount()
  render(<SessionExpertChip agentId="legacy" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('Legacy端侧智能助手')
})

it('system 端侧优先为默认隐藏，同名的 user legacy 绑定仍显示', async () => {
  respond([
    edge('builtin', 'system', { enName: 'Bibit Edge Assistant' }),
    edge('legacy', 'user', { enName: 'Legacy Edge Assistant' }),
    agent('expert-b', { zhName: '代码专家' }),
  ])
  const hidden = render(<SessionExpertChip agentId="builtin" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
  hidden.unmount()
  render(<SessionExpertChip agentId="legacy" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('Legacy Edge Assistant')
})

it('专家目录取不到该 id 时回落通用助手名称，不暴露内部 id', async () => {
  render(<SessionExpertChip agentId="gone.expert" enabled />)
  await act(async () => {})
  const chip = screen.getByTestId('session-expert-chip')
  expect(chip).toHaveTextContent('Assistant')
  expect(chip).not.toHaveTextContent('gone.expert')
})

it('专家目录为空时不占位', async () => {
  respond([])
  render(<SessionExpertChip agentId="bianbu.audit" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
})

it('中文用 zhName，英文用 enName', async () => {
  respond([agent('bianbu.audit', { zhName: '代码审查专家', enName: 'Code Reviewer' })])
  i18n.changeLanguage('zh-CN')
  const zh = render(<SessionExpertChip agentId="bianbu.audit" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('代码审查专家')
  zh.unmount()
  i18n.changeLanguage('en')
  render(<SessionExpertChip agentId="bianbu.audit" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('Code Reviewer')
})

it('只读目录不消费宿主动作写入的下一次会话指定', async () => {
  respond([edge(), agent('expert-b', { zhName: '代码专家' })])
  localStorage.setItem('bibit:agent:pending:t1', 'expert-b')
  render(<SessionExpertChip agentId="expert-b" enabled />)
  await act(async () => {})
  expect(screen.getByTestId('session-expert-chip')).toHaveTextContent('代码专家')
  expect(localStorage.getItem('bibit:agent:pending:t1')).toBe('expert-b')
})

it('非 Runtime 会话或没有绑定专家时不占位', async () => {
  const view = render(<SessionExpertChip agentId="" enabled />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
  view.rerender(<SessionExpertChip agentId="bianbu.audit" enabled={false} />)
  await act(async () => {})
  expect(screen.queryByTestId('session-expert-chip')).not.toBeInTheDocument()
  expect(h.invoke).not.toHaveBeenCalledWith('runtime_agents_list', expect.anything())
})
