import { h } from './conversation-sync-harness'
import React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { ConversationSyncProvider } from '@/providers/ConversationSyncProvider'

describe('ConversationSyncProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.reset()
    useConversationSyncStore.getState().reset()
  })

  it('subscribes before snapshot and replays only the newer buffered event', async () => {
    render(
      <ConversationSyncProvider enabled>
        <div>child</div>
      </ConversationSyncProvider>
    )

    await waitFor(() => {
      expect(useConversationSyncStore.getState().cursor).toBe(2)
    })
    expect(h.order.filter(command => ['listen:conversation-event', 'conversation_snapshot'].includes(command)).slice(0, 2)).toEqual([
      'listen:conversation-event',
      'conversation_snapshot',
    ])
    expect(h.threads.getState().currentThreadId).toBe('thread-1')
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-1' },
      replace: true,
    })
    expect(h.syncMirroredRuntimeProjection).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-1', content: '你' })
    )
  })

  it('projects remote messages and runtime events, then cleans up', async () => {
    const view = render(
      <ConversationSyncProvider enabled>
        <div>child</div>
      </ConversationSyncProvider>
    )
    await waitFor(() => expect(h.listener).toBeTypeOf('function'))
    await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBe(2))

    act(() => {
      h.listener?.({
        payload: {
          type: 'conversation.message_created',
          cursor: 3,
          originWindow: 'status-popup',
          message: {
            id: 'm1',
            thread_id: 'thread-1',
            role: 'assistant',
          },
        },
      })
      h.listener?.({
        payload: {
          type: 'runtime.event',
          cursor: 4,
          originWindow: 'status-popup',
          event: {
            schemaVersion: '1.0',
            eventId: 'event-2',
            runtimeId: 'hermes',
            runtimeEpoch: 'epoch-1',
            sessionId: 'thread-1',
            runId: 'run-1',
            sequence: 2,
            timestamp: '2026-08-06T00:00:00.000Z',
            event: {
              type: 'text_delta',
              messageId: 'assistant-1',
              delta: '好',
            },
          },
        },
      })
    })

    expect(h.upsertLocalMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'm1' })
    )
    expect(h.syncPersistentMessage).toHaveBeenCalledWith(
      'thread-1',
      expect.objectContaining({ id: 'm1' })
    )
    expect(h.applyMirroredRuntimeEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'thread-1',
        event: expect.objectContaining({ type: 'text_delta', delta: '好' }),
      })
    )

    view.unmount()
    expect(h.unlisten).toHaveBeenCalledOnce()
  })

  it('refreshes an authoritative snapshot when the status popup is shown', async () => {
    h.windowLabel = 'status-popup'
    h.threads.setState({ currentThreadId: 'stale-thread' })

    const view = render(
      <ConversationSyncProvider enabled>
        <div>child</div>
      </ConversationSyncProvider>
    )

    await waitFor(() =>
      expect(
        h.invocations.filter(
          ({ command }) => command === 'conversation_snapshot'
        )
      ).toHaveLength(1)
    )
    expect(h.invocations[0]).toEqual({
      command: 'conversation_snapshot',
      args: { sessionId: undefined, originWindow: 'status-popup' },
    })
    expect(h.order).toContain('listen:popup_visibility_changed')

    h.snapshotActiveRun = null
    act(() => {
      h.popupVisibilityListener?.({ payload: true })
    })

    await waitFor(() =>
      expect(
        h.invocations.filter(
          ({ command }) => command === 'conversation_snapshot'
        )
      ).toHaveLength(2)
    )
    expect(h.clearMirroredRuntimeProjection).toHaveBeenCalledWith('thread-1')

    view.unmount()
    expect(h.unlistenPopupVisibility).toHaveBeenCalledOnce()
  })

  it('navigates the status popup without fetching threads during extension startup', async () => {
    h.windowLabel = 'status-popup'
    h.threads.setState({ currentThreadId: undefined, threads: {} })
    h.fetchThreads.mockRejectedValue(
      new Error('Conversational extension not available yet')
    )

    render(
      <ConversationSyncProvider enabled>
        <div>child</div>
      </ConversationSyncProvider>
    )

    await waitFor(() => {
      expect(useConversationSyncStore.getState().cursor).toBe(2)
    })
    expect(h.fetchThreads).not.toHaveBeenCalled()
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-1' },
      replace: true,
    })
  })

  it('captures the session and text together when debouncing draft updates', async () => {
    render(
      <ConversationSyncProvider enabled>
        <div>child</div>
      </ConversationSyncProvider>
    )

    await waitFor(() => expect(useConversationSyncStore.getState().cursor).toBe(2))

    act(() => {
      h.prompt.setState({ prompt: '草稿 A' })
      h.threads.setState({ currentThreadId: 'thread-2' })
    })

    await waitFor(() =>
      expect(h.invocations).toContainEqual({
        command: 'conversation_update_draft',
        args: {
          originWindow: 'main',
          sessionId: 'thread-1',
          draft: '草稿 A',
        },
      })
    )
  })
})
