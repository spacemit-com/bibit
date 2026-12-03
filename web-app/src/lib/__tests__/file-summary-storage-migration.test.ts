import { beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n/setup'
import {
  FILE_SUMMARY_STORAGE_MIGRATION_KEY,
  migrateLegacyFileSummaryStorage,
} from '../file-summary-storage-migration'

const identity = JSON.stringify(['t1', 's1'])
const inputKey = `bibit:session-input:${identity}`
const titleKey = `bibit:session-title:${identity}`
const historyKey = `bibit:session-history:${identity}`
const knowledgeKey = `bibit:session-knowledge:["t1","s1","m1"]`
const normalInputKey = 'bibit:session-input:["t1","s2"]'
const normalTitleKey = 'bibit:session-title:["t1","s2"]'
const raw = 'BIBIT_FILE_SUMMARY_V1\n' +
  JSON.stringify({ device_id: 'private-device-sha', path: '/docs/private/report.txt', version: '101:202:303:404' })
const secrets = ['BIBIT_FILE_SUMMARY_V1', 'private-device-sha', '/docs/private/report.txt', '101:202:303:404']

const storageDump = () => Array.from({ length: localStorage.length }, (_, index) => {
  const key = localStorage.key(index)!
  return `${key}\n${localStorage.getItem(key) ?? ''}`
}).join('\n')

beforeEach(() => {
  localStorage.clear()
  i18n.changeLanguage('zh-CN')
})

describe('旧版文件总结 localStorage 一次性迁移', () => {
  it('清除旧输入与待确认历史，替换旧标题，同时保留普通会话数据', () => {
    localStorage.setItem(inputKey, JSON.stringify({
      targetId: 't1', sessionId: 's1', messageId: 'm1', content: raw, skillIds: [], attachments: [],
    }))
    localStorage.setItem(titleKey, JSON.stringify({ messageId: 'm1', content: raw, manual: true, done: true }))
    localStorage.setItem(historyKey, JSON.stringify({
      targetId: 't1', sessionId: 's1', operationId: 'op-1', expectedSeq: 3,
      action: 'edit', messageId: 'm1', content: raw,
    }))
    localStorage.setItem(knowledgeKey, JSON.stringify({
      version: 1, originalInput: raw, question: raw, prompt: '旧提示词', context: [],
    }))
    localStorage.setItem(normalInputKey, JSON.stringify({
      targetId: 't1', sessionId: 's2', messageId: 'm2', content: '普通草稿', skillIds: [], attachments: [],
    }))
    localStorage.setItem(normalTitleKey, JSON.stringify({ messageId: 'm2', content: '手动标题', manual: true }))

    migrateLegacyFileSummaryStorage()

    expect(localStorage.getItem(inputKey)).toBeNull()
    expect(localStorage.getItem(historyKey)).toBeNull()
    expect(localStorage.getItem(knowledgeKey)).toBeNull()
    expect(JSON.parse(localStorage.getItem(titleKey)!)).toEqual({
      messageId: 'm1', content: i18n.t('chat:fileResults.summaryTitle'), manual: true, done: true,
    })
    expect(JSON.parse(localStorage.getItem(normalInputKey)!)).toMatchObject({ content: '普通草稿' })
    expect(JSON.parse(localStorage.getItem(normalTitleKey)!)).toEqual({ messageId: 'm2', content: '手动标题', manual: true })
    for (const secret of secrets) expect(storageDump()).not.toContain(secret)
    expect(localStorage.getItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY)).toBe('1')
  })

  it('重复执行安全：标记存在时直接返回，移除标记后重扫也不损坏已迁移数据', () => {
    localStorage.setItem(titleKey, JSON.stringify({ messageId: 'm1', content: raw, manual: true }))
    localStorage.setItem(normalInputKey, JSON.stringify({ content: '普通草稿' }))
    localStorage.setItem(normalTitleKey, JSON.stringify({ messageId: 'm2', content: '手动标题' }))

    migrateLegacyFileSummaryStorage()
    const migratedTitle = localStorage.getItem(titleKey)
    const firstDump = storageDump()
    migrateLegacyFileSummaryStorage()

    expect(storageDump()).toBe(firstDump)
    expect(JSON.parse(migratedTitle!).content).toBe(i18n.t('chat:fileResults.summaryTitle'))
    expect(JSON.parse(localStorage.getItem(normalInputKey)!)).toEqual({ content: '普通草稿' })
    expect(JSON.parse(localStorage.getItem(normalTitleKey)!)).toEqual({ messageId: 'm2', content: '手动标题' })

    // 模拟标记丢失后的重试：已迁移标题不再匹配严格协议，因此内容保持稳定。
    localStorage.removeItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY)
    migrateLegacyFileSummaryStorage()
    expect(localStorage.getItem(titleKey)).toBe(migratedTitle)
    expect(JSON.parse(localStorage.getItem(normalInputKey)!)).toEqual({ content: '普通草稿' })
    expect(JSON.parse(localStorage.getItem(normalTitleKey)!)).toEqual({ messageId: 'm2', content: '手动标题' })
    expect(localStorage.getItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY)).toBe('1')
  })

  it('仅前缀相似但不符合严格协议的普通文字不会被误删', () => {
    const lookalikeInput = 'BIBIT_FILE_SUMMARY_V1\n{"path":"relative.txt"}'
    const lookalikeTitle = 'BIBIT_FILE_SUMMARY_V1\n{bad json}'
    localStorage.setItem(inputKey, JSON.stringify({ content: lookalikeInput }))
    localStorage.setItem(titleKey, JSON.stringify({ messageId: 'm1', content: lookalikeTitle }))

    migrateLegacyFileSummaryStorage()

    expect(JSON.parse(localStorage.getItem(inputKey)!)).toEqual({ content: lookalikeInput })
    expect(JSON.parse(localStorage.getItem(titleKey)!)).toEqual({ messageId: 'm1', content: lookalikeTitle })
    expect(localStorage.getItem(FILE_SUMMARY_STORAGE_MIGRATION_KEY)).toBe('1')
  })
})
