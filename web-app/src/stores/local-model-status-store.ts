import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { isPlatformTauri } from '@/lib/platform/utils'
import type { LocalModelSnapshot } from '@/lib/local-model-status'

type State = {
  snapshot: LocalModelSnapshot | null
  refreshing: boolean
  error: string | null
  open: boolean
}
export const useLocalModelStatus = create<State>(() => ({
  snapshot: null, refreshing: false, error: null, open: false,
}))

let pending: Promise<void> | null = null
export function refreshLocalModels(): Promise<void> {
  if (pending) return pending
  if (!isPlatformTauri()) return Promise.resolve()
  useLocalModelStatus.setState({ refreshing: true })
  pending = invoke<LocalModelSnapshot>('local_model_status_snapshot')
    .then((snapshot) => {
      if (!snapshot || !Number.isFinite(snapshot.checked_at) || !snapshot.gateway) {
        throw new Error('Invalid local model status response')
      }
      useLocalModelStatus.setState({ snapshot, error: null })
    })
    .catch(() => {
      useLocalModelStatus.setState({ error: 'refresh_failed' })
    })
    .finally(() => {
      pending = null
      useLocalModelStatus.setState({ refreshing: false })
    })
  return pending
}

function hasActivity(snapshot: LocalModelSnapshot | null): boolean {
  if (!snapshot) return false
  const data: unknown[] = Object.values(snapshot.gateway).map((source) => source?.data)
  data.push(snapshot.voice?.data)
  return data.some((value) => {
    if (Array.isArray(value)) return value.some((row) =>
      row && ['downloading', 'loading'].includes(row.status)
    )
    if (value && typeof value === 'object' && 'preparation' in value) {
      const preparation = value.preparation as { state?: string } | undefined
      const models = 'models' in value && Array.isArray(value.models) ? value.models : []
      return preparation?.state === 'preparing' || models.some((model) =>
        model && ['preparing', 'loading', 'downloading'].includes(model.state)
      )
    }
    return false
  })
}

// 顶部统一入口按页面可见性采集；路由切换和多个订阅不会叠加轮询。
let subscribers = 0
let timer: ReturnType<typeof setTimeout> | undefined
let generation = 0
function clearTimer() {
  if (timer !== undefined) clearTimeout(timer)
  timer = undefined
}
function isVisible() { return document.visibilityState !== 'hidden' }
async function tick(token: number) {
  clearTimer()
  if (!subscribers || token !== generation || !isVisible()) return
  await refreshLocalModels()
  if (!subscribers || token !== generation) return
  const state = useLocalModelStatus.getState()
  const delay = state.error ? 10_000 : hasActivity(state.snapshot) ? 5_000 : 30_000
  timer = setTimeout(() => { void tick(token) }, delay)
}
function onVisibility() {
  if (isVisible()) void tick(++generation)
  else { generation++; clearTimer() }
}
export function subscribeLocalModels(): () => void {
  if (!isPlatformTauri()) return () => {}
  subscribers++
  if (subscribers === 1) {
    document.addEventListener('visibilitychange', onVisibility)
    void tick(++generation)
  }
  return () => {
    subscribers = Math.max(0, subscribers - 1)
    if (!subscribers) {
      generation++
      clearTimer()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }
}
