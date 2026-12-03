import i18n from '@/i18n/setup'
import { isFileSummaryContent } from '@/lib/file-summary'

// 一次性迁移标记：只有整轮扫描成功后才写入；失败时保持缺省，下次启动重试。
export const FILE_SUMMARY_STORAGE_MIGRATION_KEY = 'bibit:file-summary-storage-migration:v1'
const INPUT_PREFIX = 'bibit:session-input:'
const TITLE_PREFIX = 'bibit:session-title:'
const HISTORY_PREFIX = 'bibit:session-history:'
const KNOWLEDGE_PREFIX = 'bibit:session-knowledge:'
const SCOPED_PREFIXES = [INPUT_PREFIX, TITLE_PREFIX, HISTORY_PREFIX, KNOWLEDGE_PREFIX]

const parseRecord = (raw: string | null): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(raw ?? 'null')
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

const derivedFromSummary = (record: Record<string, unknown>, fields: readonly string[]) =>
  fields.some(field => isFileSummaryContent(record[field]))

/**
 * 清除 0.1.28 及更早版本写入普通会话缓存的文件总结原始协议。
 * 只处理严格匹配 `BIBIT_FILE_SUMMARY_V1\n{device_id,path,version}` 的派生记录，
 * 普通草稿、手动标题和其他会话数据保持原样。重复调用在标记存在时直接返回。
 */
export function migrateLegacyFileSummaryStorage(storage: Storage = localStorage): void {
  try {
    if (storage.getItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY) === '1') return
    // 先收集键名，避免遍历中删除/改写导致索引漂移。
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key && SCOPED_PREFIXES.some(prefix => key.startsWith(prefix))) keys.push(key)
    }
    for (const key of keys) {
      const record = parseRecord(storage.getItem(key))
      if (!record) continue
      if (key.startsWith(TITLE_PREFIX)) {
        if (isFileSummaryContent(record.content))
          storage.setItem(key, JSON.stringify({ ...record, content: i18n.t('chat:fileResults.summaryTitle') }))
      } else if (derivedFromSummary(record, ['content', 'originalInput', 'question'])) {
        // 待重试输入、待确认历史操作和知识上下文都以原始协议为正文，整条派生记录已失去安全重放价值。
        storage.removeItem(key)
      }
    }
    storage.setItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY, '1')
  } catch {
    // 迁移失败不阻断会话恢复；未写标记时下一次挂载会重试。
  }
}
