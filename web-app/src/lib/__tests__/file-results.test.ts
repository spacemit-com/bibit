import { describe, expect, it } from 'vitest'
import { fileEntryKey, parseFileResults } from '../file-results'

const result = {
  schema: 'bibit.file-results.v1', ok: true, read_only: true, device_id: 'd1',
  total_count: 18, truncated: true,
  entries: [{ path: '/docs/a.txt', name: 'a.txt', type: 'txt', size: 0, modified_at: 0,
    version: 'v1', snippet: null, snippet_source: null, score: null, score_source: null }],
}
describe('file results protocol', () => {
  it('保留服务 Top-K 数量口径，不能解释成全盘匹配总量', () => {
    expect(parseFileResults({ ...result, count_scope: 'service_top_k' })).toEqual({ ...result, count_scope: 'service_top_k' })
  })
  it.each([
    result, JSON.stringify(result), { file_results: result, files: ['/legacy'], total_count: 18 },
    { ok: true, message: 'ok', detail: JSON.stringify(result) },
    { content: [{ type: 'text', text: JSON.stringify({ ok: true, message: 'ok', detail: JSON.stringify(result) }) }] },
  ])('只解包已知协议入口，保留所有字段与文件总数', value => {
    expect(parseFileResults(value)).toEqual(result)
  })
  it.each([
    null, 'bad json', { files: ['/docs/a.txt'] }, { result },
    { ...result, ok: false }, { ...result, read_only: false },
    { ...result, schema: 'unknown' }, { ...result, total_count: 0 },
    { ...result, total_count: 1.5 }, { ...result, truncated: 'true' },
    { ...result, entries: [{ ...result.entries[0], path: '/docs/../secret' }] },
    { ...result, entries: [{ ...result.entries[0], path: 'relative.txt' }] },
    { ...result, entries: [{ ...result.entries[0], score: 1.1 }] },
    { ...result, entries: [{ ...result.entries[0], size: -1 }] },
    { ok: false, message: 'denied', detail: JSON.stringify(result) },
    { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] },
    { file_results: result, ok: false },
  ])('未知、失败、越界及失效格式不冒充结果卡片', value => {
    expect(parseFileResults(value)).toBeUndefined()
  })
  it('已识别 schema 的旧数据缺失元数据明确保留空值，不合成评分或版本', () => {
    const parsed = parseFileResults({ ...result, device_id: undefined, entries: [{ path: '/docs/a.txt' }] })!
    expect(parsed.device_id).toBeNull()
    expect(parsed.entries[0]).toEqual({ path: '/docs/a.txt', name: null, type: null, size: null,
      modified_at: null, version: null, snippet: null, snippet_source: null, score: null, score_source: null })
  })
  it('选择标识稳定、不透明且随设备、路径或版本变化', () => {
    const parsed = parseFileResults(result)!
    const key = fileEntryKey(parsed, parsed.entries[0])
    expect(key).toBe(fileEntryKey(parseFileResults(result)!, parsed.entries[0]))
    expect(key).toMatch(/^file-[0-9a-f]{16}$/)
    for (const change of [{ device_id: 'd2' }, { path: '/docs/b.txt' }, { version: 'v2' }]) {
      const changed = parseFileResults({ ...result, ...change, entries: [{ ...result.entries[0], ...(change.path ? { path: change.path } : {}), ...(change.version ? { version: change.version } : {}) }] })!
      expect(fileEntryKey(changed, changed.entries[0])).not.toBe(key)
    }
  })
})
