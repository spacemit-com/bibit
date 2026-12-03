import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

export type WindowSurface = 'main' | 'status-popup' | 'voice-ball' | 'voice-overlay'

export const VOICE_OVERLAY_GEOMETRY_EVENT = 'voice-overlay-geometry-changed'
export const VOICE_OVERLAY_CANCEL_EVENT = 'voice-overlay-interaction-cancelled'

export type VoiceOverlayGeometry = {
  revision: number
  x: number
  y: number
  width: number
  height: number
  usableWidth: number
  usableHeight: number
}

export type OverlayDragDirection = 'Move' | 'East' | 'North' | 'NorthEast' |
  'NorthWest' | 'South' | 'SouthEast' | 'SouthWest' | 'West'

/** 保持对边锚点；小屏以实际可用尺寸为上限，不把非法尺寸写进配置。 */
export function adjustVoiceOverlayGeometry(
  geometry: VoiceOverlayGeometry,
  direction: OverlayDragDirection,
  dx: number,
  dy: number,
): VoiceOverlayGeometry {
  const { usableWidth, usableHeight } = geometry
  const clamp = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(value)))
  let { x, y, width, height } = geometry
  if (direction === 'Move') {
    x = clamp(x + dx, 0, usableWidth - width)
    y = clamp(y + dy, 0, usableHeight - height)
  } else {
    if (direction.includes('West')) {
      const right = x + width
      width = clamp(width - dx, Math.min(300, right), Math.min(600, right))
      x = right - width
    }
    if (direction.includes('East')) {
      const available = usableWidth - x
      width = clamp(width + dx, Math.min(300, available), Math.min(600, available))
    }
    if (direction.includes('North')) {
      const bottom = y + height
      height = clamp(height - dy, Math.min(400, bottom), Math.min(800, bottom))
      y = bottom - height
    }
    if (direction.includes('South')) {
      const available = usableHeight - y
      height = clamp(height + dy, Math.min(400, available), Math.min(800, available))
    }
  }
  return { ...geometry, x, y, width, height }
}

// Authoritative, per-window surface. Computed once at first call and cached:
// each webview runs its own JS context, so the cache is naturally scoped to
// the current window and the label never changes for the lifetime of a window.
let cachedSurface: WindowSurface | null = null

export function resolveWindowSurface(label: string): WindowSurface {
  if (label === 'status-popup') return 'status-popup'
  if (label === 'voice-ball') return 'voice-ball'
  if (label === 'voice-overlay') return 'voice-overlay'
  return 'main'
}

export function currentWindowSurface(): WindowSurface {
  if (cachedSurface === null) {
    cachedSurface = IS_TAURI
      ? resolveWindowSurface(getCurrentWebviewWindow().label)
      : 'main'
  }
  return cachedSurface
}

export function shouldStopRuntimeOnPageHide(
  surface: WindowSurface,
  durableSessions: boolean
): boolean {
  return surface === 'main' && !durableSessions
}
