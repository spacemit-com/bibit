import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import type { UIMessage } from 'ai'
import type { GeneratedFile } from '@/lib/generated-files'

// 正文渲染器很重（streamdown + katex），这里只关心气泡怎么组织内容。
vi.mock('@/containers/RenderMarkdown', () => ({
  RenderMarkdown: ({ content, isStreaming }: any) => (
    <div data-testid="bubble-markdown" data-streaming={String(Boolean(isStreaming))}>
      {content}
    </div>
  ),
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import {
  OVERLAY_BUBBLE_LIMIT,
  overlayBubbleMessages,
  overlayBubbleText,
} from '@/lib/overlay-bubbles'
import { OverlayBubbleStack } from '@/components/OverlayBubbleStack'
import i18n from '@/i18n/setup'

const message = (
  id: string,
  role: 'user' | 'assistant',
  text: string,
  extraParts: unknown[] = []
): UIMessage =>
  ({
    id,
    role,
    parts: [{ type: 'text', text }, ...extraParts],
  }) as unknown as UIMessage

/** 模拟浏览器布局：jsdom 不会按内容改变 scrollHeight，这里手动触发观察回调。 */
class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe() {}
  unobserve() {}
  disconnect() {}

  fire() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

const generatedFiles = (count: number): GeneratedFile[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `f${index}`,
    name: `file-${index}.txt`,
    url: `/api/v1/files/file-${index}.txt`,
    source: 'artifact' as const,
  }))

const generatedMessage = (files: GeneratedFile[]): UIMessage =>
  ({
    id: 'a-generated',
    role: 'assistant',
    parts: [{ type: 'text', text: '已生成文件。' }],
    metadata: { generatedFiles: files, resourceBaseUrl: 'http://127.0.0.1:48123' },
  }) as unknown as UIMessage

beforeEach(() => {
  MockResizeObserver.instances = []
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('overlay bubble stack', () => {
  it('把用户与助手的这一轮问答渲染成气泡，助手气泡挂 data-message-role', () => {
    render(
      <OverlayBubbleStack
        status="ready"
        messages={[message('u1', 'user', '今天天气怎么样'), message('a1', 'assistant', '晴，25 度。')]}
      />
    )

    expect(screen.getByTestId('overlay-bubble-user')).toHaveTextContent('今天天气怎么样')
    const assistant = screen.getByTestId('overlay-bubble-assistant')
    expect(assistant).toHaveTextContent('晴，25 度。')
    // 浮窗壳层在 index.css 里按这个属性给助手气泡实色底（BIT-FLOAT-07「有颜色的背景」）。
    expect(assistant).toHaveAttribute('data-message-role', 'assistant')
    expect(screen.getByTestId('overlay-bubble-stack')).toHaveAttribute('data-bubble-count', '2')
  })

  it('用户气泡去掉附件元数据块，只留用户说过的话', () => {
    const text = overlayBubbleText(
      message(
        'u1',
        'user',
        '总结这个文件\n\n[ATTACHED_FILES]\n- file_id: f1, name: report.pdf, type: application/pdf\n[/ATTACHED_FILES]'
      )
    )
    expect(text).toBe('总结这个文件')
  })

  it.each(['submitted', 'error', 'ready'] as const)('浮窗 %s 状态及历史只展示可读总结请求且不改消息', status => {
    const language = i18n.language
    i18n.changeLanguage('zh-CN')
    try {
      const raw = 'BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify({ device_id: 'private-device', path: '/docs/report.txt', version: 'stat-private-version' })
      const user = message('summary', 'user', raw)
      const view = render(<OverlayBubbleStack status={status} messages={[user]} />)
      expect(screen.getByTestId('overlay-bubble-user')).toHaveTextContent('总结文件：/docs/report.txt')
      expect(view.container).not.toHaveTextContent(/BIBIT_FILE_SUMMARY_V1|private-device|stat-private-version/)
      expect(overlayBubbleText(user)).toBe('总结文件：/docs/report.txt')
      expect(user.parts[0]).toEqual({ type: 'text', text: raw })
    } finally { i18n.changeLanguage(language) }
  })

  it('浮窗不转换非法总结协议或助手的协议文字', () => {
    const invalid = 'BIBIT_FILE_SUMMARY_V1\n{"path":"/docs/a.txt"}'
    expect(overlayBubbleText(message('bad', 'user', invalid))).toBe(invalid)
    const valid = 'BIBIT_FILE_SUMMARY_V1\n' + JSON.stringify({ device_id: 'd1', path: '/docs/a.txt', version: 'v1' })
    expect(overlayBubbleText(message('assistant', 'assistant', valid))).toBe(valid)
  })

  it('一串气泡最多留 8 条，且串首落在用户发言上', () => {
    const history: UIMessage[] = []
    for (let index = 0; index < 12; index += 1) {
      history.push(message(`u${index}`, 'user', `问题 ${index}`))
      history.push(message(`a${index}`, 'assistant', `回答 ${index}`))
    }

    const stream = overlayBubbleMessages(history)
    expect(stream.length).toBeLessThanOrEqual(OVERLAY_BUBBLE_LIMIT)
    expect(stream[0].role).toBe('user')
    // 串尾必须是最新一条，否则读者看到的是一段过期的回答。
    expect(stream.at(-1)?.id).toBe('a11')
    expect(stream.at(-1)?.role).toBe('assistant')
  })

  it('短会话原样返回，不丢消息', () => {
    const history = [message('u1', 'user', '问题'), message('a1', 'assistant', '回答')]
    expect(overlayBubbleMessages(history).map((item) => item.id)).toEqual(['u1', 'a1'])
  })

  it('流式只作用在最后一条上：前面的回答是定稿，不是还在长', () => {
    render(
      <OverlayBubbleStack
        status="streaming"
        messages={[
          message('u1', 'user', '第一个问题'),
          message('a1', 'assistant', '第一个回答'),
          message('u2', 'user', '第二个问题'),
          message('a2', 'assistant', '第二个回答'),
        ]}
      />
    )

    const rendered = screen.getAllByTestId('bubble-markdown')
    expect(rendered.map((node) => node.getAttribute('data-streaming'))).toEqual([
      'false',
      'true',
    ])
  })

  it('没有真实气泡时显示中性空状态，不渲染伪造消息', () => {
    render(<OverlayBubbleStack status="ready" messages={[message('a1', 'assistant', '   ')]} />)
    expect(screen.queryByTestId('overlay-bubble-user')).toBeNull()
    expect(screen.queryByTestId('overlay-bubble-assistant')).toBeNull()
    expect(screen.getByTestId('overlay-empty-state')).toHaveTextContent('chat:voiceOverlayEmptyTitle')
    expect(screen.getByTestId('overlay-empty-state')).toHaveTextContent('chat:voiceOverlayEmptyHint')
  })

  it('已经有真实气泡时不显示示例', () => {
    render(<OverlayBubbleStack status="ready" messages={[message('u1', 'user', '你好')]} />)
    expect(screen.getByTestId('overlay-bubble-user')).toHaveTextContent('你好')
    expect(screen.queryByTestId('overlay-empty-state')).toBeNull()
  })

  it('真实 metadata 的生成文件列表在浮窗按 compact 显示 3 项并可展开', () => {
    render(
      <OverlayBubbleStack
        status="ready"
        messages={[message('u1', 'user', '生成一些文件'), generatedMessage(generatedFiles(5))]}
      />
    )

    expect(screen.getByTestId('generated-files-card')).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(3)
    expect(screen.getByText('chat:generatedFiles.compactLimit')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'chat:generatedFiles.showAll' }))
    expect(screen.getAllByRole('link')).toHaveLength(5)
  })

  it('卡片检测/展开引起的实际高度变化后仍把最新内容滚入视野', async () => {
    render(
      <OverlayBubbleStack
        status="ready"
        messages={[message('u1', 'user', '生成一些文件'), generatedMessage(generatedFiles(5))]}
      />
    )

    const scroller = screen.getByTestId('overlay-bubble-stack')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 })
    scroller.scrollTop = 0

    await waitFor(() => expect(MockResizeObserver.instances).toHaveLength(1))
    act(() => { MockResizeObserver.instances[0].fire() })
    expect(scroller.scrollTop).toBe(900)

    // 展开全部条目后内容实际变高；观察回调应继续贴底，而不是停在旧位置。
    fireEvent.click(screen.getByRole('button', { name: 'chat:generatedFiles.showAll' }))
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 })
    act(() => { MockResizeObserver.instances[0].fire() })
    expect(scroller.scrollTop).toBe(1200)
  })
})
