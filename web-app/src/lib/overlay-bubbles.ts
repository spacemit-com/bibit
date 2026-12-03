import { parseFileResults, type FileResults } from '@/lib/file-results'
import type { RuntimeToolData } from '@/lib/runtime-contract'
import type { UIMessage } from 'ai'
import { extractFilesFromPrompt } from '@/lib/fileMetadata'
import { fileSummaryDisplayText } from '@/lib/file-summary'

/** 一串气泡最多保留几条消息；超窗时从最近的用户发言处截断，保证串首是「用户说」。 */
export const OVERLAY_BUBBLE_LIMIT = 8

/**
 * 取当前这一串气泡要渲染的消息。
 *
 * 裁决（B5b）要的是 Siri 式的临时气泡流，不是会话回放：串尾总在最新一条上，
 * 且必须从用户发言开始，否则读者会看到一段没有问题的回答。
 */
export function overlayBubbleMessages(
  messages: readonly UIMessage[],
  limit: number = OVERLAY_BUBBLE_LIMIT
): UIMessage[] {
  if (messages.length <= limit) return [...messages]
  let start = messages.length - limit
  while (start > 0 && messages[start].role !== 'user') start -= 1
  return messages.slice(start)
}

/**
 * 气泡里显示的文字。
 *
 * 用户气泡去掉附件元数据块（那是给模型的机器可读尾巴，不是用户说的话）；
 * 助手气泡按原样交给 Markdown 渲染。思考/工具/任务卡片不进气泡——气泡承载的是对话本身。
 */
export function overlayBubbleText(message: UIMessage): string {
  const chunks: string[] = []
  for (const part of message.parts ?? []) {
    if ((part as { type?: string }).type !== 'text') continue
    const text = (part as { text?: string }).text ?? ''
    if (!text.trim()) continue
    chunks.push(message.role === 'user' ? extractFilesFromPrompt(fileSummaryDisplayText(text)).cleanPrompt : text)
  }
  return chunks.join('\n\n').trim()
}

/** 浮窗复用同一消息里的标准结果，不查询工具或后端。 */
export function overlayFileResults(message: UIMessage): { id: string; result: FileResults }[] {
  if (message.role !== 'assistant') return []
  return message.parts.flatMap(part => {
    if (part.type !== 'data-runtime-tool') return []
    const data = (part as { data: RuntimeToolData }).data
    const result = data?.status === 'completed' ? parseFileResults(data.result) : undefined
    return result ? [{ id: JSON.stringify([message.id, data.toolCallId]), result }] : []
  })
}
