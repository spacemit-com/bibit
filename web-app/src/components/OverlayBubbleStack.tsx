import { FileResultsCard } from '@/components/FileResultsCard'
import { GeneratedFilesCard } from '@/components/GeneratedFilesCard'
import type { GeneratedFile } from '@/lib/generated-files'
import type { ConversationCardScope } from '@/stores/conversation-card-state'
import { useEffect, useMemo, useRef } from 'react'
import type { ChatStatus, UIMessage } from 'ai'
import { RenderMarkdown } from '@/containers/RenderMarkdown'
import { overlayBubbleMessages, overlayBubbleText, overlayFileResults } from '@/lib/overlay-bubbles'
import { useTranslation } from '@/i18n/react-i18next-compat'

type OverlayBubbleStackProps = {
  messages: readonly UIMessage[]
  status: ChatStatus
  className?: string
  scope?: ConversationCardScope
}

/**
 * 语音浮窗的对话区：把这一轮的问答渲染成一串气泡（用户右、助手左），
 * 而不是把整段会话连任务卡片、操作栏一起搬进浮窗。
 *
 * 助手气泡只看 `data-message-role`——浮窗壳层在 index.css 里按这个属性给它实色底，
 * 与主窗口消息列表用的是同一条规则，两处观感不会分叉。
 */
export function OverlayBubbleStack({ messages, status, className, scope }: OverlayBubbleStackProps) {
  const { t } = useTranslation()
  const scroller = useRef<HTMLDivElement | null>(null)
  const content = useRef<HTMLDivElement | null>(null)
  const bubbles = useMemo(
    () =>
      overlayBubbleMessages(messages)
        .map((message) => ({
          id: message.id,
          role: message.role,
          text: overlayBubbleText(message),
          files: overlayFileResults(message),
          generatedFiles: ((message.metadata as { generatedFiles?: GeneratedFile[] } | undefined)?.generatedFiles ?? []),
          resourceBaseUrl: (message.metadata as { resourceBaseUrl?: string } | undefined)?.resourceBaseUrl,
          scope: (message.metadata as { conversationCardScope?: ConversationCardScope } | undefined)?.conversationCardScope ?? scope,
        }))
        .filter((bubble) => bubble.text.length > 0 || bubble.files.length > 0 || bubble.generatedFiles.length > 0),
    [messages, scope]
  )
  const streaming = status === 'streaming' || status === 'submitted'

  const tail = bubbles.at(-1)

  // 气泡是流式长出来的：每一帧都贴底，读者才不用追着滚动条跑。
  useEffect(() => {
    const element = scroller.current
    if (!element) return
    element.scrollTop = element.scrollHeight
  }, [tail?.text, tail?.files, tail?.generatedFiles, bubbles.length])

  // 生成文件卡片在检测完成/展开时高度会变化，且不经过 props；
  // 观察内容实际高度，继续沿用同一套“最新内容贴底”策略。
  useEffect(() => {
    const element = scroller.current
    const target = content.current
    if (!element || !target || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      element.scrollTop = element.scrollHeight
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={scroller}
      data-testid="overlay-bubble-stack"
      data-bubble-count={bubbles.length}
      className={[
        'absolute inset-0 flex flex-col overflow-y-auto px-1 py-2',
        className ?? '',
      ].join(' ')}
    >
      <div ref={content} className="mt-auto flex shrink-0 flex-col gap-2">
        {bubbles.length === 0 && (
          <div
            data-testid="overlay-empty-state"
            className="mx-2 mb-2 rounded-xl border border-border/60 bg-background/40 px-4 py-4 text-center shadow-sm"
          >
            <h2 className="text-sm font-semibold tracking-tight">
              {t('chat:voiceOverlayEmptyTitle')}
            </h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t('chat:voiceOverlayEmptyHint')}
            </p>
          </div>
        )}
        {bubbles.map((bubble, index) =>
          bubble.role === 'user' ? (
            <div key={bubble.id} data-testid="overlay-bubble-user" className="flex justify-end">
              <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-primary px-3 py-2 text-sm leading-relaxed text-primary-foreground">
                {bubble.text}
              </div>
            </div>
          ) : (
            <div
              key={bubble.id}
              data-testid="overlay-bubble-assistant"
              data-message-role="assistant"
              className="max-w-[85%] self-start text-sm leading-relaxed"
            >
              {bubble.text && <RenderMarkdown
                content={bubble.text}
                isStreaming={streaming && index === bubbles.length - 1}
                messageId={bubble.id}
                resourceBaseUrl={bubble.resourceBaseUrl}
              />}
              {bubble.generatedFiles.length > 0 && <GeneratedFilesCard files={bubble.generatedFiles} resourceBaseUrl={bubble.resourceBaseUrl} compact />}
              {bubble.files.map(files => <FileResultsCard key={JSON.stringify([bubble.scope, files.id])} result={files.result} resultId={files.id} scope={bubble.scope} compact />)}
            </div>
          )
        )}
      </div>
    </div>
  )
}
