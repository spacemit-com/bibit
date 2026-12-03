import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { mockDialogAnimation, finishDialogAnimation } from '@/test/dialogAnimation'
import MissingDependenciesDialog from '../MissingDependenciesDialog'
import LlamacppBusyOnExitDialog from '../LlamacppBusyOnExitDialog'

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  off: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
  invoke: vi.fn(),
}))

vi.mock('@janhq/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@janhq/core')>(),
  events: { on: mocks.on, off: mocks.off },
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/lib/platform/utils', () => ({ isPlatformTauri: () => true }))

describe('通知弹窗退场', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listen.mockResolvedValue(() => {})
    mockDialogAnimation()
  })
  afterEach(() => vi.restoreAllMocks())

  it('关闭依赖提示时保留推荐项和库列表，新事件替换旧内容', () => {
    const { unmount } = render(<MissingDependenciesDialog />)
    const handler = mocks.on.mock.calls[0][1]
    act(() => handler({ backend: 'vulkan', version: '1', missingLibraries: ['libvulkan.so.1', 'libother.so'] }))
    const dialog = screen.getByRole('dialog')
    const content = dialog.textContent

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(dialog.textContent).toBe(content)
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
    act(() => handler({ backend: 'cpu', version: '2', missingLibraries: ['new-library.so'] }))
    expect(screen.getByText('new-library.so')).toBeInTheDocument()
    expect(screen.queryByText('libother.so')).not.toBeInTheDocument()
    unmount()
    expect(mocks.off).toHaveBeenCalledWith(mocks.on.mock.calls[0][0], handler)
  })

  it('取消退出时保留忙碌模型列表且不执行强制退出', () => {
    render(<LlamacppBusyOnExitDialog />)
    const handler = mocks.listen.mock.calls.find(([event]) => event === 'llamacpp-busy-on-exit')![1]
    act(() => handler({ payload: ['model-a', 'model-b'] }))
    const dialog = screen.getByRole('dialog')
    const content = dialog.textContent

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(dialog.textContent).toBe(content)
    expect(mocks.invoke).not.toHaveBeenCalled()
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
    act(() => handler({ payload: ['model-c'] }))
    expect(screen.getByText('model-c')).toBeInTheDocument()
    expect(screen.queryByText('model-a')).not.toBeInTheDocument()
  })
})
