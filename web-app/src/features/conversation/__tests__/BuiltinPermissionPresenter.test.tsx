import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PermissionRequestV1 } from '@bibit/feature-contracts'
import { BuiltinPermissionPresenter } from '../BuiltinPermissionPresenter'

const request: PermissionRequestV1 = {
  version: 1,
  runtimeInstanceId: 'instance-1',
  requestId: 'tc-1',
  runtimeId: 'current-tool-approval',
  runtimeEpoch: 'epoch-1',
  sessionId: 'thread-1',
  threadId: 'thread-1',
  runId: 'run-1',
  toolCallId: 'tc-1',
  action: { kind: 'tool', name: 'shell', summary: 'Run shell' },
  supportedDecisions: ['allow_once', 'deny'],
  createdAt: new Date(0).toISOString(),
  expiresAt: new Date(60_000).toISOString(),
}

describe('BuiltinPermissionPresenter', () => {
  it('授权前明确告知当前不具备快照与回滚', () => {
    render(
      <BuiltinPermissionPresenter
        request={request}
        surface="main"
        decide={vi.fn()}
        viewState={{ status: 'pending' }}
      />
    )
    expect(
      screen.getByText(/不提供快照与自动回滚|No snapshot or automatic rollback/)
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /允许一次|Allow once/i })).toBeVisible()
  })
})
