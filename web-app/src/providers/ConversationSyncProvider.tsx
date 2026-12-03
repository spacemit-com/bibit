import type { OverlayHandoff } from '@/lib/overlay-handoff'
import { NEW_THREAD_ATTACHMENT_KEY, useChatAttachments } from '@/hooks/useChatAttachments'
import { useEffect, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { emitTo, listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { useNavigate } from '@tanstack/react-router'
import {
  isConversationEvent,
  reconcileSnapshot,
  type ConversationEvent,
  type ConversationProjection,
  type ConversationSnapshot,
} from '@/lib/conversation-sync'
import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useThreads } from '@/hooks/useThreads'
import { usePrompt } from '@/hooks/usePrompt'
import { useMessages } from '@/hooks/useMessages'
import { useChatSessions } from '@/stores/chat-session-store'
import { getServiceHub } from '@/hooks/useServiceHub'
import { resolveWindowSurface } from '@/lib/window-surface'
import i18n from '@/i18n'
import { failureSummary, LocalizedOperationError, operationFailure } from '@/lib/operation-failure'
import { createScreenshotAttachment, MAX_SCREENSHOT_DRAFTS, type ScreenshotCapture } from '@/types/attachment'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { toast } from 'sonner'
import { discardScreenshotDraft } from '@/lib/screenshot-drafts'

type ConversationSyncProviderProps = {
  children: ReactNode
  enabled?: boolean
}

const DRAFT_DEBOUNCE_MS = 120
const OVERLAY_WINDOW = 'voice-overlay'

export function ConversationSyncProvider({
  children,
  enabled = IS_TAURI,
}: ConversationSyncProviderProps) {
  const navigate = useNavigate()
  const sessionEvents = useRuntimeStore(state => state.capabilities.sessionEvents)
  const runtimeEpoch = useRuntimeStore(state => state.runtimeEpoch)

  useEffect(() => {
    if (!enabled) return

    const windowSurface = resolveWindowSurface(getCurrentWebviewWindow().label)
    const windowLabel = windowSurface
    const ownsSelection = windowSurface === OVERLAY_WINDOW
    let targetId: string | undefined
    let disposed = false
    const notifyFailure = (key: string, cause: unknown) => {
      if (!disposed) toast.error(failureSummary(operationFailure(key, cause)))
    }
    const notifyScreenshotFailure = (cause: { kind?: string }) => {
      const key = cause.kind === 'cleanup_failed' ? 'chat:screenshotCleanupFailed'
        : cause.kind === 'unsupported' ? 'chat:screenshotSendUnsupported'
          : cause.kind === 'target_changed' ? 'chat:agentTargetSwitched' : 'chat:screenshotCaptureFailed'
      notifyFailure(key, cause)
    }
    let initialized = false
    let snapshotInFlight = false
    let refreshRequested = false
    let applyingRemote = false
    let navigationVersion = 0
    let localSelectionVersion = 0
    let unlistenConversation: UnlistenFn | undefined
    let unlistenVisibility: UnlistenFn | undefined
    let unlistenHandoff: UnlistenFn | undefined
    let unlistenThreadCreated: UnlistenFn | undefined
    let unlistenThreadDeleted: UnlistenFn | undefined
    let unlistenScreenshot: UnlistenFn | undefined
    let unlistenScreenshotSettings: UnlistenFn | undefined
    let unlistenScreenshotFailure: UnlistenFn | undefined
    let screenshotsEnabled: boolean | undefined
    let screenshotSettingsVersion = 0
    let unsubscribeThreads: (() => void) | undefined
    let unsubscribePrompt: (() => void) | undefined
    let unsubscribeVoiceInput: (() => void) | undefined
    let voiceInputVersion = 0
    let screenshotSelecting = false
    let draftTimer: ReturnType<typeof setTimeout> | undefined
    const deletedSessions = new Set<string>()
    const deletionChecks = new Map<string, Promise<void>>()
    const unverifiedDeletions = new Map<string, string>()
    const bufferedEvents: ConversationEvent[] = []

    const withRemoteUpdate = (update: () => void) => {
      applyingRemote = true
      try {
        update()
      } finally {
        applyingRemote = false
      }
    }

    const navigateToSession = async (sessionId?: string) => {
      const version = ++navigationVersion
      if (!sessionId) {
        if (disposed || version !== navigationVersion || useThreads.getState().currentThreadId) return false
        await navigate({
          to: windowSurface === 'status-popup' || windowSurface === 'voice-overlay' ? '/status-popup' : '/',
          replace: true,
        })
        return !disposed && version === navigationVersion && !useThreads.getState().currentThreadId
      }

      if (
        windowSurface !== 'status-popup' &&
        !useThreads.getState().threads[sessionId]
      ) {
        try {
          const threads = await getServiceHub().threads().fetchThreads()
          if (disposed || version !== navigationVersion || useThreads.getState().currentThreadId !== sessionId) return false
          useThreads.getState().setThreads(threads)
        } catch (error) {
          console.error('Failed to refresh conversations for window sync:', error)
          return false
        }
      }
      if (
        disposed ||
        version !== navigationVersion ||
        useThreads.getState().currentThreadId !== sessionId ||
        windowSurface !== 'status-popup' &&
        !useThreads.getState().threads[sessionId]
      ) {
        return false
      }
      await navigate({
        to: '/threads/$threadId',
        params: { threadId: sessionId },
        replace: true,
      })
      return !disposed && version === navigationVersion && useThreads.getState().currentThreadId === sessionId
    }

    const applyDraft = (prompt: string, sessionId?: string) => {
      let draftToken: string = crypto.randomUUID()
      if (sessionEvents && targetId && sessionId) {
        try {
          const saved = JSON.parse(localStorage.getItem(`bibit:session-draft:${JSON.stringify([targetId, sessionId])}`) ?? '{}')
          if (saved.content === prompt) {
            if (typeof saved.draftToken === 'string') draftToken = saved.draftToken
          }
        } catch { /* 损坏的附件状态不能阻止正文同步。 */ }
      }
      usePrompt.setState({ prompt, draftToken })
    }

    const applyRemoteSelection = (sessionId?: string) => {
      const draft = sessionId
        ? useConversationSyncStore.getState().drafts[sessionId] ?? ''
        : ''
      withRemoteUpdate(() => {
        useThreads.setState({ currentThreadId: sessionId, ...(sessionEvents ? { currentThreadTargetId: targetId } : {}) })
        applyDraft(draft, sessionId)
      })
      void navigateToSession(sessionId)
    }

    const applyProjection = (
      projection: ConversationProjection,
      requestedSessionId?: string
    ) => {
      if (sessionEvents) {
        if (projection.targetId !== targetId) return
        if (ownsSelection) withRemoteUpdate(() => useThreads.setState({ currentThreadTargetId: targetId }))
        useConversationSyncStore.getState().applySnapshot(projection)
        const selectedSessionId = ownsSelection ? useThreads.getState().currentThreadId : projection.selectedSessionId
        if (selectedSessionId !== useThreads.getState().currentThreadId) {
          applyRemoteSelection(selectedSessionId)
        } else if (selectedSessionId) {
          withRemoteUpdate(() => applyDraft(projection.drafts[selectedSessionId] ?? '', selectedSessionId))
        }
        return
      }
      useConversationSyncStore.getState().applySnapshot(projection)
      const selectedSessionId = ownsSelection ? useThreads.getState().currentThreadId : projection.selectedSessionId
      const previousSelectedSessionId =
        useThreads.getState().currentThreadId
      const messageSessionId =
        projection.messages[0]?.thread_id ??
        requestedSessionId ??
        selectedSessionId

      withRemoteUpdate(() => {
        useThreads.setState({ currentThreadId: selectedSessionId })
        if (!ownsSelection || selectedSessionId) {
          applyDraft(selectedSessionId ? projection.drafts[selectedSessionId] ?? '' : '', selectedSessionId)
        }
      })

      if (messageSessionId) {
        const messages = useMessages.getState()
        messages.setMessages(messageSessionId, projection.messages)
        for (const message of projection.messages) {
          useChatSessions
            .getState()
            .syncPersistentMessage(messageSessionId, message)
        }
      }
      if (projection.activeRun) {
        useChatSessions
          .getState()
          .syncMirroredRuntimeProjection(projection.activeRun)
      } else {
        const authoritativeSessionId = requestedSessionId ?? selectedSessionId
        if (authoritativeSessionId) {
          useChatSessions
            .getState()
            .clearMirroredRuntimeProjection(authoritativeSessionId)
        }
      }
      if (selectedSessionId !== previousSelectedSessionId) {
        void navigateToSession(selectedSessionId)
      }
    }

    const applyEvent = (event: ConversationEvent) => {
      if (sessionEvents) {
        if (event.targetId !== targetId) return
        if (!useConversationSyncStore.getState().applyEvent(event)) return
        const remote = event.originWindow !== windowLabel
        if (
          event.type === 'conversation.selected' &&
          !ownsSelection && remote && event.originWindow !== OVERLAY_WINDOW &&
          event.sessionId !== useThreads.getState().currentThreadId
        ) {
          applyRemoteSelection(event.sessionId ?? undefined)
        } else if (
          event.type === 'conversation.draft_changed' &&
          remote &&
          event.sessionId === useThreads.getState().currentThreadId
        ) {
          withRemoteUpdate(() => applyDraft(event.draft, event.sessionId))
        }
        return
      }
      if (!useConversationSyncStore.getState().applyEvent(event)) return
      const remote = event.originWindow !== windowLabel

      switch (event.type) {
        case 'conversation.selected':
          // 浮窗那一份选中是它自己的，换会话不该把主窗口拽过去。
          if (remote && !ownsSelection && event.originWindow !== OVERLAY_WINDOW) {
            applyRemoteSelection(event.sessionId ?? undefined)
          }
          break
        case 'conversation.draft_changed':
          if (
            remote &&
            event.sessionId === useThreads.getState().currentThreadId
          ) {
            withRemoteUpdate(() => applyDraft(event.draft, event.sessionId))
          }
          break
        case 'conversation.message_created':
        case 'conversation.message_updated':
          useMessages.getState().upsertLocalMessage(event.message)
          useChatSessions
            .getState()
            .syncPersistentMessage(event.message.thread_id, event.message)
          break
        case 'conversation.message_deleted':
          useMessages
            .getState()
            .removeLocalMessage(event.sessionId, event.messageId)
          break
        case 'runtime.event':
          if (remote) {
            useChatSessions
              .getState()
              .applyMirroredRuntimeEnvelope(event.event)
          }
          break
      }
    }

    const requestedSessionIdForSnapshot = () =>
      windowSurface === 'status-popup'
        ? undefined
        : useThreads.getState().currentThreadId

    const synchronizeSnapshot = async () => {
      if (snapshotInFlight) {
        refreshRequested = true
        return
      }

      snapshotInFlight = true
      try {
        do {
          refreshRequested = false
          const requestedSessionId = requestedSessionIdForSnapshot()
          const snapshot = await invoke<ConversationSnapshot>(
            'conversation_snapshot',
            {
              sessionId: requestedSessionId,
              originWindow: windowLabel,
              ...(sessionEvents ? { expectedTargetId: targetId } : {}),
            }
          )
          if (disposed) return

          const pendingEvents = bufferedEvents
            .splice(0)
            .filter((event) => event.cursor > snapshot.cursor)
          const projection = reconcileSnapshot(snapshot, pendingEvents)
          applyProjection(projection, requestedSessionId)
          initialized = true

          // Events emitted after the snapshot response but before the next
          // refresh iteration must still be applied in cursor order.
          for (const event of bufferedEvents
            .splice(0)
            .sort((left, right) => left.cursor - right.cursor)) {
            applyEvent(event)
          }
        } while (refreshRequested && !disposed)
      } finally {
        snapshotInFlight = false
      }
    }

    const discardScreenshotDrafts = (key: string, sessionId?: string) => {
      for (const draft of useChatAttachments.getState().getAttachments(key).filter(item =>
        item.screenshot && (!sessionId || item.screenshotSessionId === sessionId))) {
        void discardScreenshotDraft(draft).then(() => {
          useChatAttachments.getState().setAttachments(key, current => current.filter(item => item.id !== draft.id))
        }).catch(error => notifyFailure('chat:screenshotCleanupFailed', error))
      }
    }

    const startLocalSubscriptions = () => {
      if (ownsSelection) unsubscribeVoiceInput = useVoiceInputStore.subscribe((state, previous) => {
        if (state.mode !== previous.mode || state.phase !== previous.phase ||
          state.pending !== previous.pending || state.readyId !== previous.readyId ||
          state.recordingSessionId !== previous.recordingSessionId || state.nativeVoiceRevision !== previous.nativeVoiceRevision) {
          voiceInputVersion += 1
          if (screenshotSelecting) {
            const selected = useThreads.getState()
            // 新输入先提交可见会话，原生 begin_selection 会作废还在等 Runtime 的截图选择。
            void invoke('conversation_select_session', { originWindow: windowLabel,
              sessionId: selected.currentThreadId,
              ...(sessionEvents ? { expectedTargetId: selected.currentThreadTargetId ?? targetId } : {}),
            }).catch(console.error)
          }
        }
      })
      unsubscribeThreads = useThreads.subscribe((state, previous) => {
        // Runtime target 切换后旧 target 的草稿键不再可达，先清理本地图片再离开。
        if (sessionEvents && previous.currentThreadTargetId &&
          previous.currentThreadTargetId !== state.currentThreadTargetId) {
          const previousTarget = previous.currentThreadTargetId
          let discarded = false
          for (const [key, attachments] of Object.entries(useChatAttachments.getState().attachmentsByThread)) {
            let owner: unknown
            try { [owner] = JSON.parse(key) } catch { continue }
            if (owner !== previousTarget) continue
            for (const draft of attachments.filter(item => item.screenshot)) {
              discarded = true
              void discardScreenshotDraft(draft).then(() => {
                useChatAttachments.getState().setAttachments(key, current => current.filter(item => item.id !== draft.id))
              }).catch(error => notifyFailure('chat:screenshotCleanupFailed', error))
            }
          }
          if (discarded) toast.info(i18n.t('chat:agentTargetSwitched'))
        }
        if (
          applyingRemote ||
          (state.currentThreadId === previous.currentThreadId && (!sessionEvents || state.currentThreadTargetId === previous.currentThreadTargetId))
        ) {
          return
        }
        navigationVersion += 1
        localSelectionVersion += 1
        if (sessionEvents && state.currentThreadTargetId !== targetId) return
        const sessionId = state.currentThreadId
        if (!sessionId) {
          withRemoteUpdate(() => {
            applyDraft('')
          })
        } else {
          withRemoteUpdate(() => applyDraft(useConversationSyncStore.getState().drafts[sessionId] ?? '', sessionId))
        }
        if (windowSurface === 'status-popup') void navigateToSession(sessionId)
        // 记录浮窗的原生选择；主窗口过滤浮窗事件，只在 handoff 时跟随。
        void invoke('conversation_select_session', {
          originWindow: windowLabel,
          sessionId,
          ...(sessionEvents ? { expectedTargetId: targetId } : {}),
        }).catch((error) =>
          console.error('Failed to synchronize selected conversation:', error)
        )
      })

      unsubscribePrompt = usePrompt.subscribe((state, previous) => {
        if (applyingRemote || state.prompt === previous.prompt) return
        const threads = useThreads.getState()
        const sessionId = threads.currentThreadId
        if (!sessionId) return
        if (sessionEvents && threads.currentThreadTargetId !== targetId) return
        const draft = state.prompt
        if (draftTimer) clearTimeout(draftTimer)
        draftTimer = setTimeout(() => {
          if (deletedSessions.has(sessionId)) return
          void invoke('conversation_update_draft', {
            originWindow: windowLabel,
            sessionId,
            draft,
            ...(sessionEvents ? { expectedTargetId: targetId } : {}),
          }).catch((error) =>
            console.error('Failed to synchronize conversation draft:', error)
          )
        }, DRAFT_DEBOUNCE_MS)
      })
    }

    const checkSessionDeleted = (sessionId: string, deletedTargetId: string) => {
      const pending = deletionChecks.get(sessionId)
      if (pending) return pending
      unverifiedDeletions.set(sessionId, deletedTargetId)
      const check = (async () => {
        const deleted = await invoke<boolean>('screenshot_session_deleted', {
          sessionId, targetId: deletedTargetId,
        })
        if (disposed || targetId && deletedTargetId !== targetId) return
        unverifiedDeletions.delete(sessionId)
        if (!deleted) return
        deletedSessions.add(sessionId)
        discardScreenshotDrafts(JSON.stringify([deletedTargetId, sessionId]))
        discardScreenshotDrafts(JSON.stringify([deletedTargetId, NEW_THREAD_ATTACHMENT_KEY]), sessionId)
        if (useThreads.getState().currentThreadId !== sessionId) return
        withRemoteUpdate(() => {
          useThreads.setState({ currentThreadId: undefined, currentThreadTargetId: targetId })
          applyDraft('')
        })
        void navigateToSession(undefined)
      })().catch(error => notifyFailure('chat:sessionDeletionCheckFailed', error))
      deletionChecks.set(sessionId, check)
      void check.finally(() => { if (deletionChecks.get(sessionId) === check) deletionChecks.delete(sessionId) })
      return check
    }

    const initialize = async () => {
      if (ownsSelection) {
        const showScreenshotFailure = async () => {
          if (disposed) return
          const error = await invoke<{ kind?: string } | null>('screenshot_failure')
          if (error) notifyScreenshotFailure(error)
        }
        unlistenScreenshotFailure = await listen('screenshot-pending', () => { void showScreenshotFailure().catch(console.error) })
        if (disposed) { unlistenScreenshotFailure(); return }
        await showScreenshotFailure()
      }
      if (sessionEvents) {
        const identity = await invoke<{ targetId: string }>('runtime_target_identity')
        if (disposed) return
        targetId = identity.targetId
        for (const key of Object.keys(useChatAttachments.getState().attachmentsByThread)) {
          let owner: unknown
          try { [owner] = JSON.parse(key) } catch { continue }
          if (owner !== targetId) discardScreenshotDrafts(key)
        }
      }
      unlistenConversation = await listen<ConversationEvent>(
        'conversation-event',
        ({ payload }) => {
          if (!isConversationEvent(payload)) return
          if (!initialized || snapshotInFlight) bufferedEvents.push(payload)
          else applyEvent(payload)
        }
      )
      if (disposed) {
        unlistenConversation()
        unlistenConversation = undefined
        return
      }

      if (windowSurface === 'main' || ownsSelection) {
        unlistenThreadDeleted = await listen<{ sessionId?: string; targetId?: string }>(
          'conversation-thread-deleted',
          ({ payload }) => {
            if (disposed || typeof payload?.sessionId !== 'string' || typeof payload.targetId !== 'string') return
            const { sessionId, targetId: deletedTargetId } = payload
            if (targetId && deletedTargetId !== targetId) return
            void checkSessionDeleted(sessionId, deletedTargetId)
          }
        )
        if (disposed) { unlistenThreadDeleted(); return }
      }

      if (windowSurface === 'status-popup') {
        const visibilityUnlisten = await listen<boolean>(
          'popup_visibility_changed',
          ({ payload }) => {
            if (!payload) return
            void synchronizeSnapshot().catch((error) =>
              console.error(
                'Failed to refresh status popup conversation snapshot:',
                error
              )
            )
          }
        )
        if (disposed) {
          visibilityUnlisten()
          return
        }
        unlistenVisibility = visibilityUnlisten
      }

      await synchronizeSnapshot()
      if (disposed) return
      startLocalSubscriptions()
      let wakeScreenshots: (() => void) | undefined
      const applyScreenshotSettings = (enabled: boolean) => {
        screenshotsEnabled = enabled
        if (enabled) { wakeScreenshots?.(); return }
        void (async () => {
          const entries = Object.entries(useChatAttachments.getState().attachmentsByThread)
          for (const [key, attachments] of entries) {
            const drafts = attachments.filter(item => item.screenshot)
            if (!drafts.length) continue
            for (const draft of drafts) {
              try {
                await discardScreenshotDraft(draft)
                useChatAttachments.getState().setAttachments(key, current => current.filter(item => item.id !== draft.id))
              } catch (error) { notifyFailure('chat:screenshotCleanupFailed', error) }
            }
          }
        })().catch(console.error)
      }
      async function readScreenshotSettings() {
        const settingsVersion = screenshotSettingsVersion
        try {
          const status = await invoke<{ screenshot: { enabled: boolean } }>('desktop_integration_status')
          if (disposed) return
          if (settingsVersion === screenshotSettingsVersion) applyScreenshotSettings(status.screenshot.enabled)
        } catch (error) {
          notifyFailure('chat:screenshotSettingsReadFailed', error)
        }
      }
      unlistenScreenshotSettings = await listen('screenshot-settings-changed', () => {
        if (disposed) return
        screenshotSettingsVersion += 1
        // 不信任事件携带的开关值；核实期间停止导入，保留草稿。
        screenshotsEnabled = undefined
        void readScreenshotSettings()
      })
      if (disposed) { unlistenScreenshotSettings(); return }
      await readScreenshotSettings()
      if (disposed) return
      if (ownsSelection) {
        let receiving = false
        let requested = false
        const receiveScreenshots = async () => {
          if (disposed) return
          if (receiving) { requested = true; return }
          receiving = true
          try {
            do {
            requested = false
            if (screenshotsEnabled === undefined) await readScreenshotSettings()
            // 设置不可读不等于用户关闭功能；保留收件箱，下一次唤醒重试。
            if (disposed || screenshotsEnabled === undefined) return
            for (const [sessionId, deletedTargetId] of unverifiedDeletions) void checkSessionDeleted(sessionId, deletedTargetId)
            const selectionVersion = localSelectionVersion
            const inputVersion = voiceInputVersion
            const captures = await invoke<ScreenshotCapture[]>('screenshot_pending')
            // 旧 effect 的请求可能在 runtimeEpoch 切换后才返回；此时导入/删除/ACK 都会动到新目标的数据。
            if (disposed || screenshotsEnabled === undefined) return
            const failure = await invoke<{ kind?: string } | null>('screenshot_failure')
            if (disposed || screenshotsEnabled === undefined) return
            if (failure) notifyScreenshotFailure(failure)
            // 单张清理失败不阻断整批，但失败项不 ACK，留到下次事件或挂载时重试。
            const discardCapture = async (path: string) => {
              try { await invoke('screenshot_discard', { paths: [path], cleanupOnly: true }); return !disposed }
              catch (error) { notifyFailure('chat:screenshotCleanupFailed', error); return false }
            }
            const acked: string[] = []
            const imported: ScreenshotCapture[] = []
            for (const capture of captures) {
              if (capture.sessionId && unverifiedDeletions.has(capture.sessionId)) await checkSessionDeleted(capture.sessionId, capture.targetId)
              if (disposed || screenshotsEnabled === undefined) return
              if (capture.sessionId && unverifiedDeletions.has(capture.sessionId)) continue
              if (!screenshotsEnabled || sessionEvents && capture.targetId !== targetId || capture.sessionId && deletedSessions.has(capture.sessionId)) {
                if (await discardCapture(capture.path)) acked.push(capture.id)
                continue
              }
              const key = JSON.stringify([capture.targetId, capture.sessionId ?? NEW_THREAD_ATTACHMENT_KEY])
              const current = useChatAttachments.getState().getAttachments(key)
              if (current.some(item => item.id === capture.id)) { acked.push(capture.id); imported.push(capture); continue }
              if (current.filter(item => item.screenshot).length >= MAX_SCREENSHOT_DRAFTS) {
                if (await discardCapture(capture.path)) { acked.push(capture.id); toast.info(i18n.t('chat:screenshotLimit')) }
                continue
              }
              // 草稿先入全局 store，再切路由：ChatInput 卸载不会丢图。
              // shortcut: 与普通附件一样只存在内存，webview 重载会丢草稿；等附件草稿需要跨重载恢复时统一持久化。
              useChatAttachments.getState().setAttachments(key, [...current, createScreenshotAttachment(capture)])
              acked.push(capture.id)
              imported.push(capture)
            }
            if (disposed) return
            if (acked.length) await invoke('screenshot_ack', { ids: acked })
            // DELETE 核实可能晚于截图回包，确认前不能重新选中其会话。
            await Promise.all(imported.flatMap(capture => capture.sessionId && deletionChecks.has(capture.sessionId)
              ? [deletionChecks.get(capture.sessionId)!] : []))
            if (disposed) return
            if (selectionVersion !== localSelectionVersion) continue
            const isCaptureActive = (capture: ScreenshotCapture) => screenshotsEnabled &&
              (!capture.sessionId || !deletedSessions.has(capture.sessionId) && !unverifiedDeletions.has(capture.sessionId)) &&
              useChatAttachments.getState().getAttachments(JSON.stringify([capture.targetId, capture.sessionId ?? NEW_THREAD_ATTACHMENT_KEY]))
                .some(item => item.id === capture.id && item.screenshot)
            const last = imported.reverse().find(isCaptureActive)
            if (!last || inputVersion !== voiceInputVersion ||
              last.voiceInputRevision !== undefined && useVoiceInputStore.getState().nativeVoiceRevision !== undefined &&
              last.voiceInputRevision !== useVoiceInputStore.getState().nativeVoiceRevision) continue
            if (sessionEvents && last.targetId !== targetId) throw new Error(i18n.t('chat:agentTargetSwitched'))
            screenshotSelecting = true
            try {
              await invoke('conversation_select_session', { originWindow: windowLabel, sessionId: last.sessionId, expectedTargetId: last.targetId })
            } finally { screenshotSelecting = false }
            if (last.sessionId && deletionChecks.has(last.sessionId)) await deletionChecks.get(last.sessionId)
            if (disposed || selectionVersion !== localSelectionVersion || inputVersion !== voiceInputVersion || !isCaptureActive(last)) continue
            useVoiceInputStore.setState({ mode: 'keyboard' })
            withRemoteUpdate(() => useThreads.setState({ currentThreadId: last.sessionId ?? undefined, currentThreadTargetId: last.targetId }))
            await navigateToSession(last.sessionId ?? undefined)
            } while (requested && !disposed)
          } finally { receiving = false }
        }
        wakeScreenshots = () => { void receiveScreenshots().catch(console.error) }
        unlistenScreenshot = await listen('screenshot-pending', wakeScreenshots)
        if (disposed) { unlistenScreenshot(); return }
        await receiveScreenshots()
      }
      if (windowSurface === 'main') {
        void listen('conversation-thread-created', async () => {
          try {
            const threads = await getServiceHub().threads().fetchThreads()
            if (disposed) return
            const replaceThreads = useThreads.getState().setThreads
            if (typeof replaceThreads === 'function') replaceThreads(threads)
          } catch (error) {
            console.error('Failed to refresh threads after overlay session creation:', error)
          }
        }).then(unlisten => {
          if (disposed) unlisten()
          else unlistenThreadCreated = unlisten
        })
      }
      if (windowSurface === 'main') {
        unlistenHandoff = await listen<OverlayHandoff>('voice-overlay-handoff', ({ payload }) => {
          void (async () => {
            try {
              if (!payload || typeof payload.id !== 'string' || typeof payload.draft !== 'string' ||
                !Array.isArray(payload.attachments) || typeof payload.runtimeEnabled !== 'boolean' ||
                (payload.sessionId !== undefined && typeof payload.sessionId !== 'string') ||
                (payload.targetId !== undefined && typeof payload.targetId !== 'string')) {
                throw new LocalizedOperationError('common:handoffPayloadInvalid')
              }
              if (payload.runtimeEnabled !== useRuntimeStore.getState().enabled) throw new LocalizedOperationError('common:handoffRuntimeMismatch')
              if (payload.runtimeEnabled) {
                const identity = await invoke<{ targetId: string; runtimeEpoch?: string }>('runtime_target_identity')
                if (identity.targetId !== payload.targetId || identity.runtimeEpoch !== payload.runtimeEpoch) throw new LocalizedOperationError('common:handoffRuntimeSwitched')
              }
              await invoke('conversation_select_session', {
                originWindow: windowLabel, sessionId: payload.sessionId,
                ...(sessionEvents ? { expectedTargetId: payload.targetId } : {}),
              })
              withRemoteUpdate(() => {
                useThreads.setState({ currentThreadId: payload.sessionId, currentThreadTargetId: payload.targetId })
                usePrompt.setState({ prompt: payload.draft })
              })
              const key = payload.runtimeEnabled
                ? JSON.stringify([payload.targetId ?? '', payload.sessionId ?? NEW_THREAD_ATTACHMENT_KEY])
                : payload.sessionId ?? NEW_THREAD_ATTACHMENT_KEY
              useChatAttachments.getState().setAttachments(key, payload.attachments)
              if (!await navigateToSession(payload.sessionId)) throw new LocalizedOperationError('common:handoffTargetSessionFailed')
              await emitTo('voice-overlay', 'voice-overlay-handoff-ack', { id: payload.id })
            } catch (cause) {
              await emitTo('voice-overlay', 'voice-overlay-handoff-ack', { id: payload?.id, error: failureSummary(operationFailure('common:handoffTargetSessionFailed', cause)) })
            }
          })()
        })
        if (disposed) { unlistenHandoff(); return }
      }

      const selected = useThreads.getState()
      if (sessionEvents && selected.currentThreadId && selected.currentThreadTargetId === targetId) {
        await invoke('conversation_select_session', { originWindow: windowLabel, sessionId: selected.currentThreadId, expectedTargetId: targetId })
      }
    }

    void initialize().catch((error) =>
      console.error('Failed to initialize conversation window sync:', error)
    )

    return () => {
      disposed = true
      navigationVersion += 1
      if (draftTimer) clearTimeout(draftTimer)
      unsubscribeThreads?.()
      unsubscribePrompt?.()
      unsubscribeVoiceInput?.()
      unlistenConversation?.()
      unlistenVisibility?.()
      unlistenThreadCreated?.()
      unlistenThreadDeleted?.()
      unlistenHandoff?.()
      unlistenScreenshot?.()
      unlistenScreenshotFailure?.()
      unlistenScreenshotSettings?.()
    }
  }, [enabled, navigate, sessionEvents, runtimeEpoch])

  return <>{children}</>
}
