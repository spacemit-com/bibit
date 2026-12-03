import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useConversationCardState, isCardExpanded, fileSelectionStorageKey } from '../conversation-card-state'

const scope = { targetId: 'target', runtimeId: 'bianbu', sessionId: 'session' }
const thought = { runId: 'run', kind: 'reasoning' as const, id: '100', sourceSeqs: [100, 101] }
beforeEach(() => { localStorage.clear(); useConversationCardState.setState({ opened: [], fileSelections: [] }) })

it('preserves an expanded thought when earlier events change its canonical start', () => {
  const store = useConversationCardState.getState()
  expect(isCardExpanded(store.opened, scope, thought)).toBe(false)
  store.setExpanded(scope, thought, true)
  const older = { ...thought, id: '90', sourceSeqs: [90, 99, 100, 101, 102] }
  expect(isCardExpanded(useConversationCardState.getState().opened, scope, older)).toBe(true)
  store.setExpanded(scope, older, false)
  expect(isCardExpanded(useConversationCardState.getState().opened, scope, thought)).toBe(false)
})

it('isolates runs, sessions and targets and clears only the deleted session scope', () => {
  const store = useConversationCardState.getState()
  store.setExpanded(scope, thought, true)
  const otherTarget = { ...scope, targetId: 'other' }
  expect(isCardExpanded(useConversationCardState.getState().opened, otherTarget, thought)).toBe(false)
  expect(isCardExpanded(useConversationCardState.getState().opened, scope, { ...thought, runId: 'other' })).toBe(false)
  store.setExpanded(otherTarget, thought, true)
  store.clearSession('session', 'target')
  expect(isCardExpanded(useConversationCardState.getState().opened, scope, thought)).toBe(false)
  expect(isCardExpanded(useConversationCardState.getState().opened, otherTarget, thought)).toBe(true)
})

it('retains independent tools and clears all merged thought anchors on close', () => {
  const store = useConversationCardState.getState()
  store.setExpanded(scope, thought, true)
  store.setExpanded(scope, { ...thought, id: '103', sourceSeqs: [103] }, true)
  const tool = { ...thought, kind: 'tool' as const, id: 'call' }
  store.setExpanded(scope, tool, true)
  store.setExpanded(scope, { ...thought, sourceSeqs: [100, 101, 103] }, false)
  expect(useConversationCardState.getState().opened).toHaveLength(1)
  expect(isCardExpanded(useConversationCardState.getState().opened, scope, tool)).toBe(true)
})

it('文件单选与既有会话阅读状态一并清理，其他会话和目标保留', () => {
  const store = useConversationCardState.getState()
  const other = { ...scope, targetId: 'other' }
  store.selectFile(scope, 'result', 'file-a')
  store.selectFile(scope, 'result', 'file-b')
  store.selectFile(other, 'result', 'file-other')
  expect(useConversationCardState.getState().fileSelections).toHaveLength(2)
  store.clearSession(scope.sessionId, scope.targetId)
  expect(useConversationCardState.getState().fileSelections).toEqual([
    { scope: other, resultId: 'result', reference: 'file-other' },
  ])
})


it('从另一窗口恢复单选并按完整作用域隔离，删除会话清理持久选择', () => {
  const store = useConversationCardState.getState()
  store.selectFile(scope, 'result', 'file-a')
  useConversationCardState.setState({ fileSelections: [] })
  store.restoreFileSelection(scope, 'result')
  expect(useConversationCardState.getState().fileSelections).toEqual([{ scope, resultId: 'result', reference: 'file-a' }])
  store.restoreFileSelection({ ...scope, runtimeId: 'other' }, 'result')
  expect(useConversationCardState.getState().fileSelections).toHaveLength(1)
  store.clearSession(scope.sessionId, scope.targetId)
  store.restoreFileSelection(scope, 'result')
  expect(useConversationCardState.getState().fileSelections).toEqual([])
})

afterEach(() => vi.restoreAllMocks())

it('清理会话跳过损坏的选择键，保留其他目标及会话', () => {
  const store = useConversationCardState.getState()
  localStorage.setItem('bibit:file-selection:broken', 'bad')
  store.selectFile(scope, 'result', 'file-a')
  const other = { ...scope, sessionId: 'other' }
  store.selectFile(other, 'result', 'file-b')
  store.clearSession(scope.sessionId, scope.targetId)
  expect(localStorage.getItem(fileSelectionStorageKey(scope, 'result'))).toBeNull()
  expect(localStorage.getItem(fileSelectionStorageKey(other, 'result'))).toBe('file-b')
})

it('存储异常时仍能选择并清理，不因恢复失败丢失当前选择', () => {
  const store = useConversationCardState.getState()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
  store.selectFile(scope, 'result', 'file-a')
  store.restoreFileSelection(scope, 'result')
  expect(useConversationCardState.getState().fileSelections).toEqual([{ scope, resultId: 'result', reference: 'file-a' }])
  store.clearSession(scope.sessionId, scope.targetId)
  expect(useConversationCardState.getState().fileSelections).toEqual([])
})
