import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { VoiceOverlaySessionSwitcher } from '../VoiceOverlaySessionSwitcher'
import { useThreads } from '@/hooks/useThreads'
import { useRuntimeStore } from '@/stores/runtime-store'

const { mockNavigate, mockInvoke, mockFetchThreads } = vi.hoisted(() => ({ mockNavigate: vi.fn(), mockInvoke: vi.fn(), mockFetchThreads: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }))
vi.mock('@/hooks/useServiceHub', () => ({ getServiceHub: () => ({ threads: () => ({ fetchThreads: mockFetchThreads }) }) }))
vi.mock('@/hooks/useThreads')
vi.mock('@/stores/runtime-store')
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mockNavigate }))

describe('VoiceOverlaySessionSwitcher', () => {
  const mockSetCurrentThreadId = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockInvoke.mockResolvedValue({ targetId: 'target-a' })
    mockFetchThreads.mockResolvedValue([])

    vi.mocked(useThreads).mockReturnValue({
      // 置顶映射是 store 的一部分，排序口径读它（BIT-NAV-02）。
      pinned: {},
      threads: {
        'thread-1': {
          id: 'thread-1',
          title: 'K3 性能讨论',
          updated: 2000,
        },
        'thread-2': {
          id: 'thread-2',
          title: 'Python 脚本开发',
          updated: 1000,
        },
      },
      currentThreadId: undefined,
      setCurrentThreadId: mockSetCurrentThreadId,
      setThreads: vi.fn(),
    } as any)

    vi.mocked(useRuntimeStore).mockImplementation(
      (selector: any) => selector({ enabled: false })
    )
  })

  it('关闭菜单后丢弃晚到列表，避免覆盖当前会话', async () => {
    let finish!: (threads: unknown[]) => void
    const pending = new Promise<unknown[]>(resolve => { finish = resolve })
    const setThreads = vi.fn()
    mockFetchThreads.mockReturnValue(pending)
    vi.mocked(useRuntimeStore).mockImplementation((selector: any) => selector({ enabled: true, runtimeEpoch: 1 }))
    vi.mocked(useThreads).mockReturnValue({ threads: {}, pinned: {}, setThreads, setCurrentThreadId: mockSetCurrentThreadId } as any)
    render(<VoiceOverlaySessionSwitcher />)
    await userEvent.click(screen.getByRole('button', { name: /New Conversation/i }))
    await waitFor(() => expect(mockFetchThreads).toHaveBeenCalledOnce())
    await userEvent.keyboard('{Escape}')
    finish([{ id: 'late', metadata: { targetId: 'target-a' } }])
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(setThreads).not.toHaveBeenCalled()
  })

  it('打开菜单时刷新当前 Runtime 会话，保留其他设备隔离', async () => {
    const setThreads = vi.fn()
    const current = { id: 'new-main-session', title: '主窗新会话', metadata: { targetId: 'target-a' } }
    mockInvoke.mockResolvedValue({ targetId: 'target-a' })
    mockFetchThreads.mockResolvedValue([current, { id: 'other', metadata: { targetId: 'target-b' } }])
    vi.mocked(useRuntimeStore).mockImplementation((selector: any) => selector({ enabled: true, runtimeEpoch: 1 }))
    vi.mocked(useThreads).mockReturnValue({ threads: {}, pinned: {}, setThreads, setCurrentThreadId: mockSetCurrentThreadId } as any)
    render(<VoiceOverlaySessionSwitcher />)
    expect(mockFetchThreads).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /New Conversation/i }))
    await waitFor(() => expect(setThreads).toHaveBeenCalledWith([current]))
    expect(mockInvoke).toHaveBeenCalledWith('runtime_target_identity')
  })

    it('应该显示"新建对话"作为默认选项', async () => {
    render(<VoiceOverlaySessionSwitcher />)
    expect(screen.getByText('New Conversation')).toBeInTheDocument()
  })

    it('应该显示当前选中会话的标题', async () => {
    vi.mocked(useThreads).mockReturnValue({
      // 置顶映射是 store 的一部分，排序口径读它（BIT-NAV-02）。
      pinned: {},
      threads: {
        'thread-1': {
          id: 'thread-1',
          title: 'K3 性能讨论',
          updated: 2000,
        },
      },
      currentThreadId: 'thread-1',
      setCurrentThreadId: mockSetCurrentThreadId,
      setThreads: vi.fn(),
    } as any)

    render(<VoiceOverlaySessionSwitcher />)
    expect(screen.getByText('K3 性能讨论')).toBeInTheDocument()
  })

    it('点击下拉菜单应该显示会话列表', async () => {
    render(<VoiceOverlaySessionSwitcher />)

    const user = userEvent.setup()
    const trigger = screen.getByRole('button', { name: /New Conversation/i })
    await user.click(trigger)

    // 应该显示两个历史会话
    expect(screen.getByText('K3 性能讨论')).toBeInTheDocument()
    expect(screen.getByText('Python 脚本开发')).toBeInTheDocument()
  })

  // 触发器靠 onClick 开合，pointerdown 必须被 capture 掐掉：留着它，Radix 自身的
  // pointerdown 开合会在这种宿主里与 onClick 重复触发（点一下开了又关）。
  it('截住 trigger 的 pointerdown，不让它冒泡给外层拖拽区', () => {
    const outerPointerDown = vi.fn()
    render(
      <div onPointerDown={outerPointerDown}>
        <VoiceOverlaySessionSwitcher />
      </div>
    )

    fireEvent.pointerDown(
      screen.getByRole('button', { name: /New Conversation/i })
    )
    expect(outerPointerDown).not.toHaveBeenCalled()
  })

    it('选择会话后应该调用 setCurrentThreadId', async () => {
    render(<VoiceOverlaySessionSwitcher />)

    const user = userEvent.setup()
    const trigger = screen.getByRole('button', { name: /New Conversation/i })
    await user.click(trigger)

    const threadOption = screen.getByText('K3 性能讨论')
    await user.click(threadOption)

    expect(mockSetCurrentThreadId).toHaveBeenCalledWith('thread-1')
    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-1' },
      replace: true,
    })
  })

    it('应该按更新时间倒序排列会话', async () => {
    render(<VoiceOverlaySessionSwitcher />)

    const user = userEvent.setup()
    const trigger = screen.getByRole('button', { name: /New Conversation/i })
    await user.click(trigger)

    const items = screen.getAllByRole('menuitem')
    // 第一个是"新建对话"
    expect(items[0]).toHaveTextContent('New Conversation')
    // 第二个应该是最新的 thread-1
    expect(items[1]).toHaveTextContent('K3 性能讨论')
    // 第三个是较旧的 thread-2
    expect(items[2]).toHaveTextContent('Python 脚本开发')
  })

    it('在 Runtime 模式下应该只显示 Runtime 会话', async () => {
 vi.mocked(useRuntimeStore).mockImplementation(
      (selector: any) => selector({ enabled: true })
    )

    vi.mocked(useThreads).mockReturnValue({
      // 置顶映射是 store 的一部分，排序口径读它（BIT-NAV-02）。
      pinned: {},
      threads: {
        'thread-1': {
          id: 'thread-1',
          title: 'Runtime 会话',
          metadata: { targetId: 'agent-1' },
          updated: 2000,
        },
        'thread-2': {
          id: 'thread-2',
          title: '本地会话',
          updated: 1000,
        },
      },
      currentThreadId: undefined,
      setCurrentThreadId: mockSetCurrentThreadId,
      setThreads: vi.fn(),
    } as any)

    render(<VoiceOverlaySessionSwitcher />)

    const user = userEvent.setup()
    const trigger = screen.getByRole('button', { name: /New Conversation/i })
    await user.click(trigger)

    // 应该只显示 Runtime 会话
    expect(screen.getByText('Runtime 会话')).toBeInTheDocument()
    expect(screen.queryByText('本地会话')).not.toBeInTheDocument()
  })

  it('会话选择器不再把当前目标说成语音输入', () => {
    render(<VoiceOverlaySessionSwitcher />)
    const trigger = screen.getByRole('button', { name: /New Conversation/i })
    expect(trigger).toHaveAttribute('title', 'Select conversation')
    expect(trigger.getAttribute('title')).not.toMatch(/voice/i)
    expect(trigger.getAttribute('aria-label')).not.toMatch(/voice/i)
  })
})
