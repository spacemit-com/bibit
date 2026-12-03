import { useEffect } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { MessageSquareText } from 'lucide-react'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useThreads } from '@/hooks/useThreads'
import ChatInput from '@/containers/ChatInput'
import { RuntimeControls } from '@/components/RuntimeControls'
import { route } from '@/constants/routes'
import { useConversationSyncStore } from '@/stores/conversation-sync-store'
import { currentWindowSurface } from '@/lib/window-surface'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

export const Route = createFileRoute(route.statusPopup)({
  component: StatusPopup,
})

function StatusPopup() {
  const { t } = useTranslation()
  const isVoiceOverlay = currentWindowSurface() === 'voice-overlay'
  const navigate = useNavigate()
  const sessionEvents = useRuntimeStore(state => state.capabilities.sessionEvents)
  const currentThreadId = useThreads(state => state.currentThreadId)
  const legacySessionId = useConversationSyncStore(
    (state) => state.selectedSessionId
  )
  const selectedSessionId = sessionEvents || isVoiceOverlay ? currentThreadId : legacySessionId
  console.info(
    '[status-popup-route] surface=',
    currentWindowSurface(),
    'isVoiceOverlay=',
    isVoiceOverlay,
    'selectedSessionId=',
    selectedSessionId
  )

  useEffect(() => {
    if (!selectedSessionId) return
    void navigate({
      to: route.threadsDetail,
      params: { threadId: selectedSessionId },
      replace: true,
    })
  }, [navigate, selectedSessionId, isVoiceOverlay])

  if (selectedSessionId) return null

  return (
    // 浮窗的白色实底由 WindowSurfaceShell 统一绘制，输入模式切换不再改变材质。
    // 紧凑状态栏弹窗没有浮窗壳层，仍需自己绘制背景。
    <div className={cn('flex h-full flex-col justify-end', !isVoiceOverlay && 'bg-background')}>
      <div hidden>
        <RuntimeControls />
      </div>

      <div
        data-testid="overlay-empty-state"
        className={cn(
          'flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-6 text-center',
          isVoiceOverlay && 'mx-3 mb-3 rounded-xl border border-border/60 bg-background/40 py-6 shadow-sm'
        )}
      >
        <div className="grid size-11 place-items-center rounded-full bg-muted/70 text-muted-foreground">
          <MessageSquareText className="size-5" />
        </div>
        <div className="space-y-1">
          <h1 className="text-sm font-semibold tracking-tight">
            {t('chat:startNewConversation')}
          </h1>
          <p className="max-w-60 text-xs leading-5 text-muted-foreground">
            {/* 语音输入已下线：空态提示不再提语音/键盘切换。 */}
            {t('common:startConversationHint')}
          </p>
        </div>
      </div>

      <div className="px-3 pb-3">
        {/* 快捷对话浮窗与主窗口共用同一个键盘输入区；语音输入/切换入口已移除。 */}
        <ChatInput
          surface={isVoiceOverlay ? 'overlay' : 'main'}
          showSpeedToken={false}
          initialMessage
        />
      </div>
    </div>
  )
}
