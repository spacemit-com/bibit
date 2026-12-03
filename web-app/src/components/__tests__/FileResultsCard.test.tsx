import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'
import { RuntimeEventPart } from '@/components/RuntimeEventPart'
import { OverlayBubbleStack } from '@/components/OverlayBubbleStack'
import type { UIMessage } from 'ai'
import { FileSummaryContext } from '@/components/FileSummaryContext'
import { submitFileSummary } from '@/lib/file-summary'
import { fileEntryKey, type FileResults } from '@/lib/file-results'
import { fileSelectionStorageKey, useConversationCardState } from '@/stores/conversation-card-state'

const h = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => h.invoke(...args) }))
vi.mock('@/containers/RenderMarkdown', () => ({ RenderMarkdown: ({ content }: any) => <div>{content}</div> }))
vi.mock('@/components/ai-elements/tool', () => ({
  Tool: ({ children }: any) => <div>{children}</div>,
  ToolHeader: () => <div>tool</div>, ToolContent: ({ children }: any) => <div>{children}</div>,
  ToolInput: () => null, ToolOutput: ({ output }: any) => <pre>{output}</pre>,
}))

export const result: FileResults = {
  schema: 'bibit.file-results.v1', ok: true, read_only: true, device_id: 'dev-1',
  total_count: 12, truncated: true,
  entries: Array.from({ length: 4 }, (_, i) => ({
    path: `/docs/${i}/report.txt`, name: 'report.txt', type: 'txt', size: 512,
    modified_at: 1720000000, version: `v${i}`, snippet: `片段${i}`,
    snippet_source: 'index', score: i === 0 ? null : 0.75, score_source: i === 0 ? null : 'search',
  })),
}
const scope = { sessionId: 's1', targetId: 't1', runtimeId: 'bianbu' }
const tool = (value: unknown = result) => ({
  type: 'data-runtime-tool' as const, id: 'files-1',
  data: { toolCallId: 'files-1', name: 'search_files', status: 'completed' as const, result: value },
})
const wrap = (children: React.ReactNode) => <TranslationContext.Provider value={{ t: i18n.t, i18n }}>{children}</TranslationContext.Provider>
const card = (value: unknown = result, owner: typeof scope | null = scope) => render(wrap(
  <RuntimeEventPart part={tool(value)} messageId="m1" scope={owner ?? undefined} sessionFeed />
))
const openButtons = () => screen.getAllByRole('button', { name: /^打开第 \d+ 项：report\.txt$/ })
beforeEach(() => { h.invoke.mockReset(); h.invoke.mockResolvedValue({ ok: true, message: 'ok' }); localStorage.clear(); useConversationCardState.setState({ fileSelections: [] }); i18n.changeLanguage('zh-CN') })

describe('文件结果主窗与浮窗', () => {
  it.each([false, true])('长文件名在compact=%s覆盖默认禁止收缩，保留打开引用与菜单', async compact => {
    const name = '长文件名与空格 结果布局验收文档-仅合成信息-禁止引用真实用户数据.txt'
    const value = { ...result, entries: [{ ...result.entries[0], name }] }
    const part = tool(value)
    if (compact) render(wrap(<OverlayBubbleStack messages={[{ id: 'm1', role: 'assistant', parts: [part] } as unknown as UIMessage]} status="ready" scope={scope} />))
    else card(value)
    const open = screen.getByRole('button', { name: `打开第 1 项：${name}` })
    expect(open).toHaveClass('shrink', 'min-w-0', 'whitespace-normal', 'break-all')
    expect(open).not.toHaveClass('shrink-0')
    expect(screen.getByRole('radio')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: i18n.t('chat:fileResults.menu', { name, index: 1 }) })).toHaveClass('shrink-0')
    fireEvent.click(open)
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('file_result_action', { request: {
      action: 'open', device_id: 'dev-1', path: '/docs/0/report.txt', version: 'v0',
    } }))
  })

  it('Top-K 候选数、相对匹配度及未提供正文摘要具有明确口径', () => {
    card({ ...result, count_scope: 'service_top_k', entries: [{ ...result.entries[1],
      snippet: null, score_source: 'filesearch.relative_confidence' }] })
    expect(screen.getByText('找到 12 个候选文件')).toBeInTheDocument()
    expect(screen.getByText('数量为搜索服务 Top-K 候选数')).toBeInTheDocument()
    expect(screen.getByText('相对匹配度（非概率）')).toBeInTheDocument()
    expect(screen.getByText('0.75')).toBeInTheDocument()
    expect(screen.queryByText('75%')).not.toBeInTheDocument()
    expect(screen.getByText('未提供正文摘要')).toBeInTheDocument()
  })

  it('展示文件信息和真实总数，不暴露内部身份或制造缺失评分', () => {
    card()
    expect(screen.getByText('找到 12 个候选文件')).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(4)
    expect(screen.getByText('/docs/0/report.txt')).toBeInTheDocument()
    expect(screen.queryByText('v0')).not.toBeInTheDocument()
    expect(screen.queryByText('dev-1')).not.toBeInTheDocument()
    expect(screen.queryByText('index')).not.toBeInTheDocument()
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    expect(screen.getByText('片段0')).toBeInTheDocument()
    expect(screen.getAllByText('匹配度').length).toBeGreaterThan(0)
    expect(screen.getAllByText('匹配度来源').length).toBeGreaterThan(0)
    expect(screen.getAllByText('未提供匹配度').length).toBeGreaterThan(0)
    expect(screen.queryByText('75%')).not.toBeInTheDocument()
    expect(screen.queryByText('100%')).not.toBeInTheDocument()
    for (const radio of screen.getAllByRole('radio')) {
      const identifier = `${(radio as HTMLInputElement).value} ${radio.getAttribute('aria-label')}`
      expect(identifier).not.toMatch(/dev-1|\/docs\/|[vV]0|[vV]1|[vV]2|[vV]3/)
    }
  })
  it('同名不同路径文件具备不含私有字段的唯一可访问名称', () => {
    const entries = result.entries.slice(0, 2).map(entry => ({ ...entry, name: 'same.txt' }))
    card({ ...result, entries })
    const radios = screen.getAllByRole('radio').map(radio => radio.getAttribute('aria-label'))
    const opens = screen.getAllByRole('button', { name: /^打开第 \d+ 项：same\.txt$/ }).map(button => button.getAttribute('aria-label'))
    const menus = screen.getAllByRole('button', { name: /^第 \d+ 项 same\.txt 的操作菜单$/ }).map(button => button.getAttribute('aria-label'))
    const names = [...radios, ...opens, ...menus]
    expect(names).toHaveLength(6)
    expect(new Set(names).size).toBe(names.length)
    expect(names.join(' ')).not.toMatch(/dev-1|\/docs\/|v0|v1/)
  })
  it('单选标识在状态和存储中保持不透明', () => {
    const view = card()
    expect(screen.getByText('/docs/0/report.txt')).toBeInTheDocument()
    expect(view.container.querySelector('[data-file-path]')).toBeNull()
    const radio = screen.getAllByRole('radio')[1]
    fireEvent.click(radio)
    const stored = localStorage.getItem(fileSelectionStorageKey(scope, JSON.stringify(['m1', 'files-1'])))
    const state = useConversationCardState.getState().fileSelections[0]?.reference
    for (const value of [(radio as HTMLInputElement).value, stored, state]) {
      expect(value).toBeTruthy()
      expect(value).not.toMatch(/dev-1|\/docs\/|[vV]0|[vV]1|[vV]2|[vV]3/)
    }
  })
  it('浮窗只显示文件名、选择和匹配度，不泄漏路径、摘要及来源细节', () => {
    const value = { ...result, entries: [{ ...result.entries[1], snippet_source: 'match', score_source: 'filesearch.relative_confidence' }] }
    const part = tool(value)
    const view = render(wrap(<OverlayBubbleStack messages={[{ id: 'm1', role: 'assistant', parts: [part] } as unknown as UIMessage]} status="ready" scope={scope} />))
    expect(screen.getByText('找到 12 个候选文件')).toBeInTheDocument()
    expect(openButtons()[0]).toBeInTheDocument()
    expect(screen.getByText('相对匹配度（非概率）')).toBeInTheDocument()
    expect(view.container).not.toHaveTextContent(/\/docs\/|片段1|提取自文件正文|检索命中|本地文件检索|已选：/)
    expect(view.container.querySelector('[data-file-path]')).toBeNull()
  })

  it('检索命中来源显示为可读文案', () => {
    card({ ...result, entries: [{ ...result.entries[0], snippet: '命中片段', snippet_source: 'match' }] })
    expect(screen.getByText('检索命中')).toBeInTheDocument()
  })

  it.each([false, true])('主窗/compact=%s 使用可读来源，隐藏设备版本和来源代码，操作保留原引用', async compact => {
    const value = { ...result, entries: [{ ...result.entries[1], version: '101:202:303:404', snippet_source: 'content', score_source: 'filesearch.relative_confidence' }] }
    const part = tool(value)
    const view = compact
      ? render(wrap(<OverlayBubbleStack messages={[{ id: 'm1', role: 'assistant', parts: [part] } as unknown as UIMessage]} status="ready" scope={scope} />))
      : card(value)
    if (!compact) {
      expect(screen.getByText('提取自文件正文')).toBeInTheDocument()
      expect(screen.getByText('本地文件检索')).toBeInTheDocument()
    }
    expect(screen.getByText('相对匹配度（非概率）')).toBeInTheDocument()
    expect(screen.getByText('0.75')).toBeInTheDocument()
    expect(view.container).not.toHaveTextContent(/dev-1|101:202:303:404|filesearch\.relative_confidence/)
    fireEvent.click(screen.getByRole('radio'))
    expect(screen.getByRole('radio')).toBeChecked()
    fireEvent.click(openButtons()[0])
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('file_result_action', { request: {
      action: 'open', device_id: 'dev-1', path: '/docs/1/report.txt', version: '101:202:303:404',
    } }))
  })

  it('未知来源不展示技术代码，缺失匹配度明确提示未提供，空片段不宣称提取成功', () => {
    const view = card({ ...result, entries: [{ ...result.entries[0], snippet: null, snippet_source: 'unknown.private.source', score: 0.82, score_source: 'unknown.score.source' }] })
    expect(view.container).not.toHaveTextContent(/unknown\.private\.source|unknown\.score\.source|82%|0\.82/)
    expect(screen.getAllByText('来源未说明')).toHaveLength(2)
    expect(screen.getByText('未提供正文摘要')).toBeInTheDocument()
    expect(screen.getByText('未提供匹配度')).toBeInTheDocument()
    view.rerender(wrap(<RuntimeEventPart part={tool({ ...result, entries: [{ ...result.entries[0], snippet: null, snippet_source: null, score_source: null }] })} messageId="m1" scope={scope} />))
    expect(screen.queryByText('来源未说明')).not.toBeInTheDocument()
    expect(screen.getAllByText('未提供匹配度').length).toBeGreaterThan(0)
  })

  it('同名文件按路径独立单选，点击文件名打开且不改变选择', async () => {
    card()
    const radios = screen.getAllByRole('radio')
    fireEvent.click(radios[1])
    expect(radios[1]).toBeChecked()
    fireEvent.click(radios[0])
    expect(radios[0]).toBeChecked(); expect(radios[1]).not.toBeChecked()
    fireEvent.click(openButtons()[1])
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('file_result_action', { request: {
      action: 'open', device_id: 'dev-1', path: '/docs/1/report.txt', version: 'v1',
    } }))
    expect(radios[0]).toBeChecked(); expect(radios[1]).not.toBeChecked()
  })
  it('右键与键盘菜单绑定触发项而非已选项', async () => {
    card()
    fireEvent.click(screen.getAllByRole('radio')[0])
    const name = openButtons()[2]
    fireEvent.contextMenu(name)
    fireEvent.click(await screen.findByRole('menuitem', { name: '打开所在目录' }))
    await waitFor(() => expect(h.invoke).toHaveBeenLastCalledWith('file_result_action', { request: {
      action: 'reveal', device_id: 'dev-1', path: '/docs/2/report.txt', version: 'v2',
    } }))
    fireEvent.keyDown(name, { key: 'F10', shiftKey: true })
    expect(await screen.findByRole('menuitem', { name: '打开所在目录' })).toBeInTheDocument()
  })
  it('未选中或缺 scope/device/version 时禁用动作并说明', () => {
    card({ ...result, device_id: undefined, entries: [{ ...result.entries[0], version: undefined }] }, null)
    expect(screen.getByRole('button', { name: '总结选中项' })).toBeDisabled()
    expect(openButtons()[0]).toBeDisabled()
    expect(screen.getByText(/缺少.*设备.*版本|缺少.*会话/)).toBeInTheDocument()
  })
  it('动作错误可见，异步期间拒绝连点', async () => {
    let finish!: (value: unknown) => void
    h.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    card()
    const name = openButtons()[0]
    fireEvent.click(name); fireEvent.click(name)
    expect(h.invoke).toHaveBeenCalledTimes(1)
    await act(async () => finish({ ok: false, message: '版本已变化' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('版本已变化')
    h.invoke.mockRejectedValueOnce(new Error('HTTP 403: 授权失效'))
    fireEvent.click(name)
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403: 授权失效')
  })
  it('完整卡片渲染全部 10 条结果，未提供匹配度不显示为 0', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({ ...result.entries[1], path: `/docs/${i}.txt`, version: `v${i}` }))
    card({ ...result, total_count: 10, entries })
    expect(screen.getAllByRole('radio')).toHaveLength(10)
    expect(screen.getByText('/docs/9.txt')).toBeInTheDocument()
    expect(screen.getAllByText('未提供匹配度')).toHaveLength(10)
    expect(screen.queryByText('0%')).not.toBeInTheDocument()
  })
  it('会话忙时说明总结按钮不可用的原因', () => {
    render(wrap(<FileSummaryContext.Provider value={{ send: vi.fn(), busy: true }}>
      <RuntimeEventPart part={tool()} messageId="m1" scope={scope} />
    </FileSummaryContext.Provider>))
    fireEvent.click(screen.getAllByRole('radio')[1])
    const summarize = screen.getByRole('button', { name: '总结选中项' })
    expect(summarize).toBeDisabled()
    expect(summarize).toHaveAttribute('aria-describedby', expect.stringContaining('file-summary-hint'))
    expect(screen.getByText('等待当前响应结束后再总结文件')).toBeInTheDocument()
  })
  it('未知旧格式仍保留原始文字', () => {
    card({ files: [{ name: 'legacy.txt' }], message: '旧版结果' })
    expect(screen.getByText(/legacy.txt/)).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })
  it('compact 保留只有工具结果的消息，最多三项但总数仍为12', () => {
    const message = { id: 'm1', role: 'assistant', metadata: { conversationCardScope: scope }, parts: [tool()] } as unknown as UIMessage
    render(wrap(<OverlayBubbleStack messages={[message]} status="ready" />))
    const bubble = screen.getByTestId('overlay-bubble-assistant')
    expect(within(bubble).getByText('找到 12 个候选文件')).toBeInTheDocument()
    expect(within(bubble).getAllByRole('radio')).toHaveLength(3)
    expect(within(bubble).getByRole('button', { name: '总结选中项' })).toBeInTheDocument()
    expect(within(bubble).queryByText('/docs/3/report.txt')).not.toBeInTheDocument()
  })
  it.each([
    ['zh-CN', '选中项不在浮窗的可见范围内，请回到主窗口操作', '总结选中项'],
    ['en', 'The selected file is outside this compact view. Continue in the main window.', 'Summarize selected file'],
  ])('compact 不总结不可见选中项并显示 %s 提示', (language, hint, summaryLabel) => {
    const full = card()
    fireEvent.click(screen.getAllByRole('radio')[3])
    full.unmount()
    i18n.changeLanguage(language)
    const send = vi.fn()
    const message = { id: 'm1', role: 'assistant', parts: [tool()] } as unknown as UIMessage
    render(wrap(<FileSummaryContext.Provider value={{ send }}>
      <OverlayBubbleStack messages={[message]} status="ready" scope={scope} />
    </FileSummaryContext.Provider>))
    expect(screen.getAllByRole('radio').every(radio => !(radio as HTMLInputElement).checked)).toBe(true)
    expect(screen.getByText(hint)).toBeInTheDocument()
    const summarize = screen.getByRole('button', { name: summaryLabel })
    expect(summarize).toBeDisabled()
    fireEvent.click(summarize)
    expect(send).not.toHaveBeenCalled()
  })
  it('缺少 scope 或 target 时即使标准引用完整也禁用所有动作', () => {
    card(result, null)
    fireEvent.click(screen.getAllByRole('radio')[0])
    expect(openButtons().every(button => button.hasAttribute('disabled'))).toBe(true)
    expect(screen.getAllByText('缺少原会话或目标，无法执行文件操作')).toHaveLength(4)
    expect(screen.getByRole('button', { name: '总结选中项' })).toBeDisabled()
  })
  it('明确总结按钮固定已选引用且防重复，发送错误显示在原卡片', async () => {
    let reject!: (error: Error) => void
    const send = vi.fn(() => new Promise((_, fail) => { reject = fail }))
    render(wrap(<FileSummaryContext.Provider value={{ send: (owner, reference) => submitFileSummary(scope, owner, reference, send) }}>
      <RuntimeEventPart part={tool()} messageId="m1" scope={scope} />
    </FileSummaryContext.Provider>))
    expect(screen.getByRole('button', { name: '总结选中项' })).toBeDisabled()
    fireEvent.click(screen.getAllByRole('radio')[1])
    const summarize = screen.getByRole('button', { name: '总结选中项' })
    fireEvent.click(summarize); fireEvent.click(summarize)
    fireEvent.click(screen.getAllByRole('radio')[2])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe('BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify({ device_id: 'dev-1', path: '/docs/1/report.txt', version: 'v1' }))
    await act(async () => reject(new Error('本地总结失败')))
    expect(screen.getByRole('alert')).toHaveTextContent('本地总结失败')
    expect(h.invoke).not.toHaveBeenCalled()
  })
  it('选择按 session/target/result 隔离，结果版本更新清除失效选择', () => {
    const view = card()
    fireEvent.click(screen.getAllByRole('radio')[1])
    view.rerender(wrap(<RuntimeEventPart part={tool({ ...result, entries: result.entries.map(entry => ({ ...entry, version: 'new' })) })} messageId="m1" scope={scope} />))
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.click(screen.getAllByRole('radio')[0])
    view.rerender(wrap(<RuntimeEventPart part={tool()} messageId="m2" scope={scope} />))
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.click(screen.getAllByRole('radio')[0])
    view.rerender(wrap(<RuntimeEventPart part={tool()} messageId="m2" scope={{ ...scope, targetId: 't2' }} />))
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
    view.rerender(wrap(<RuntimeEventPart part={tool()} messageId="m2" scope={{ ...scope, sessionId: 's2' }} />))
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.click(screen.getAllByRole('radio')[0])
    view.rerender(wrap(<RuntimeEventPart part={tool()} messageId="m2" scope={{ ...scope, runtimeId: 'other' }} />))
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
  })
  it('compact 使用调用方 scope，保留打开和目录动作以及可见错误', async () => {
    const message = { id: 'm1', role: 'assistant', parts: [tool()] } as unknown as UIMessage
    h.invoke.mockResolvedValueOnce({ ok: false, message: '索引授权已撤销' })
    render(wrap(<OverlayBubbleStack messages={[message]} status="ready" scope={scope} />))
    fireEvent.click(openButtons()[0])
    expect(await screen.findByRole('alert')).toHaveTextContent('索引授权已撤销')
    expect(h.invoke).toHaveBeenCalledWith('file_result_action', { request: { action: 'open', device_id: 'dev-1', path: '/docs/0/report.txt', version: 'v0' } })
    fireEvent.keyDown(openButtons()[1], { key: 'ContextMenu' })
    fireEvent.click(await screen.findByRole('menuitem', { name: '打开所在目录' }))
    await waitFor(() => expect(h.invoke).toHaveBeenLastCalledWith('file_result_action', { request: { action: 'reveal', device_id: 'dev-1', path: '/docs/1/report.txt', version: 'v1' } }))
  })

})

it('挂载、跨窗口存储事件和窗口聚焦恢复相同结果集的选择，不触发打开', () => {
  const resultId = JSON.stringify(['m1', 'files-1'])
  const key = fileSelectionStorageKey(scope, resultId)
  const reference = (i: number) => fileEntryKey(result, result.entries[i])
  localStorage.setItem(key, reference(0))
  const view = card()
  expect(screen.getAllByRole('radio')[0]).toHaveAttribute('aria-checked', 'true')
  localStorage.setItem(key, reference(1))
  fireEvent(window, new StorageEvent('storage', { key }))
  expect(screen.getAllByRole('radio')[1]).toHaveAttribute('aria-checked', 'true')
  localStorage.setItem(key, reference(2))
  fireEvent.focus(window)
  expect(screen.getAllByRole('radio')[2]).toHaveAttribute('aria-checked', 'true')
  localStorage.removeItem(key)
  fireEvent(window, new StorageEvent('storage', { key }))
  expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
  expect(h.invoke).not.toHaveBeenCalled()
  view.unmount()
  const restore = vi.spyOn(useConversationCardState.getState(), 'restoreFileSelection')
  fireEvent.focus(window)
  expect(restore).not.toHaveBeenCalled()
  restore.mockRestore()
})

it('跨窗口存储不会把其他会话或结果集的选择带入当前卡片', () => {
  const selected = fileEntryKey(result, result.entries[0])
  const otherScope = { ...scope, sessionId: 's2' }
  const otherKey = fileSelectionStorageKey(otherScope, JSON.stringify(['m1', 'files-1']))
  localStorage.setItem(otherKey, selected)
  const view = card()
  expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)

  const currentKey = fileSelectionStorageKey(scope, JSON.stringify(['m1', 'files-1']))
  localStorage.setItem(currentKey, selected)
  fireEvent(window, new StorageEvent('storage', { key: currentKey }))
  expect(screen.getAllByRole('radio')[0]).toHaveAttribute('aria-checked', 'true')
  expect(h.invoke).not.toHaveBeenCalled()
  view.unmount()
})
