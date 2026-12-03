import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { invoke } from '@tauri-apps/api/core'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { toast } from 'sonner'
import { nativeErrorDetail } from '@/lib/text-language'
import i18n from '@/i18n/setup'
import {
  currentWindowSurface,
  VOICE_OVERLAY_GEOMETRY_EVENT,
  VOICE_OVERLAY_CANCEL_EVENT,
  adjustVoiceOverlayGeometry,
  type VoiceOverlayGeometry,
  type OverlayDragDirection,
} from '@/lib/window-surface'

// @tauri-apps/api declares ResizeDirection locally but doesn't export it.
type ResizeDirection = Exclude<OverlayDragDirection, 'Move'>

/**
 * Invisible edge/corner grips that restore window resizing for a borderless
 * window. A decorations:false window on Wayland has no compositor-drawn resize
 * handles, so each grip forwards to the compositor's interactive resize.
 */
const GRIP = 'absolute z-[60] touch-none'
const EDGE = 4
const CORNER = 16

type PopupGeometry = {
  screenIndex: number
  width: number
  height: number
  rightMargin: number
  bottomMargin: number
}

type PopupGeometryStatus = { popupGeometry: PopupGeometry }
type PopupDrag = OverlayDragDirection

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(value)))

// eslint-disable-next-line react-refresh/only-export-components
export const adjustPopupGeometry = (
  geometry: PopupGeometry,
  direction: PopupDrag,
  dx: number,
  dy: number
): PopupGeometry => {
  if (direction === 'Move') {
    return {
      ...geometry,
      rightMargin: Math.max(0, geometry.rightMargin - Math.round(dx)),
      bottomMargin: Math.max(0, geometry.bottomMargin - Math.round(dy)),
    }
  }

  let { width, height, rightMargin, bottomMargin } = geometry
  if (direction.includes('East')) {
    const next = clamp(width + dx, 300, 600)
    rightMargin = Math.max(0, rightMargin - (next - width))
    width = next
  }
  if (direction.includes('West')) width = clamp(width - dx, 300, 600)
  if (direction.includes('South')) {
    const next = clamp(height + dy, 400, 800)
    bottomMargin = Math.max(0, bottomMargin - (next - height))
    height = next
  }
  if (direction.includes('North')) height = clamp(height - dy, 400, 800)
  return { ...geometry, width, height, rightMargin, bottomMargin }
}

// eslint-disable-next-line react-refresh/only-export-components
export const startPopupGeometryDrag = (
  event: ReactPointerEvent<HTMLElement>,
  direction: PopupDrag
) => {
  if (
    direction === 'Move' &&
    (event.target as HTMLElement).closest('button, a, input, [role="menuitem"]')
  ) {
    return
  }
  const startX = event.clientX
  const startY = event.clientY
  const geometry = invoke<PopupGeometryStatus>('desktop_integration_status')
  const finish = (end: PointerEvent) => {
    const dx = end.clientX - startX
    const dy = end.clientY - startY
    void geometry.then((status) =>
      invoke(
        'desktop_integration_set_popup_geometry',
        adjustPopupGeometry(status.popupGeometry, direction, dx, dy)
      )
    )
  }
  window.addEventListener('pointerup', finish, { once: true })
}

const startVoiceOverlayGeometryDrag = (
  event: ReactPointerEvent<HTMLElement>, direction: OverlayDragDirection,
) => {
  if (event.button !== 0) return
  if (direction === 'Move' &&
    (event.target as HTMLElement).closest('button, a, input, textarea, [role="menuitem"]')) return
  const node = document.querySelector<HTMLElement>('[data-window-surface-shell="voice-overlay"]')
  if (!node?.dataset.overlayWidth) return
  event.preventDefault()
  const start: VoiceOverlayGeometry = {
    revision: Number(node.dataset.overlayRevision),
    x: Number(node.dataset.overlayX), y: Number(node.dataset.overlayY),
    width: Number(node.dataset.overlayWidth), height: Number(node.dataset.overlayHeight),
    usableWidth: Number(node.dataset.usableWidth), usableHeight: Number(node.dataset.usableHeight),
  }
  const bounds = node.getBoundingClientRect()
  if (IS_LINUX && (bounds.width <= 0 || bounds.height <= 0)) return
  const scaleX = IS_LINUX ? start.width / bounds.width : 1
  const scaleY = IS_LINUX ? start.height / bounds.height : 1
  // 非 Linux 的窗口会随几何改变，screen 坐标保持拖拽参考系稳定。
  const startX = IS_LINUX ? event.clientX : event.screenX
  const startY = IS_LINUX ? event.clientY : event.screenY
  let preview = start
  let pending: VoiceOverlayGeometry | null = null
  let inFlight: Promise<void> | null = null
  let failure: unknown
  let settled = false
  let cancelled = false
  const pointerId = event.pointerId
  if (node.setPointerCapture && pointerId !== undefined) node.setPointerCapture(pointerId)
  const display = (geometry: VoiceOverlayGeometry) => {
    window.dispatchEvent(new CustomEvent(VOICE_OVERLAY_GEOMETRY_EVENT, { detail: geometry }))
  }
  const args = (geometry: VoiceOverlayGeometry, persist: boolean) => ({
    x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height, persist, revision: start.revision,
  })
  const flush = () => {
    if (inFlight) return
    inFlight = (async () => {
      while (pending && !cancelled) {
        const next = pending
        pending = null
        try {
          const geometry = await invoke<VoiceOverlayGeometry>('set_voice_overlay_geometry', args(next, false))
          if (!cancelled) display(geometry)
        } catch (error) {
          failure = error
          pending = null
          break
        }
      }
    })().finally(() => { inFlight = null })
  }
  const onMove = (move: PointerEvent) => {
    if (settled || failure) return
    preview = adjustVoiceOverlayGeometry(start, direction,
      ((IS_LINUX ? move.clientX : move.screenX) - startX) * scaleX,
      ((IS_LINUX ? move.clientY : move.screenY) - startY) * scaleY)
    pending = preview
    flush()
  }
  const cleanup = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    if (pointerId !== undefined && node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId)
  }
  const finish = async (cancel: boolean) => {
    if (settled) return
    settled = true
    cancelled = cancel
    cleanup()
    await inFlight
    if (cancelled && !cancel) {
      window.removeEventListener(VOICE_OVERLAY_CANCEL_EVENT, onCancel)
      return
    }
    try {
      if (failure) throw failure
      const geometry = cancel
        ? await invoke<VoiceOverlayGeometry>('cancel_voice_overlay_geometry', { revision: start.revision })
        : await invoke<VoiceOverlayGeometry>('set_voice_overlay_geometry', args(preview, true))
      if (node.style.display !== 'none') display(geometry)
    } catch (error) {
      try {
        display(await invoke<VoiceOverlayGeometry>('cancel_voice_overlay_geometry', { revision: start.revision }))
      } catch (restoreError) { console.error('无法恢复浮窗几何', restoreError) }
      if (!cancelled) toast.error(i18n.t('common:popupGeometrySaveFailed'), { description: nativeErrorDetail(error) })
    } finally {
      window.removeEventListener(VOICE_OVERLAY_CANCEL_EVENT, onCancel)
    }
  }
  const onUp = (up: PointerEvent) => { onMove(up); void finish(false) }
  const onCancel = () => { cancelled = true; void finish(true) }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
  window.addEventListener(VOICE_OVERLAY_CANCEL_EVENT, onCancel)
}

// eslint-disable-next-line react-refresh/only-export-components
export const startVoiceOverlayDrag = (event: ReactPointerEvent<HTMLElement>) => {
  startVoiceOverlayGeometryDrag(event, 'Move')
}

const startResize =
  (direction: ResizeDirection) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (currentWindowSurface() === 'voice-overlay') {
      startVoiceOverlayGeometryDrag(event, direction)
      return
    }
    if (currentWindowSurface() === 'status-popup') {
      event.preventDefault()
      startPopupGeometryDrag(event, direction)
      return
    }
    void getCurrentWebviewWindow().startResizeDragging(direction)
  }

export const WindowResizeGrips = () => (
  <>
    <div
      className={GRIP}
      style={{ top: 0, left: CORNER, right: CORNER, height: EDGE, cursor: 'ns-resize' }}
      data-resize-direction="North"
      onPointerDown={startResize('North')}
    />
    <div
      className={GRIP}
      style={{ bottom: 0, left: CORNER, right: CORNER, height: EDGE, cursor: 'ns-resize' }}
      data-resize-direction="South"
      onPointerDown={startResize('South')}
    />
    <div
      className={GRIP}
      style={{ top: CORNER, bottom: CORNER, left: 0, width: EDGE, cursor: 'ew-resize' }}
      data-resize-direction="West"
      onPointerDown={startResize('West')}
    />
    <div
      className={GRIP}
      style={{ top: CORNER, bottom: CORNER, right: 0, width: EDGE, cursor: 'ew-resize' }}
      data-resize-direction="East"
      onPointerDown={startResize('East')}
    />
    <div
      className={GRIP}
      style={{ top: 0, left: 0, width: CORNER, height: CORNER, cursor: 'nwse-resize' }}
      data-resize-direction="NorthWest"
      onPointerDown={startResize('NorthWest')}
    />
    <div
      className={GRIP}
      style={{ top: 0, right: 0, width: CORNER, height: CORNER, cursor: 'nesw-resize' }}
      data-resize-direction="NorthEast"
      onPointerDown={startResize('NorthEast')}
    />
    <div
      className={GRIP}
      style={{ bottom: 0, left: 0, width: CORNER, height: CORNER, cursor: 'nesw-resize' }}
      data-resize-direction="SouthWest"
      onPointerDown={startResize('SouthWest')}
    />
    <div
      className={GRIP}
      style={{ bottom: 0, right: 0, width: CORNER, height: CORNER, cursor: 'nwse-resize' }}
      data-resize-direction="SouthEast"
      onPointerDown={startResize('SouthEast')}
    />
  </>
)
