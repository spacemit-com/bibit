import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import type { ComponentType } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalModelSnapshot } from '@/lib/local-model-status'

const h = vi.hoisted(() => ({ invoke: vi.fn(), setCurrentThreadId: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => h.invoke(...args) }))
vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: { component: ComponentType }) => config,
  useSearch: () => ({}),
  useLocation: () => ({ pathname: '/' }),
  useNavigate: () => vi.fn(),
}))
vi.mock('@/hooks/useThreads', () => ({ useThreads: () => ({ setCurrentThreadId: h.setCurrentThreadId }) }))
vi.mock('@/hooks/useLeftPanel', () => ({ useLeftPanel: () => ({ open: true, setLeftPanel: vi.fn() }) }))
vi.mock('@/hooks/useSettingsNavigation', () => ({
  useSettingsNavigation: (selector: (state: { origin?: string }) => unknown) => selector({}),
}))
vi.mock('@/stores/titlebar-layout-store', () => ({
  useTitlebarLayout: (selector: (state: { layout: { left: string[]; right: string[] } }) => unknown) => selector({ layout: { left: [], right: [] } }),
}))
vi.mock('@/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/i18n/react-i18next-compat', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/components/RuntimeControls', () => ({ RuntimeControls: () => <span>Runtime 已连接</span> }))
// 保留真实首页、HeaderPage、模型状态控件与 store；仅隔离对话后端。
vi.mock('@/containers/ChatInput', () => ({ default: () => <textarea aria-label="消息" /> }))

import { Route } from '../index'
import i18n from '@/i18n/setup'
import { useLocalModelStatus } from '@/stores/local-model-status-store'

const source = (data: unknown) => ({ available: true, data, error: null })
function snapshot(status = 'downloaded'): LocalModelSnapshot {
  return {
    checked_at: Date.now(),
    gateway: { asr: source([]), llm: source([{ id: 'intent-model', status }]), embed: source([]), errors: source({ errors: [] }) },
    intent: source({ models: [{ model_type: 'llm', name: 'intent-model' }] }),
    voice: source({}),
  }
}

describe('新会话本地模型统一入口', () => {
  beforeEach(() => {
    i18n.changeLanguage('zh-CN')
    vi.clearAllMocks()
    useLocalModelStatus.setState({ snapshot: null, refreshing: false, error: null, open: false })
  })

  it.each([
    ['正常待用', 'downloaded', '本地模型已准备'],
    ['未安装', 'available', '1 项本地能力待准备'],
    ['加载中', 'loading', '本地模型准备中'],
    ['准备失败', 'error', '1 项本地能力待准备'],
    ['未知', 'unknown', '部分模型状态待确认'],
    ['刷新失败', 'refresh-failed', '状态需要刷新'],
  ])('%s 时只保留顶部入口，详情可查看且关闭后继续输入', async (_name, state, summary) => {
    const data = snapshot(state === 'refresh-failed' ? 'downloaded' : state)
    useLocalModelStatus.setState({ snapshot: data })
    if (state === 'refresh-failed') h.invoke.mockRejectedValue(new Error('读取失败'))
    else h.invoke.mockResolvedValue(data)
    const Index = Route.component as ComponentType
    render(<Index />)
    await waitFor(() => expect(useLocalModelStatus.getState().refreshing).toBe(false))

    const trigger = screen.getByRole('button', { name: `本地模型：${summary}` })
    expect(screen.getAllByRole('button', { name: /^本地模型：/ })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '查看本地模型状态' })).not.toBeInTheDocument()
    expect(screen.queryByText('查看状态')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(summary)).not.toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: '消息' })
    expect(input).toBeEnabled()
    fireEvent.change(input, { target: { value: '继续提问' } })

    fireEvent.click(trigger)
    const panel = await screen.findByRole('dialog', { name: '本地模型状态' })
    expect(within(panel).getByRole('status')).toHaveTextContent(summary)
    expect(within(panel).getByRole('button', { name: '刷新模型状态' })).toBeInTheDocument()
    fireEvent.keyDown(panel, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(input).toHaveValue('继续提问')
    expect(input).toBeEnabled()
  })

  it('后台模型状态变化不添加全局提示或清空正在编辑的内容', async () => {
    const data = snapshot()
    h.invoke.mockResolvedValue(data)
    useLocalModelStatus.setState({ snapshot: data })
    const Index = Route.component as ComponentType
    render(<Index />)
    await waitFor(() => expect(useLocalModelStatus.getState().refreshing).toBe(false))
    const input = screen.getByRole('textbox', { name: '消息' })
    fireEvent.change(input, { target: { value: '正在编辑的消息' } })
    act(() => useLocalModelStatus.setState({ snapshot: snapshot('error') }))
    expect(screen.getByRole('button', { name: '本地模型：1 项本地能力待准备' })).toBeInTheDocument()
    expect(screen.queryByText('1 项本地能力待准备')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(input).toHaveValue('正在编辑的消息')
  })
})
