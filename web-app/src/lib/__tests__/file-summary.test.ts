import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileSummaryDisplayText, submitFileSummary } from '../file-summary'
import i18n from '@/i18n/setup'
const scope = { sessionId: 's1', targetId: 't1', runtimeId: 'bianbu' }
const reference = { device_id: 'd1', path: '/docs/a.txt', version: 'v1' }
describe('file summary session submit', () => {
  it('新请求只包含原文件引用、独立 UUID，关闭知识检索并保留输入草稿', async () => {
    const send = vi.fn().mockResolvedValue({})
    await submitFileSummary(scope, scope, reference, send)
    const [content, retry, attachments, options] = send.mock.calls[0]
    expect(content).toBe('BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify(reference))
    expect(retry).toBeUndefined(); expect(attachments).toEqual([])
    expect(options).toEqual({ messageId: expect.stringMatching(/^[0-9a-f-]{36}$/), enableKnowledge: false, preserveDraft: true, requestKind: 'file_summary' })
  })
  it.each([
    { ...scope, sessionId: 's2' }, { ...scope, targetId: 't2' }, { ...scope, targetId: undefined },
  ])('旧请求切会话或目标后不转投当前会话', async current => {
    const send = vi.fn()
    await expect(submitFileSummary(current, scope, reference, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
  it.each([
    [{ ...scope, runtimeId: 'hermes' }, scope],
    [scope, { ...scope, runtimeId: 'hermes' }],
    [{ ...scope, runtimeId: 'hermes' }, { ...scope, runtimeId: 'hermes' }],
    [{ ...scope, runtimeId: undefined }, scope],
    [{ ...scope, runtimeId: '' }, scope],
    [{ ...scope, runtimeId: 'unknown' }, { ...scope, runtimeId: 'unknown' }],
  ])('仅原会话仍使用 bianbu 时发送总结 marker %#', async (current, owner) => {
    const send = vi.fn().mockResolvedValue({})
    await expect(submitFileSummary(current, owner, reference, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
  it('原发送生命周期返回错误时直接透传，调用期间切换不会改变已有请求', async () => {
    let fail!: (cause: Error) => void
    const send = vi.fn(() => new Promise((_, reject) => { fail = reject }))
    const current = { ...scope }
    const pending = submitFileSummary(current, scope, reference, send)
    current.sessionId = 's2'
    fail(new Error('授权失效'))
    await expect(pending).rejects.toThrow('授权失效')
    expect(send).toHaveBeenCalledTimes(1)
  })
})


describe('文件总结协议只在展示时转换', () => {
  let language: string
  beforeEach(() => { language = i18n.language; i18n.changeLanguage('zh-CN') })
  afterEach(() => { i18n.changeLanguage(language) })
  const raw = 'BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify(reference)

  it('有效引用显示可读请求，展示后发送仍为原协议', async () => {
    expect(fileSummaryDisplayText(raw)).toBe('总结文件：/docs/a.txt')
    const send = vi.fn().mockResolvedValue({})
    await submitFileSummary(scope, scope, reference, send)
    expect(send.mock.calls[0][0]).toBe(raw)
  })
  it('可读请求跟随英文语言', () => {
    i18n.changeLanguage('en')
    expect(fileSummaryDisplayText(raw)).toBe('Summarize file: /docs/a.txt')
  })
  it.each([
    '普通总结请求', '前缀' + raw, raw.replace('V1', 'V2'), raw.replace('\n', '\r\n'), raw + '\n其他文字',
    'BIBIT_FILE_SUMMARY_V1\n{bad json}',
    ...[null, [], reference.path, { ...reference, extra: true }, { path: reference.path },
      { ...reference, device_id: '' }, { ...reference, device_id: '   ' }, { ...reference, version: 1 },
      { ...reference, version: 'v'.repeat(4097) }, { ...reference, path: 'relative.txt' },
      { ...reference, path: '/docs/../a.txt' }, { ...reference, path: '/docs/./a.txt' },
      { ...reference, path: '/docs//a.txt' }, { ...reference, path: '/docs/a.txt/' },
      { ...reference, path: '/docs/a\0.txt' },
    ].map(value => 'BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify(value)),
  ])('非法或非本协议保留普通文字 %#', text => {
    expect(fileSummaryDisplayText(text)).toBe(text)
  })
})
