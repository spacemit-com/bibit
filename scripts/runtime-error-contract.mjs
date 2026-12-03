#!/usr/bin/env node
/**
 * 跨端错误契约 fixture 快照的同步与校验。
 *
 * Runtime 仓库拥有 `tests/fixtures/error-contract/` 的九份 fixture；Bibit 不维护
 * 第二套手写副本，而是把上游文件按固定 commit 投影为只读快照：
 *
 *   tests/fixtures/runtime-error-contract/
 *     manifest.json        # 格式版本 + 来源项目/commit/release + 每份文件 sha256
 *     fixtures/*.json      # 上游文件逐字节副本
 *
 * 两个入口：
 *   --check                    只读校验快照（test:runtime-contract / CI）
 *   --sync --runtime-root DIR  从显式 Runtime 目录重新生成快照
 *
 * 校验只读快照自身，不联网、也不读相邻 checkout；缺文件、空目录、格式错误、
 * 摘要不符都会直接失败，不存在"快照不在就 skip"的绿色通道。
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const SNAPSHOT_DIR = resolve(root, 'tests/fixtures/runtime-error-contract')
export const FIXTURES_DIRNAME = 'fixtures'
export const MANIFEST_NAME = 'manifest.json'
export const FORMAT_VERSION = 1
export const FIXTURE_COUNT = 9
/** 唯一允许的来源仓库；同步时用 origin URL 核对，校验时用清单核对。 */
export const SOURCE_REPOSITORY = 'https://github.com/spacemit-com/bianbu-agent-runtime'
export const SOURCE_PROJECT = 'bianbu-agent-runtime'
export const SOURCE_PATH = 'tests/fixtures/error-contract'

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function fail(message) {
  throw new Error(`[runtime-error-contract] ${message}`)
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${label} 必须是非空字符串`)
  }
}

/** 校验单份 fixture 的跨端 schema；未知顶层字段留给上游扩展，不在这里拒绝。 */
export function validateFixture(filename, value) {
  if (!filename.endsWith('.json')) fail(`fixture 文件名必须以 .json 结尾：${filename}`)
  if (!isPlainObject(value)) fail(`${filename} 必须是 JSON 对象`)
  assertNonEmptyString(value.name, `${filename}.name`)
  const expectedName = filename.slice(0, -'.json'.length)
  if (value.name !== expectedName) {
    fail(`${filename}.name 必须等于文件名（期望 ${expectedName}，实际 ${String(value.name)}）`)
  }
  assertNonEmptyString(value.description, `${filename}.description`)

  const validateErrorLike = (candidate, label) => {
    if (!isPlainObject(candidate)) fail(`${label} 必须是对象`)
    assertNonEmptyString(candidate.code, `${label}.code`)
    assertNonEmptyString(candidate.message, `${label}.message`)
    if (typeof candidate.retryable !== 'boolean') fail(`${label}.retryable 必须是布尔值`)
    if (!isPlainObject(candidate.details)) fail(`${label}.details 必须是对象`)
  }
  validateErrorLike(value.error, `${filename}.error`)
  if (value.diagnostic !== undefined) {
    validateErrorLike(value.diagnostic, `${filename}.diagnostic`)
  }

  if (value.ui_detail_keys !== undefined) {
    if (!Array.isArray(value.ui_detail_keys) || value.ui_detail_keys.length === 0) {
      fail(`${filename}.ui_detail_keys 必须是非空数组`)
    }
    for (const key of value.ui_detail_keys) assertNonEmptyString(key, `${filename}.ui_detail_keys[]`)
    if (new Set(value.ui_detail_keys).size !== value.ui_detail_keys.length) {
      fail(`${filename}.ui_detail_keys 不能重复`)
    }
    const available = new Set([
      ...Object.keys(value.error.details),
      ...(isPlainObject(value.diagnostic) ? Object.keys(value.diagnostic.details) : []),
    ])
    for (const key of value.ui_detail_keys) {
      if (!available.has(key)) fail(`${filename}.ui_detail_keys 引用了不存在的 details 字段：${key}`)
    }
  }
  return value
}

/** 校验清单结构；格式版本、来源身份与计数都是硬约束。 */
export function validateManifest(manifest) {
  if (!isPlainObject(manifest)) fail('manifest 必须是 JSON 对象')
  if (manifest.format !== FORMAT_VERSION) {
    fail(`不支持的快照格式版本：${String(manifest.format)}（期望 ${FORMAT_VERSION}）`)
  }
  const source = manifest.source
  if (!isPlainObject(source)) fail('manifest.source 必须是对象')
  if (source.project !== SOURCE_PROJECT) {
    fail(`快照来源不是锁定仓库：${String(source.project)}（期望 ${SOURCE_PROJECT}）`)
  }
  if (!COMMIT_PATTERN.test(source.commit ?? '')) {
    fail(`manifest.source.commit 必须是 40 位小写 git SHA：${String(source.commit)}`)
  }
  if (source.path !== SOURCE_PATH) {
    fail(`manifest.source.path 不符：${String(source.path)}（期望 ${SOURCE_PATH}）`)
  }
  assertNonEmptyString(source.release, 'manifest.source.release')

  if (!Array.isArray(manifest.fixtures) || manifest.fixtures.length !== FIXTURE_COUNT) {
    const actual = Array.isArray(manifest.fixtures) ? manifest.fixtures.length : '非数组'
    fail(`快照必须登记 ${FIXTURE_COUNT} 份 fixture，实际 ${actual}`)
  }
  const names = new Set()
  for (const entry of manifest.fixtures) {
    if (!isPlainObject(entry)) fail('manifest.fixtures[] 必须是对象')
    assertNonEmptyString(entry.name, 'manifest.fixtures[].name')
    if (!entry.name.endsWith('.json')) fail(`fixture 文件名必须以 .json 结尾：${entry.name}`)
    if (names.has(entry.name)) fail(`manifest 中 fixture 重复：${entry.name}`)
    names.add(entry.name)
    if (!SHA256_PATTERN.test(entry.sha256 ?? '')) fail(`${entry.name} 的 sha256 非法`)
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      fail(`${entry.name} 的 bytes 必须是正整数`)
    }
  }
}

export function readSnapshotManifest(snapshotDir = SNAPSHOT_DIR) {
  const manifestPath = join(snapshotDir, MANIFEST_NAME)
  if (!existsSync(manifestPath)) fail(`缺少快照清单：${manifestPath}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    fail(`${MANIFEST_NAME} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  validateManifest(manifest)
  return manifest
}

/**
 * 校验快照完整性：目录非空、文件集合与清单一致、大小与 sha256 相符、schema 合法。
 * 只读本地文件，不需要网络或 Runtime checkout。
 */
export function verifySnapshot(snapshotDir = SNAPSHOT_DIR) {
  const manifest = readSnapshotManifest(snapshotDir)
  const fixturesDir = join(snapshotDir, FIXTURES_DIRNAME)
  if (!existsSync(fixturesDir) || !statSync(fixturesDir).isDirectory()) {
    fail(`缺少 fixture 目录：${fixturesDir}`)
  }
  const files = readdirSync(fixturesDir).filter((name) => name.endsWith('.json')).sort()
  if (files.length === 0) fail(`fixture 目录为空：${fixturesDir}`)
  const expected = new Set(manifest.fixtures.map((entry) => entry.name))
  for (const file of files) {
    if (!expected.has(file)) fail(`快照含未登记 fixture：${file}`)
  }

  const fixtures = []
  for (const entry of manifest.fixtures) {
    if (!files.includes(entry.name)) fail(`快照缺少 fixture：${entry.name}`)
    const filePath = join(fixturesDir, entry.name)
    const bytes = readFileSync(filePath)
    if (bytes.length === 0) fail(`fixture 为空：${entry.name}`)
    if (bytes.length !== entry.bytes) {
      fail(`${entry.name} 大小与清单不符（期望 ${entry.bytes}，实际 ${bytes.length}）`)
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== entry.sha256) {
      fail(`${entry.name} sha256 与清单不符（期望 ${entry.sha256}，实际 ${digest}）`)
    }
    let data
    try {
      data = JSON.parse(bytes.toString('utf8'))
    } catch (error) {
      fail(`${entry.name} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    validateFixture(entry.name, data)
    fixtures.push({ name: entry.name, path: filePath, bytes, data })
  }
  if (files.length !== FIXTURE_COUNT) {
    fail(`快照 fixture 数量必须是 ${FIXTURE_COUNT}，实际 ${files.length}`)
  }
  return { manifest, fixtures }
}

// Node 的同步执行默认把子进程 stderr 继承给父进程；预期失败（例如非 git 目录）
// 由调用方捕获并转成统一错误，不需要把 git 的原始 stderr 打到 CI 日志里。
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** 把常见 remote 写法归一成 `host/path`，用于来源身份核对。 */
function normalizeRepositoryUrl(url) {
  return url
    .trim()
    .replace(/^git@([^:]+):/, '$1/')
    .replace(/^ssh:\/\/(?:git@)?/, '')
    .replace(/^https?:\/\//, '')
    // 去掉 user:token@；来源错误信息可能进日志，不能带凭据。
    .replace(/^[^/@]+@/, '')
    .replace(/\.git\/?$/, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** 只保留 host/path；错误信息和日志里绝不出现 user:token@。 */
function describeRemote(url) {
  return normalizeRepositoryUrl(url) || '<empty>'
}

function resolveRuntimeRoot(input) {
  if (!input) fail('--sync 需要显式 --runtime-root <Runtime checkout>')
  const candidate = resolve(input)
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    fail(`Runtime 目录不存在：${candidate}`)
  }
  return realpathSync(candidate)
}

/** 核对 origin 是锁定仓库、root 是仓库根，并返回 HEAD commit。 */
function assertRuntimeIdentity(runtimeRoot) {
  let topLevel
  try {
    topLevel = git(runtimeRoot, 'rev-parse', '--show-toplevel')
  } catch (error) {
    fail(`不是 git 仓库：${runtimeRoot}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (realpathSync(topLevel) !== runtimeRoot) {
    fail(`--runtime-root 必须指向 Runtime 仓库根，而不是子目录：${runtimeRoot}`)
  }
  let origin
  try {
    origin = git(runtimeRoot, 'config', '--get', 'remote.origin.url')
  } catch {
    fail(`Runtime 仓库缺少 origin：${runtimeRoot}`)
  }
  if (normalizeRepositoryUrl(origin) !== normalizeRepositoryUrl(SOURCE_REPOSITORY)) {
    fail(`Runtime 来源不符：${describeRemote(origin)}（期望 ${describeRemote(SOURCE_REPOSITORY)}）`)
  }
  const commit = git(runtimeRoot, 'rev-parse', 'HEAD')
  if (!COMMIT_PATTERN.test(commit)) fail(`无法解析 Runtime HEAD：${commit}`)
  return commit
}

/** release 取自提交里的 pyproject.toml，避免手写的版本常量漂移。 */
function readRelease(runtimeRoot, commit) {
  let pyproject
  try {
    pyproject = execFileSync('git', ['show', `${commit}:pyproject.toml`], {
      cwd: runtimeRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    fail(`无法读取 Runtime 的 pyproject.toml（${error instanceof Error ? error.message : String(error)}）`)
  }
  const match = pyproject.match(/^version\s*=\s*"([^"]+)"/m)
  if (!match) fail('Runtime 的 pyproject.toml 缺少 version，无法记录来源版本')
  return match[1]
}

/**
 * 从显式 Runtime 目录生成快照。
 *
 * 来源身份三重核对：
 *   1. origin URL 必须等于 SOURCE_REPOSITORY；
 *   2. HEAD 必须是 40 位 commit（可额外用 --commit 断言）；
 *   3. 每份工作树文件必须与 `HEAD:path` 的 committed blob 逐字节相同，
 *      防止把未提交的本地改动当成上游契约同步进来。
 */
export function syncSnapshot({ runtimeRoot, commit: requestedCommit, outDir = SNAPSHOT_DIR } = {}) {
  const rootDir = resolveRuntimeRoot(runtimeRoot)
  const head = assertRuntimeIdentity(rootDir)
  if (requestedCommit && requestedCommit !== head) {
    fail(`--commit ${requestedCommit} 与 Runtime HEAD ${head} 不一致`)
  }
  const release = readRelease(rootDir, head)

  const sourceDir = join(rootDir, SOURCE_PATH)
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    fail(`Runtime 缺少 fixture 目录：${sourceDir}`)
  }
  const sourceFiles = readdirSync(sourceDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
  if (sourceFiles.length === 0) fail(`Runtime fixture 目录为空：${sourceDir}`)
  if (sourceFiles.length !== FIXTURE_COUNT) {
    fail(`Runtime fixture 数量必须是 ${FIXTURE_COUNT}，实际 ${sourceFiles.length}`)
  }

  const fixtures = sourceFiles.map((name) => {
    const workspaceBytes = readFileSync(join(sourceDir, name))
    if (workspaceBytes.length === 0) fail(`Runtime fixture 为空：${name}`)
    const relativePath = `${SOURCE_PATH}/${name}`
    let committedBytes
    try {
      committedBytes = execFileSync('git', ['show', `${head}:${relativePath}`], {
        cwd: rootDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      fail(`无法读取 ${head}:${relativePath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (!workspaceBytes.equals(committedBytes)) {
      fail(`${name} 与提交 ${head} 的内容不一致；请先提交或回退 Runtime 工作树`)
    }
    let data
    try {
      data = JSON.parse(workspaceBytes.toString('utf8'))
    } catch (error) {
      fail(`${name} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    validateFixture(name, data)
    return {
      name,
      bytes: workspaceBytes,
      sha256: createHash('sha256').update(workspaceBytes).digest('hex'),
    }
  })

  const manifest = {
    format: FORMAT_VERSION,
    source: {
      project: SOURCE_PROJECT,
      commit: head,
      release,
      path: SOURCE_PATH,
    },
    fixtures: fixtures.map(({ name, sha256, bytes }) => ({
      name,
      sha256,
      bytes: bytes.length,
    })),
  }

  writeSnapshot(outDir, fixtures, manifest, { runtimeRoot: rootDir })
  return { manifest, fixtures }
}

const pathContains = (candidate, ancestor) =>
  candidate === ancestor || candidate.startsWith(`${ancestor}${sep}`)

function nearestExistingPath(target) {
  let cursor = target
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return cursor
}

/** 目标本身或最近一层已存在祖先若是符号链接，直接拒绝。 */
function assertNoSymlinkPath(target) {
  for (const candidate of new Set([target, nearestExistingPath(target)])) {
    if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
      fail(`输出路径不能是符号链接：${candidate}`)
    }
  }
}

/**
 * 解析并核对输出目标：拒绝文件系统根、仓库根及其祖先、Runtime 源目录及其
 * 祖先/子目录，以及任何经过符号链接的路径。所有检查都在写入之前完成。
 */
function resolveSafeOutput(outDir, { repoRoot = root, runtimeRoot } = {}) {
  if (!outDir) fail('缺少输出目录')
  const target = resolve(outDir)
  if (dirname(target) === target) fail(`拒绝把快照写到文件系统根：${target}`)
  assertNoSymlinkPath(target)
  const existing = nearestExistingPath(target)
  const canonical = resolve(realpathSync(existing), relative(existing, target))
  if (canonical !== target) fail(`输出路径经过符号链接，拒绝写入：${target}`)
  const repo = realpathSync(repoRoot)
  if (target === repo || pathContains(repo, target)) {
    fail(`拒绝把快照写到仓库根或其祖先：${target}`)
  }
  if (runtimeRoot) {
    const runtime = realpathSync(runtimeRoot)
    if (pathContains(runtime, target) || pathContains(target, runtime)) {
      fail(`拒绝把快照写到 Runtime 源目录或其祖先/子目录：${target}`)
    }
  }
  return target
}

/**
 * 既有输出只允许是已确认的快照目录（manifest.json + fixtures/，且不含未知内容）。
 * 校验失败不等于可删除：这里失败就直接拒绝，绝不进入替换流程。
 */
function assertReusableSnapshot(target) {
  if (!existsSync(target)) return false
  if (lstatSync(target).isSymbolicLink()) fail(`既有输出目录是符号链接，拒绝替换：${target}`)
  if (!statSync(target).isDirectory()) fail(`输出路径已存在且不是目录：${target}`)
  const entries = readdirSync(target).sort()
  const expected = [FIXTURES_DIRNAME, MANIFEST_NAME].sort()
  if (entries.length !== expected.length || entries.some((name, index) => name !== expected[index])) {
    fail(`既有输出目录不是快照目录（顶层只允许 ${MANIFEST_NAME} 与 ${FIXTURES_DIRNAME}/）：${target}`)
  }
  for (const name of entries) {
    const entryPath = join(target, name)
    if (lstatSync(entryPath).isSymbolicLink()) {
      fail(`既有输出目录含符号链接，拒绝替换：${entryPath}`)
    }
  }
  const fixturesDir = join(target, FIXTURES_DIRNAME)
  if (!statSync(fixturesDir).isDirectory()) {
    fail(`既有输出目录的 ${FIXTURES_DIRNAME}/ 不是目录：${target}`)
  }
  for (const name of readdirSync(fixturesDir)) {
    const fixturePath = join(fixturesDir, name)
    if (!name.endsWith('.json') || lstatSync(fixturePath).isSymbolicLink() || !statSync(fixturePath).isFile()) {
      fail(`既有输出目录含未知内容，拒绝替换：${fixturePath}`)
    }
  }
  verifySnapshot(target)
  return true
}

function siblingTempPath(target, kind) {
  return join(dirname(target), `.${basename(target)}.${kind}-${randomUUID()}`)
}

/**
 * 先完整写 staging 并自校验，然后：
 *   - 新目录：直接 rename；
 *   - 既有快照：rename 到备份 → rename staging 到目标 → 成功后才清理备份；
 *   - 替换失败：回滚备份；回滚也失败则保留备份并在错误里给出路径。
 * 验证通过前绝不删除既有输出；清理只针对本次创建的 staging。
 */
export function writeSnapshot(outDir, fixtures, manifest, {
  repoRoot = root,
  runtimeRoot,
  rename = renameSync,
  remove = rmSync,
} = {}) {
  const target = resolveSafeOutput(outDir, { repoRoot, runtimeRoot })
  const replacing = assertReusableSnapshot(target)
  mkdirSync(dirname(target), { recursive: true })

  const staging = siblingTempPath(target, 'staging')
  let backup
  try {
    const fixturesDir = join(staging, FIXTURES_DIRNAME)
    mkdirSync(fixturesDir, { recursive: true })
    for (const fixture of fixtures) {
      writeFileSync(join(fixturesDir, fixture.name), fixture.bytes)
    }
    writeFileSync(join(staging, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
    verifySnapshot(staging)

    if (!replacing) {
      rename(staging, target)
      return
    }

    backup = siblingTempPath(target, 'backup')
    rename(target, backup)
    try {
      rename(staging, target)
    } catch (error) {
      try {
        rename(backup, target)
        backup = undefined
      } catch (rollbackError) {
        throw new Error(
          `替换快照失败且回滚失败；旧快照保留在 ${backup}：` +
            `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          { cause: error },
        )
      }
      throw error
    }
    try {
      remove(backup, { recursive: true, force: true })
    } catch {
      // 清理失败不影响替换结果；旧快照留在备份路径，不要为了干净删唯一副本。
    }
    backup = undefined
  } finally {
    remove(staging, { recursive: true, force: true })
  }
}

const USAGE = `Usage:
  node scripts/runtime-error-contract.mjs --check [--out <snapshot dir>]
  node scripts/runtime-error-contract.mjs --sync --runtime-root <runtime checkout> [--commit <sha>] [--out <dir>]`

export function main(argv = process.argv.slice(2)) {
  const options = {
    mode: 'check',
    runtimeRoot: undefined,
    commit: undefined,
    outDir: SNAPSHOT_DIR,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') options.mode = 'check'
    else if (arg === '--sync') options.mode = 'sync'
    else if (arg === '--help' || arg === '-h') options.mode = 'help'
    else if (arg === '--runtime-root') options.runtimeRoot = argv[(index += 1)]
    else if (arg.startsWith('--runtime-root=')) options.runtimeRoot = arg.slice('--runtime-root='.length)
    else if (arg === '--commit') options.commit = argv[(index += 1)]
    else if (arg.startsWith('--commit=')) options.commit = arg.slice('--commit='.length)
    else if (arg === '--out') options.outDir = resolve(argv[(index += 1)])
    else if (arg.startsWith('--out=')) options.outDir = resolve(arg.slice('--out='.length))
    else fail(`未知参数：${arg}`)
  }

  if (options.mode === 'help') {
    console.log(USAGE)
    return 0
  }
  if (options.mode === 'sync') {
    const { manifest } = syncSnapshot({
      runtimeRoot: options.runtimeRoot,
      commit: options.commit,
      outDir: options.outDir,
    })
    console.log(
      `[runtime-error-contract] 已同步 ${manifest.fixtures.length} 份 fixture：` +
        `${manifest.source.project}@${manifest.source.commit}（release ${manifest.source.release}）`,
    )
    return 0
  }
  const { manifest, fixtures } = verifySnapshot(options.outDir)
  console.log(
    `[runtime-error-contract] 快照校验通过：${fixtures.length} 份 fixture，` +
      `来源 ${manifest.source.project}@${manifest.source.commit}（release ${manifest.source.release}）`,
  )
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
