import { create } from 'zustand'
import type { RuntimeCardIdentity } from '@/lib/messages'

export type ConversationCardScope = { targetId?: string; runtimeId: string; sessionId: string }
type OpenCard = { scope: ConversationCardScope; card: RuntimeCardIdentity }
type FileSelection = { scope: ConversationCardScope; resultId: string; reference: string }

function matches(entry: OpenCard, scope: ConversationCardScope, card: RuntimeCardIdentity) {
  return entry.scope.targetId === scope.targetId && entry.scope.runtimeId === scope.runtimeId &&
    entry.scope.sessionId === scope.sessionId && entry.card.runId === card.runId && entry.card.kind === card.kind &&
    // A group and a thought both migrate by source anchor: a page that prepends
    // earlier events may renumber the first source, but the events it already
    // contained are still in the group.
    (card.kind === 'reasoning' || card.kind === 'group'
      ? entry.card.sourceSeqs.some(seq => card.sourceSeqs.includes(seq))
      : entry.card.id === card.id)
}

export const isCardExpanded = (opened: readonly OpenCard[], scope: ConversationCardScope, card: RuntimeCardIdentity) =>
  opened.some(entry => matches(entry, scope, card))

const FILE_SELECTION_PREFIX = 'bibit:file-selection:'
export const fileSelectionStorageKey = (scope: ConversationCardScope, resultId: string) =>
  FILE_SELECTION_PREFIX + JSON.stringify([scope.targetId, scope.runtimeId, scope.sessionId, resultId])

function selectedFiles(entries: FileSelection[], scope: ConversationCardScope, resultId: string, reference?: string) {
  const next = entries.filter(entry => entry.scope.sessionId !== scope.sessionId ||
    entry.scope.targetId !== scope.targetId || entry.scope.runtimeId !== scope.runtimeId || entry.resultId !== resultId)
  if (reference) next.push({ scope: { ...scope }, resultId, reference })
  return next
}

/** 阅读展开状态留在窗口内；文件单选按会话同步，不存正文或授权决定。 */
export const useConversationCardState = create<{
  opened: OpenCard[]
  fileSelections: FileSelection[]
  selectFile: (scope: ConversationCardScope, resultId: string, reference?: string) => void
  restoreFileSelection: (scope: ConversationCardScope, resultId: string) => void
  setExpanded: (scope: ConversationCardScope, card: RuntimeCardIdentity, open: boolean) => void
  clearSession: (sessionId: string, targetId?: string) => void
}>((set) => ({
  opened: [],
  fileSelections: [],
  selectFile: (scope, resultId, reference) => {
    try {
      const key = fileSelectionStorageKey(scope, resultId)
      if (reference) localStorage.setItem(key, reference)
      else localStorage.removeItem(key)
    } catch { /* 存储不可用时本窗口仍可操作。 */ }
    set(state => ({ fileSelections: selectedFiles(state.fileSelections, scope, resultId, reference) }))
  },
  restoreFileSelection: (scope, resultId) => {
    try {
      const reference = localStorage.getItem(fileSelectionStorageKey(scope, resultId)) || undefined
      set(state => ({ fileSelections: selectedFiles(state.fileSelections, scope, resultId, reference) }))
    } catch { /* 不覆盖本窗口已有选择。 */ }
  },
  setExpanded: (scope, card, open) => set(state => {
    const opened = state.opened.filter(entry => !matches(entry, scope, card))
    if (!open && opened.length === state.opened.length) return state
    // Retain an immutable source anchor, even if history prepends the same thought.
    if (open) opened.push({ scope: { ...scope }, card: { ...card, sourceSeqs: card.sourceSeqs.slice(0, 1) } })
    return { opened }
  }),
  clearSession: (sessionId, targetId) => {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(FILE_SELECTION_PREFIX)) continue
        try {
          const value: unknown = JSON.parse(key.slice(FILE_SELECTION_PREFIX.length))
          if (Array.isArray(value) && value[0] === (targetId ?? null) && value[2] === sessionId) localStorage.removeItem(key)
        } catch { /* 损坏的键不阻止清理其余会话选择。 */ }
      }
    } catch { /* 不妨碍内存状态清理。 */ }
    set(state => {
      const opened = state.opened.filter(entry => entry.scope.sessionId !== sessionId || entry.scope.targetId !== targetId)
      const fileSelections = state.fileSelections.filter(entry => entry.scope.sessionId !== sessionId || entry.scope.targetId !== targetId)
      return opened.length === state.opened.length && fileSelections.length === state.fileSelections.length ? state : { opened, fileSelections }
    })
  },
}))
