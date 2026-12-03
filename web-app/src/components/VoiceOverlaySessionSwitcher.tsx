import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getServiceHub } from '@/hooks/useServiceHub'
import { useThreads } from '@/hooks/useThreads'
import { useRuntimeStore } from '@/stores/runtime-store'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Check, ChevronDown, MessageSquarePlus } from 'lucide-react'
import { cn } from '@/lib/utils'
import { byPinnedThenUpdated } from '@/lib/session-pin'
import { useNavigate } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'

/**
 * 快捷对话浮窗会话切换器
 * 允许用户选择当前键盘输入发送到哪个会话
 */
export function VoiceOverlaySessionSwitcher() {
  const { t } = useTranslation()
  const { threads, pinned, currentThreadId, setCurrentThreadId, setThreads } = useThreads()
  const runtimeEnabled = useRuntimeStore((state) => state.enabled)
  const runtimeEpoch = useRuntimeStore((state) => state.runtimeEpoch)
  const navigate = useNavigate()

  // 获取所有可用会话
  const availableThreads = Object.values(threads)
    .filter(thread => {
      // Runtime 模式下只显示 Runtime 会话
      if (runtimeEnabled) {
        return thread.metadata?.targetId !== undefined
      }
      // 本地模式显示所有非 Runtime 会话
      return thread.metadata?.targetId === undefined
    })
    // 置顶优先，其余按更新时间倒序（与左侧列表同一口径，见 lib/session-pin）。
    .sort(byPinnedThenUpdated(pinned))
    .slice(0, 10) // 只显示最近 10 个

  const currentThread = currentThreadId ? threads[currentThreadId] : undefined
  const displayTitle = currentThread?.title || t('chat:newConversation')
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!menuOpen || !runtimeEnabled) return
    let disposed = false
    void (async () => {
      const { targetId } = await invoke<{ targetId: string }>('runtime_target_identity')
      if (disposed) return
      const latest = await getServiceHub().threads().fetchThreads()
      if (!disposed) setThreads(latest.filter(thread => thread.metadata?.targetId === targetId))
    })().catch(error => console.error('浮窗会话列表刷新失败:', error))
    return () => { disposed = true }
  }, [menuOpen, runtimeEnabled, runtimeEpoch, setThreads])


  // 直接嵌进浮窗标题栏：会话名就是窗口标题，点击即切换发送目标。
  // 单独占一整行带边框的下拉框在 460px 浮窗里太重，也把「当前会话」说两遍。
  return (
    // shortcut: 菜单收起靠点空白处或 Esc，再点一次触发器不会收起——Radix 的
    // DismissableLayer 会先把菜单关掉，紧接着这里的 onClick 取反又把它打开。
    // 需要「点触发器收起」时改回默认 pointerdown 开合并去掉下面那行 capture。
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="sm"
          // 真机取证：这个 Radix trigger 靠 pointerdown 开合，但在浮窗里点它菜单不出来
          // （同一标题栏走 click 的按钮正常）。所以改成受控 + click 驱动，并在这里掐掉
          // pointerdown，免得在 pointerdown 正常的宿主（单测、桌面平台）里与 Radix 自身
          // 的开合重复触发。
          onPointerDownCapture={event => event.stopPropagation()}
          onClick={() => setMenuOpen(open => !open)}
          // 语音输入已下线：这里只是快捷对话的会话选择器。可访问名带上会话标题，
          // 既能和标题栏的「新对话」按钮区分开，也不再提“语音发送目标”。
          aria-label={`${t('common:statusPopup.selectSession')}: ${displayTitle}`}
          title={t('common:statusPopup.selectSession')}
          className="h-6 min-w-0 max-w-[168px] gap-1 px-1.5 font-normal text-muted-foreground hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground"
        >
          <span className="truncate text-xs">{displayTitle}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-[280px]"
        // trigger 自己负责开合；不豁免它的话 DismissableLayer 会先把菜单关掉、
        // 紧接着 onClick 又把它打开，表现为「点一下收起又弹回来」。
        onPointerDownOutside={event => {
          if (triggerRef.current?.contains(event.target as Node)) event.preventDefault()
        }}
      >
        {/* 新建对话选项 */}
        <DropdownMenuItem
          onSelect={() => {
            setCurrentThreadId(undefined)
            void navigate({ to: route.statusPopup, replace: true })
          }}
          className={cn(
            'flex items-center gap-2',
            !currentThreadId && 'bg-accent'
          )}
        >
          <MessageSquarePlus className="size-4 shrink-0" />
          <span className="flex-1">{t('chat:newConversation')}</span>
          {!currentThreadId && <Check className="size-4 shrink-0" />}
        </DropdownMenuItem>

        {availableThreads.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
          {t('chat:recentSessions')}
            </div>
          </>
        )}

        {/* 最近会话列表 */}
        {availableThreads.map((thread) => (
          <DropdownMenuItem
            key={thread.id}
            onSelect={() => {
              setCurrentThreadId(thread.id)
              void navigate({
                to: route.threadsDetail,
                params: { threadId: thread.id },
                replace: true,
              })
            }}
            className={cn(
              'flex items-center gap-2',
              currentThreadId === thread.id && 'bg-accent'
            )}
          >
            <span className="flex-1 truncate">{thread.title}</span>
            {currentThreadId === thread.id && (
              <Check className="size-4 shrink-0" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
