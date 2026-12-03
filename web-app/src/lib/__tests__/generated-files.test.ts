import { describe, expect, it } from 'vitest'
import { collectGeneratedFiles, generatedResourceUrl } from '../generated-files'
import type { SessionMessage } from '../runtime-session-projection'

const base = 'http://127.0.0.1:9899/api/v1/'
const message = (overrides: Partial<SessionMessage> = {}): SessionMessage => ({
  id: 'answer', seq: 1, createdAt: 1, role: 'assistant', status: 'completed', content: '', artifacts: [], attachments: [], ...overrides,
})
const tool = (name: string, input: unknown, result: unknown, status = 'completed') => ({ kind: 'tool', name, input, result, status, toolCallId: 'call', lane: 'work' }) as NonNullable<SessionMessage['turn']>['items'][number]
const withTools = (...items: NonNullable<SessionMessage['turn']>['items']) => ({ schemaVersion: 2, items }) as SessionMessage['turn']

describe('generated files', () => {
  it('prefers a same-origin resource and deduplicates repeated paths and links', () => {
    const files = collectGeneratedFiles(message({
      artifacts: [{ url: '/api/v1/files/one', path: '/tmp/report.pdf', name: '报告.pdf' }, { path: '/tmp/结果 文档.docx' }],
      content: '生成了 `/tmp/结果 文档.docx` 和 [报告.pdf](/api/v1/files/one)。',
    }), base)
    expect(files).toEqual([
      { id: 'http://127.0.0.1:9899/api/v1/files/one', url: 'http://127.0.0.1:9899/api/v1/files/one', name: '报告.pdf', source: 'artifact' },
      { id: '/tmp/结果 文档.docx', path: '/tmp/结果 文档.docx', name: '结果 文档.docx', source: 'artifact' },
    ])
  })
  it('supports bare Chinese paths, inline code, encoded file URLs and reference links', () => {
    const files = collectGeneratedFiles(message({ content: '文件：/home/bianbu/季度报告.pdf。\n`/tmp/含 空格.docx`\n[表格][output]\n\n[output]: file:///tmp/%E7%BB%93%E6%9E%9C.csv' }), base)
    expect(files.map(file => file.path)).toEqual(['/home/bianbu/季度报告.pdf', '/tmp/含 空格.docx', '/tmp/结果.csv'])
  })
  it('collects generated scripts from the answer table and deduplicates its file URL', () => {
    const desktop = '/home/bianbu/Desktop/k3_gpu_bench.sh'
    const workspace = '/home/bianbu/.bianbu-agent/workspace/k3_gpu_bench.sh'
    const content = [
      '| 文件 | 路径 |', '| --- | --- |', `| 桌面 | \`${desktop}\` |`, `| 副本 | \`${workspace}\` |`,
      '| 报告 | `~/Desktop/bench.log` |', '', `- [测试脚本](file://${desktop})`,
    ].join('\n')
    expect(collectGeneratedFiles(message({ content }), base).map(file => file.path)).toEqual([desktop, workspace])
  })
  it('accepts any suffix and extensionless structured or explicit paths', () => {
    const turn = withTools(tool('write_file', { path: '/opt/output/Makefile' }, { bytes_written: 0, resolved_path: '/opt/output/Makefile' }))
    const artifacts = [{ path: '/srv/output/shortcut.desktop' }]
    const content = '输出：/srv/output/archive.tar.zst。\n已生成 [配置](file:///srv/output/Config) 和 `/srv/output/.env`'
    expect(collectGeneratedFiles(message({ artifacts, turn, content }), base).map(file => file.path))
      .toEqual(['/srv/output/shortcut.desktop', '/opt/output/Makefile', '/srv/output/archive.tar.zst', '/srv/output/Config', '/srv/output/.env'])
  })
  it('takes explicit artifact outputs even when a later step fails', () => {
    expect(collectGeneratedFiles(message({ status: 'failed', content: '`/tmp/failure.pdf`', artifacts: [{ path: '/tmp/finished.pdf' }] }), base).map(file => file.path))
      .toEqual(['/tmp/finished.pdf'])
  })
  it.each(['running', 'pending', 'failed', 'cancelled'] as const)('does not mine %s answer text', status => {
    expect(collectGeneratedFiles(message({ status, content: '`/tmp/report.pdf`' }), base)).toEqual([])
  })
  it('never treats user attachments or assistant reasoning as generated files', () => {
    expect(collectGeneratedFiles(message({ role: 'user', content: '`/tmp/input.pdf`', artifacts: [{ path: '/tmp/input.pdf' }] }), base)).toEqual([])
    expect(collectGeneratedFiles(message({ turn: withTools({ kind: 'reasoning', markdown: '/tmp/idea.pdf', lane: 'work' } as NonNullable<SessionMessage['turn']>['items'][number]) }), base)).toEqual([])
  })
  it('collects completed write inputs and explicit outputs of arbitrary tools', () => {
    const turn = withTools(tool('write_file', { path: '/tmp/write.docx' }, 'written'), tool('python', {}, { output_files: ['/tmp/chart.png', { path: '/tmp/table.xlsx' }] }))
    expect(collectGeneratedFiles(message({ turn }), base).map(file => file.path)).toEqual(['/tmp/write.docx', '/tmp/chart.png', '/tmp/table.xlsx'])
  })
  it('ignores failed, read and search tools, and generic result paths', () => {
    const turn = withTools(tool('write', { path: '/tmp/failed.pdf' }, {}, 'failed'), tool('write', { path: '/tmp/rejected.pdf' }, { ok: false }),
      tool('read_file', { path: '/tmp/input.pdf' }, {}), tool('file_search', {}, { entries: [{ path: '/tmp/found.pdf' }] }), tool('python', {}, { path: '/tmp/unproven.pdf' }))
    expect(collectGeneratedFiles(message({ turn, content: '`/tmp/failed.pdf`、`/tmp/rejected.pdf`、`/tmp/input.pdf`' }), base)).toEqual([])
  })
  it.each(['例如 `/tmp/demo.pdf`', 'For example, `/tmp/demo.pdf`.', 'File does not exist: `/tmp/missing.pdf`.', '未生成 `/tmp/missing.pdf`'])('does not classify example or negative prose: %s', content => {
    expect(collectGeneratedFiles(message({ content }), base)).toEqual([])
  })
  it('does not mine code examples, quotations, images or source examples', () => {
    const content = '```python\nopen("/tmp/example.pdf")\n```\n\n> `/tmp/quote.pdf`\n\n例如路径：/tmp/demo.pdf\n\n![图片](/tmp/image.png)'
    expect(collectGeneratedFiles(message({ content }), base)).toEqual([])
  })
  it.each(['/tmp/../secret.pdf', '/tmp/./secret.pdf', '//host/report.pdf', '/tmp/a\u0000.pdf', 'file://remote/tmp/a.pdf', 'file:///tmp/%2e%2e/secret', '~/report.pdf', 'output/report.pdf'])('rejects unsafe or ambiguous path %s', path => {
    expect(collectGeneratedFiles(message({ artifacts: [{ path }] }), base)).toEqual([])
  })
  it('refuses foreign origins, userinfo, executable schemes and invalid bases', () => {
    for (const url of ['https://evil.test/report.pdf', 'http://user:pass@127.0.0.1:9899/report.pdf', 'javascript:alert(1)', 'file:///tmp/report.pdf', '/home/user/report.pdf']) {
      expect(generatedResourceUrl(url, base)).toBeUndefined()
    }
    expect(generatedResourceUrl('/api/v1/files/one', 'file:///tmp/')).toBeUndefined()
    expect(generatedResourceUrl('/api/v1/files/one', undefined)).toBeUndefined()
  })
  it('deduplicates a resource and its local path across artifacts, write tools and answer', () => {
    const input = message({ artifacts: [{ path: '/tmp/report.pdf' }, { path: '/tmp/report.pdf', url: '/api/v1/files/report', name: '报告.pdf' }],
      turn: withTools(tool('write', { path: '/tmp/report.pdf' }, 'ok')), content: '`/tmp/report.pdf`' })
    expect(collectGeneratedFiles(input, base)).toEqual([{ id: 'http://127.0.0.1:9899/api/v1/files/report', name: '报告.pdf', url: 'http://127.0.0.1:9899/api/v1/files/report', source: 'artifact' }])
  })
  it.each([undefined, {}, 'Error: EACCES: permission denied', { content: [{ type: 'text', text: 'Error: denied' }] }, { ok: true, content: [{ type: 'text', text: 'Error: denied' }] }, { content: [{ type: 'text', text: 'operation finished' }] }])('does not infer a successful write from an error or unknown result %j', result => {
    const turn = withTools(tool('write_file', { path: '/tmp/report.pdf' }, result))
    expect(collectGeneratedFiles(message({ turn, content: '`/tmp/report.pdf`' }), base)).toEqual([])
  })
  it.each([{ ok: true }, { success: true }, { status: 'success' }, { content: [{ type: 'text', text: 'Successfully wrote /tmp/error.pdf' }] }])('accepts explicit successful write evidence %j', result => {
    expect(collectGeneratedFiles(message({ turn: withTools(tool('write', { path: '/tmp/error.pdf' }, result)) }), base).map(file => file.path)).toEqual(['/tmp/error.pdf'])
  })

  // Runtime write_file 成功时只回一个 JSON 结果，没有 ok/success/status 信封：
  // {"bytes_written":90,"dirs_created":false,"resolved_path":"…","files_modified":["…"]}
  const realWritePath = '/home/bianbu/reports/实时 生成结果.md'
  const realWrite = (overrides: Record<string, unknown> = {}) => ({
    bytes_written: 90, dirs_created: false, resolved_path: realWritePath, files_modified: [realWritePath], ...overrides,
  })
  it.each(['string', 'object'] as const)('accepts the Runtime write_file result as a %s', form => {
    const payload = realWrite()
    const turn = withTools(tool('write_file', { path: '/tmp/请求.md' }, form === 'string' ? JSON.stringify(payload) : payload))
    expect(collectGeneratedFiles(message({ turn }), base)).toEqual([
      { id: realWritePath, path: realWritePath, name: '实时 生成结果.md', source: 'tool' },
    ])
  })
  it('accepts a zero-byte empty file write', () => {
    const path = '/home/bianbu/reports/empty.md'
    const turn = withTools(tool('write_file', { path: '/tmp/请求.md' }, { bytes_written: 0, dirs_created: false, resolved_path: path, files_modified: [path] }))
    expect(collectGeneratedFiles(message({ turn }), base).map(file => [file.path, file.source])).toEqual([[path, 'tool']])
  })
  it.each([
    ['a negative byte count', realWrite({ bytes_written: -1 })],
    ['a fractional byte count', realWrite({ bytes_written: 1.5 })],
    ['a non-finite byte count', realWrite({ bytes_written: Number.POSITIVE_INFINITY })],
    ['a NaN byte count', realWrite({ bytes_written: Number.NaN })],
    ['an unsafe byte count', realWrite({ bytes_written: Number.MAX_SAFE_INTEGER + 1 })],
    ['a string byte count', realWrite({ bytes_written: '90' })],
    ['a missing byte count', realWrite({ bytes_written: undefined })],
    ['a missing resolved_path', { bytes_written: 90, dirs_created: false, files_modified: [] }],
    ['a relative resolved_path', { bytes_written: 90, dirs_created: false, resolved_path: 'reports/实时 生成结果.md', files_modified: [] }],
  ])('keeps %s unknown and suppresses the request-path fallback', (_label, result) => {
    const turn = withTools(tool('write_file', { path: '/tmp/请求.md' }, result))
    expect(collectGeneratedFiles(message({ turn }), base)).toEqual([])
    expect(collectGeneratedFiles(message({ turn, content: '`/tmp/请求.md`' }), base)).toEqual([])
  })
  it.each([
    ['success: false', { success: false }],
    ['ok: false', { ok: false }],
    ['isError: true', { isError: true }],
    ['is_error: true', { is_error: true }],
    ['a failure status', { status: 'failure' }],
    ['an error string', { error: 'EACCES: permission denied' }],
    ['a failed status', { status: 'failed' }],
    ['an error status', { status: 'error' }],
  ])('does not publish a card when %s accompanies valid write bytes', (_label, failure) => {
    const turn = withTools(tool('write_file', { path: '/tmp/请求.md' }, realWrite(failure)))
    expect(collectGeneratedFiles(message({ turn }), base)).toEqual([])
    expect(collectGeneratedFiles(message({ turn, content: '`/tmp/请求.md`' }), base)).toEqual([])
  })
  it.each(['path', 'file_path', 'output_path', 'output_file', 'saved_path'])('deduplicates an echoed request in %s before consuming output fields', field => {
    const requested = '/tmp/请求.md'
    const turn = withTools(tool('write_file', { path: requested }, realWrite({ [field]: requested })))
    expect(collectGeneratedFiles(message({ turn, content: `已生成 \`${requested}\` 和 \`${realWritePath}\`。` }), base))
      .toEqual([{ id: realWritePath, path: realWritePath, name: '实时 生成结果.md', source: 'tool' }])
  })
  it('allows a later write to create the original request path as a separate file', () => {
    const requested = '/tmp/请求.md'
    const turn = withTools(
      tool('write_file', { path: requested }, realWrite({ path: requested })),
      tool('write_file', { path: requested }, realWrite({ resolved_path: requested })),
    )
    expect(collectGeneratedFiles(message({ turn }), base).map(file => file.path)).toEqual([realWritePath, requested])
  })
  it('preserves a same-origin resource while normalizing its echoed request path', () => {
    const requested = '/tmp/请求.md'
    const turn = withTools(tool('write_file', { path: requested }, realWrite({ path: requested, url: '/api/v1/files/one', name: '实时 生成结果.md' })))
    expect(collectGeneratedFiles(message({ turn, content: `\`${requested}\` 和 \`${realWritePath}\`` }), base)).toEqual([
      { id: base + 'files/one', url: base + 'files/one', name: '实时 生成结果.md', source: 'tool' },
    ])
  })
  it('keeps an unrelated resource separate when the requested path is absent', () => {
    const turn = withTools(tool('write_file', {}, realWrite({ output_files: [{ url: '/api/v1/files/other' }] })))
    expect(collectGeneratedFiles(message({ turn }), base).map(file => file.id)).toEqual([base + 'files/other', realWritePath])
  })
  it('lists only the actual resolved path when it differs from the requested path', () => {
    const requested = '/tmp/请求.md'
    const turn = withTools(tool('write_file', { path: requested }, realWrite()))
    const generated = collectGeneratedFiles(message({ turn }), base)
    expect(generated).toEqual([{ id: realWritePath, path: realWritePath, name: '实时 生成结果.md', source: 'tool' }])
    expect(generated.some(file => file.path === requested)).toBe(false)
    // 回答里再提一次请求路径也不能把它变成第二个产物。
    expect(collectGeneratedFiles(message({ turn, content: '`/tmp/请求.md`' }), base).map(file => file.path)).toEqual([realWritePath])
  })
  it.each(['已生成 `/home/u/example.pdf`', '已生成 `/tmp/示例.pdf`', '已生成 /tmp/示例.pdf。', '已生成 [example.pdf](/tmp/example.pdf)', '已生成 `/tmp/a.pdf`；旧文件不存在', '已生成 `/tmp/a.pdf`；`/tmp/missing.pdf` 不存在'])('filters surrounding prose without treating filenames or a later clause as negation: %s', content => {
    expect(collectGeneratedFiles(message({ content }), base)).toHaveLength(1)
  })
  it('does not fall back from a foreign artifact URL to a similarly named local file', () => {
    expect(collectGeneratedFiles(message({ artifacts: [{ url: 'https://cdn.example.com/report.pdf', path: '/tmp/report.pdf' }] }), base)).toEqual([])
  })
  it('recognizes image_url artifacts and retains separate files without an authoritative alias', () => {
    expect(collectGeneratedFiles(message({ artifacts: [{ image_url: { url: '/api/v1/files/image' }, name: 'chart.png' }] }), base)[0]).toMatchObject({ name: 'chart.png', url: 'http://127.0.0.1:9899/api/v1/files/image' })
    expect(collectGeneratedFiles(message({ artifacts: [{ url: '/api/v1/files/report' }], turn: withTools(tool('python', {}, { output_files: ['/tmp/report.pdf'] })) }), base)).toHaveLength(2)
  })
  it('caps files and text work and remains deterministic under replay', () => {
    const input = message({ artifacts: Array.from({ length: 1000 }, (_, index) => ({ path: `/tmp/${index}.pdf` })) })
    expect(collectGeneratedFiles(input, base)).toHaveLength(32)
    expect(collectGeneratedFiles(input, base)).toEqual(collectGeneratedFiles(input, base))
    expect(collectGeneratedFiles(message({ content: 'a'.repeat(256 * 1024 + 1) + '`/tmp/no.pdf`' }), base)).toEqual([])
  })
})
