import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { DialogEditModel } from '../EditModel'
import { mockDialogAnimation, finishDialogAnimation } from '@/test/dialogAnimation'

const updateProvider = vi.fn()
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: () => ({ updateProvider }),
}))

describe('模型编辑弹窗退场', () => {
  afterEach(() => vi.restoreAllMocks())

  it('取消期间保留草稿，下次打开恢复原值且不保存', () => {
    mockDialogAnimation()
    const provider = {
      provider: 'llamacpp', active: true, settings: [],
      models: [{ id: 'model.gguf', name: 'model.gguf', displayName: 'Original', capabilities: [] }],
    } as unknown as ModelProvider
    render(<DialogEditModel provider={provider} modelId="model.gguf" />)
    fireEvent.click(document.querySelector('[data-slot="dialog-trigger"]')!)
    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'Draft' } })
    const tools = screen.getAllByRole('switch')[0]
    fireEvent.click(tools)
    const dialog = screen.getByRole('dialog')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(screen.getByLabelText('Display Name')).toHaveValue('Draft')
    expect(tools).toHaveAttribute('data-state', 'checked')
    expect(updateProvider).not.toHaveBeenCalled()
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
    fireEvent.click(document.querySelector('[data-slot="dialog-trigger"]')!)
    expect(screen.getByLabelText('Display Name')).toHaveValue('Original')
    expect(screen.getAllByRole('switch')[0]).toHaveAttribute('data-state', 'unchecked')
  })
})
