/**
 * 置顶会话（BIT-NAV-02）的持久化位置。
 *
 * 置顶是纯本地 UI 偏好：规格只要求「置顶项在会话列表中优先展示」，没有跨端同步要求。
 * Runtime 侧的会话更新只认标题——`services/threads/default.ts` 的 `updateThread` 在
 * Runtime 模式下写完标题就 return，`is_favorite` 根本不会落库，所以置顶必须自己存。
 *
 * 存法与已读水位（`useSessionReadState`）、手工标题（`session-title.ts`）一致：
 * `localStorage` + 按 (targetId, sessionId) 分区的 JSON 键，避免多 Runtime 目标互相覆盖。
 */
const key = (targetId: string, sessionId: string) =>
  `bibit:session-pin:${JSON.stringify([targetId, sessionId])}`

/** 没有 targetId 的会话（旧数据）统一落在空 target 分区，仍然可置顶。 */
export const sessionPinTarget = (targetId?: string) => targetId ?? ''

export function readSessionPin(targetId: string, sessionId: string): boolean {
  try {
    return localStorage.getItem(key(targetId, sessionId)) === 'true'
  } catch {
    return false
  }
}

export function writeSessionPin(
  targetId: string,
  sessionId: string,
  pinned: boolean
): void {
  try {
    if (pinned) localStorage.setItem(key(targetId, sessionId), 'true')
    else localStorage.removeItem(key(targetId, sessionId))
  } catch {
    // 存储不可用（隐私模式、配额满）只影响下次启动的记忆，不该让本次点击失败。
  }
}

/**
 * 会话列表共用的排序口径（BIT-NAV-02）：置顶优先，其余仍按最近更新倒序。
 *
 * 三处会话列表（左侧列表、状态弹窗的会话列表、浮窗会话切换器）都取同一份 `pinned`，
 * 排序规则只留这一份——分别写一遍必然会出现「左边置顶了、弹窗里还是按时间排」。
 */
export const byPinnedThenUpdated =
  (pinned: Record<string, boolean>) =>
  (
    left: { id: string; updated?: number },
    right: { id: string; updated?: number }
  ) =>
    Number(Boolean(pinned[right.id])) - Number(Boolean(pinned[left.id])) ||
    (right.updated || 0) - (left.updated || 0)
