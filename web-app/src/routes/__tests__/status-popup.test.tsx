import React from 'react'
import { act, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  selectedSessionId: undefined as string | undefined,
  navigate: vi.fn(),
  sessionEvents: undefined as boolean | undefined,
  currentThreadId: undefined as string | undefined,
  surface: 'status-popup',
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/status-popup' }),
  useNavigate: () => h.navigate,
}))

vi.mock('@/stores/conversation-sync-store', () => ({
  useConversationSyncStore: (selector: any) =>
    selector({ selectedSessionId: h.selectedSessionId }),
}))

vi.mock('@/stores/runtime-store', () => ({
  useRuntimeStore: (selector: any) =>
    selector({ capabilities: { sessionEvents: h.sessionEvents } }),
}))

vi.mock('@/hooks/useThreads', () => ({
  useThreads: (selector: any) => selector({ currentThreadId: h.currentThreadId }),
}))

vi.mock('@/lib/window-surface', () => ({
  currentWindowSurface: () => h.surface,
}))

vi.mock('@/components/RuntimeControls', () => ({
  RuntimeControls: () => <div data-testid="runtime-controls" />,
}))

vi.mock('@/containers/ChatInput', () => ({
  default: ({ initialMessage, surface }: any) => (
    <div
      data-testid="chat-input"
      data-initial={String(initialMessage)}
      data-surface={surface ?? 'main'}
    />
  ),
}))

import { Route } from '@/routes/status-popup'

const renderComponent = () => {
  const Component = Route.component as React.ComponentType
  return render(<Component />)
}

describe('status popup route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.selectedSessionId = undefined
    h.sessionEvents = undefined
    h.currentThreadId = undefined
    h.surface = 'status-popup'
  })

  it('shows a compact new-conversation empty state', () => {
    renderComponent()
    expect(screen.getByText('Start a new conversation')).toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'data-initial',
      'true'
    )
  })

  it('初始化 Runtime 并在能力加载后保持原浮窗空状态', () => {
    const { rerender } = renderComponent()
    expect(screen.getByTestId('runtime-controls')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-controls')).not.toBeVisible()

    h.sessionEvents = true
    const Component = Route.component as React.ComponentType
    rerender(<Component />)
    expect(screen.getByTestId('runtime-controls')).not.toBeVisible()
    expect(screen.getByTestId('chat-input')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Start a new conversation' })).toBeVisible()
  })

  it('navigates to the shared Runtime session without mounting empty-state controls', () => {
    h.sessionEvents = true
    h.currentThreadId = 'runtime-session-1'
    renderComponent()
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'runtime-session-1' },
      replace: true,
    })
    expect(screen.queryByTestId('runtime-controls')).not.toBeInTheDocument()
  })

  it('opens the same selected conversation inside the voice overlay', () => {
    h.surface = 'voice-overlay'
    h.currentThreadId = 'voice-session'
    h.selectedSessionId = 'other-main-session'
    renderComponent()
    expect(screen.queryByTestId('runtime-controls')).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-input')).not.toBeInTheDocument()
    expect(h.navigate).toHaveBeenCalledWith({ to: '/threads/$threadId', params: { threadId: 'voice-session' }, replace: true })
  })

  // 浮窗底色统一由 WindowSurfaceShell 绘制；紧凑状态栏弹窗负责自己的背景。
  it('浮窗内容沿用壳层背景，紧凑浮窗自行铺不透明实色', () => {
    const { container, rerender } = renderComponent()
    expect(container.firstElementChild).toHaveClass('bg-background')

    h.surface = 'voice-overlay'
    const Component = Route.component as React.ComponentType
    rerender(<Component />)
    expect(container.firstElementChild).not.toHaveClass('bg-background')
  })

  it('快捷对话浮窗空态使用中性提示与键盘输入区', () => {
    h.surface = 'voice-overlay'
    renderComponent()

    expect(screen.getByTestId('overlay-empty-state')).toBeInTheDocument()
    // 不再出现「开始语音对话 / 点击小球」这类语音专用文案。
    expect(screen.getByRole('heading', { name: 'Start a new conversation' })).toBeVisible()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-surface', 'overlay')
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-initial', 'true')
    expect(screen.queryByTestId('voice-composer')).not.toBeInTheDocument()
    expect(screen.queryByTestId('overlay-bubble-user')).not.toBeInTheDocument()
    expect(screen.queryByTestId('overlay-bubble-assistant')).not.toBeInTheDocument()
  })

  it('紧凑状态栏浮窗仍是主窗口键盘输入区', () => {
    renderComponent()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-surface', 'main')
  })

  it('navigates to the coordinated selected session', () => {
    h.selectedSessionId = 'thread-1'
    act(() => renderComponent())
    expect(screen.queryByTestId('runtime-controls')).not.toBeInTheDocument()
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-1' },
      replace: true,
    })
  })
})
