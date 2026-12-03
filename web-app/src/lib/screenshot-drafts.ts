import { invoke } from '@tauri-apps/api/core'
import type { Attachment } from '@/types/attachment'

const discarding = new Map<string, Promise<void>>()
const discarded = new Set<string>()
const MAX_DISCARDED_PATHS = 256

function markDiscarded(path: string) {
  discarded.delete(path)
  discarded.add(path)
  if (discarded.size > MAX_DISCARDED_PATHS) discarded.delete(discarded.values().next().value!)
}

/** 仅用于测试隔离；生产调用不会重置。 */
export function resetScreenshotDiscardCache() {
  discarding.clear()
  discarded.clear()
}

export async function discardScreenshotPaths(paths: string[]) {
  const pending = [...new Set(paths)].filter(path => !discarded.has(path))
  if (!pending.length) return
  const fresh = pending.filter(path => !discarding.has(path))
  if (fresh.length) {
    const request = invoke('screenshot_discard', { paths: fresh }).then(() => {
      fresh.forEach(markDiscarded)
    }).finally(() => fresh.forEach(path => discarding.delete(path)))
    fresh.forEach(path => discarding.set(path, request))
  }
  await Promise.all(pending.map(path => discarding.get(path)!))
}

/** 上传后与普通附件一致，Runtime 保留文件；这里只处理本地草稿。 */
export async function discardScreenshotDraft(draft: Attachment) {
  if (draft.path) await discardScreenshotPaths([draft.path])
}
