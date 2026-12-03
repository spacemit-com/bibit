import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useThreads } from '../useThreads'

// Mock the services
vi.mock('@/services/threads', () => ({
  createThread: vi.fn(),
  deleteThread: vi.fn(),
  updateThread: vi.fn(),
}))

// Mock ulid
vi.mock('ulidx', () => ({
  ulid: vi.fn(() => 'test-ulid-123'),
}))

// Mock fzf
vi.mock('fzf', () => ({
  Fzf: vi.fn(() => ({
    find: vi.fn(() => []),
  })),
}))
global.__TAURI_INTERNALS__ = {
  plugins: {
    path: {
      sep: '/',
    },
  },
}

describe('useThreads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Reset Zustand store
    act(() => {
      useThreads.setState({
        threads: {},
        currentThreadId: undefined,
        searchIndex: null,
      })
    })
  })

  it('should initialize with default state', () => {
    const { result } = renderHook(() => useThreads())

    expect(result.current.threads).toEqual({})
    expect(result.current.currentThreadId).toBeUndefined()
    expect(result.current.getCurrentThread()).toBeUndefined()
  })

  it('should set threads', () => {
    const { result } = renderHook(() => useThreads())

    const threads = [
      { id: 'thread1', title: 'Thread 1', messages: [] },
      { id: 'thread2', title: 'Thread 2', messages: [] },
    ]

    act(() => {
      result.current.setThreads(threads)
    })

    expect(Object.keys(result.current.threads)).toHaveLength(2)
    expect(result.current.threads['thread1']).toEqual(threads[0])
    expect(result.current.threads['thread2']).toEqual(threads[1])
  })
  it('should set threads with cortex model migrated', () => {
    const { result } = renderHook(() => useThreads())

    const threads = [
      {
        id: 'thread1',
        title: 'Thread 1',
        messages: [],
        model: { provider: 'llama.cpp', id: 'thread1:free' },
      },
      {
        id: 'thread2',
        title: 'Thread 2',
        messages: [],
        model: { provider: 'llama.cpp', id: 'thread2:test' },
      },
    ]

    act(() => {
      result.current.setThreads(threads)
    })

    expect(Object.keys(result.current.threads)).toHaveLength(2)
    expect(result.current.threads['thread1'].model.id).toEqual('thread1/free')
    expect(result.current.threads['thread1'].model.provider).toEqual('llamacpp')
    expect(result.current.threads['thread2'].model.id).toEqual('thread2/test')
    expect(result.current.threads['thread2'].model.provider).toEqual('llamacpp')
  })

  it('should set current thread ID', () => {
    const { result } = renderHook(() => useThreads())

    act(() => {
      result.current.setCurrentThreadId('thread-123')
    })

    expect(result.current.currentThreadId).toBe('thread-123')
  })

  it('should get current thread', () => {
    const { result } = renderHook(() => useThreads())

    const thread = { id: 'thread1', title: 'Thread 1', messages: [] }

    act(() => {
      result.current.setThreads([thread])
      result.current.setCurrentThreadId('thread1')
    })

    expect(result.current.getCurrentThread()).toEqual(thread)
  })

  it('should return undefined when getting current thread with no ID', () => {
    const { result } = renderHook(() => useThreads())

    expect(result.current.getCurrentThread()).toBeUndefined()
  })

  it('should get thread by ID', () => {
    const { result } = renderHook(() => useThreads())

    const thread = { id: 'thread1', title: 'Thread 1', messages: [] }

    act(() => {
      result.current.setThreads([thread])
    })

    expect(result.current.getThreadById('thread1')).toEqual(thread)
    expect(result.current.getThreadById('nonexistent')).toBeUndefined()
  })

  it('should delete thread', async () => {
    const { result } = renderHook(() => useThreads())

    const threads = [
      { id: 'thread1', title: 'Thread 1', messages: [] },
      { id: 'thread2', title: 'Thread 2', messages: [] },
    ]

    act(() => {
      result.current.setThreads(threads)
    })

    expect(Object.keys(result.current.threads)).toHaveLength(2)

    await act(async () => {
      await result.current.deleteThread('thread1')
    })

    expect(Object.keys(result.current.threads)).toHaveLength(1)
    expect(result.current.threads['thread1']).toBeUndefined()
    expect(result.current.threads['thread2']).toBeDefined()
  })

  it('删除单个会话时置顶键一并清掉，不依赖内存里的置顶映射（BIT-NAV-02）', async () => {
    const { result } = renderHook(() => useThreads())

    act(() => {
      result.current.setThreads([
        { id: 'thread1', title: 'Thread 1', updated: 2, metadata: { targetId: 'target-a' } },
        { id: 'thread2', title: 'Thread 2', updated: 1, metadata: { targetId: 'target-a' } },
      ] as Thread[])
    })
    act(() => {
      result.current.togglePin('thread1')
    })
    expect(localStorage.getItem('bibit:session-pin:["target-a","thread1"]')).toBe('true')

    // 清键发生在删除之后、identity 早退之前：这里把内存映射先抹掉，模拟「删除期间
    // 恰好有一次刷新」，旧实现（只有 pinned[id] 为真才清键）会留下本地键。
    act(() => {
      useThreads.setState({ pinned: {} })
    })
    await act(async () => {
      await result.current.deleteThread('thread1')
    })

    expect(useThreads.getState().threads['thread1']).toBeUndefined()
    expect(localStorage.getItem('bibit:session-pin:["target-a","thread1"]')).toBeNull()
    expect(useThreads.getState().pinned).toEqual({})
  })

  it('should rename thread', () => {
    const { result } = renderHook(() => useThreads())

    const thread = { id: 'thread1', title: 'Original Title', messages: [] }

    act(() => {
      result.current.setThreads([thread])
    })

    act(() => {
      result.current.renameThread('thread1', 'New Title')
    })

    expect(result.current.threads['thread1'].title).toBe('New Title')
  })

  it('should toggle favorite', () => {
    const { result } = renderHook(() => useThreads())

    const thread = {
      id: 'thread1',
      title: 'Thread 1',
      messages: [],
      starred: false,
    }

    act(() => {
      result.current.setThreads([thread])
    })

    act(() => {
      result.current.toggleFavorite('thread1')
    })

    // Just test that the toggle function exists and can be called
    expect(typeof result.current.toggleFavorite).toBe('function')
  })

  it('should get favorite threads', () => {
    const { result } = renderHook(() => useThreads())

    // Just test that the function exists
    expect(typeof result.current.getFavoriteThreads).toBe('function')
    const favorites = result.current.getFavoriteThreads()
    expect(Array.isArray(favorites)).toBe(true)
  })

  it('置顶写入本地并能在列表重载后保持，取消置顶会清掉本地键（BIT-NAV-02）', () => {
    const { result } = renderHook(() => useThreads())
    const reload = () =>
      [
        { id: 'a', title: 'A', updated: 2, metadata: { targetId: 'target-a' } },
        { id: 'b', title: 'B', updated: 1, metadata: { targetId: 'target-a' } },
      ] as Thread[]

    act(() => {
      result.current.setThreads(reload())
    })
    act(() => {
      result.current.togglePin('a')
    })

    expect(useThreads.getState().pinned.a).toBe(true)
    expect(localStorage.getItem('bibit:session-pin:["target-a","a"]')).toBe('true')

    // 重启后 Runtime 回来的会话数据不带置顶，必须从本地读回来。
    act(() => {
      useThreads.setState({ threads: {}, pinned: {} })
    })
    act(() => {
      useThreads.getState().setThreads(reload())
    })
    expect(useThreads.getState().pinned).toEqual({ a: true })

    act(() => {
      useThreads.getState().togglePin('a')
    })
    expect(useThreads.getState().pinned).toEqual({})
    expect(localStorage.getItem('bibit:session-pin:["target-a","a"]')).toBeNull()
  })

  it('should delete all threads', () => {
    const { result } = renderHook(() => useThreads())

    const threads = [
      { id: 'thread1', title: 'Thread 1', messages: [] },
      { id: 'thread2', title: 'Thread 2', messages: [] },
    ]

    act(() => {
      result.current.setThreads(threads)
    })

    expect(Object.keys(result.current.threads)).toHaveLength(2)

    act(() => {
      result.current.deleteAllThreads()
    })

    expect(result.current.threads).toEqual({})
  })

  it('删除全部会话不受置顶影响：置顶的照样删掉，本地键一并清掉（BIT-NAV-02）', () => {
    const { result } = renderHook(() => useThreads())

    act(() => {
      result.current.setThreads([
        { id: 'pinned', title: 'Pinned', updated: 2, metadata: { targetId: 'target-a' } },
        { id: 'other', title: 'Other', updated: 1, metadata: { targetId: 'target-a' } },
      ] as Thread[])
    })
    act(() => {
      result.current.togglePin('pinned')
    })
    expect(localStorage.getItem('bibit:session-pin:["target-a","pinned"]')).toBe('true')

    act(() => {
      useThreads.getState().deleteAllThreads()
    })

    // 置顶是本地偏好，不能像 isFavorite 那样把条目从「删除全部」的范围里排掉。
    expect(useThreads.getState().threads).toEqual({})
    expect(useThreads.getState().pinned).toEqual({})
    // 键不删的话，下次同名会话回来会带着旧置顶。
    expect(localStorage.getItem('bibit:session-pin:["target-a","pinned"]')).toBeNull()
  })

  it('should unstar all threads', () => {
    const { result } = renderHook(() => useThreads())

    // Just test that the function exists and can be called
    expect(typeof result.current.unstarAllThreads).toBe('function')

    act(() => {
      result.current.unstarAllThreads()
    })

    // Function executed without error
    expect(true).toBe(true)
  })

  it('should filter threads by search term', () => {
    const { result } = renderHook(() => useThreads())

    // Just test that the function exists
    expect(typeof result.current.getFilteredThreads).toBe('function')
    const filtered = result.current.getFilteredThreads('test')
    expect(Array.isArray(filtered)).toBe(true)
  })

  it('should return all threads when no search term', () => {
    const { result } = renderHook(() => useThreads())

    const threads = [
      { id: 'thread1', title: 'Thread 1', messages: [] },
      { id: 'thread2', title: 'Thread 2', messages: [] },
    ]

    act(() => {
      result.current.setThreads(threads)
    })

    const filtered = result.current.getFilteredThreads('')
    expect(filtered).toHaveLength(2)
  })
})
