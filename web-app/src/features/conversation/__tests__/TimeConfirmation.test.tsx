import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PermissionRequestV1 } from '@bibit/feature-contracts'
import { BuiltinPermissionPresenter } from '../BuiltinPermissionPresenter'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const request: PermissionRequestV1 = {
  version: 1,
  runtimeInstanceId: 'runtime:epoch', runtimeId: 'runtime', runtimeEpoch: 'epoch',
  sessionId: 'session', threadId: 'session', runId: 'run', requestId: 'approval', toolCallId: 'approval',
  action: { kind: 'tool', name: 'disable_ntp_and_set_time', summary: 'Set 14:30, preserving the date at execution' },
  actions: [{ kind: 'system', name: 'disable_ntp_and_set_time', summary: '14:30' }],
  supportedDecisions: ['allow_once', 'deny'], createdAt: '2026-10-22T00:00:00Z', expiresAt: '',
}

describe('NTP time confirmation', () => {
  it('shows two specific buttons and sends the existing identity-bound decisions', () => {
    const decide = vi.fn()
    render(<BuiltinPermissionPresenter request={request} decide={decide} viewState={{ status: 'pending' }} />)
    expect(screen.getAllByRole('button')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'tools:timeConfirmation.confirm' }))
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'allow_once', runId: 'run', requestId: 'approval' }))
    fireEvent.click(screen.getByRole('button', { name: 'tools:timeConfirmation.cancel' }))
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'deny', reason: 'user-denied' }))
  })

  it('disables both buttons while submitting', () => {
    render(<BuiltinPermissionPresenter request={request} decide={vi.fn()} viewState={{ status: 'submitting' }} />)
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
  })

  it('does not change generic approvals or mixed-action batches', () => {
    render(<BuiltinPermissionPresenter request={{ ...request, actions: [...request.actions!, { kind: 'tool', name: 'other', summary: '' }] }} decide={vi.fn()} viewState={{ status: 'pending' }} />)
    expect(screen.getByRole('button', { name: 'tools:toolApproval.allowOnce' })).toBeVisible()
    expect(screen.queryByText('tools:timeConfirmation.confirm')).toBeNull()
  })
})
