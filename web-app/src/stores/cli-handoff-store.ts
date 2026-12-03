import { create } from 'zustand'

/** 前端跨窗口同步"某个会话正在 CLI 中运行"的广播事件。 */
export const CLI_HANDOFF_CHANGED_EVENT = 'cli-handoff-changed'
/** 后端在 CLI 子进程退出时广播的事件；各窗口据此复位按钮并重新接管会话。 */
export const CLI_HANDOFF_FINISHED_EVENT = 'cli-handoff-finished'

export type CliHandoffEntry = {
  pid: number
  startedAt: number
}

type CliHandoffState = {
  /** 按会话记录交接状态：同一个会话在任意窗口里都应看到同一状态。 */
  bySession: Record<string, CliHandoffEntry>
  begin: (sessionId: string, pid: number) => void
  finish: (sessionId: string) => void
  clear: () => void
}

export const useCliHandoffStore = create<CliHandoffState>((set) => ({
  bySession: {},

  begin: (sessionId, pid) =>
    set((state) => ({
      bySession: { ...state.bySession, [sessionId]: { pid, startedAt: Date.now() } },
    })),

  finish: (sessionId) =>
    set((state) => {
      if (!state.bySession[sessionId]) return state
      const next = { ...state.bySession }
      delete next[sessionId]
      return { bySession: next }
    }),

  clear: () => set({ bySession: {} }),
}))
