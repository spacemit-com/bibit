import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 词条目录是界面文案的唯一来源，所以掺混在这里就该被抓到：英文界面的每一句都不许带汉字，
 * 两种语言必须键对键、占位符对占位符（少一边就会退回 key 本身或另一门语言）。
 *
 * 反向（zh-CN 里不许有英文）不做机械断言：中文文案里的英文全是产品名与技术术语
 * （`BiBit`、`Agent`、`Runtime`、`Top K`、`JSON Schema`、`sudo apt install`），
 * 靠字符集分不开，硬卡会变成一张需要天天维护的白名单。
 */
const HAN = /[\u3400-\u9fff]/
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g
const SRC = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))))
const LOCALES = path.join(SRC, 'locales')

const readCatalog = (locale: string): Record<string, Record<string, string>> =>
  Object.fromEntries(
    fs
      .readdirSync(path.join(LOCALES, locale))
      .filter((file) => file.endsWith('.json'))
      .map((file) => [
        file,
        JSON.parse(fs.readFileSync(path.join(LOCALES, locale, file), 'utf8')),
      ])
  )

const flatten = (node: unknown, prefix = ''): Map<string, string> => {
  const out = new Map<string, string>()
  if (typeof node === 'string') {
    out.set(prefix, node)
    return out
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      for (const [inner, text] of flatten(value, prefix ? `${prefix}.${key}` : key)) out.set(inner, text)
    }
  }
  return out
}

const english = readCatalog('en')
const chinese = readCatalog('zh-CN')

describe('locale catalogs', () => {
  it('keeps Chinese out of every English string', () => {
    const offenders: string[] = []
    for (const [file, catalog] of Object.entries(english)) {
      for (const [key, value] of flatten(catalog)) {
        if (HAN.test(value)) offenders.push(`${file}:${key} = ${value}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('covers the same keys and placeholders in both languages', () => {
    expect(Object.keys(english).sort()).toEqual(Object.keys(chinese).sort())
    const offenders: string[] = []
    for (const [file, catalog] of Object.entries(english)) {
      const en = flatten(catalog)
      const zh = flatten(chinese[file])
      for (const key of new Set([...en.keys(), ...zh.keys()])) {
        const left = en.get(key)
        const right = zh.get(key)
        if (left === undefined || right === undefined) {
          offenders.push(`${file}:${key} 只存在于 ${left === undefined ? 'zh-CN' : 'en'}`)
          continue
        }
        const a = [...left.matchAll(PLACEHOLDER)].map((m) => m[1]).sort()
        const b = [...right.matchAll(PLACEHOLDER)].map((m) => m[1]).sort()
        if (a.join(',') !== b.join(',')) {
          offenders.push(`${file}:${key} 占位符不一致 en=[${a}] zh-CN=[${b}]`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
