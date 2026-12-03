import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  byPinnedThenUpdated,
  readSessionPin,
  sessionPinTarget,
  writeSessionPin,
} from '../session-pin'

describe('session-pin — BIT-NAV-02 置顶的本地持久化', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('置顶写盘后能读回来，取消置顶要连键一起删掉', () => {
    writeSessionPin('target-a', 's1', true)
    expect(readSessionPin('target-a', 's1')).toBe(true)
    expect(localStorage.getItem('bibit:session-pin:["target-a","s1"]')).toBe('true')

    writeSessionPin('target-a', 's1', false)
    expect(readSessionPin('target-a', 's1')).toBe(false)
    // 只删内存标记的话，下次启动读到旧键会「复活」置顶。
    expect(localStorage.getItem('bibit:session-pin:["target-a","s1"]')).toBeNull()
  })

  it('按 Runtime 目标分区：同名会话在别的目标下不算置顶', () => {
    writeSessionPin('target-a', 's1', true)
    expect(readSessionPin('target-b', 's1')).toBe(false)
  })

  it('键里保留原始 id，会话 id 带冒号也不会与别的组合串台', () => {
    writeSessionPin('a', 'b:c', true)
    expect(readSessionPin('a', 'b:c')).toBe(true)
    expect(readSessionPin('a:b', 'c')).toBe(false)
  })

  it('存储不可用时读成未置顶、写入不抛出', () => {
    const getItem = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('denied')
      })
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('denied')
      })

    expect(readSessionPin('t', 's')).toBe(false)
    expect(() => writeSessionPin('t', 's', true)).not.toThrow()

    getItem.mockRestore()
    setItem.mockRestore()
  })

  it('没有 targetId 的旧会话落在空 target 分区，仍然可以置顶', () => {
    expect(sessionPinTarget(undefined)).toBe('')
    writeSessionPin(sessionPinTarget(undefined), 'legacy', true)
    expect(readSessionPin('', 'legacy')).toBe(true)
  })

  it('排序口径：置顶优先，其余仍按最近更新倒序', () => {
    const threads = [
      { id: 'newest', updated: 300 },
      { id: 'pinned', updated: 100 },
      { id: 'middle', updated: 200 },
    ]
    expect([...threads].sort(byPinnedThenUpdated({ pinned: true })).map(t => t.id)).toEqual([
      'pinned',
      'newest',
      'middle',
    ])
    // 没有置顶时退化成原来的纯时间序，别把既有排序改坏。
    expect([...threads].sort(byPinnedThenUpdated({})).map(t => t.id)).toEqual([
      'newest',
      'middle',
      'pinned',
    ])
  })
})
