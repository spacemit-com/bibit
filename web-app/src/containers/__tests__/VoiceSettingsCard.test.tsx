import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  emitEvent: undefined as undefined | ((payload: unknown) => void),
  dispose: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => h.invoke(...args),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn((event: string, handler: (payload: unknown) => void) => {
    // VoiceStatusBridge 还会注册 voice-overlay-opened，别让它顶掉状态事件。
    if (event === 'voice-tool-event') h.emitEvent = handler
    return Promise.resolve(h.dispose)
  }),
}))

vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))
import VoiceSettingsCard from '@/containers/VoiceSettingsCard'
import { VoiceStatusBridge } from '@/components/VoiceStatusBridge'
import { useVoiceStatusStore } from '@/stores/voice-status-store'

const renderCard = () =>
  render(
    <>
      <VoiceStatusBridge />
      <VoiceSettingsCard />
    </>
  )

const readyStatus = {
  event: 'status',
  wake: true,
  asr: true,
  audio_ready: true,
  kws_loaded: true,
  asr_loaded: true,
  asr_model_type: 'sensevoice',
  mode: 'idle',
}

// 本次改造之后的服务端快照带 desired；旧服务端没有该字段。
const modernStatus = {
  ...readyStatus,
  partial_switches: true,
  queued_model_switch: true,
  desired: { asr_model_type: 'sensevoice', pending: false },
}

describe('VoiceSettingsCard', () => {
  beforeEach(() => {
    h.invoke.mockReset()
    // 默认所有 invoke 都返回一份就绪快照；单个用例再用 Once 覆盖自己关心的那次调用。
    h.invoke.mockResolvedValue(readyStatus)
    h.emitEvent = undefined
    h.dispose.mockClear()
    useVoiceStatusStore.setState({
      status: null,
      audioSources: [],
      offline: false,
      switching: null,
      switchError: null,
      switchIntent: null,
    })
  })

  it('renders service readiness and switch states from get_status', async () => {
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_get_status')
    })
    await waitFor(() => {
      expect(screen.getAllByText('Voice service is running; voice wake-up and speech recognition are ready.')).toHaveLength(1)
    })
    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(2)
    expect(screen.getByRole('switch', { name: 'Voice wake-up' })).toHaveAttribute('aria-checked', 'true')
    expect(switches[0]).toHaveAttribute('aria-checked', 'true')
    expect(switches[1]).toHaveAttribute('aria-checked', 'true')
  })

  it('displays an arbitrary Gateway model ID as read-only without a model command', async () => {
    h.invoke.mockResolvedValue({
      ...readyStatus,
      asr_model_type: 'vendor/custom-asr-v2',
      asr_model_managed_by: 'gateway',
      asr_backend: { phase: 'ready' },
    })
    renderCard()
    expect(await screen.findByLabelText('Recognition engine')).toHaveTextContent('vendor/custom-asr-v2')
    expect(screen.getByText('The recognition model is managed by Gateway; changes follow the Gateway configuration.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /vendor\/custom-asr-v2|SenseVoice|Qwen3/ })).not.toBeInTheDocument()
    expect(h.invoke.mock.calls.some(([command]) => command === 'voice_tool_set_asr_model')).toBe(false)
  })

  it('shows Gateway unavailability while keeping the connected Voice switches usable', async () => {
    h.invoke.mockResolvedValue({
      ...readyStatus,
      asr_model_type: '',
      asr_model_managed_by: 'gateway',
      asr_loaded: false,
      asr_backend: { phase: 'blocked' },
    })
    renderCard()
    expect(await screen.findByText('Gateway speech recognition is unavailable. Check the Gateway service and model configuration.')).toBeVisible()
    expect(screen.queryByText('Voice service is not connected; voice input is unavailable.')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Recognition engine')).toHaveTextContent('Not available')
    expect(screen.getAllByRole('switch').every((control) => !control.hasAttribute('disabled'))).toBe(true)
  })

  it('clears the previous model when Gateway loses its current model', async () => {
    h.invoke.mockResolvedValue({
      ...readyStatus,
      asr_model_type: 'qwen3-asr',
      asr_model_managed_by: 'gateway',
    })
    renderCard()
    expect(await screen.findByLabelText('Recognition engine')).toHaveTextContent('qwen3-asr')
    await act(async () => {
      h.emitEvent?.({ payload: {
        ...readyStatus,
        asr_model_type: '',
        asr_model_managed_by: 'gateway',
        asr_loaded: false,
        asr_backend: { phase: 'blocked' },
      } })
    })
    expect(screen.getByLabelText('Recognition engine')).toHaveTextContent('Not available')
    expect(screen.queryByText('qwen3-asr')).not.toBeInTheDocument()
  })

  it('sends only the clicked switch field with a request id', async () => {
    h.invoke.mockResolvedValueOnce(modernStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })
    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_set_switches', {
        wake: false,
        requestId: expect.stringMatching(/^sw-/),
      })
    })
  })

  it("ignores another client's receipt and keeps this window's intent", async () => {
    h.invoke.mockResolvedValueOnce(modernStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    let releaseSwitch: ((value: unknown) => void) | undefined
    h.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSwitch = resolve
        })
    )
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })

    // 别的窗口/CLI 触发的回执：id 不匹配，不能清掉本窗口的在途意图。
    await act(async () => {
      h.emitEvent?.({
        payload: {
          event: 'switches_applied',
          request_id: 'cli-42',
          wake: true,
          asr: true,
        },
      })
    })
    expect(screen.getAllByRole('switch')[0]).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(
      screen.getAllByText('Applying the voice switches…').length
    ).toBeGreaterThan(0)
    releaseSwitch?.(undefined)
  })

  it('falls back to a full payload for a legacy service', async () => {
    // 旧服务端对缺失字段取默认 true，只发一个字段会把另一个开关一起打开。
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })
    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_set_switches', {
        wake: false,
        asr: true,
      })
    })
  })

  it('falls back to a full payload when the capability bit is absent', async () => {
    // 只凭 desired 猜版本是错的：能力位缺失就必须退回全量提交。
    h.invoke.mockResolvedValueOnce({
      ...readyStatus,
      desired: { asr_model_type: 'sensevoice', pending: false },
    })
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })
    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_set_switches', {
        wake: false,
        asr: true,
      })
    })
  })

  it('shows the clicked switch as applying and converges on the receipt', async () => {
    h.invoke.mockResolvedValueOnce(modernStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    let releaseSwitch: ((value: unknown) => void) | undefined
    h.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSwitch = resolve
        })
    )
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })

    // 乐观显示用户意图，并说明服务端正在应用。
    expect(screen.getAllByRole('switch')[0]).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(
      screen.getAllByText('Applying the voice switches…').length
    ).toBeGreaterThan(0)

    // 回执必须带回这次点击的 requestId，界面才会收敛（关联链路是真的）。
    const call = h.invoke.mock.calls.find(
      (entry) => entry[0] === 'voice_tool_set_switches'
    )
    const appliedId = (call?.[1] as { requestId: string }).requestId
    await act(async () => {
      h.emitEvent?.({
        payload: {
          event: 'switches_applied',
          request_id: appliedId,
          wake: false,
          asr: true,
        },
      })
    })
    await waitFor(() => {
      expect(
        screen.getAllByText(
          'Voice service is running; voice wake-up and speech recognition are ready.'
        )
      ).toHaveLength(1)
    })
    releaseSwitch?.(undefined)
  })

  it('shows the offline description when the service is unreachable', async () => {
    h.invoke.mockRejectedValueOnce(new Error('Voice Tool 未连接'))
    renderCard()
    await waitFor(() => {
      expect(
        screen.getAllByText('Voice service is not connected; voice input is unavailable.')
      ).toHaveLength(1)
    })
    expect(screen.getAllByRole('switch')[0]).toBeDisabled()
  })

  it('keeps the service state when a switch command is unconfirmed', async () => {
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    // 命令超时说明服务端可能只是忙，不能因此把界面推进"未连接"。
    h.invoke.mockImplementation((command: string) =>
      command === 'voice_tool_set_switches'
        ? Promise.reject(new Error('语音命令超时'))
        : Promise.resolve(readyStatus)
    )
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch')[0])
    })

    // 未确认时读一次快照对账，并且不把界面推进离线态。
    await waitFor(() => {
      const probes = h.invoke.mock.calls.filter(
        (call) => call[0] === 'voice_tool_get_status'
      )
      expect(probes.length).toBeGreaterThan(1)
    })
    expect(
      screen.queryAllByText(
        'Voice service is not connected; voice input is unavailable.'
      )
    ).toHaveLength(0)
    expect(screen.getAllByRole('switch')[0]).not.toBeDisabled()
  })

  it('updates from voice-tool-event status broadcasts', async () => {
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      h.emitEvent?.({
        payload: { ...readyStatus, wake: false },
      })
    })
    await waitFor(() => {
      expect(screen.getAllByRole('switch')[0]).toHaveAttribute(
        'aria-checked',
        'false'
      )
    })
  })

  it('shows the target engine and keeps the switches usable while switching', async () => {
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    await act(async () => {
      h.emitEvent?.({
        payload: {
          ...readyStatus,
          asr_loaded: false,
          switching: {
            kind: 'asr_model',
            from: 'sensevoice',
            to: 'qwen3_asr_0.6b',
            request_id: 'sw-3',
            elapsed_ms: 900,
          },
        },
      })
    })

    // 兼容旧服务端切换事件时可提示目标；只读模型始终显示生效值，开关继续可用。
    expect(
      screen.getAllByText(/Switching to qwen3_asr_0.6b/).length
    ).toBeGreaterThan(0)
    expect(screen.getByLabelText('Recognition engine')).toHaveTextContent('sensevoice')
    expect(screen.getAllByRole('switch')[0]).not.toBeDisabled()
  })

  it('surfaces a failed switch with its reason and keeps the effective engine', async () => {
    h.invoke.mockResolvedValueOnce(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    await act(async () => {
      h.emitEvent?.({ payload: { event: 'error', code: 'ASR_MODEL_FILES_MISSING' } })
    })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The target engine is missing model files; nothing was switched.'
    )
    expect(screen.getByLabelText('Recognition engine')).toHaveTextContent('sensevoice')
  })

  it('把服务端阈值投影成档位标签（阈值越低档位越高）', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    // 服务端阈值来自 get_status 的第二个事件（parameters），合并后由 store 投影。
    await act(async () => {
      h.emitEvent?.({ payload: { ...readyStatus, kws_threshold: 0.12 } })
    })
    expect(
      await screen.findByRole('button', { name: 'Wake sensitivity' })
    ).toHaveTextContent('Medium (default)')

    // 概率阈值越低越灵敏：0.08 应当落到"高"档，而不是显示成"低"。
    await act(async () => {
      h.emitEvent?.({ payload: { ...readyStatus, kws_threshold: 0.08 } })
    })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Wake sensitivity' })
      ).toHaveTextContent('High (easier to trigger)')
    )
  })

  it('参数事件只合并自己的字段，随后的 status 事件不会把档位打回默认', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    await act(async () => {
      h.emitEvent?.({ payload: { ...readyStatus, kws_threshold: 0.12 } })
    })
    // 服务端先发 status、再发 parameters；阈值只在后者里。
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', kws_threshold: 0.08 } })
    })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Wake sensitivity' })
      ).toHaveTextContent('High (easier to trigger)')
    )

    // 紧随其后的 status 事件不带阈值：整体替换会把它抹掉，字段级合并不会。
    await act(async () => {
      h.emitEvent?.({ payload: { ...readyStatus } })
    })
    expect(
      screen.getByRole('button', { name: 'Wake sensitivity' })
    ).toHaveTextContent('High (easier to trigger)')
  })

  it('服务端阈值不在档位上时显示原始值，而不是回落成默认档', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', kws_threshold: 0.3 } })
    })

    // 0.3 不在 0.20/0.12/0.08 三档里：显示原值，不能报成"中（默认）"。
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Wake sensitivity' })
      ).toHaveTextContent('Custom (0.3)')
    )
  })

  it('录音设备下拉显示服务端当前生效的设备，设备已消失时保留原名', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })

    // 服务端报的当前设备与枚举列表一致时，显示列表里的描述。
    await act(async () => {
      h.emitEvent?.({
        payload: {
          event: 'audio_sources',
          sources: [{ name: 'alsa_input.foo', description: 'Built-in Audio 立体声' }],
        },
      })
    })
    await act(async () => {
      h.emitEvent?.({
        payload: { ...readyStatus, audio_source: 'alsa_input.foo' },
      })
    })
    expect(await screen.findByRole('button', { name: 'Microphone' })).toHaveTextContent(
      'Built-in Audio 立体声'
    )

    // 设备被拔掉（枚举里没有了）但仍是生效值：必须保留原名，不能显示成别的设备。
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'audio_sources', sources: [] } })
    })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Microphone' })).toHaveTextContent(
        'alsa_input.foo'
      )
    )
  })

  it('未读取到语言参数时不把默认语言显示为已生效', async () => {
    renderCard()
    const language = screen.getByRole('button', { name: 'Recognition language' })
    await waitFor(() => expect(language).toBeEnabled())
    expect(language).toHaveTextContent('Not confirmed')
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', qwen3_language: 'auto' } })
    })
    expect(language).toHaveTextContent('Automatic')
  })

  it('识别语言切换调用服务端命令并显示确认结果', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', qwen3_language: 'zh,en' } })
    })

    h.invoke.mockResolvedValueOnce({ event: 'parameters', qwen3_language: 'en' })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Recognition language' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'English' }))

    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_set_language', {
        language: 'en',
      })
    })
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', qwen3_language: 'en' } })
    })
    expect(
      screen.getByRole('button', { name: 'Recognition language' })
    ).toHaveTextContent('English')
  })

  it('识别语言命令失败时保留原值并显示错误', async () => {
    // 失败后的 get_status 对账也要带回服务端的原语言，而不是缺少参数的快照。
    h.invoke.mockResolvedValue({ ...readyStatus, qwen3_language: 'zh,en' })
      .mockResolvedValueOnce(readyStatus).mockRejectedValueOnce('language failed')
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', qwen3_language: 'zh,en' } })
    })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Recognition language' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'English' }))

    await waitFor(() => {
      expect(screen.getByText('language failed')).toBeVisible()
      expect(
        screen.getByRole('button', { name: 'Recognition language' })
      ).toHaveTextContent('Automatic (Chinese + English)')
    })
  })

  it('刷新录音设备时重新请求清单并更新下拉', async () => {
    h.invoke.mockResolvedValue(readyStatus)
    renderCard()
    await waitFor(() => {
      expect(screen.getAllByRole('switch')).toHaveLength(2)
    })
    h.invoke.mockClear()
    h.invoke.mockResolvedValueOnce([
      { name: 'alsa_input.usb', description: 'USB Microphone' },
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Refresh the device list' }))

    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith('voice_tool_get_audio_sources')
    })
    await waitFor(() => expect(useVoiceStatusStore.getState().audioSources).toEqual([
      { name: 'alsa_input.usb', description: 'USB Microphone' },
    ]))
    expect(screen.getByRole('button', { name: 'Microphone' })).toHaveTextContent(
      'Follow the system default'
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'Microphone' }), { key: 'Enter' })
    expect(await screen.findByRole('menuitem', { name: 'USB Microphone' })).toBeVisible()
  })

  it('刷新超时保留已有设备清单', async () => {
    renderCard()
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(2))
    act(() => useVoiceStatusStore.setState({ audioSources: [{ name: 'usb', description: 'USB Mic' }] }))
    h.invoke.mockRejectedValueOnce('语音命令超时')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh the device list' }))
    await screen.findByText('语音命令超时')
    expect(useVoiceStatusStore.getState().audioSources).toEqual([{ name: 'usb', description: 'USB Mic' }])
  })

  it('关联刷新返回空清单时清掉旧设备', async () => {
    renderCard()
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(2))
    act(() => useVoiceStatusStore.setState({ audioSources: [{ name: 'usb', description: 'USB Mic' }] }))
    h.invoke.mockResolvedValueOnce([])
    fireEvent.click(screen.getByRole('button', { name: 'Refresh the device list' }))
    await waitFor(() => expect(useVoiceStatusStore.getState().audioSources).toEqual([]))
  })

  it('迟到的语言命令回执不会覆盖较新的服务广播', async () => {
    renderCard()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Recognition language' })).toBeEnabled())
    let resolve!: (value: unknown) => void
    h.invoke.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Recognition language' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'English' }))
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'parameters', qwen3_language: 'ja' } })
      resolve({ event: 'parameters', qwen3_language: 'en' })
    })
    expect(useVoiceStatusStore.getState().status?.qwen3_language).toBe('ja')
  })

  it('迟到的刷新回执不会覆盖较新的设备广播', async () => {
    renderCard()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh the device list' })).toBeEnabled())
    let resolve!: (value: unknown) => void
    h.invoke.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh the device list' }))
    const sources = [{ name: 'usb-new', description: 'New USB Mic' }]
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'audio_sources', sources } })
      resolve([{ name: 'usb-old', description: 'Old USB Mic' }])
    })
    expect(useVoiceStatusStore.getState().audioSources).toEqual(sources)
  })

  it('语言落盘失败广播可见且不清掉引擎切换状态', async () => {
    renderCard()
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(2))
    await act(async () => {
      h.emitEvent?.({ payload: { event: 'model_switching', to: 'qwen3_asr_0.6b' } })
      h.emitEvent?.({ payload: { event: 'error', code: 'LANGUAGE_PERSIST_FAILED' } })
    })
    expect(screen.getByRole('alert')).toHaveTextContent('saving the language failed')
    expect(useVoiceStatusStore.getState().switching?.target).toBe('qwen3_asr_0.6b')
  })
})
