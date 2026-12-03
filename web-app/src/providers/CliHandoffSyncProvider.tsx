import { listen } from '@tauri-apps/api/event'
import { useEffect } from 'react'

import {
  CLI_HANDOFF_CHANGED_EVENT,
  CLI_HANDOFF_FINISHED_EVENT,
  useCliHandoffStore,
} from '@/stores/cli-handoff-store'

type ChangedPayload = { sessionId: string; state: 'active'; pid: number }
type FinishedPayload = { sessionId: string; pid: number; exitCode: number | null }

/**
 * 让"会话在终端里运行"这件事在多个窗口之间保持一致。
 *
 * 主窗口与状态弹窗是两个 webview，各自持有独立的 zustand store：
 * - 交接成功由发起窗口广播 `cli-handoff-changed`；
 * - CLI 退出由后端广播 `cli-handoff-finished`，这里顺带复位本地状态。
 */
export function CliHandoffSyncProvider() {
  useEffect(() => {
    let disposed = false
    const unlisteners: Array<() => void> = []
    const track = (pending: Promise<() => void>) => {
      void pending
        .then((unlisten) => {
          if (disposed) unlisten()
          else unlisteners.push(unlisten)
        })
        .catch(() => undefined)
    }

    track(
      listen<ChangedPayload>(CLI_HANDOFF_CHANGED_EVENT, ({ payload }) => {
        if (!payload?.sessionId) return
        useCliHandoffStore.getState().begin(payload.sessionId, payload.pid)
      })
    )
    track(
      listen<FinishedPayload>(CLI_HANDOFF_FINISHED_EVENT, ({ payload }) => {
        if (!payload?.sessionId) return
        useCliHandoffStore.getState().finish(payload.sessionId)
      })
    )

    return () => {
      disposed = true
      unlisteners.splice(0).forEach((unlisten) => unlisten())
    }
  }, [])

  return null
}
