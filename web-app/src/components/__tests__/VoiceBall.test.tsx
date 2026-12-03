import React from 'react'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  startDragging: vi.fn().mockResolvedValue(undefined),
  createThread: vi.fn(),
  listeners: {} as Record<string, (event: { payload?: unknown }) => void>,
  listen: vi.fn((event: string, handler: (event: { payload?: unknown }) => void) => {
    h.listeners[event] = handler
    return Promise.resolve(() => {})
  }),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => h.invoke(...args),
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ startDragging: h.startDragging, listen: h.listen }),
}))

import { VoiceBall } from '@/components/VoiceBall'

// 产品悬浮球默认文案：键盘快速对话入口（common:statusPopup.openQuickChat）。
const DEFAULT_LABEL = 'Open quick chat'

/** 目标柱的真值：某档位是否点亮（tier 0 是基准行，始终点亮）。 */
const tierLit = (barId: string, tier: number) => {
  const bar = document.querySelector(`.voice-ball-wave-bar.${barId}`)
  const el = bar?.querySelector(`.voice-ball-wave-tier-${tier}`) as HTMLElement | null
  return el?.style.opacity === '1'
}

describe('VoiceBall', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.listeners = {}
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'get_voice_ball_position') return Promise.resolve({ rightMargin: 16, bottomMargin: 16, revision: 1 })
      return Promise.resolve(true)
    })
    h.startDragging.mockResolvedValue(undefined)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return DOMRect.fromRect({
        x: window.innerWidth - Number.parseFloat(this.style.right || '16') - 96,
        y: window.innerHeight - Number.parseFloat(this.style.bottom || '16') - 96,
        width: 96, height: 96,
      })
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const renderBall = async () => {
    const user = userEvent.setup()
    render(<VoiceBall />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    await act(async () => { await Promise.resolve() })
    return { user, button, ball: button.firstElementChild as HTMLElement }
  }

  const dragUpLeft = (user: ReturnType<typeof userEvent.setup>, button: HTMLElement) =>
    user.pointer([
      { keys: '[MouseLeft>]', target: button, coords: { x: 20, y: 20 } },
      { target: button, coords: { x: -20, y: -5 } },
    ])

  it('reports the rendered ball geometry after each of two drags at a fractional viewport', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return DOMRect.fromRect({
        x: 1669.565 - Number.parseFloat(this.style.right || '16') - 96,
        y: 904.348 - Number.parseFloat(this.style.bottom || '16') - 96,
        width: 96, height: 96,
      })
    })
    const { user, button } = await renderBall()
    for (const [rightMargin, bottomMargin] of [[56, 41], [96, 66]]) {
      await dragUpLeft(user, button)
      await user.pointer([{ keys: '[/MouseLeft]', target: button }])
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
        layout: expect.objectContaining({
          rightMargin, bottomMargin, persist: true,
          x: 1669.565 - rightMargin - 96,
          y: 904.348 - bottomMargin - 96,
          width: 96, height: 96,
        }),
      }))
    }
    rect.mockRestore()
  })

  it('keeps the newest backend layout when an older position response arrives late', async () => {
    let resolvePosition!: (value: unknown) => void
    h.invoke.mockImplementation((command: string) => command === 'get_voice_ball_position'
      ? new Promise(resolve => { resolvePosition = resolve }) : Promise.resolve(true))
    const { ball } = await renderBall()
    await act(async () => {
      h.listeners['voice-ball:set-margins']?.({ payload: { rightMargin: 300, bottomMargin: 120, revision: 3 } })
      resolvePosition({ rightMargin: 16, bottomMargin: 16, revision: 1 })
    })
    expect(ball.style.right).toBe('300px')
    expect(ball.style.bottom).toBe('120px')
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ revision: 3, rightMargin: 300, bottomMargin: 120 }),
    }))
  })

  it('remeasures on viewport changes without persisting a new position', async () => {
    await renderBall()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', expect.anything()))
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('innerHeight', 720)
    fireEvent(window, new Event('resize'))
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ viewportWidth: 1280, viewportHeight: 720, x: 1168, y: 608, persist: false }),
    }))
  })

  it('keeps the rendered position and permits another drag after persistence fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.invoke.mockImplementation((command: string, args?: { layout?: { persist?: boolean } }) => {
      if (command === 'get_voice_ball_position') return Promise.resolve({ rightMargin: 16, bottomMargin: 16, revision: 1 })
      if (args?.layout?.persist) return Promise.reject(new Error('disk full'))
      return Promise.resolve(true)
    })
    const { user, button, ball } = await renderBall()
    await dragUpLeft(user, button)
    await user.pointer([{ keys: '[/MouseLeft]', target: button }])
    await waitFor(() => expect(error).toHaveBeenCalled())
    expect(ball.style.right).toBe('56px')
    await dragUpLeft(user, button)
    await user.pointer([{ keys: '[/MouseLeft]', target: button }])
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ rightMargin: 96, bottomMargin: 66, persist: true }),
    }))
    expect(ball.style.right).toBe('96px')
  })

  it('preserves an unsaved drag when native resize requests a new measurement', async () => {
    h.invoke.mockImplementation((command: string) => command === 'get_voice_ball_position'
      ? Promise.resolve({ rightMargin: 16, bottomMargin: 16, revision: 1 })
      : Promise.resolve(false))
    const { user, button, ball } = await renderBall()
    await dragUpLeft(user, button)
    await user.pointer([{ keys: '[/MouseLeft]', target: button }])
    act(() => h.listeners['voice-ball:measure']?.({
      payload: { rightMargin: 16, bottomMargin: 16, revision: 2 },
    }))
    expect(ball.style.right).toBe('56px')
    expect(ball.style.bottom).toBe('41px')
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ revision: 2, rightMargin: 56, bottomMargin: 41, persist: true }),
    }))
  })

  it('opens the input popup on click even when voice service is unavailable', async () => {
    const user = userEvent.setup()
    render(<VoiceBall />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    await user.click(button)

    // 单击要让位给双击判定，所以弹窗在等待窗口之后才出现。
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('show_voice_overlay'))
    expect(h.createThread).not.toHaveBeenCalled()
    expect(h.invoke).not.toHaveBeenCalledWith('voice_tool_start_manual_asr')
  })

  it('opens the main window on double click instead of the voice popup', async () => {
    const user = userEvent.setup()
    render(<VoiceBall />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    await user.dblClick(button)

    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('open_main_window'))
    expect(h.invoke).not.toHaveBeenCalledWith('show_voice_overlay')
  })

  it('uses its embedded action without opening a window', async () => {
    const activate = vi.fn()
    render(<VoiceBall embedded label="开始语音输入" onActivate={activate} />)
    const button = screen.getByRole('button', { name: '开始语音输入' })
    expect(button).not.toHaveClass('h-screen', 'w-screen')
    // 内嵌时触发器就是可见控件，环留在触发器上（球的环会被触发器的圆角裁剪吃掉）。
    expect(button).toHaveClass('focus-visible:ring-2')
    await userEvent.setup().click(button)
    expect(activate).toHaveBeenCalledOnce()
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('keeps the focus ring on the ball instead of the invisible surface trigger', () => {
    render(<VoiceBall />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    // 独立球窗的触发器是铺满 surface 的不可见盒子（surface 原点在屏幕左上角），
    // 尺寸和焦点环都必须留在球本体上，否则焦点态会在左上角画出一个空心绿圈。
    expect(button).not.toHaveClass('h-screen', 'w-screen')
    expect(button).not.toHaveClass('focus-visible:ring-2')
    expect(button.firstElementChild).toHaveClass('rounded-full', 'group-focus-visible:ring-2')
  })

  it('fills its slot when embedded instead of overflowing as a 96px ball', () => {
    render(<VoiceBall embedded label="开始语音输入" />)
    const ball = screen.getByRole('button', { name: '开始语音输入' })
      .firstElementChild as HTMLElement
    // 写死 96px 会盖住输入框和发送按钮；内嵌时尺寸由外面的槽位决定。
    expect(ball.style.width).toBe('100%')
    expect(ball.style.height).toBe('100%')
    expect(ball.style.position).not.toBe('absolute')
  })

  it('keeps click handling sessionless', async () => {
    render(<VoiceBall />)
    await userEvent.setup().click(screen.getByRole('button', { name: DEFAULT_LABEL }))

    // 挂载时读一次位置，点击只多一次打开弹窗——中间不能出现任何语音会话命令。
    await waitFor(() =>
      expect(h.invoke.mock.calls.map(([cmd]) => cmd).filter(cmd => cmd !== 'sync_voice_ball_geometry')).toEqual([
        'get_voice_ball_position',
        'show_voice_overlay',
      ])
    )
    expect(h.invoke).toHaveBeenLastCalledWith('show_voice_overlay')
  })

  it('清空画面后才回执隐藏，并在再次显示前应用拖动后的新位置', async () => {
    const { ball } = await renderBall()
    act(() => h.listeners['voice-ball-hidden']?.({}))
    expect(ball.style.display).toBe('none')
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('voice_ball_blanked'))
    act(() => h.listeners['voice-ball:set-margins']?.({ payload: { rightMargin: 240, bottomMargin: 300, revision: 2 } }))
    expect(ball.style.display).toBe('none')
    act(() => h.listeners['voice-ball-shown']?.({ payload: { rightMargin: 240, bottomMargin: 300, revision: 2 } }))
    expect(ball.style.right).toBe('240px')
    expect(ball.style.bottom).toBe('300px')
    expect(ball.style.display).not.toBe('none')
  })

  it('drags the ball locally and persists the new margins on release', async () => {
    const { user, button, ball } = await renderBall()
    await dragUpLeft(user, button)
    // 拖动过程只更新本地 transform，零 IPC 往返。
    expect(ball.style.transform).toBe('translate(-40px, -25px)')
    expect(h.invoke).not.toHaveBeenCalledWith('sync_voice_ball_geometry', { layout: expect.objectContaining({ persist: true }) })

    await user.pointer([{ keys: '[/MouseLeft]', target: button }])
    // 向左上拖 → margin 变大：16+40 / 16+25，落盘一次并就地落位（transform 归零）。
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ rightMargin: 56, bottomMargin: 41, persist: true }),
    }))
    expect(ball.style.transform).toBe('translate(0px, 0px)')
    expect(h.invoke).not.toHaveBeenCalledWith('show_voice_overlay')
    expect(h.startDragging).not.toHaveBeenCalled()
  })

  it('persists the drag position when the drag ends with pointercancel', async () => {
    // K3DEB1 实测：WebKit 松手时投递的是 pointercancel。这条路径若丢弃位移，
    // 球会弹回原处且位置永远不落盘——正是本次要修的回归。
    const { user, button, ball } = await renderBall()
    await dragUpLeft(user, button)
    await act(async () => {
      fireEvent.pointerCancel(button, { pointerId: 1, button: 0 })
    })
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
      layout: expect.objectContaining({ rightMargin: 56, bottomMargin: 41, persist: true }),
    }))
    expect(ball.style.transform).toBe('translate(0px, 0px)')
  })

  it('follows the margin the backend pushes after the overlay was dragged', async () => {
    // 浮窗拖走后球要跟着挪：球窗口常驻，前端只在挂载时读一次位置，
    // 后端改了 margin 必须推过来，否则球重现时还停在拖走前的地方。
    const { ball } = await renderBall()
    expect(ball.style.right).toBe('16px')
    await act(async () => {
      h.listeners['voice-ball:set-margins']?.({ payload: { rightMargin: 300, bottomMargin: 120, revision: 2 } })
    })
    expect(ball.style.right).toBe('300px')
    expect(ball.style.bottom).toBe('120px')
  })

  it('renders default state with eyes and hidden thinking ring', () => {
    render(<VoiceBall />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    expect(button).toHaveAttribute('data-thinking', 'false')

    const ring = screen.getByTestId('voice-ball-ring')
    expect(ring).not.toHaveClass('is-thinking')

    const eyes = screen.getByTestId('voice-ball-eyes')
    expect(eyes).toBeInTheDocument()
  })

  it('shows thinking ring when isThinking is true or toggled via event', () => {
    const { rerender } = render(<VoiceBall isThinking={true} />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    expect(button).toHaveAttribute('data-thinking', 'true')

    const ring = screen.getByTestId('voice-ball-ring')
    expect(ring).toHaveClass('is-thinking')

    rerender(<VoiceBall isThinking={false} />)
    expect(ring).not.toHaveClass('is-thinking')

    // Test custom event toggle
    act(() => {
      window.dispatchEvent(
        new CustomEvent('voice-ball-thinking', { detail: { thinking: true } })
      )
    })
    expect(ring).toHaveClass('is-thinking')
  })

  it('shows waves and hides eyes when isListening is true or toggled via event', () => {
    const { rerender } = render(<VoiceBall isListening={true} />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    expect(button).toHaveAttribute('data-listening', 'true')

    expect(screen.queryByTestId('voice-ball-eyes')).not.toBeInTheDocument()
    expect(screen.getByTestId('voice-ball-waves')).toBeInTheDocument()

    rerender(<VoiceBall isListening={false} />)
    expect(button).toHaveAttribute('data-listening', 'false')
    expect(screen.getByTestId('voice-ball-eyes')).toBeInTheDocument()
    expect(screen.queryByTestId('voice-ball-waves')).not.toBeInTheDocument()

    // Test custom event toggle
    act(() => {
      window.dispatchEvent(
        new CustomEvent('voice-ball-listening', { detail: { listening: true } })
      )
    })
    expect(screen.queryByTestId('voice-ball-eyes')).not.toBeInTheDocument()
    expect(screen.getByTestId('voice-ball-waves')).toBeInTheDocument()
  })

  it('supports unified mode prop and external levels data', () => {
    const { rerender } = render(<VoiceBall mode="listening" levels={[3, 5, 2, 4]} />)
    const button = screen.getByRole('button', { name: DEFAULT_LABEL })
    expect(button).toHaveAttribute('data-mode', 'listening')
    expect(button).toHaveAttribute('data-listening', 'true')
    expect(screen.getByTestId('voice-ball-waves')).toBeInTheDocument()

    rerender(<VoiceBall mode="thinking" />)
    expect(button).toHaveAttribute('data-mode', 'thinking')
    expect(button).toHaveAttribute('data-thinking', 'true')
    expect(screen.getByTestId('voice-ball-ring')).toHaveClass('is-thinking')

    rerender(<VoiceBall mode="idle" />)
    expect(button).toHaveAttribute('data-mode', 'idle')
    expect(screen.getByTestId('voice-ball-eyes')).toBeInTheDocument()
  })

  // 悬浮球在整屏透明 surface 上出帧很贵（K3DEB1 实测约 16ms/帧），所以动效必须
  // 是低频离散步进，离开该状态就完全停下来。
  it('steps the thinking ring in discrete frames and stops when idle', () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(<VoiceBall mode="thinking" />)
      const ring = screen.getByTestId('voice-ball-ring')

      expect(ring.style.transform).toBe('rotate(0deg)')

      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(ring.style.transform).toBe('rotate(45deg)')

      rerender(<VoiceBall mode="idle" />)
      const frozen = screen.getByTestId('voice-ball-ring').style.transform
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(screen.getByTestId('voice-ball-ring').style.transform).toBe(frozen)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the idle eyes still between beats', () => {
    vi.useFakeTimers()
    try {
      render(<VoiceBall mode="idle" />)
      const eyesClass = () => screen.getByTestId('voice-ball-eyes').getAttribute('class') ?? ''

      expect(eyesClass()).not.toContain('is-look-')

      // 一拍之内视线不动（眨眼由重新挂载点阵层触发，不改变类名）
      act(() => {
        vi.advanceTimersByTime(12_000)
      })
      expect(eyesClass()).not.toContain('is-look-')

      // 每 3 拍挪一次视线
      act(() => {
        vi.advanceTimersByTime(24_000)
      })
      expect(eyesClass()).toContain('is-look-top-left')
    } finally {
      vi.useRealTimers()
    }
  })

  // 聆听时竖条纹必须由服务端音量驱动：同一个时间点高度只能来自 audio_level，
  // 不能再像以前那样自己按时间跑一套固定循环。
  it.each([false, true])('drives listening bars from live audio without a time loop (embedded=%s)', (embedded) => {
    vi.useFakeTimers()
    try {
      render(<VoiceBall mode="listening" embedded={embedded} />)
      const emitLevel = h.listeners['voice-tool-event']
      expect(emitLevel).toBeTypeOf('function')

      // 轻音量只点亮低层，避免实现退化成只有静音/满音量两个状态。
      act(() => {
        emitLevel({ payload: { event: 'audio_level', level: 0.1 } })
        vi.advanceTimersByTime(60)
      })
      expect(tierLit('b2', 1)).toBe(true)
      expect(tierLit('b2', 2)).toBe(false)

      // 高音量：第 2 柱（max tier 5）应该被点亮到高层；第 3 柱矮柱跳不了那么高。
      act(() => {
        emitLevel({ payload: { event: 'audio_level', level: 1 } })
        vi.advanceTimersByTime(60)
      })
      expect(tierLit('b2', 4)).toBe(true)
      expect(tierLit('b3', 4)).toBe(false)

      // 静音：所有柱子只留基准行。
      act(() => {
        emitLevel({ payload: { event: 'audio_level', level: 0 } })
        vi.advanceTimersByTime(60)
      })
      expect(tierLit('b2', 1)).toBe(false)
      expect(tierLit('b2', 0)).toBe(true)

      // 不再喂音量时，逐采样推进也不会自己蹦出新的高度（旧固定循环会）。
      for (let sample = 0; sample < 60; sample += 1) {
        act(() => { vi.advanceTimersByTime(55) })
        for (const bar of ['b1', 'b2', 'b3', 'b4']) {
          expect(tierLit(bar, 0)).toBe(true)
          for (let tier = 1; tier <= 5; tier += 1) {
            expect(tierLit(bar, tier)).toBe(false)
          }
        }
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns to baseline when audio_level events stop', () => {
    vi.useFakeTimers()
    try {
      render(<VoiceBall embedded mode="listening" />)
      act(() => {
        h.listeners['voice-tool-event']({ payload: { event: 'audio_level', level: 1 } })
        vi.advanceTimersByTime(60)
      })
      expect(tierLit('b2', 4)).toBe(true)
      act(() => { vi.advanceTimersByTime(300) })
      expect(tierLit('b2', 4)).toBe(true)
      act(() => { vi.advanceTimersByTime(100) })
      expect(tierLit('b2', 1)).toBe(false)
      expect(tierLit('b2', 0)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a listener that finishes registering after listening stops', async () => {
    const unlisten = vi.fn()
    let finishListening!: (value: () => void) => void
    h.listen.mockImplementationOnce((event, handler) => {
      h.listeners[event] = handler
      return new Promise<() => void>((resolve) => { finishListening = resolve })
    })
    const { rerender } = render(<VoiceBall embedded mode="listening" />)
    rerender(<VoiceBall embedded mode="idle" />)
    await act(async () => { finishListening(unlisten) })
    expect(unlisten).toHaveBeenCalledOnce()
  })

  it('ignores audio_level outside listening and resets bars when leaving', () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(<VoiceBall mode="listening" />)
      const emitLevel = h.listeners['voice-tool-event']
      act(() => {
        emitLevel({ payload: { event: 'audio_level', level: 1 } })
        vi.advanceTimersByTime(60)
      })
      expect(tierLit('b2', 4)).toBe(true)

      rerender(<VoiceBall mode="idle" />)
      act(() => {
        vi.advanceTimersByTime(60)
        emitLevel({ payload: { event: 'audio_level', level: 1 } })
        vi.advanceTimersByTime(60)
      })
      // 离开聆听态后，迟到的 audio_level 不应把音波又点亮。
      expect(screen.queryByTestId('voice-ball-waves')).not.toBeInTheDocument()

      rerender(<VoiceBall mode="listening" />)
      // 复听的第一帧必须是基准行，不能继承上一次的旧高度。
      expect(tierLit('b2', 1)).toBe(false)
      expect(tierLit('b2', 0)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets an explicit levels prop win over the event stream', () => {
    vi.useFakeTimers()
    try {
      render(<VoiceBall mode="listening" levels={[3, 5, 2, 4]} />)
      const emitLevel = h.listeners['voice-tool-event']
      expect(emitLevel).toBeUndefined()
      expect(tierLit('b2', 5)).toBe(true)
      expect(tierLit('b1', 3)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  // 产品实际挂载的是 keyboardOnly 独立球：只保留键盘快速对话入口，
  // 语音采集/订阅/音波必须全部缺席，同时原生布局与隐藏/显示事件照旧。
  describe('keyboard-only product ball', () => {
    const DOUBLE_CLICK_SETTLE_MS = 300

    const renderProductBall = async () => {
      const user = userEvent.setup()
      render(<VoiceBall keyboardOnly />)
      const button = screen.getByRole('button', { name: DEFAULT_LABEL })
      await act(async () => { await Promise.resolve() })
      return { user, button, ball: button.firstElementChild as HTMLElement }
    }

    it('renders the idle ball with the non-voice quick-chat title', async () => {
      const { button, ball } = await renderProductBall()
      expect(button).toHaveAttribute('aria-label', DEFAULT_LABEL)
      expect(button).toHaveAttribute('title', DEFAULT_LABEL)
      expect(button).toHaveAttribute('data-mode', 'idle')
      expect(button).toHaveAttribute('data-listening', 'false')
      expect(button).toHaveAttribute('data-thinking', 'false')
      expect(screen.getByTestId('voice-ball-eyes')).toBeInTheDocument()
      expect(screen.queryByTestId('voice-ball-waves')).not.toBeInTheDocument()
      expect(ball.style.right).toBe('16px')
      expect(ball.style.bottom).toBe('16px')
      expect(h.invoke).toHaveBeenCalledWith('get_voice_ball_position')
    })

    it('opens the keyboard quick chat on a single click', async () => {
      const { user, button } = await renderProductBall()
      await user.click(button)
      // 单击让位给双击判定，等待窗口过后才打开键盘浮窗。
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('show_voice_overlay'))
      expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
      expect(h.invoke).not.toHaveBeenCalledWith('voice_tool_start_manual_asr')
    })

    it('reports a quick-chat failure without voice wording', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      h.invoke.mockImplementation((command: string) => {
        if (command === 'get_voice_ball_position') {
          return Promise.resolve({ rightMargin: 16, bottomMargin: 16, revision: 1 })
        }
        if (command === 'show_voice_overlay') return Promise.reject(new Error('unavailable'))
        return Promise.resolve(true)
      })
      const { user, button } = await renderProductBall()
      await user.click(button)
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith('无法打开快速对话浮窗', expect.any(Error))
      )
      expect(error.mock.calls.flat().join(' ')).not.toContain('语音')
    })

    it('opens only the main window on a double click', async () => {
      const { user, button } = await renderProductBall()
      await user.dblClick(button)
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('open_main_window'))
      // 第一击的延迟单击被取消，键盘浮窗不能先闪出来。
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, DOUBLE_CLICK_SETTLE_MS))
      })
      expect(h.invoke).not.toHaveBeenCalledWith('show_voice_overlay')
    })

    it('activates the keyboard quick chat from Enter and Space', async () => {
      const { user, button } = await renderProductBall()
      button.focus()
      await user.keyboard('{Enter}')
      expect(h.invoke).toHaveBeenCalledWith('show_voice_overlay')
      h.invoke.mockClear()
      await user.keyboard(' ')
      expect(h.invoke).toHaveBeenCalledWith('show_voice_overlay')
      expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
    })

    it('does not turn a drag into a click', async () => {
      const { user, button, ball } = await renderProductBall()
      await dragUpLeft(user, button)
      await user.pointer([{ keys: '[/MouseLeft]', target: button }])
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', {
        layout: expect.objectContaining({ rightMargin: 56, bottomMargin: 41, persist: true }),
      }))
      expect(ball.style.right).toBe('56px')
      expect(h.invoke).not.toHaveBeenCalledWith('show_voice_overlay')
      expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
    })

    it('keeps native layout, hide and show events', async () => {
      const { ball } = await renderProductBall()
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('sync_voice_ball_geometry', expect.anything()))

      await act(async () => {
        h.listeners['voice-ball:set-margins']?.({ payload: { rightMargin: 240, bottomMargin: 300, revision: 2 } })
      })
      expect(ball.style.right).toBe('240px')
      expect(ball.style.bottom).toBe('300px')

      act(() => h.listeners['voice-ball-hidden']?.({}))
      expect(ball.style.display).toBe('none')
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('voice_ball_blanked'))

      act(() => h.listeners['voice-ball-shown']?.({ payload: { rightMargin: 240, bottomMargin: 300, revision: 2 } }))
      expect(ball.style.display).not.toBe('none')
    })

    it('never subscribes to voice events or turns late events into waves', async () => {
      const { button } = await renderProductBall()
      // 语音状态与 audio_level 的订阅都不应建立；布局订阅仍然存在。
      const subscribed = h.listen.mock.calls.map(([event]) => event)
      expect(subscribed).not.toContain('voice-tool-event')
      expect(subscribed).not.toContain('voice-ball:set-listening')
      expect(subscribed).not.toContain('voice-ball:set-thinking')
      expect(subscribed).toEqual(expect.arrayContaining([
        'voice-ball:set-margins',
        'voice-ball:measure',
        'voice-ball-hidden',
        'voice-ball-shown',
      ]))

      // 迟到的原生事件/自定义事件也不能把球切成聆听或思考态。
      act(() => {
        h.listeners['voice-ball:set-listening']?.({ payload: { listening: true } })
        h.listeners['voice-ball:set-thinking']?.({ payload: { thinking: true } })
        window.dispatchEvent(new CustomEvent('voice-ball-listening', { detail: { listening: true } }))
        window.dispatchEvent(new CustomEvent('voice-ball-thinking', { detail: { thinking: true } }))
      })
      expect(button).toHaveAttribute('data-mode', 'idle')
      expect(button).toHaveAttribute('data-listening', 'false')
      expect(button).toHaveAttribute('data-thinking', 'false')
      expect(screen.getByTestId('voice-ball-eyes')).toBeInTheDocument()
      expect(screen.queryByTestId('voice-ball-waves')).not.toBeInTheDocument()
    })

    it('never issues a voice recording IPC command', async () => {
      const { user, button } = await renderProductBall()
      await user.click(button)
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('show_voice_overlay'))
      const commands = h.invoke.mock.calls.map(([command]) => String(command))
      expect(commands.filter((command) => command.startsWith('voice_tool'))).toEqual([])
      expect(commands.filter((command) => command !== 'sync_voice_ball_geometry')).toEqual([
        'get_voice_ball_position',
        'show_voice_overlay',
      ])
    })
  })
})
