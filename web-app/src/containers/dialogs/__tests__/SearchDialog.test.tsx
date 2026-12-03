import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { localStorageKey } from '@/constants/localStorage'
import { mockDialogAnimation, finishDialogAnimation } from '@/test/dialogAnimation'
import i18n from '@/i18n/setup'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  searchState: { hits: [] as Array<Record<string, unknown>>, loading: false, unavailable: false },
  emptyState: { hits: [], loading: false, unavailable: false },
  threadState: {
    threads: { 'thread-1': { id: 'thread-1', title: 'Bibit 标题命中' } },
    getFilteredThreads: () => [{ id: 'thread-1', title: 'Bibit 标题命中' }],
  },
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/hooks/useSessionSearch', () => ({
  useSessionSearch: (_query: string, enabled: boolean) => enabled ? mocks.searchState : mocks.emptyState,
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: (selector: (state: Record<string, unknown>) => unknown) =>
    selector(mocks.threadState),
}))

import { SearchDialog } from '../SearchDialog'

const hit = {
  sessionId: 'thread-2',
  title: 'runtime 排查记录',
  updatedAt: 1,
  seq: 42,
  endSeq: 57,
  role: 'assistant',
  snippet: '…结论是 Runtime 侧没有索引…',
  matchStart: 6,
  matchLength: 7,
}

describe('搜索面板', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem(localStorageKey.recentSearches)
  })

  it.each(['Escape', 'title', 'content'])('通过 %s 关闭时保留查询和结果，下次打开清空查询', (method) => {
    mockDialogAnimation()
    mocks.searchState.hits = [hit]
    function Harness() {
      const [open, setOpen] = useState(true)
      return <><button onClick={() => setOpen(true)}>Reopen</button><SearchDialog open={open} onOpenChange={setOpen} /></>
    }
    render(<Harness />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'runtime' } })
    const dialog = screen.getByRole('dialog')
    const content = dialog.textContent

    if (method === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' })
    else fireEvent.click(method === 'title' ? screen.getByText('Bibit 标题命中') : screen.getByTestId('search-content-hit'))

    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(screen.getByRole('textbox')).toHaveValue('runtime')
    expect(dialog.textContent).toBe(content)
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('关闭空查询时保留最近搜索列表', () => {
    mockDialogAnimation()
    mocks.searchState.hits = []
    localStorage.setItem(localStorageKey.recentSearches, JSON.stringify(['thread-1']))
    const { rerender } = render(<SearchDialog open onOpenChange={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    const content = dialog.textContent
    rerender(<SearchDialog open={false} onOpenChange={vi.fn()} />)
    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(dialog.textContent).toBe(content)
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
  })
  it('标题命中与正文命中分两组展示，点正文命中带上消息游标', () => {
    mocks.searchState.hits = [hit]
    render(<SearchDialog open onOpenChange={vi.fn()} />)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'runtime' } })

    expect(screen.getByText('Bibit 标题命中')).toBeInTheDocument()
    const contentHit = screen.getByTestId('search-content-hit')
    expect(contentHit).toHaveTextContent('runtime 排查记录')
    expect(contentHit).toHaveTextContent('Runtime')

    fireEvent.click(contentHit)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-2' },
      // 用消息覆盖的最后一条分片开窗：只读到 seq 会截断助手回答。
      search: { seq: 57 },
    })
  })

  it('英文搜索用 Chats 和 Messages 描述结果分组', async () => {
    const originalLanguage = i18n.language
    await i18n.changeLanguage('en')
    try {
      mocks.searchState.hits = [hit]
      render(<SearchDialog open onOpenChange={vi.fn()} />)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'runtime' } })

      expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Search chats...')
      expect(screen.getByText('Chats')).toBeInTheDocument()
      expect(screen.getByText('Messages')).toBeInTheDocument()
    } finally {
      await i18n.changeLanguage(originalLanguage)
    }
  })

  it('只有标题命中时不渲染正文分组', () => {
    mocks.searchState.hits = []
    mocks.navigate.mockClear()
    render(<SearchDialog open onOpenChange={vi.fn()} />)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'bibit' } })

    expect(screen.getByText('Bibit 标题命中')).toBeInTheDocument()
    expect(screen.queryByTestId('search-content-hit')).not.toBeInTheDocument()
  })
})
