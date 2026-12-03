import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => h.invoke(...args) }))
vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))

import { LocalModelStatusControl } from '../LocalModelStatus'
import i18n from '@/i18n/setup'
import { TranslationContext } from '@/i18n/context'
import { refreshLocalModels, useLocalModelStatus } from '@/stores/local-model-status-store'
import { useVoiceStatusStore } from '@/stores/voice-status-store'
import type { LocalModelSnapshot } from '@/lib/local-model-status'

const source = (data: unknown) => ({ available: true, data, error: null })
const fixture = (): LocalModelSnapshot => ({
  checked_at: Date.now(),
  gateway: { asr: source([]), llm: source([{ id: 'intent-model', status: 'downloaded' }]), embed: source([]), errors: source({ errors: [] }) },
  intent: source({ models: [{ model_type: 'llm', name: 'intent-model', server: { status: 'stopped' }, download: { status: 'completed' } }] }),
  voice: source({ audio_online: true, models: [{ id: 'xiaojin-kws', state: 'loaded' }, { id: 'silero-vad', state: 'loaded' }] }),
})

describe('本地模型统一入口', () => {
  beforeEach(() => {
    i18n.changeLanguage('zh-CN')
    vi.clearAllMocks()
    useLocalModelStatus.setState({ snapshot: fixture(), refreshing: false, error: null, open: false })
    useVoiceStatusStore.setState({ status: null, offline: false })
    h.invoke.mockImplementation(() => Promise.resolve(fixture()))
  })
  it('顶部统一入口打开检查面板，检查始终只调用只读宿主命令', async () => {
    render(<><LocalModelStatusControl /><input aria-label="消息" /></>)
    fireEvent.click(screen.getByRole('button', { name: /^本地模型：/ }))
    expect(await screen.findByText('intent-model')).toBeVisible()
    expect(screen.getByText('已安装 · 按需加载')).toBeVisible()
    expect(screen.getByText('状态检查不会下载或加载模型。', { exact: false })).toBeVisible()
    await waitFor(() => expect(h.invoke).toHaveBeenCalled())
    expect(h.invoke.mock.calls.every(([command]) => command === 'local_model_status_snapshot')).toBe(true)
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续输入' } })
    expect(screen.getByLabelText('消息')).toHaveValue('继续输入')
  })
  it('本地模型面板不再展示语音唤醒、VAD 或 ASR 模型', async () => {
    render(<LocalModelStatusControl />)
    fireEvent.click(screen.getByRole('button', { name: /^本地模型：/ }))
    expect(await screen.findByText('intent-model')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('本地模型已准备')
    expect(screen.queryByText('语音唤醒')).not.toBeInTheDocument()
    expect(screen.queryByText('语音活动检测')).not.toBeInTheDocument()
    expect(screen.queryByText('语音识别')).not.toBeInTheDocument()
    expect(screen.queryByText('BiBit Voice')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/语音/)
  })
  it('顶部入口位于窗口拖动层之上并能独立打开面板', async () => {
    render(<LocalModelStatusControl />)
    const trigger = screen.getByRole('button', { name: /^本地模型：/ })
    // 根布局的窗口拖动层是 fixed z-20；遵循顶部其他交互控件的 z-50。
    expect(trigger).toHaveClass('relative', 'z-50')
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: '本地模型状态' })).toBeVisible()
    expect(screen.getByText('intent-model')).toBeVisible()
  })
  it('获取状态失败时保留上次记录并明确标为上次状态', async () => {
    h.invoke.mockRejectedValue(new Error('断开'))
    render(<LocalModelStatusControl />)
    fireEvent.click(screen.getByRole('button', { name: /^本地模型：/ }))
    expect(await screen.findByText('暂时无法刷新，以下为最近一次状态')).toBeVisible()
    expect(screen.getByText('intent-model')).toBeVisible()
    expect(screen.getByText('已安装 · 按需加载（上次状态）')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('状态需要刷新')
  })
  it('顶部面板内可手动刷新并从读取失败恢复，刷新期间避免重复触发', async () => {
    h.invoke.mockRejectedValue(new Error('断开'))
    render(<LocalModelStatusControl />)
    fireEvent.click(screen.getByRole('button', { name: /^本地模型：/ }))
    expect(await screen.findByText('暂时无法刷新，以下为最近一次状态')).toBeVisible()
    const refresh = screen.getByRole('button', { name: '刷新模型状态' })
    await waitFor(() => expect(refresh).toBeEnabled())
    let resolve: (value: LocalModelSnapshot) => void = () => {}
    h.invoke.mockImplementation(() => new Promise<LocalModelSnapshot>((done) => { resolve = done }))
    const callsBeforeRefresh = h.invoke.mock.calls.length
    fireEvent.click(refresh)
    expect(refresh).toBeDisabled()
    fireEvent.click(refresh)
    expect(h.invoke).toHaveBeenCalledTimes(callsBeforeRefresh + 1)
    const recovered = { ...fixture(), checked_at: Date.now() + 1000 }
    await act(async () => { resolve(recovered) })
    expect(refresh).toBeEnabled()
    expect(screen.queryByText('暂时无法刷新，以下为最近一次状态')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('本地模型已准备')
    expect(screen.getByText(`更新于 ${new Date(recovered.checked_at).toLocaleTimeString('zh-CN')}`)).toBeVisible()
    expect(h.invoke.mock.calls.every(([command]) => command === 'local_model_status_snapshot')).toBe(true)
  })
  it('keeps the panel open and updates labels, status and diagnostics when the language changes', async () => {
    const snapshot = fixture()
    snapshot.gateway.llm.data = [{ id: 'intent-model', status: 'error', error_message: '原始故障信息' }]
    h.invoke.mockResolvedValue(snapshot)
    const panel = () => (
      <TranslationContext.Provider value={{ t: i18n.t, i18n: { ...i18n } }}>
        <LocalModelStatusControl />
      </TranslationContext.Provider>
    )
    const view = render(panel())
    fireEvent.click(screen.getByRole('button', { name: /^本地模型：/ }))
    expect(await screen.findByText('本地意图理解')).toBeVisible()
    expect(screen.getByRole('dialog', { name: '本地模型状态' })).toBeVisible()
    expect(screen.getByText('原始故障信息').closest('details')).not.toHaveAttribute('open')

    i18n.changeLanguage('en')
    view.rerender(panel())
    expect(screen.getByRole('dialog', { name: 'Local model status' })).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('1 local capability needs preparation')
    expect(screen.getByRole('button', { name: 'Refresh model status' })).toBeEnabled()
    expect(screen.getByText('Local intent recognition')).toBeVisible()
    expect(screen.getByText('Diagnostic details')).toBeVisible()
    expect(screen.getByText('原始故障信息')).toBeInTheDocument()
    expect(screen.queryByText('本地意图理解')).not.toBeInTheDocument()
  })
  it('keeps a single shared summary row across Gateway failure and recovery', async () => {
    i18n.changeLanguage('en')
    const snapshot = fixture()
    snapshot.gateway.llm = source([{ id: 'intent-model', status: 'loaded' }])
    snapshot.intent = source({ models: [{ model_type: 'llm', name: 'intent-model', server: { status: 'running' } }] })
    snapshot.memory = source({ gateway_matches_snapshot: true, models: [
      { purpose: 'summary', domain: 'llm', model_id: 'intent-model', provider: 'gateway', enabled: true },
      { purpose: 'recall', domain: 'embed', model_id: 'recall-model', provider: 'gateway', enabled: false },
    ] })
    h.invoke.mockResolvedValue(snapshot)
    render(<LocalModelStatusControl />)
    fireEvent.click(screen.getByRole('button', { name: /^Local models:/ }))
    const label = 'Local intent recognition / Memory summarization'
    const row = () => screen.getByText(label).closest('li')!
    expect(await screen.findByText(label)).toBeVisible()
    expect(screen.getAllByText('intent-model')).toHaveLength(1)
    expect(screen.queryByText('Memory recall')).not.toBeInTheDocument()
    expect(row()).toHaveTextContent('Loaded')
    const refresh = screen.getByRole('button', { name: 'Refresh model status' })
    await waitFor(() => expect(refresh).toBeEnabled())
    h.invoke.mockResolvedValue({ ...snapshot, gateway: {
      ...snapshot.gateway, llm: { available: false, data: null, error: 'Gateway unavailable' },
    } })
    fireEvent.click(refresh)
    await waitFor(() => expect(row()).toHaveTextContent('Unconfirmed'))
    expect(screen.getAllByText('intent-model')).toHaveLength(1)
    expect(screen.getByText('Language model service status is unconfirmed.')).toBeVisible()
    h.invoke.mockResolvedValue(snapshot)
    fireEvent.click(refresh)
    await waitFor(() => expect(row()).toHaveTextContent('Loaded'))
    expect(screen.getAllByText('intent-model')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Local models are ready')
    expect(h.invoke.mock.calls.every(([command]) => command === 'local_model_status_snapshot')).toBe(true)
  })
  it('并发刷新复用一次请求，模型失败不阻塞输入', async () => {
    let resolve: (snapshot: LocalModelSnapshot) => void = () => {}
    h.invoke.mockImplementation(() => new Promise<LocalModelSnapshot>((done) => { resolve = done }))
    const first = refreshLocalModels()
    const second = refreshLocalModels()
    expect(first).toBe(second)
    expect(h.invoke).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(fixture()); await first })
  })
})
