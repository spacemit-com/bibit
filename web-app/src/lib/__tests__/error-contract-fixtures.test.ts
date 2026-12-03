/**
 * 跨端错误契约：Bibit 用固定快照断言 Runtime 的错误字段一个都不能丢。
 *
 * Runtime 仓库拥有 `tests/fixtures/error-contract/` 的九份 fixture；这里读取的是
 * `tests/fixtures/runtime-error-contract/` 的只读快照（manifest 记录来源 commit、
 * release 与每份文件 sha256）。快照由
 * `node scripts/runtime-error-contract.mjs --sync --runtime-root <runtime checkout>`
 * 生成，不手工维护第二套。
 *
 * 快照缺失、为空、摘要不符或 schema 错误都会让本文件失败；这里不再有
 * `describe.skipIf`，也不读相邻 checkout。升级上游契约请重新 sync 并审查快照 diff。
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  projectSessionEvents,
  sessionMessageToUIMessage,
  type SessionEvent,
} from '../runtime-session-projection'

const SNAPSHOT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../tests/fixtures/runtime-error-contract',
)
const MANIFEST_PATH = join(SNAPSHOT_DIR, 'manifest.json')
const FIXTURES_DIR = join(SNAPSHOT_DIR, 'fixtures')
const EXPECTED_PROJECT = 'bianbu-agent-runtime'
const EXPECTED_SOURCE_PATH = 'tests/fixtures/error-contract'
const EXPECTED_FORMAT = 1
const EXPECTED_FIXTURES = 9

type ManifestEntry = { name: string, sha256: string, bytes: number }
type SnapshotManifest = {
  format: number
  source: { project: string, commit: string, release: string, path: string }
  fixtures: ManifestEntry[]
}
type Fixture = {
  name: string
  description: string
  error: { code: string, message: string, retryable: boolean, details: Record<string, unknown> }
  diagnostic?: { code: string, message: string, retryable: boolean, details: Record<string, unknown> }
  ui_detail_keys?: string[]
}

const requireCondition = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(`[runtime-error-contract] ${message}`)
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as SnapshotManifest
requireCondition(manifest.format === EXPECTED_FORMAT, `不支持的快照格式版本：${manifest.format}`)
requireCondition(
  manifest.source.project === EXPECTED_PROJECT,
  `快照来源不是锁定仓库：${manifest.source.project}`,
)
requireCondition(
  /^[0-9a-f]{40}$/.test(manifest.source.commit),
  `快照 commit 非法：${manifest.source.commit}`,
)
requireCondition(manifest.source.release.length > 0, '快照缺少来源 release')
requireCondition(
  manifest.source.path === EXPECTED_SOURCE_PATH,
  `快照来源路径不符：${manifest.source.path}`,
)
requireCondition(
  manifest.fixtures.length === EXPECTED_FIXTURES,
  `快照必须登记 ${EXPECTED_FIXTURES} 份 fixture，实际 ${manifest.fixtures.length}`,
)

const snapshotFiles = readdirSync(FIXTURES_DIR).filter(name => name.endsWith('.json')).sort()
requireCondition(snapshotFiles.length > 0, '快照 fixture 目录为空')
requireCondition(
  JSON.stringify(snapshotFiles) === JSON.stringify(manifest.fixtures.map(entry => entry.name).sort()),
  '快照文件集合与 manifest 不一致',
)

const fixtures: Fixture[] = manifest.fixtures.map((entry) => {
  const bytes = readFileSync(join(FIXTURES_DIR, entry.name))
  requireCondition(bytes.length === entry.bytes, `${entry.name} 大小与 manifest 不符`)
  const digest = createHash('sha256').update(bytes).digest('hex')
  requireCondition(digest === entry.sha256, `${entry.name} sha256 与 manifest 不符`)
  return JSON.parse(bytes.toString('utf8')) as Fixture
})

const event = (
  seq: number,
  type: string,
  data: Record<string, unknown>,
): SessionEvent => ({ seq, type, data, run_id: 'r1', time: seq })

/** 只取这一轮 Run 产生的诊断，跳过其它部件。 */
const diagnostics = (events: SessionEvent[]) =>
  sessionMessageToUIMessage(projectSessionEvents(events).messages[0]).parts
    .filter(part => part.type === 'data-runtime-diagnostic')
    .map(part => part.data as Record<string, unknown>)

describe('跨端错误契约 fixture', () => {
  it('固定快照包含九份 fixture', () => {
    expect(fixtures).toHaveLength(EXPECTED_FIXTURES)
    expect(snapshotFiles).toHaveLength(EXPECTED_FIXTURES)
  })

  it.each(fixtures.map(fixture => [fixture.name, fixture] as const))(
    '%s：终态失败的结构化字段全部保留',
    (_name, fixture) => {
      const [diagnostic] = diagnostics([event(1, 'run/failed', { error: fixture.error })])
      expect(diagnostic).toMatchObject({
        level: 'warning',
        code: fixture.error.code,
        message: fixture.error.message,
        retryable: fixture.error.retryable,
      })
      if (Object.keys(fixture.error.details).length) {
        expect(diagnostic.details).toEqual(fixture.error.details)
      }
    },
  )

  it.each(fixtures.filter(fixture => fixture.diagnostic).map(
    fixture => [fixture.name, fixture] as const,
  ))('%s：过程中的诊断同样可见', (_name, fixture) => {
    const parts = diagnostics([
      event(1, 'run/event', { kind: 'error', payload: fixture.diagnostic }),
      event(2, 'run/failed', { error: fixture.error }),
    ])
    expect(parts).toContainEqual(expect.objectContaining({
      code: fixture.diagnostic!.code,
      message: fixture.diagnostic!.message,
      retryable: fixture.diagnostic!.retryable,
    }))
    expect(parts).toHaveLength(2)
  })

  it.each(fixtures.map(fixture => [fixture.name, fixture] as const))(
    '%s：界面要展示的字段没有被剪掉',
    (_name, fixture) => {
      const parts = diagnostics([
        ...(fixture.diagnostic
          ? [event(1, 'run/event', { kind: 'error', payload: fixture.diagnostic })]
          : []),
        event(2, 'run/failed', { error: fixture.error }),
      ])
      const present = new Set(parts.flatMap(
        part => Object.keys((part.details ?? {}) as Record<string, unknown>),
      ))
      for (const key of fixture.ui_detail_keys ?? []) {
        expect(present).toContain(key)
      }
    },
  )
})
