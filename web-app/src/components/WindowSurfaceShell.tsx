import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { invoke } from '@tauri-apps/api/core'
import { cn } from '@/lib/utils'
import {
  VOICE_OVERLAY_GEOMETRY_EVENT,
  VOICE_OVERLAY_CANCEL_EVENT,
  type VoiceOverlayGeometry,
} from '@/lib/window-surface'

export type WindowSurfaceShellMode = 'main' | 'compact' | 'voice-overlay'

type WindowSurfaceShellProps = {
  mode: WindowSurfaceShellMode
  children: ReactNode
  className?: string
  testId?: string
}



/**
 * 浮窗（voice-overlay）窗口是整屏透明 surface——位置不能由客户端设置，
 * 所以真正的可见窗口是这里按已保存尺寸绘制的框，落点由后端按「悬浮球 + 偏移」算。
 *
 * 落点只在显示时取：挂载时取到的值等下次显示早就过期了。隐藏时先收起框再回执，
 * 因为窗口 unmapped 后 webview 不再渲染，留着的那一帧会在下次 map 时先亮出来
 * （K3DEB1 实测：先按旧落点画约 190ms 再跳到正确位置）。
 */
function useVoiceOverlayOrigin(enabled: boolean) {
  const [origin, setOrigin] = useState<VoiceOverlayGeometry | null>(null)

  useEffect(() => {
    if (!enabled) return

    let disposed = false
    let generation = 0
    let blankAcknowledgementGeneration = 0
    const blankAcknowledgementFrames = new Set<number>()
    let visible = false
    let revision = -1
    const invalidateBlankAcknowledgement = () => {
      blankAcknowledgementGeneration += 1
      blankAcknowledgementFrames.forEach((frame) => cancelAnimationFrame(frame))
      blankAcknowledgementFrames.clear()
    }
    const scheduleBlankAcknowledgementFrame = (
      acknowledgementGeneration: number,
      callback: () => void
    ) => {
      let frame = 0
      frame = requestAnimationFrame(() => {
        blankAcknowledgementFrames.delete(frame)
        if (disposed || acknowledgementGeneration !== blankAcknowledgementGeneration) return
        callback()
      })
      blankAcknowledgementFrames.add(frame)
    }
    const display = (geometry: VoiceOverlayGeometry) => {
      if (geometry.revision < revision) return
      revision = geometry.revision
      setOrigin(geometry)
    }
    const load = () => {
      invalidateBlankAcknowledgement()
      visible = true
      const requestGeneration = ++generation
      void invoke<VoiceOverlayGeometry>('get_voice_overlay_geometry')
        .then((geometry) => {
          if (!disposed && visible && (generation === requestGeneration || geometry.revision > revision)) display(geometry)
        })
        .catch((error: unknown) => console.error('无法读取浮窗位置', error))
    }
    const onHidden = ({ payload }: { payload: unknown }) => {
      if (typeof payload !== 'object' || payload === null || !('closeId' in payload)) return
      const { closeId } = payload
      if (typeof closeId !== 'string' || !/^\d+$/.test(closeId)) return

      invalidateBlankAcknowledgement()
      const acknowledgementGeneration = blankAcknowledgementGeneration
      generation += 1
      visible = false
      revision += 1
      setOrigin(null)
      window.dispatchEvent(new Event(VOICE_OVERLAY_CANCEL_EVENT))
      // 等两帧：收框那一帧真的提交给合成器之后，后端才取消映射。
      scheduleBlankAcknowledgementFrame(acknowledgementGeneration, () =>
        scheduleBlankAcknowledgementFrame(acknowledgementGeneration, () => {
          void invoke('voice_overlay_blanked', { closeId }).catch(() => {})
        })
      )
    }
    const onMoved = (event: Event) => {
      const detail = (event as CustomEvent<VoiceOverlayGeometry>).detail
      if (detail && visible && detail.revision >= revision) {
        generation += 1
        display(detail)
      }
    }

    window.addEventListener(VOICE_OVERLAY_GEOMETRY_EVENT, onMoved)

    const unlisteners: Array<() => void> = []
    try {
      const appWindow = getCurrentWebviewWindow()
      if (typeof appWindow?.listen === 'function') {
        const subscriptions: Array<[string, (event: { payload: unknown }) => void]> = [
          ['voice-overlay-shown', load],
          ['voice-overlay-hidden', onHidden],
        ]
        const geometrySubscription = appWindow.listen<VoiceOverlayGeometry>(VOICE_OVERLAY_GEOMETRY_EVENT, ({ payload }) => {
          if (!disposed && visible && payload.revision >= revision) {
            generation += 1
            display(payload)
          }
        }).then((unlisten) => {
          if (disposed) unlisten()
          else unlisteners.push(unlisten)
        })
        void geometrySubscription.catch((error: unknown) => console.error('无法同步浮窗几何', error))
        void Promise.all(subscriptions.map(async ([event, handler]) => {
          const unlisten = await appWindow.listen(event, handler)
          if (disposed) unlisten()
          else unlisteners.push(unlisten)
        })).then(async () => {
          if (disposed) return
          const visibilityGeneration = generation
          const visible = await appWindow.isVisible()
          if (visible && !disposed && generation === visibilityGeneration) load()
        }).catch((error: unknown) => console.error('无法同步浮窗可见性', error))
      }
    } catch {
      // 非 Tauri 环境（测试）：位置只由自定义事件驱动。
    }

    return () => {
      disposed = true
      invalidateBlankAcknowledgement()
      window.removeEventListener(VOICE_OVERLAY_GEOMETRY_EVENT, onMoved)
      unlisteners.forEach((fn) => fn())
    }
  }, [enabled])

  return origin
}

/** Shared outer shell; window mode only changes sizing and visual chrome. */
export function WindowSurfaceShell({ mode, children, className, testId }: WindowSurfaceShellProps) {
  const [isMaximized, setIsMaximized] = useState(false)
  // 只有 Linux 把浮窗做成整屏透明 surface：那里窗口不能被定位，位置只能落在内容框上。
  const isVoiceOverlay = mode === 'voice-overlay' && IS_LINUX
  const overlayOrigin = useVoiceOverlayOrigin(mode === 'voice-overlay')
  const shell = useRef<HTMLDivElement>(null)
  const overlayContentVisible = isVoiceOverlay && overlayOrigin !== null
  useEffect(() => {
    if (!overlayContentVisible || !document.hasFocus()) return
    // A reloaded WebView can mount the composer before its geometry makes it visible.
    const frame = requestAnimationFrame(() => {
      if (document.hasFocus()) shell.current?.querySelector<HTMLTextAreaElement>('textarea[data-testid="chat-input"]')?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [overlayContentVisible])
  useEffect(() => {
    if (mode !== 'main' || !IS_TAURI) return

    let isMounted = true
    let unlisten: (() => void) | undefined

    try {
      const appWindow = getCurrentWebviewWindow()
      if (typeof appWindow.isMaximized === 'function') {
        appWindow
          .isMaximized()
          .then((max) => {
            if (isMounted) setIsMaximized(max)
          })
          .catch(() => {})
      }

      if (typeof appWindow.onResized === 'function') {
        appWindow
          .onResized(() => {
            if (typeof appWindow.isMaximized === 'function') {
              appWindow
                .isMaximized()
                .then((max) => {
                  if (isMounted) setIsMaximized(max)
                })
                .catch(() => {})
            }
          })
          .then((fn) => {
            unlisten = fn
          })
          .catch(() => {})
      }
    } catch {
      // Ignored if window handle fails or running in non-Tauri test
    }

    return () => {
      isMounted = false
      unlisten?.()
    }
  }, [mode])

  return (
    <div
      ref={shell}
      data-window-surface-shell={mode}
      data-maximized={isMaximized}
      data-testid={testId}
      data-overlay-revision={overlayOrigin?.revision}
      data-overlay-x={overlayOrigin?.x}
      data-overlay-y={overlayOrigin?.y}
      data-overlay-width={overlayOrigin?.width}
      data-overlay-height={overlayOrigin?.height}
      data-usable-width={overlayOrigin?.usableWidth}
      data-usable-height={overlayOrigin?.usableHeight}
      // 落点没拿到之前先不显示：窗口是透明的，宁可晚一帧也不要先闪到原点上。
      style={
        isVoiceOverlay
          ? {
              position: 'absolute',
              // 原生输入区使用 GTK 单位；百分比随实际 CSS viewport 映射，包含文字缩放。
              left: overlayOrigin ? `${overlayOrigin.x / overlayOrigin.usableWidth * 100}%` : 0,
              top: overlayOrigin ? `${overlayOrigin.y / overlayOrigin.usableHeight * 100}%` : 0,
              width: overlayOrigin ? `${overlayOrigin.width / overlayOrigin.usableWidth * 100}%` : 0,
              height: overlayOrigin ? `${overlayOrigin.height / overlayOrigin.usableHeight * 100}%` : 0,
              // 隐藏时要整棵子树退出渲染树：只做 visibility: hidden 的话，WebKit 只重画
              // 一部分，按钮这类被提升的合成层会留在合成器里，下次映射先亮出这些残留
              // 组件（K3DEB1 实测：左上角闪出标题行/按钮，卡片背景却是空的）。
              // 只在隐藏时写 display：类里是 flex flex-col，内联 display 会把它顶掉，
              // 子节点的 flex-1 就撑不开高度了。
              ...(overlayOrigin ? {} : { display: 'none' as const }),
            }
          : undefined
      }
      className={cn(
        mode === 'main'
          ? cn(
              'bg-neutral-50 dark:bg-background size-full relative overflow-hidden [transform:translateZ(0)]',
              isMaximized
                ? 'rounded-none border-0'
                : 'rounded-2xl border border-border/60',
            )
          : cn(
              'flex flex-col overflow-hidden rounded-2xl border border-border/60 text-foreground antialiased [transform:translateZ(0)]',
              mode === 'voice-overlay' ? 'bg-background' : 'bg-background/95',
              !isVoiceOverlay && 'size-full',
            ),
        className,
      )}
    >
      {children}
    </div>
  )
}
