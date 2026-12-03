import { invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'
import { Loader2, SquareTerminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { usePrompt } from '@/hooks/usePrompt'
import { useThreads } from '@/hooks/useThreads'
import { formatRuntimeCommandError } from '@/lib/runtime-contract'
import { currentWindowSurface } from '@/lib/window-surface'
import { isSessionBusy, useChatSessions } from '@/stores/chat-session-store'
import { CLI_HANDOFF_CHANGED_EVENT, useCliHandoffStore } from '@/stores/cli-handoff-store'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useSessionExecutionStore } from '@/stores/session-execution-store'
import { useTranslation } from '@/i18n/react-i18next-compat'

/**
 * 把当前会话交给终端里的 `bibit` 继续。
 *
 * 交接不是一次性的开关：它把会话的控制权交给 CLI 进程。所以这里按会话记录状态，
 * 成功后按钮保持"运行中"的活跃态而不是变成死灰；CLI 退出由后端事件复位（见
 * `CliHandoffSyncProvider` 与 `cli-handoff-finished`）。
 *
 * 生成中的回复和待确认的权限请求在交接时会被 detach 丢掉，因此这两种状态下禁止交接。
 */
export function CliHandoffButton({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation()
  const currentSessionId = useThreads((state) => state.currentThreadId)
  const targetId = useThreads((state) => state.currentThreadTargetId)
  const runtimeEpoch = useRuntimeStore((state) => state.runtimeEpoch)
  const sessionEvents = useRuntimeStore((state) => state.capabilities.sessionEvents)
  const draft = usePrompt((state) => state.prompt)
  const selectedSessionId = sessionId ?? currentSessionId
  const handoff = useCliHandoffStore((state) =>
    selectedSessionId ? state.bySession[selectedSessionId] : undefined
  )
  const executionKey =
    selectedSessionId && targetId && runtimeEpoch
      ? JSON.stringify([targetId, selectedSessionId, runtimeEpoch])
      : undefined
  const execution = useSessionExecutionStore((state) =>
    executionKey ? state.executions[executionKey] : undefined
  )
  const chatSession = useChatSessions((state) =>
    selectedSessionId ? state.sessions[selectedSessionId] : undefined
  )
  const [launching, setLaunching] = useState(false)
  const active = Boolean(handoff)

  // 退出事件可能丢（窗口没监听、GUI 重启过）。用户回到窗口时再问一次后端：
  // 进程已经不在就把"运行中"清掉，别让按钮永远停在活跃态。
  useEffect(() => {
    if (!active || !selectedSessionId) return
    let disposed = false
    const check = () => {
      void invoke<number | null>('runtime_cli_handoff_status', { sessionId: selectedSessionId })
        .then((pid) => {
          if (disposed || pid) return
          useCliHandoffStore.getState().finish(selectedSessionId)
        })
        .catch(() => undefined)
    }
    window.addEventListener('focus', check)
    return () => {
      disposed = true
      window.removeEventListener('focus', check)
    }
  }, [active, selectedSessionId])

  if (!sessionEvents || !selectedSessionId || !targetId || !runtimeEpoch) return null

  const waitingApproval = execution?.phase === 'waiting_approval'
  // 执行状态是忙碌判据的权威来源；内容投影只在它缺席时兜底。
  const generating =
    isSessionBusy(chatSession) ||
    Boolean(execution && execution.phase !== 'idle' && execution.phase !== 'stopping' && !waitingApproval)
  const blocked = !active && (waitingApproval || generating)

  const handoffToCli = async () => {
    if (active) {
      // 已经在别处运行：给反馈，但不重复拉起第二个终端。
      toast.info(t('chat:cliRunningHint'))
      return
    }
    if (launching || blocked) return
    setLaunching(true)
    try {
      await invoke('conversation_update_draft', {
        originWindow: currentWindowSurface(),
        sessionId: selectedSessionId,
        draft,
        expectedTargetId: targetId,
      })
      const pid = await invoke<number>('runtime_cli_handoff', {
        sessionId: selectedSessionId,
        targetId,
        runtimeEpoch,
        draft,
      })
      useCliHandoffStore.getState().begin(selectedSessionId, pid)
      // 状态弹窗与主窗口是两个 webview，各自持有 store，需要广播一次。
      void emit(CLI_HANDOFF_CHANGED_EVENT, {
        sessionId: selectedSessionId,
        state: 'active',
        pid,
      }).catch(() => undefined)
      if (draft.trim()) toast.info(t('chat:cliDraftHandedOff'))
    } catch (cause) {
      toast.error(formatRuntimeCommandError(cause))
    } finally {
      setLaunching(false)
    }
  }

  const title = active
    ? t('chat:cliRunningHint')
    : blocked
      ? waitingApproval
        ? t('chat:cliBlockedWaitingApproval')
        : t('chat:cliBlockedStreaming')
      : t('chat:continueInCli')

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t('chat:continueInCli')}
      title={title}
      data-handoff-state={active ? 'active' : launching ? 'launching' : 'idle'}
      className={active ? 'text-emerald-500' : undefined}
      // 运行中仍可点击——点击只提示，不重复启动；真正不可点的是"生成中/待确认"。
      disabled={launching || blocked}
      onClick={() => void handoffToCli()}
    >
      {launching ? <Loader2 className="size-4 animate-spin" /> : <SquareTerminal className="size-4" />}
    </Button>
  )
}
