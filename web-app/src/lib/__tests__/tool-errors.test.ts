import { describe, expect, it } from 'vitest'
import { unsupportedActionDetail } from '../tool-errors'

describe('工具错误可读化', () => {
  it('识别不支持的动作并保留原因', () => {
    expect(
      unsupportedActionDetail(
        JSON.stringify({ success: false, code: 'unsupported_action', error: 'Unsupported process action: restart' })
      )
    ).toBe('Unsupported process action: restart')
  })

  it('只处理该 code，其余输出原样返回', () => {
    expect(unsupportedActionDetail(JSON.stringify({ code: 'invalid_args', error: 'x' }))).toBeUndefined()
    expect(unsupportedActionDetail('plain text')).toBeUndefined()
    expect(unsupportedActionDetail('{"broken"')).toBeUndefined()
    expect(unsupportedActionDetail({ code: 'unsupported_action' })).toBeUndefined()
    expect(unsupportedActionDetail(undefined)).toBeUndefined()
  })

  it('缺少 error 时退回 code 本身', () => {
    expect(unsupportedActionDetail(JSON.stringify({ code: 'unsupported_action' }))).toBe('unsupported_action')
  })
})
