import { create } from 'zustand'
import { emitTo } from '@tauri-apps/api/event'
import { ulid } from 'ulidx'
import { getServiceHub } from '@/hooks/useServiceHub'
import { Fzf } from 'fzf'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import { useAgentMode } from '@/hooks/useAgentMode'
import { ExtensionManager } from '@/lib/extension'
import { ExtensionTypeEnum, VectorDBExtension } from '@janhq/core'
import { useChatSessions } from '@/stores/chat-session-store'
import { useAppState } from '@/hooks/useAppState'
import { useRuntimeStore } from '@/stores/runtime-store'
import { useConversationCardState } from '@/stores/conversation-card-state'
import i18n from '@/i18n/setup'
import { readSessionPin, sessionPinTarget, writeSessionPin } from '@/lib/session-pin'
import { isPlatformTauri } from '@/lib/platform/utils'

const notifyDeletedSession = (sessionId: string, targetId?: string) => {
  if (!isPlatformTauri()) return
  void emitTo('voice-overlay', 'conversation-thread-deleted', { sessionId, targetId })
    .catch(error => console.error('Failed to notify overlay of deleted session:', error))
  void emitTo('main', 'conversation-thread-deleted', { sessionId, targetId })
    .catch(error => console.error('Failed to notify main window of deleted session:', error))
}

type ThreadState = {
  threads: Record<string, Thread>
  isLoadingThreads: boolean
  setThreadsLoading: (loading: boolean) => void
  currentThreadId?: string
  currentThreadTargetId?: string
  getCurrentThread: () => Thread | undefined
  setThreads: (threads: Thread[]) => void
  getFavoriteThreads: () => Thread[]
  /** 置顶会话（BIT-NAV-02）：id → true，权威来源是 localStorage，见 lib/session-pin。 */
  pinned: Record<string, boolean>
  togglePin: (threadId: string) => void
  getThreadById: (threadId: string) => Thread | undefined
  toggleFavorite: (threadId: string) => void
  deleteThread: (threadId: string) => Promise<void>
  renameThread: (threadId: string, newTitle: string) => void
  deleteAllThreads: () => void
  clearAllThreads: () => void
  unstarAllThreads: () => void
  setCurrentThreadId: (threadId?: string) => void
  createThread: (
    model: ThreadModel,
    title?: string,
    isTemporary?: boolean,
    expectedTargetId?: string
  ) => Promise<Thread>
  updateCurrentThreadModel: (model: ThreadModel) => void
  getFilteredThreads: (searchTerm: string) => Thread[]
  updateThreadTimestamp: (threadId: string) => void
  updateThread: (threadId: string, updates: Partial<Thread>) => void
  searchIndex: Fzf<Thread[]> | null
}

/**
 * 标题索引。`casing: 'case-insensitive'` 是刻意的：fzf 默认的 smart-case 会让
 * 「Runtime」这类带大写字母的查询变成大小写敏感，用户输入 bibit 就搜不到 Bibit。
 * 索引在 8 处构建，规则只能有一份。
 */
const titleSearchIndex = (threads: Thread[]) =>
  new Fzf<Thread[]>(threads, {
    selector: (item: Thread) => item.title ?? '',
    casing: 'case-insensitive',
  })

// Helper function to clean up vector DB collection for a thread
const cleanupVectorDB = async (threadId: string) => {
  try {
    const vec = ExtensionManager.getInstance().get<VectorDBExtension>(
      ExtensionTypeEnum.VectorDB
    )
    if (vec?.deleteCollection) {
      await vec.deleteCollection(`attachments_${threadId}`)
    }
  } catch (e) {
    console.warn(
      `[Threads] Failed to delete vector DB collection for thread ${threadId}:`,
      e
    )
  }
}

export const useThreads = create<ThreadState>()((set, get) => ({
  threads: {},
  isLoadingThreads: true,
  setThreadsLoading: (loading) => set({ isLoadingThreads: loading }),
  searchIndex: null,
  pinned: {},
  setThreads: (threads) => {
    const threadMap = threads.reduce(
      (acc: Record<string, Thread>, thread) => {
        acc[thread.id] = {
          ...thread,
          model: thread.model
            ? {
                provider:
                  thread.model?.provider?.replace('llama.cpp', 'llamacpp') ??
                  'llamacpp',
                // Cortex migration: take first two parts of the ID (the last is file name which is not needed)
                id:
                  thread.model?.provider === 'llama.cpp' ||
                  thread.model?.provider === 'llamacpp'
                    ? thread.model?.id
                        ?.split(':')
                        .slice(0, 2)
                        .join(getServiceHub().path().sep())
                    : thread.model?.id,
              }
            : undefined,
        }
        return acc
      },
      {} as Record<string, Thread>
    )
    // Filter out threads without valid titles for search index
    const filteredForSearch = Object.values(threadMap).filter(
      (t) => t.id !== TEMPORARY_CHAT_ID && t.title
    )

    set((state) => {
      // 置顶状态不在 Runtime 的会话数据里，必须按 (targetId, sessionId) 从本地读回来，
      // 否则重启（或每次摘要刷新重建列表）都会把置顶丢掉。setThreads 也会被按
      // target 过滤后的子集调用，所以只覆盖这次带回来的会话，别清掉别的 target 的置顶。
      // 不在这里剪枝孤儿键：Runtime 侧消失的会话会带走自己的键没有用户可见影响
      // （会话 id 不复用），显式删除的三条路径（deleteThread / deleteAllThreads /
      // clearAllThreads）已经各自清键。
      const pinned = { ...state.pinned }
      for (const thread of Object.values(threadMap)) {
        if (readSessionPin(sessionPinTarget(thread.metadata?.targetId as string | undefined), thread.id)) {
          pinned[thread.id] = true
        } else {
          delete pinned[thread.id]
        }
      }
      return {
        threads: threadMap,
        searchIndex: titleSearchIndex(filteredForSearch),
        pinned,
      }
    })
  },
  getFilteredThreads: (searchTerm: string) => {
    const { threads, searchIndex } = get()

    // Filter out temporary chat from all operations
    const filteredThreadsValues = Object.values(threads).filter(
      (t) => t.id !== TEMPORARY_CHAT_ID
    )

    // If no search term, return all threads
    if (!searchTerm) {
      // return all threads
      return filteredThreadsValues
    }

    let currentIndex = searchIndex
    if (!currentIndex?.find) {
      currentIndex = titleSearchIndex(filteredThreadsValues.filter(t => t.title))
      set({ searchIndex: currentIndex })
    }

    // Use the index to search and return matching threads
    const fzfResults = currentIndex.find(searchTerm)
    return fzfResults.map(
      (result: { item: Thread; positions: Set<number> }) => {
        const thread = result.item // Fzf stores the original item here

        return {
          ...thread,
          title: thread.title, // Override title with highlighted version
        }
      }
    )
  },
  toggleFavorite: (threadId) => {
    set((state) => {
      getServiceHub()
        .threads()
        .updateThread({
          ...state.threads[threadId],
          isFavorite: !state.threads[threadId].isFavorite,
        })
      return {
        threads: {
          ...state.threads,
          [threadId]: {
            ...state.threads[threadId],
            isFavorite: !state.threads[threadId].isFavorite,
            updated: Date.now() / 1000,
          },
        },
      }
    })
  },
  deleteThread: async (threadId) => {
    const thread = get().threads[threadId]
    if (!thread) return
    const targetId = thread.metadata?.targetId as string | undefined
    await getServiceHub().threads().deleteThread(
      threadId,
      targetId
    )
    notifyDeletedSession(threadId, targetId)
    // 会话已经删了，置顶键也要跟着删——与 deleteAllThreads / clearAllThreads 同一口径：
    // 不看内存里的 pinned（刷新可能已把它换过引用），也不依赖下面那次 identity 早退。
    writeSessionPin(sessionPinTarget(targetId), threadId, false)
    if (get().threads[threadId] !== thread) return

    useConversationCardState.getState().clearSession(threadId, thread.metadata?.targetId as string | undefined)

    useAgentMode.getState().removeThread(threadId)
    useChatSessions.getState().removeSession(threadId)
    useAppState.getState().clearThreadState(threadId)
    await cleanupVectorDB(threadId)
    set((state) => {
      const remainingThreads = { ...state.threads }
      delete remainingThreads[threadId]
      const pinned = { ...state.pinned }
      // 只删内存映射不够：下次 setThreads 会按本地键把置顶读回来，所以键在上面已经删掉。
      delete pinned[threadId]
      return {
        threads: remainingThreads,
        pinned,
        searchIndex: titleSearchIndex(
          Object.values(remainingThreads).filter(
            (t) => t.id !== TEMPORARY_CHAT_ID && t.title
          )
        ),
      }
    })
  },
  deleteAllThreads: () => {
    set((state) => {
      const allThreadIds = Object.keys(state.threads)

      const threadsToKeepIds = allThreadIds.filter(
        (threadId) => state.threads[threadId].isFavorite
      )
      const threadsToDeleteIds = allThreadIds.filter(
        (threadId) => !state.threads[threadId].isFavorite
      )

      // Delete threads and clean up their vector DB collections
      threadsToDeleteIds.forEach((threadId) => {
        cleanupVectorDB(threadId)
        const targetId = state.threads[threadId]?.metadata?.targetId as string | undefined
        // 「删除所有会话」是删干净：置顶（本地偏好）不能把条目从删除范围里排掉，
        // 但键要跟着删，否则下次同名会话回来会带着旧置顶。
        writeSessionPin(sessionPinTarget(targetId), threadId, false)
        void getServiceHub().threads().deleteThread(threadId, targetId)
          .then(() => {
            useConversationCardState.getState().clearSession(threadId, targetId)
            notifyDeletedSession(threadId, targetId)
          })
          .catch((error: unknown) => console.error('Failed to delete thread', error))
      })

      const remainingThreads = threadsToKeepIds.reduce(
        (acc, threadId) => {
          acc[threadId] = state.threads[threadId]
          return acc
        },
        {} as Record<string, Thread>
      )
      const pinned = Object.keys(state.pinned).reduce(
        (acc, threadId) => {
          if (remainingThreads[threadId]) acc[threadId] = true
          return acc
        },
        {} as Record<string, boolean>
      )

      return {
        threads: remainingThreads,
        pinned,
        searchIndex: titleSearchIndex(
          Object.values(remainingThreads).filter(
            (t) => t.id !== TEMPORARY_CHAT_ID && t.title
          )
        ),
      }
    })
  },
  clearAllThreads: () => {
    set((state) => {
      const allThreadIds = Object.keys(state.threads)

      allThreadIds.forEach((threadId) => {
        useAgentMode.getState().removeThread(threadId)
        useChatSessions.getState().removeSession(threadId)
        useAppState.getState().clearThreadState(threadId)
        cleanupVectorDB(threadId)
        const targetId = state.threads[threadId]?.metadata?.targetId as string | undefined
        writeSessionPin(sessionPinTarget(targetId), threadId, false)
        void getServiceHub().threads().deleteThread(threadId, targetId)
          .then(() => {
            useConversationCardState.getState().clearSession(threadId, targetId)
            notifyDeletedSession(threadId, targetId)
          })
          .catch((error: unknown) => console.error('Failed to delete thread', error))
      })

      return {
        threads: {},
        pinned: {},
        currentThreadId: undefined,
        searchIndex: titleSearchIndex([]),
      }
    })
  },
  unstarAllThreads: () => {
    set((state) => {
      const updatedThreads = Object.keys(state.threads).reduce(
        (acc, threadId) => {
          acc[threadId] = {
            ...state.threads[threadId],
            isFavorite: false,
          }
          return acc
        },
        {} as Record<string, Thread>
      )
      Object.values(updatedThreads).forEach((thread) => {
        getServiceHub()
          .threads()
          .updateThread({ ...thread, isFavorite: false })
      })
      return { threads: updatedThreads }
    })
  },
  getFavoriteThreads: () => {
    return Object.values(get().threads).filter((thread) => thread.isFavorite)
  },
  togglePin: (threadId) => {
    set((state) => {
      const thread = state.threads[threadId]
      if (!thread) return state
      const next = !state.pinned[threadId]
      // 先落盘再改内存：localStorage 是置顶的权威来源，反过来写会出现「界面置顶了、
      // 重启就没了」的假成功。存储不可用时下面仍按本次意图更新，本次界面能立刻反映
      // 点击，但下一次 setThreads 回填会按「读不到置顶」把它抹掉——存储不可用是系统
      // 边界，不做额外兜底（隐私模式/配额满没有可用的恢复动作）。
      writeSessionPin(
        sessionPinTarget(thread.metadata?.targetId as string | undefined),
        threadId,
        next
      )
      const pinned = { ...state.pinned }
      if (next) pinned[threadId] = true
      else delete pinned[threadId]
      return { pinned }
    })
  },
  getThreadById: (threadId: string) => {
    return get().threads[threadId]
  },
  setCurrentThreadId: (threadId) => {
    if (threadId !== get().currentThreadId) set({ currentThreadId: threadId })
  },
  createThread: async (
    model,
    title,
    isTemporary,
    expectedTargetId
  ) => {
    const runtime = useRuntimeStore.getState()
    const sourceEpoch = runtime.runtimeEpoch
    const sourceRuntimeId = runtime.runtimeId
    const selectedTargetId = get().currentThreadTargetId
    const newThread: Thread = {
      id: isTemporary ? TEMPORARY_CHAT_ID : ulid(),
      // ponytail: 默认标题按创建时的语言落库，切语言后老会话标题不变；
      // 要根治得改成"标题留空 + 渲染方兜底 common:newThread"。
      title:
        title ??
        (isTemporary
          ? i18n.t('common:temporaryChat')
          : i18n.t('common:newThread')),
      model,
      updated: Date.now() / 1000,
      ...(model.provider === 'runtime' && {
        metadata: { agentId: model.id, ...((expectedTargetId ?? get().currentThreadTargetId) && { targetId: expectedTargetId ?? get().currentThreadTargetId }) },
      }),
      ...(isTemporary && {
        metadata: { isTemporary: true },
      }),
    }
    return await getServiceHub()
      .threads()
      .createThread(newThread)
      .then((createdThread) => {
        if (model.provider === 'runtime' && runtime.capabilities.sessionEvents) {
          const current = useRuntimeStore.getState()
          if (current.runtimeEpoch !== sourceEpoch || current.runtimeId !== sourceRuntimeId ||
            (get().currentThreadTargetId !== selectedTargetId && get().currentThreadTargetId !== createdThread.metadata?.targetId)) {
            // 创建已在原目标完成，返回结果供调用者保存首条输入，但不污染当前目标列表。
            return createdThread
          }
        }
        set((state) => {
          // Get all existing threads as an array
          const existingThreads = Object.values(state.threads)

          // Create new array with the new thread at the beginning
          const reorderedThreads = [createdThread, ...existingThreads]

          // Use setThreads to handle proper ordering (this will assign order 1, 2, 3...)
          get().setThreads(reorderedThreads)

          return {
            currentThreadId: createdThread.id,
          }
        })
        return createdThread
      })
  },
  updateCurrentThreadModel: (model) => {
    set((state) => {
      if (!state.currentThreadId) return { ...state }
      const currentThread = state.getCurrentThread()
      if (currentThread)
        getServiceHub()
          .threads()
          .updateThread({ ...currentThread, model })
      return {
        threads: {
          ...state.threads,
          [state.currentThreadId as string]: {
            ...state.threads[state.currentThreadId as string],
            model,
          },
        },
      }
    })
  },
  renameThread: (threadId, newTitle) => {
    set((state) => {
      const thread = state.threads[threadId]
      if (!thread) return state
      const updatedThread = {
        ...thread,
        title: newTitle,
        updated: Date.now() / 1000,
        metadata: { ...thread.metadata, titleSetManually: true },
      }
      getServiceHub().threads().updateThread(updatedThread) // External call, order is fine
      const newThreads = { ...state.threads, [threadId]: updatedThread }
      return {
        threads: newThreads,
        searchIndex: titleSearchIndex(
          Object.values(newThreads).filter((t) => t.id !== TEMPORARY_CHAT_ID && t.title)
        ),
      }
    })
  },
  getCurrentThread: () => {
    const { currentThreadId, threads } = get()
    return currentThreadId ? threads[currentThreadId] : undefined
  },
  updateThreadTimestamp: (threadId) => {
    set((state) => {
      const thread = state.threads[threadId]
      if (!thread) return state

      // Update the thread with new timestamp and set it to order 1 (top)
      const updatedThread = {
        ...thread,
        updated: Date.now() / 1000,
      }

      // Update all other threads to increment their order by 1
      const updatedThreads = { ...state.threads }
      updatedThreads[threadId] = updatedThread

      // Update the backend for the main thread
      getServiceHub().threads().updateThread(updatedThread)

      return {
        threads: updatedThreads,
        searchIndex: titleSearchIndex(
          Object.values(updatedThreads).filter(
            (t) => t.id !== TEMPORARY_CHAT_ID && t.title
          )
        ),
      }
    })
  },
  updateThread: (threadId, updates) => {
    set((state) => {
      const thread = state.threads[threadId]
      if (!thread) return state

      const updatedThread = {
        ...thread,
        ...updates,
        updated: Date.now() / 1000,
      }

      getServiceHub().threads().updateThread(updatedThread)

      const newThreads = { ...state.threads, [threadId]: updatedThread }
      return {
        threads: newThreads,
        searchIndex: titleSearchIndex(
          Object.values(newThreads).filter((t) => t.id !== TEMPORARY_CHAT_ID && t.title)
        ),
      }
    })
  },
}))
