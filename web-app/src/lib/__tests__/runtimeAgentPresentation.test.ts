import { describe, expect, it } from 'vitest'
import type { RuntimeAgent } from '../runtime-contract'
import { runtimeAgentDisplayName } from '../runtimeAgentPresentation'

const agent: RuntimeAgent = {
  id: 'opaque-agent-id',
  name: 'InternalExpertCode',
  zhName: '代码审查助手',
  enName: 'Code Review Assistant',
  available: true,
  unavailableReason: '',
}

describe('runtimeAgentDisplayName', () => {
  it('使用界面语言对应的 Runtime 显示名', () => {
    expect(runtimeAgentDisplayName(agent, 'zh-CN', '助手')).toBe('代码审查助手')
    expect(runtimeAgentDisplayName(agent, 'en', 'Assistant')).toBe('Code Review Assistant')
  })

  it('当前语言名称空白时使用另一显示名，兼容旧 Runtime', () => {
    expect(runtimeAgentDisplayName({ ...agent, enName: '  ' }, 'en', 'Assistant')).toBe('代码审查助手')
    expect(runtimeAgentDisplayName({ ...agent, zhName: '', enName: undefined }, 'zh-CN', '助手')).toBe('InternalExpertCode')
  })

  it('空目录或空名称使用可见提示，不把协议 id 当名称', () => {
    expect(runtimeAgentDisplayName(undefined, 'zh-CN', '助手')).toBe('助手')
    expect(runtimeAgentDisplayName({ ...agent, name: ' ', zhName: '', enName: '' }, 'en', 'Assistant')).toBe('Assistant')
  })
})
