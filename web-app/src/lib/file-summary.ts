import type { ConversationCardScope } from '@/stores/conversation-card-state'
import type { FileReference } from '@/lib/file-results'
import i18n from '@/i18n/setup'

const SUMMARY_PREFIX = 'BIBIT_FILE_SUMMARY_V1\n'

// 严格解析完整总结引用；迁移和编辑防护也复用同一判定，避免宽匹配误伤普通草稿。
export function parseFileSummaryReference(content: string): FileReference | undefined {
  if (!content.startsWith(SUMMARY_PREFIX)) return undefined
  try {
    const reference: unknown = JSON.parse(content.slice(SUMMARY_PREFIX.length))
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return undefined
    const value = reference as Record<string, unknown>
    const fields = ['device_id', 'path', 'version'] as const
    if (Object.keys(value).length !== fields.length || fields.some(field =>
      typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 4096)) return undefined
    const path = value.path as string
    if (!path.startsWith('/') || path.includes('\0') ||
      path.slice(1).split('/').some(part => !part || part === '.' || part === '..')) return undefined
    return { device_id: value.device_id as string, path, version: value.version as string }
  } catch {
    return undefined
  }
}

export const isFileSummaryContent = (content: unknown): content is string =>
  typeof content === 'string' && parseFileSummaryReference(content) !== undefined

// 只转换完整、有效的总结引用；发送与重试使用原协议，普通会话缓存不保存原文。
export function fileSummaryDisplayText(content: string): string {
  const reference = parseFileSummaryReference(content)
  return reference ? i18n.t('chat:fileResults.summaryRequest', { path: reference.path }) : content
}

// 与 useSessionConversation.send 共用生命周期、取消及持久化，不新增提交通道。
export function submitFileSummary(
  current: Pick<ConversationCardScope, 'sessionId' | 'targetId' | 'runtimeId'>,
  scope: ConversationCardScope,
  reference: FileReference,
  send: (content: string, retry: undefined, attachments: [], options: {
    enableKnowledge: boolean; preserveDraft: boolean; messageId: string; requestKind: 'file_summary'
  }) => Promise<unknown>,
): Promise<unknown> {
  if (scope.runtimeId !== 'bianbu' || current.runtimeId !== scope.runtimeId)
    return Promise.reject(new Error(i18n.t('chat:fileResults.summaryRuntimeUnavailable')))
  if (!scope.targetId || !scope.sessionId || current.sessionId !== scope.sessionId || current.targetId !== scope.targetId ||
    !reference.device_id || !reference.version) return Promise.reject(new Error(i18n.t('chat:fileResults.missingScope')))
  return send(SUMMARY_PREFIX + JSON.stringify(reference), undefined, [], {
    enableKnowledge: false, preserveDraft: true, messageId: crypto.randomUUID(), requestKind: 'file_summary',
  })
}
