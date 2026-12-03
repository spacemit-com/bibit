import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  isMaximized: vi.fn().mockResolvedValue(false),
  isVisible: vi.fn().mockResolvedValue(false),
  onResized: vi.fn().mockResolvedValue(vi.fn()),
  invoke: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 }),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    label: 'voice-overlay',
    isMaximized: h.isMaximized,
    isVisible: h.isVisible,
    onResized: h.onResized,
    listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
      h.listeners.set(name, callback)
      return () => h.listeners.delete(name)
    }),
  }),
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => h.invoke(...args),
}))

import { WindowSurfaceShell } from '@/components/WindowSurfaceShell'
import { startVoiceOverlayDrag, WindowResizeGrips } from '@/components/WindowResizeGrips'
import { toast } from 'sonner'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { VOICE_OVERLAY_CANCEL_EVENT } from '@/lib/window-surface'

describe('WindowSurfaceShell', () => {
  let nextCloseId = 0

  beforeEach(() => {
    vi.clearAllMocks()
    nextCloseId = 0
    ;(globalThis as any).IS_TAURI = true
    ;(globalThis as any).IS_LINUX = false
    h.isMaximized.mockResolvedValue(false)
    h.isVisible.mockResolvedValue(false)
    h.invoke.mockResolvedValue({ x: 0, y: 0, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })
    h.listeners.clear()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return DOMRect.fromRect({ width: Number(this.dataset.overlayWidth ?? 0), height: Number(this.dataset.overlayHeight ?? 0) })
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockRestore()
  })

  const openOverlay = () => act(() => h.listeners.get('voice-overlay-shown')?.({ payload: {} }))
  const blankOverlay = (closeId = String(++nextCloseId)) =>
    act(() => h.listeners.get('voice-overlay-hidden')?.({ payload: { closeId } }))
  const stubAnimationFrames = () => {
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrame
      frames.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    return {
      frames,
      flushFrame: () => {
        const queued = [...frames.values()]
        frames.clear()
        act(() => queued.forEach((callback) => callback(0)))
      },
    }
  }

  it('语音和键盘模式都使用不透明主题底色，切换模式不恢复磨砂', () => {
    ;(globalThis as any).IS_LINUX = true
    useVoiceInputStore.setState({ mode: 'voice' })
    render(
      <WindowSurfaceShell mode="voice-overlay" testId="solid-shell">
        <div>内容</div>
      </WindowSurfaceShell>
    )
    const shell = screen.getByTestId('solid-shell')
    expect(shell).toHaveClass('bg-background')
    expect(shell).not.toHaveClass('bg-background/95')
    expect(shell).not.toHaveAttribute('data-glass')

    act(() => useVoiceInputStore.setState({ mode: 'keyboard' }))
    expect(shell).toHaveClass('bg-background')
    expect(shell).not.toHaveAttribute('data-glass')

    act(() => useVoiceInputStore.setState({ mode: 'voice' }))
    expect(shell).toHaveClass('bg-background')
    expect(shell).not.toHaveAttribute('data-glass')
  })

  it('主窗口不套浮窗材质', () => {
    useVoiceInputStore.setState({ mode: 'voice' })
    render(
      <WindowSurfaceShell mode="main" testId="main-glass-shell">
        <div>内容</div>
      </WindowSurfaceShell>
    )
    expect(screen.getByTestId('main-glass-shell')).not.toHaveAttribute('data-glass')
  })

  it('renders main window with rounded corners and border when floating', async () => {
    render(
      <WindowSurfaceShell mode="main" testId="test-main-shell">
        <div>Main content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-main-shell')
    await waitFor(() => {
      expect(shell).toHaveClass('rounded-2xl')
      expect(shell).toHaveClass('border')
    })
    expect(screen.getByText('Main content')).toBeInTheDocument()
  })

  it('renders compact status-popup with rounded corners and border', () => {
    render(
      <WindowSurfaceShell mode="compact" testId="test-compact-shell">
        <div>Quick chat content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-compact-shell')
    expect(shell).toHaveClass('rounded-2xl')
    expect(shell).toHaveClass('border')
    expect(screen.getByText('Quick chat content')).toBeInTheDocument()
  })

  it('removes rounded corners when main window is maximized', async () => {
    h.isMaximized.mockResolvedValue(true)

    render(
      <WindowSurfaceShell mode="main" testId="test-maximized-shell">
        <div>Maximized content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-maximized-shell')
    await waitFor(() => {
      expect(shell).toHaveClass('rounded-none')
      expect(shell).toHaveClass('border-0')
      expect(shell).not.toHaveClass('rounded-2xl')
    })
  })

  /**
   * 窗口 unmapped 后 webview 不再渲染，所以落点只能在显示时取、隐藏时必须先把框收起来：
   * 否则下次 map 会先亮出上一帧的旧位置（K3DEB1 实测错位约 190ms）。
   */
  it('takes the voice overlay origin on open and blanks it on hide', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.invoke.mockResolvedValue({ x: 1256, y: 7, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })

    render(
      <WindowSurfaceShell mode="voice-overlay" testId="test-overlay-shell">
        <div>Voice content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-overlay-shell')
    // 挂载时不取落点：那时取到的值在下次显示前就过期了，框先不显示。
    expect(shell.style.display).toBe('none')
    expect(h.invoke).not.toHaveBeenCalledWith('get_voice_overlay_geometry')

    openOverlay()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('get_voice_overlay_geometry'))
    await waitFor(() => expect(shell.dataset.overlayX).toBe('1256'))
    expect(shell.dataset.overlayY).toBe('7')
    expect(shell.dataset.overlayWidth).toBe('420')
    expect(shell.dataset.overlayHeight).toBe('600')
    // 可见时不写 display，交给类上的 flex（写死 block 会顶掉它）。
    expect(shell.style.display).toBe('')

    const onInteractionCancel = vi.fn()
    window.addEventListener(VOICE_OVERLAY_CANCEL_EVENT, onInteractionCancel)
    blankOverlay()
    await waitFor(() => expect(shell.style.display).toBe('none'))
    expect(onInteractionCancel).toHaveBeenCalledTimes(1)
    window.removeEventListener(VOICE_OVERLAY_CANCEL_EVENT, onInteractionCancel)
    // 收框那一帧提交之后才回执，后端据此才 unmapped 窗口。
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('voice_overlay_blanked', { closeId: '1' }))
  })

  it('只为最新的隐藏事件发送双帧回执', async () => {
    ;(globalThis as any).IS_LINUX = true
    const { frames, flushFrame } = stubAnimationFrames()
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('get_voice_overlay_geometry'))

    blankOverlay('41')
    flushFrame()
    expect(frames.size).toBe(1)
    blankOverlay('42')
    expect(frames.size).toBe(1)
    flushFrame()
    flushFrame()

    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('voice_overlay_blanked', { closeId: '42' }))
    expect(h.invoke).not.toHaveBeenCalledWith('voice_overlay_blanked', { closeId: '41' })
    expect(h.invoke.mock.calls.filter(([command]) => command === 'voice_overlay_blanked')).toHaveLength(1)
  })

  it('重新显示后使旧隐藏回执失效', async () => {
    ;(globalThis as any).IS_LINUX = true
    const { flushFrame } = stubAnimationFrames()
    let revision = 0
    h.invoke.mockImplementation((command: string) => Promise.resolve(command === 'get_voice_overlay_geometry'
      ? { x: 0, y: 0, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: revision += 2 }
      : undefined))
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('get_voice_overlay_geometry'))

    blankOverlay('51')
    flushFrame()
    openOverlay()
    await waitFor(() => expect(h.invoke.mock.calls.filter(([command]) => command === 'get_voice_overlay_geometry')).toHaveLength(2))
    flushFrame()

    expect(screen.getByTestId('overlay').style.display).toBe('')
    expect(h.invoke).not.toHaveBeenCalledWith('voice_overlay_blanked', { closeId: '51' })
  })

  it('卸载后使待发送的隐藏回执失效', async () => {
    ;(globalThis as any).IS_LINUX = true
    const { flushFrame } = stubAnimationFrames()
    const { unmount } = render(<WindowSurfaceShell mode="voice-overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('get_voice_overlay_geometry'))

    blankOverlay('61')
    flushFrame()
    unmount()
    flushFrame()

    expect(h.invoke).not.toHaveBeenCalledWith('voice_overlay_blanked', { closeId: '61' })
  })

  it('忽略没有有效十进制 closeId 的隐藏事件', async () => {
    ;(globalThis as any).IS_LINUX = true
    const { frames, flushFrame } = stubAnimationFrames()
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('get_voice_overlay_geometry'))

    blankOverlay('not-a-generation')
    flushFrame()

    expect(screen.getByTestId('overlay').style.display).toBe('')
    expect(frames.size).toBe(0)
    expect(h.invoke).not.toHaveBeenCalledWith('voice_overlay_blanked', expect.anything())
  })

  it('follows the voice overlay move event from a drag', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.invoke.mockResolvedValue({ x: 1256, y: 7, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })

    render(
      <WindowSurfaceShell mode="voice-overlay" testId="test-overlay-shell">
        <div>Voice content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-overlay-shell')
    openOverlay()
    await waitFor(() => expect(shell.dataset.overlayX).toBe('1256'))

    act(() => {
      window.dispatchEvent(
        new CustomEvent('voice-overlay-geometry-changed', { detail: { x: 40, y: 60, width: 600, height: 800, usableWidth: 1920, usableHeight: 1036, revision: 0 } })
      )
    })
    await waitFor(() => expect(shell.dataset.overlayX).toBe('40'))
    expect(shell.dataset.overlayY).toBe('60')
    expect(shell.dataset.overlayWidth).toBe('600')
    expect(shell.dataset.overlayHeight).toBe('800')
  })

  it('挂载前已经显示的浮窗读取当前位置', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.isVisible.mockResolvedValue(true)
    h.invoke.mockResolvedValue({ x: 300, y: 400, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    await waitFor(() => expect(screen.getByTestId('overlay').dataset.overlayX).toBe('300'))
    expect(screen.getByTestId('overlay').style.display).toBe('')
  })

  it.each([true, false])('恢复后只在浮窗已经获焦时聚焦输入框（%s）', async (hasFocus) => {
    ;(globalThis as any).IS_LINUX = true
    h.isVisible.mockResolvedValue(true)
    h.invoke.mockResolvedValue({ x: 300, y: 400, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 4 })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(hasFocus)
    const frames = stubAnimationFrames()
    try {
      render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><textarea data-testid="chat-input" /></WindowSurfaceShell>)
      await waitFor(() => expect(screen.getByTestId('overlay').dataset.overlayX).toBe('300'))
      frames.flushFrame()
      if (hasFocus) expect(screen.getByTestId('chat-input')).toHaveFocus()
      else expect(screen.getByTestId('chat-input')).not.toHaveFocus()
    } finally {
      focus.mockRestore()
    }
  })

  it('隐藏浮窗重载后仍然隐藏', async () => {
    ;(globalThis as any).IS_LINUX = true
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><textarea data-testid="chat-input" /></WindowSurfaceShell>)
    await waitFor(() => expect(h.isVisible).toHaveBeenCalled())
    expect(screen.getByTestId('overlay')).not.toBeVisible()
    expect(screen.getByTestId('chat-input')).not.toHaveFocus()
    expect(h.invoke).not.toHaveBeenCalledWith('get_voice_overlay_geometry')
  })

  it('隐藏后忽略迟到的初始可见性响应', async () => {
    ;(globalThis as any).IS_LINUX = true
    let resolveVisible!: (value: boolean) => void
    h.isVisible.mockImplementation(() => new Promise<boolean>(resolve => { resolveVisible = resolve }))
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    await waitFor(() => expect(h.isVisible).toHaveBeenCalled())
    blankOverlay()
    await act(async () => resolveVisible(true))
    expect(screen.getByTestId('overlay').style.display).toBe('none')
    expect(h.invoke).not.toHaveBeenCalledWith('get_voice_overlay_geometry')
  })

  it('隐藏后忽略迟到的位置响应，下一次显示再读取位置', async () => {
    ;(globalThis as any).IS_LINUX = true
    let resolvePosition!: (value: unknown) => void
    h.invoke.mockImplementation((command: string) => command === 'get_voice_overlay_geometry'
      ? new Promise<unknown>(resolve => { resolvePosition = resolve })
      : Promise.resolve())
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    blankOverlay()
    await act(async () => resolvePosition({ x: 100, y: 200, width: 600, height: 800, usableWidth: 1920, usableHeight: 1036, revision: 0 }))
    expect(screen.getByTestId('overlay').style.display).toBe('none')
    h.invoke.mockResolvedValue({ x: 300, y: 400, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })
    openOverlay()
    await waitFor(() => expect(screen.getByTestId('overlay').dataset.overlayX).toBe('300'))
  })

  it('commits the voice overlay drag as a relative offset', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.invoke.mockResolvedValue({ x: 1256, y: 7, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })

    render(
      <WindowSurfaceShell mode="voice-overlay" testId="test-overlay-shell">
        <div>Voice content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-overlay-shell')
    openOverlay()
    await waitFor(() => expect(shell.dataset.overlayX).toBe('1256'))
    h.invoke.mockImplementation((command, args) => Promise.resolve(command === "set_voice_overlay_geometry" ? { ...args, usableWidth: 1920, usableHeight: 1036, revision: 0 } : { x: 1316, y: 37, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 }))

    startVoiceOverlayDrag({
      button: 0,
      // 缩放下 clientX 是分数像素：命令只收整数，必须取整后再发（K3DEB1 实测：
      // 直接发分数会被 Tauri 判成 invalid type，拖完弹回原位）。
      clientX: 100.4,
      clientY: 100.2,
      target: screen.getByText('Voice content'),
      preventDefault: () => {},
    } as unknown as React.PointerEvent<HTMLElement>)
    // jsdom 没有 PointerEvent：用同名的 MouseEvent 顶上，坐标字段一样。
    fireEvent(window, new MouseEvent('pointermove', { clientX: 160.8, clientY: 130.6 }))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 160.8, clientY: 130.6 }))

    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', { x: 1316, y: 37, width: 420, height: 600, persist: true, revision: 0 })
    )
    // 后端夹完之后回填，前端按它收尾。
    await waitFor(() => expect(shell.dataset.overlayX).toBe('1316'))
    expect(shell.dataset.overlayY).toBe('37')
  })

  it('stops the drag preview at the usable area instead of jumping back on release', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.invoke.mockResolvedValue({ x: 1256, y: 7, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 })

    render(
      <WindowSurfaceShell mode="voice-overlay" testId="test-overlay-shell">
        <div>Voice content</div>
      </WindowSurfaceShell>
    )

    const shell = screen.getByTestId('test-overlay-shell')
    openOverlay()
    await waitFor(() => expect(shell.dataset.overlayX).toBe('1256'))

    startVoiceOverlayDrag({
      button: 0,
      clientX: 100,
      clientY: 100,
      target: screen.getByText('Voice content'),
      preventDefault: () => {},
    } as unknown as React.PointerEvent<HTMLElement>)
    // 一路拖到屏幕外：预览要停在可用区边界，发出去的位移也是边界那一段，
    // 不能发原始位移——后端会夹回来，松手就跳。
    fireEvent(window, new MouseEvent('pointermove', { clientX: 900, clientY: 700 }))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 900, clientY: 700 }))

    const limitX = 1920 - 420
    const limitY = 1036 - 600
    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', { x: limitX, y: limitY, width: 420, height: 600, persist: true, revision: 0 })
    )
  })
  it('隐藏后忽略迟到的几何事件，不重新显示卡片', async () => {
    ;(globalThis as any).IS_LINUX = true
    render(<WindowSurfaceShell mode="voice-overlay" testId="overlay"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(screen.getByTestId('overlay').dataset.overlayWidth).toBe('420'))
    blankOverlay()
    act(() => {
      h.listeners.get('voice-overlay-geometry-changed')?.({ payload: { x: 10, y: 10, width: 600, height: 800, usableWidth: 1920, usableHeight: 1036, revision: 0 } })
      window.dispatchEvent(new CustomEvent('voice-overlay-geometry-changed', { detail: { x: 10, y: 10, width: 600, height: 800, usableWidth: 1920, usableHeight: 1036, revision: 0 } }))
    })
    expect(screen.getByTestId('overlay').style.display).toBe('none')
  })

  const renderResizableOverlay = async () => {
    ;(globalThis as any).IS_LINUX = true
    const initial = { x: 200, y: 100, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 }
    h.invoke.mockImplementation((command, args) => Promise.resolve(command === 'set_voice_overlay_geometry'
      ? { ...args, usableWidth: 1920, usableHeight: 1036, revision: 0 } : initial))
    render(<WindowSurfaceShell mode="voice-overlay" testId="resize"><WindowResizeGrips /><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    await waitFor(() => expect(screen.getByTestId('resize').dataset.overlayWidth).toBe('420'))
    return { initial, shell: screen.getByTestId('resize') }
  }

  const resizeOverlay = async () => {
    const overlay = await renderResizableOverlay()
    const grip = screen.getByTestId('resize').querySelector('[data-resize-direction="SouthEast"]')!
    // jsdom 没有原生 PointerEvent，仍经 React onPointerDown 驱动真实手柄。
    const down = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 620, clientY: 700 })
    fireEvent(grip, down)
    return overlay
  }


  it('maps native overlay bounds into viewport proportions under text scaling', async () => {
    ;(globalThis as any).IS_LINUX = true
    h.invoke.mockResolvedValue({ x: 960, y: 259, width: 384, height: 518, usableWidth: 1920, usableHeight: 1036, revision: 0 })
    render(<WindowSurfaceShell mode="voice-overlay" testId="scaled"><div>内容</div></WindowSurfaceShell>)
    openOverlay()
    const shell = screen.getByTestId('scaled')
    await waitFor(() => expect(shell.style.left).toBe('50%'))
    expect(shell.style.top).toBe('25%')
    expect(shell.style.width).toBe('20%')
    expect(shell.style.height).toBe('50%')
  })

  it.each([1.15, 1.25, 1.5])('maps CSS drag deltas back to native geometry at scale %s', async (scale) => {
    const { shell } = await renderResizableOverlay()
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 420 / scale, height: 600 / scale }))
    startVoiceOverlayDrag({ button: 0, clientX: 100, clientY: 100,
      target: shell, preventDefault: () => {},
    } as unknown as React.PointerEvent<HTMLElement>)
    fireEvent(window, new MouseEvent('pointerup', { clientX: 100 + 60 / scale, clientY: 100 + 30 / scale }))
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', {
      x: 260, y: 130, width: 420, height: 600, persist: true, revision: 0,
    }))
  })

  it('角点缩放实时更新并松手回写完整尺寸', async () => {
    const { shell } = await resizeOverlay()
    fireEvent(window, new MouseEvent('pointermove', { clientX: 720.4, clientY: 800.6 }))
    await waitFor(() => expect(shell.dataset.overlayWidth).toBe('520'))
    expect(shell.dataset.overlayHeight).toBe('701')
    fireEvent(window, new MouseEvent('pointerup', { clientX: 720.4, clientY: 800.6 }))
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', {
      x: 200, y: 100, width: 520, height: 701, persist: true, revision: 0,
    }))
  })

  it('缩放取消恢复落盘尺寸，不提交预览', async () => {
    const { shell } = await resizeOverlay()
    fireEvent(window, new MouseEvent('pointermove', { clientX: 720, clientY: 800 }))
    await waitFor(() => expect(shell.dataset.overlayWidth).toBe('520'))
    fireEvent(window, new MouseEvent('pointercancel'))
    await waitFor(() => expect(shell.dataset.overlayWidth).toBe('420'))
    expect(h.invoke).not.toHaveBeenCalledWith('set_voice_overlay_geometry', expect.objectContaining({ persist: true, revision: 0 }))
  })

  it('保存失败恢复持久几何并反馈', async () => {
    const { shell, initial } = await resizeOverlay()
    h.invoke.mockImplementation((command, args) => {
      if (command === 'set_voice_overlay_geometry' && args.persist) return Promise.reject('磁盘只读')
      return Promise.resolve(command === 'set_voice_overlay_geometry' ? { ...args, usableWidth: 1920, usableHeight: 1036, revision: 0 } : initial)
    })
    fireEvent(window, new MouseEvent('pointermove', { clientX: 720, clientY: 800 }))
    await waitFor(() => expect(shell.dataset.overlayWidth).toBe('520'))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 720, clientY: 800 }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(shell.dataset.overlayWidth).toBe('420')
    expect(shell.dataset.overlayHeight).toBe('600')
  })

  it('松手后隐藏重显不允许旧预览继续提交或覆盖新几何', async () => {
    const { shell } = await resizeOverlay()
    let resolvePreview!: (geometry: unknown) => void
    const reopened = { x: 300, y: 200, width: 600, height: 800, usableWidth: 1920, usableHeight: 1036, revision: 3 }
    h.invoke.mockImplementation((command, args) => {
      if (command === 'set_voice_overlay_geometry' && !args.persist) return new Promise(resolve => { resolvePreview = resolve })
      return Promise.resolve(reopened)
    })
    fireEvent(window, new MouseEvent('pointermove', { clientX: 720, clientY: 800 }))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 720, clientY: 800 }))
    blankOverlay()
    openOverlay()
    await waitFor(() => expect(shell.dataset.overlayWidth).toBe('600'))
    await act(async () => resolvePreview({ ...reopened, x: 200, y: 100, width: 520, height: 700, revision: 1 }))
    expect(h.invoke).not.toHaveBeenCalledWith('set_voice_overlay_geometry', expect.objectContaining({ persist: true, revision: 0 }))
    expect(shell.dataset.overlayWidth).toBe('600')
    expect(shell.dataset.overlayX).toBe('300')
  })

  it('重显读取未返回时拒绝上一代原生几何事件', async () => {
    const { shell } = await resizeOverlay()
    blankOverlay()
    let resolveGeometry!: (geometry: unknown) => void
    h.invoke.mockImplementation(() => new Promise(resolve => { resolveGeometry = resolve }))
    openOverlay()
    act(() => h.listeners.get('voice-overlay-geometry-changed')?.({ payload: {
      x: 10, y: 10, width: 520, height: 700, usableWidth: 1920, usableHeight: 1036, revision: 0,
    } }))
    expect(shell.style.display).toBe('none')
    await act(async () => resolveGeometry({ x: 300, y: 200, width: 600, height: 800,
      usableWidth: 1920, usableHeight: 1036, revision: 2 }))
    expect(shell.dataset.overlayWidth).toBe('600')
  })

  it('非 Linux 标题移动使用屏幕坐标并同步后续缩放起点', async () => {
    const initial = { x: 200, y: 100, width: 420, height: 600,
      usableWidth: 1920, usableHeight: 1036, revision: 0 }
    h.invoke.mockImplementation((command, args) => Promise.resolve(command === 'set_voice_overlay_geometry'
      ? { ...args, usableWidth: 1920, usableHeight: 1036 } : initial))
    render(<WindowSurfaceShell mode="voice-overlay" testId="native-shell">
      <div data-testid="native-title" onPointerDown={startVoiceOverlayDrag}>标题</div>
      <WindowResizeGrips />
    </WindowSurfaceShell>)
    await waitFor(() => expect(h.listeners.has('voice-overlay-shown')).toBe(true))
    openOverlay()
    const shell = screen.getByTestId('native-shell')
    await waitFor(() => expect(shell.dataset.overlayX).toBe('200'))
    fireEvent(screen.getByTestId('native-title'), new MouseEvent('pointerdown', {
      bubbles: true, button: 0, clientX: 20, clientY: 20, screenX: 220, screenY: 120,
    }))
    fireEvent(window, new MouseEvent('pointerup', {
      clientX: 20, clientY: 20, screenX: 280, screenY: 150,
    }))
    await waitFor(() => expect(shell.dataset.overlayX).toBe('260'))
    expect(shell.dataset.overlayY).toBe('130')
    fireEvent(shell.querySelector('[data-resize-direction="East"]')!, new MouseEvent('pointerdown', {
      bubbles: true, button: 0, screenX: 680, screenY: 200,
    }))
    fireEvent(window, new MouseEvent('pointerup', { screenX: 730, screenY: 200 }))
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', {
      x: 260, y: 130, width: 470, height: 600, persist: true, revision: 0,
    }))
  })

  it('预览排队时合并移动并等待最新几何后提交', async () => {
    const { shell, initial } = await resizeOverlay()
    let resolveFirst!: (geometry: unknown) => void
    let first = true
    h.invoke.mockImplementation((command, args) => {
      if (command === 'set_voice_overlay_geometry' && !args.persist && first) {
        first = false
        return new Promise(resolve => { resolveFirst = resolve })
      }
      return Promise.resolve(command === 'set_voice_overlay_geometry'
        ? { ...args, usableWidth: 1920, usableHeight: 1036 } : initial)
    })
    fireEvent(window, new MouseEvent('pointermove', { clientX: 720, clientY: 800 }))
    fireEvent(window, new MouseEvent('pointermove', { clientX: 730, clientY: 810 }))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 740, clientY: 820 }))
    expect(h.invoke.mock.calls.filter(([command]) => command === 'set_voice_overlay_geometry')).toHaveLength(1)
    expect(h.invoke).not.toHaveBeenCalledWith('set_voice_overlay_geometry', expect.objectContaining({ persist: true }))
    await act(async () => resolveFirst({ ...initial, width: 520, height: 700 }))
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('set_voice_overlay_geometry', {
      x: 200, y: 100, width: 540, height: 720, persist: true, revision: 0,
    }))
    expect(h.invoke.mock.calls.filter(([command]) => command === 'set_voice_overlay_geometry')).toHaveLength(3)
    expect(shell.dataset.overlayWidth).toBe('540')
    expect(shell.dataset.overlayHeight).toBe('720')
  })

})
