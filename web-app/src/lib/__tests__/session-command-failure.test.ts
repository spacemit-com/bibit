import { describe, expect, it } from 'vitest'
import i18n from '@/i18n/setup'
import en from '@/locales/en/chat.json'
import zh from '@/locales/zh-CN/chat.json'
import { failureSummary } from '../operation-failure'
import { isSessionSubmitNotFound, sessionCommandFailure } from '../session-command-failure'

const conflict = (backendCode: string, httpStatus = 409) => ({
  code: 'session_conflict',
  message: 'Raw Runtime diagnostics',
  details: { httpStatus, backendCode, backendDetails: { agent_id: 'expert' } },
})

describe('session command error guidance', () => {
  it('uses the installed Runtime prompt contract to direct the user to Models', () => {
    const failure = sessionCommandFailure('send', conflict('global_model_required'))
    expect(failureSummary(failure)).toBe(i18n.t('chat:sessionGlobalModelRequired'))
    expect(zh.sessionGlobalModelRequired).toContain('「模型列表」')
    expect(en.sessionGlobalModelRequired).toContain('In Models')
  })

  it.each([
    conflict('session_input_conflict'),
    conflict('unknown_conflict'),
    conflict('global_model_required', 500),
    { code: 'session_conflict', message: 'global_model_required' },
  ])('does not guess the cause of an ambiguous send rejection (%j)', (error) => {
    expect(failureSummary(sessionCommandFailure('send', error))).toBe(i18n.t('chat:sessionSendFailed'))
  })

  it('does not reuse send-specific guidance for a history action', () => {
    expect(failureSummary(sessionCommandFailure('history', conflict('global_model_required'))))
      .toBe(i18n.t('chat:sessionHistoryActionFailed'))
  })

  it.each(['not_found', 'session_not_found'])('localizes a %s from the prompt endpoint only', backendCode => {
    const error = { code: 'run_failed', message: 'opaque-session-id', details: { httpStatus: 404, backendCode } }
    expect(isSessionSubmitNotFound(error)).toBe(true)
    expect(failureSummary(sessionCommandFailure('send', error))).toBe(i18n.t('chat:sessionSendNotFound'))
    expect(failureSummary(sessionCommandFailure('history', error))).toBe(i18n.t('trace:diagnostic.run_failed'))
    expect(zh.sessionSendNotFound).toBe('会话不存在，消息未发送。')
    expect(en.sessionSendNotFound).toBe('Message not sent because this conversation no longer exists.')
  })

  it.each([
    { code: 'run_failed', details: { httpStatus: 404 } },
    { code: 'run_failed', details: { httpStatus: 404, backendCode: 'skill_unavailable' } },
    { code: 'run_failed', details: { httpStatus: 500, backendCode: 'not_found' } },
    { code: 'run_failed', message: 'not_found' },
  ])('does not infer that a session is gone from an ambiguous error (%j)', error => {
    expect(isSessionSubmitNotFound(error)).toBe(false)
  })

  it('preserves unrelated structured error summaries', () => {
    expect(failureSummary(sessionCommandFailure('send', { code: 'run_conflict' })))
      .toBe(i18n.t('trace:diagnostic.run_conflict'))
  })
})
