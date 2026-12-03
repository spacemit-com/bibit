import { describe, expect, it } from 'vitest'
import { projectSessionEvents, sessionMessageToUIMessage, type SessionEvent } from '../runtime-session-projection'
import type { GeneratedFile } from '../generated-files'

const base = 'http://localhost:9899/api/v1/'
const event = (seq: number, type: string, data: Record<string, unknown>, run = 'run-one'): SessionEvent => ({ seq, time: seq, type, data, run_id: run })
const files = (events: SessionEvent[]) => projectSessionEvents(events).messages.filter(message => message.role === 'assistant').map(message =>
  (sessionMessageToUIMessage(message, base).metadata as { generatedFiles: GeneratedFile[] }).generatedFiles)

describe('generated file history projection', () => {
  it('reconstructs completed tool outputs and final answer paths after replay', () => {
    const events = [
      event(1, 'tool/call.started', { call_id: 'write', name: 'write_file', arguments: { path: '/tmp/报告.docx' } }),
      event(2, 'tool/call.completed', { call_id: 'write', status: 'success', result: { ok: true } }),
      event(3, 'assistant/text.delta', { text: '已生成 `/tmp/报告.docx` 和 `/tmp/数据.csv`。' }),
      event(4, 'run/completed', {}),
    ]
    expect(files(events)[0].map(file => file.path)).toEqual(['/tmp/报告.docx', '/tmp/数据.csv'])
    expect(files([...events].reverse().concat(events))).toEqual(files(events))
  })
  it('publishes the Runtime write result immediately and keeps one tool-sourced card after completion and replay', () => {
    const resolved = '/home/bianbu/reports/实时 生成结果.md'
    const result = JSON.stringify({ bytes_written: 90, dirs_created: false, resolved_path: resolved, files_modified: [resolved] })
    const events = [
      event(1, 'user/message', { message_id: 'user-one', content: '读附件后写报告', attachments: [{ path: '/tmp/input.pdf' }] }),
      event(2, 'tool/call.started', { call_id: 'read', name: 'read_file', arguments: { path: '/tmp/input.pdf' } }),
      event(3, 'tool/call.completed', { call_id: 'read', status: 'success', result: 'ok' }),
      event(4, 'tool/call.started', { call_id: 'write', name: 'write_file', arguments: { path: '/tmp/请求.md' } }),
      event(5, 'tool/call.completed', { call_id: 'write', status: 'success', result }),
    ]
    // 工具一成功就出卡片，不用等 answer 或 run/completed。
    expect(files(events)).toEqual([[{ id: resolved, path: resolved, name: '实时 生成结果.md', source: 'tool' }]])
    const final = [...events,
      event(6, 'assistant/text.delta', { text: `已生成本地报告 \`${resolved}\`，输入 /tmp/input.pdf 未修改。` }),
      event(7, 'run/completed', {}),
    ]
    const generated = files(final)
    expect(generated.map(rows => rows.map(file => [file.path, file.source]))).toEqual([[[resolved, 'tool']]])
    // 最终答案重复提到 resolved_path 只做去重，来源仍是 tool，也不会混入用户附件/read 输入。
    expect(generated[0].some(file => file.path === '/tmp/input.pdf' || file.path === '/tmp/请求.md')).toBe(false)
    expect(files([...final].reverse().concat(final))).toEqual(generated)
  })
  it('keeps cards isolated by run and excludes user uploads', () => {
    const events = [
      event(1, 'user/message', { message_id: 'user-one', content: '处理 /tmp/input.pdf', attachments: [{ path: '/tmp/input.pdf' }] }),
      event(2, 'assistant/text.delta', { text: '`/tmp/one.pdf`' }), event(3, 'run/completed', {}),
      event(4, 'user/message', { message_id: 'user-two', content: '再做一个' }, 'run-two'),
      event(5, 'run/event', { kind: 'artifact', payload: { path: '/tmp/two.pdf' } }, 'run-two'), event(6, 'run/completed', {}, 'run-two'),
    ]
    expect(files(events).map(rows => rows.map(file => file.path))).toEqual([['/tmp/one.pdf'], ['/tmp/two.pdf']])
  })
  it('does not show a partial answer path and publishes it when the run completes', () => {
    const events = [event(1, 'assistant/text.delta', { text: '`/tmp/report.pdf`' })]
    expect(files(events)).toEqual([[]])
    expect(files([...events, event(2, 'run/completed', {})])[0][0].path).toBe('/tmp/report.pdf')
  })
  it('keeps same-origin media preview parts and records resource identity separately', () => {
    const state = projectSessionEvents([event(1, 'run/event', { kind: 'artifact', payload: { url: '/api/v1/files/image', name: '图.png', media_type: 'image/png' } })])
    const ui = sessionMessageToUIMessage(state.messages[0], base)
    expect(ui.parts).toContainEqual({ type: 'file', url: 'http://localhost:9899/api/v1/files/image', filename: '图.png', mediaType: 'image/png' })
    expect(ui.metadata).toMatchObject({ resourceBaseUrl: base, generatedFiles: [{ name: '图.png', url: 'http://localhost:9899/api/v1/files/image' }] })
  })
})
