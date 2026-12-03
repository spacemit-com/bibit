import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 固定文案回归：这些位置曾经把英文/中文直接写死在 JSX 里，切语言不生效。
 * 这里同时守住两件事：源码不再回退到硬编码，且新词条在 en / zh-CN 都存在。
 */
const SRC = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = (relative: string) => fs.readFileSync(path.join(SRC, relative), 'utf8')

const flatten = (node: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> => {
  if (typeof node === 'string') {
    out.set(prefix, node)
    return out
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      flatten(value, prefix ? `${prefix}.${key}` : key, out)
    }
  }
  return out
}

const catalog = (locale: string, namespace: string) =>
  flatten(JSON.parse(read(`locales/${locale}/${namespace}.json`)))

type CopyCase = { file: string; removed: string[]; uses: string[] }

const CASES: CopyCase[] = [
  {
    file: 'containers/RuntimeConversationInfo.tsx',
    removed: ['{count(compression.after_tokens)} tokens'],
    uses: ['chat:runtimeConversation.tokenRange'],
  },
  {
    file: 'containers/TokenSpeedIndicator.tsx',
    removed: ['tokens/sec', '({displayTokenCount} tokens)'],
    uses: ['common:tokensPerSecond', 'common:tokensInParens'],
  },
  {
    file: 'components/TokenCounter.tsx',
    removed: ['{modelProps.totalSlots} slots'],
    uses: ['common:slots'],
  },
  {
    file: 'components/Citations.tsx',
    removed: ['document ${', "'citation' : 'citations'", "'source' : 'sources'", 'for &ldquo;'],
    uses: ['chat:citations.ragOne', 'chat:citations.webOne', 'chat:citations.forQuery'],
  },
  {
    file: 'containers/dialogs/AttachmentIngestionDialog.tsx',
    removed: [' of {totalCount}'],
    uses: ['common:attachmentsIngestion.progress'],
  },
  {
    file: 'routes/threads/$threadId.tsx',
    removed: ["'llama.cpp ran out of memory'"],
    uses: ['chat:llamacppOutOfMemory'],
  },
  {
    file: 'containers/ChatInput.tsx',
    removed: [
      "' (Active)'",
      "name: 'Audio'",
      "name: 'Video'",
      "name: 'Images'",
      "：${t('common:parameterNotSupported')}",
    ],
    uses: [
      'common:webSearchActive',
      'common:fileCategory.audio',
      'common:fileCategory.video',
      'common:fileCategory.images',
      'chat:screenshotSendUnsupported',
    ],
  },
  {
    file: 'routes/logs.tsx',
    removed: ["toLocaleTimeString('en-US'"],
    uses: ['i18n.language'],
  },
  {
    file: 'components/LogViewer.tsx',
    removed: ["toLocaleTimeString('en-US'"],
    uses: ['i18n.language'],
  },
  {
    file: 'components/WindowResizeGrips.tsx',
    removed: ["toast.error('无法保存浮窗尺寸或位置'"],
    uses: ['common:popupGeometrySaveFailed'],
  },
  {
    file: 'containers/MessageItem.tsx',
    removed: ["join('、')"],
    uses: ['common:listSeparator'],
  },
  {
    file: 'containers/LanguageSwitcher.tsx',
    removed: ["?.label || t('common:english')"],
    uses: ["t('common:system')"],
  },
]

describe('fixed copy resolves through the locale catalog', () => {
  it.each(CASES)('$file keeps its copy in the catalog', ({ file, removed, uses }) => {
    const source = read(file)
    for (const literal of removed) {
      expect(source, `${file} still contains ${literal}`).not.toContain(literal)
    }
    for (const key of uses) {
      expect(source, `${file} should reference ${key}`).toContain(key)
    }
  })

  it('ships every new key in both languages', () => {
    const en = { common: catalog('en', 'common'), chat: catalog('en', 'chat') }
    const zh = { common: catalog('zh-CN', 'common'), chat: catalog('zh-CN', 'chat') }
    const keys: Array<[namespace: 'common' | 'chat', key: string]> = [
      ['common', 'tokensPerSecond'],
      ['common', 'tokensInParens'],
      ['common', 'slots'],
      ['common', 'listSeparator'],
      ['common', 'attachmentsIngestion.progress'],
      ['common', 'fileCategory.audio'],
      ['common', 'fileCategory.video'],
      ['common', 'fileCategory.images'],
      ['common', 'webSearchActive'],
      ['common', 'popupGeometrySaveFailed'],
      ['chat', 'runtimeConversation.tokenRange'],
      ['chat', 'citations.ragOne'],
      ['chat', 'citations.ragMany'],
      ['chat', 'citations.webOne'],
      ['chat', 'citations.webMany'],
      ['chat', 'citations.forQuery'],
      ['chat', 'llamacppOutOfMemory'],
      ['chat', 'screenshotSendUnsupported'],
    ]
    for (const [namespace, key] of keys) {
      expect(en[namespace].get(key), `en ${namespace}:${key}`).toBeTruthy()
      expect(zh[namespace].get(key), `zh-CN ${namespace}:${key}`).toBeTruthy()
    }
    // 分隔符必须按语言不同，否则英文界面会继续显示中文顿号。
    expect(en.common.get('listSeparator')).not.toBe(zh.common.get('listSeparator'))
    expect(zh.common.get('tokensPerSecond')).toContain('秒')
  })
})
