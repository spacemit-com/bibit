import { useEffect } from 'react'
import { listen } from '@tauri-apps/api/event'
import { useNavigate } from '@tanstack/react-router'
import { useVoiceInputStore } from '@/stores/voice-input-store'
import { clearOverlayConversation, overlayHasUnfinishedWork } from '@/stores/overlay-conversation-store'

/**
 * 快捷对话浮窗（窗口标签仍是 voice-overlay）的会话生命周期。
 *
 * 语音唤醒/转写/录音入口已下线，这里不再处理任何语音事件或输入方式偏好：
 * - 收起时没有未完成工作就清场并回空态，保留键盘草稿/附件/排队/执行中；
 * - 打开时强制键盘/空闲，迟到的唤醒或旧持久化语音态不能把窗口切回语音。
 *
 * 窗口本身仍由原生宿主按 voice-overlay 管理，输入区是普通 ChatInput。
 */
export function OverlayConversationLifecycle() {
  const navigate = useNavigate()
  useEffect(() => {
    let disposed = false
    const cleanups: Array<() => void> = []
    const register = async () => {
      for (const [name, callback] of [
        ['voice-overlay-dismissed', () => {
          if (overlayHasUnfinishedWork()) return
          clearOverlayConversation()
          // 一次会话收干净就回到空态；保留现场时上面的 early return 不动。
          void navigate({ to: '/status-popup', replace: true })
        }],
        ['voice-overlay-opened', () => {
          // 产品只剩键盘输入：任何打开来源（托盘、快捷键、截图）都落到键盘空闲态，
          // 并清掉可能残留的转写/失败态，避免旧结果参与未完成工作判断或被误消费。
          // 空 pending 必须保留原引用：ConversationSyncProvider 用引用比较维护
          // voiceInputVersion，截图导入期间换新数组会误判成“新输入”并跳过选会话。
          useVoiceInputStore.setState((state) => ({
            mode: 'keyboard',
            preferredMode: 'keyboard',
            phase: 'idle',
            error: '',
            failure: null,
            pending: state.pending.length === 0 ? state.pending : [],
            readyId: undefined,
            recordingSessionId: undefined,
            nativeVoiceRevision: undefined,
          }))
        }],
      ] as const) {
        const cleanup = await listen(name, callback)
        if (disposed) cleanup()
        else cleanups.push(cleanup)
      }
    }
    void register().catch(console.error)
    return () => { disposed = true; cleanups.forEach(cleanup => cleanup()) }
  }, [navigate])
  return null
}
