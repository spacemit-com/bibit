/**
 * 跨端错误契约快照的门禁自测。
 *
 * 这里刻意构造"缺文件 / 空目录 / 格式错 / 摘要不符 / schema 错 / 来源不对"，
 * 断言 `verifySnapshot` 与 `syncSnapshot` 真的拒绝，而不是把异常吞成跳过。
 * 正常路径同时断言九份 fixture 的结构化字段（ui_detail_keys 对应的 details）
 * 都被快照保留。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  FORMAT_VERSION,
  SNAPSHOT_DIR,
  SOURCE_REPOSITORY,
  SOURCE_PROJECT,
  readSnapshotManifest,
  syncSnapshot,
  validateFixture,
  verifySnapshot,
  writeSnapshot,
} from './runtime-error-contract.mjs'

const GUI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

const withTempDir = (run) => {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-error-contract-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const copySnapshot = (parent) => {
  const target = join(parent, 'snapshot')
  cpSync(SNAPSHOT_DIR, target, { recursive: true })
  return target
}

const mutateManifest = (snapshotDir, mutate) => {
  const path = join(snapshotDir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  mutate(manifest)
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** 改写一份 fixture 并同步更新清单摘要，让后续失败只能来自被测试的那道门。 */
const rewriteFixture = (snapshotDir, name, data) => {
  const bytes = Buffer.from(`${JSON.stringify(data, null, 2)}\n`)
  writeFileSync(join(snapshotDir, 'fixtures', name), bytes)
  const manifest = readSnapshotManifest(snapshotDir)
  const entry = manifest.fixtures.find((candidate) => candidate.name === name)
  assert.ok(entry, `清单缺少 ${name}`)
  entry.sha256 = createHash('sha256').update(bytes).digest('hex')
  entry.bytes = bytes.length
  writeFileSync(join(snapshotDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

const createRuntimeRepo = (parent) => {
  const repo = join(parent, 'runtime')
  const fixtures = join(repo, 'tests/fixtures/error-contract')
  mkdirSync(fixtures, { recursive: true })
  for (const name of readdirSync(join(SNAPSHOT_DIR, 'fixtures'))) {
    cpSync(join(SNAPSHOT_DIR, 'fixtures', name), join(fixtures, name))
  }
  writeFileSync(
    join(repo, 'pyproject.toml'),
    '[project]\nname = "bianbu-agent"\nversion = "9.9.9"\n',
  )
  git(repo, 'init', '-q')
  git(repo, 'remote', 'add', 'origin', SOURCE_REPOSITORY)
  git(repo, 'add', '.')
  git(
    repo,
    '-c', 'user.email=test@example.com',
    '-c', 'user.name=runtime-contract-test',
    'commit', '-qm', 'error contract fixtures',
  )
  return repo
}

test('正常快照：九份 fixture、摘要与结构化字段完整', () => {
  const { manifest, fixtures } = verifySnapshot()
  assert.equal(manifest.format, FORMAT_VERSION)
  assert.equal(manifest.source.project, SOURCE_PROJECT)
  assert.match(manifest.source.commit, /^[0-9a-f]{40}$/)
  assert.ok(manifest.source.release.length > 0)
  assert.equal(fixtures.length, 9)
  const names = fixtures.map((fixture) => fixture.name)
  assert.deepEqual(names, [...names].sort())

  for (const fixture of fixtures) {
    validateFixture(fixture.name, fixture.data)
    const available = new Set([
      ...Object.keys(fixture.data.error.details),
      ...Object.keys(fixture.data.diagnostic?.details ?? {}),
    ])
    for (const key of fixture.data.ui_detail_keys ?? []) {
      assert.ok(available.has(key), `${fixture.name} 的结构化字段 ${key} 丢失`)
    }
  }
})

test('缺少 manifest 必须失败', () =>
  withTempDir((directory) => {
    assert.throws(() => verifySnapshot(directory), /缺少快照清单/)
  }))

test('空 fixture 目录必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    rmSync(join(snapshot, 'fixtures'), { recursive: true, force: true })
    mkdirSync(join(snapshot, 'fixtures'))
    assert.throws(() => verifySnapshot(snapshot), /fixture 目录为空/)
  }))

test('缺文件必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    rmSync(join(snapshot, 'fixtures', 'provider-timeout.json'))
    assert.throws(() => verifySnapshot(snapshot), /快照缺少 fixture：provider-timeout\.json/)
  }))

test('多出未登记文件必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    writeFileSync(join(snapshot, 'fixtures', 'unexpected.json'), '{}')
    assert.throws(() => verifySnapshot(snapshot), /未登记 fixture：unexpected\.json/)
  }))

test('格式版本不符必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    mutateManifest(snapshot, (manifest) => {
      manifest.format = FORMAT_VERSION + 1
    })
    assert.throws(() => verifySnapshot(snapshot), /不支持的快照格式版本/)
  }))

test('摘要不符必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    const path = join(snapshot, 'fixtures', 'provider-timeout.json')
    writeFileSync(path, readFileSync(path, 'utf8').replace('"retryable": true', '"retryable": false'))
    assert.throws(() => verifySnapshot(snapshot), /大小与清单不符|sha256 与清单不符/)
  }))

test('schema 错误必须失败', () =>
  withTempDir((directory) => {
    const snapshot = copySnapshot(directory)
    const source = JSON.parse(readFileSync(join(snapshot, 'fixtures', 'skill-unavailable.json'), 'utf8'))
    rewriteFixture(snapshot, 'skill-unavailable.json', {
      ...source,
      error: { ...source.error, code: '' },
    })
    assert.throws(() => verifySnapshot(snapshot), /error\.code 必须是非空字符串/)
  }))

test('同步：从显式 Runtime 目录生成快照并锁定来源', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = join(directory, 'out')
    const { manifest } = syncSnapshot({ runtimeRoot: repo, outDir })
    assert.equal(manifest.source.commit, git(repo, 'rev-parse', 'HEAD'))
    assert.equal(manifest.source.release, '9.9.9')
    assert.equal(manifest.fixtures.length, 9)
    assert.equal(verifySnapshot(outDir).fixtures.length, 9)
  }))

test('同步：来源仓库不符必须失败', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    git(repo, 'remote', 'set-url', 'origin', 'git@example.com:other/agent-runtime.git')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: join(directory, 'out') }),
      /Runtime 来源不符/,
    )
  }))

test('同步：未提交的工作树改动必须失败', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const path = join(repo, 'tests/fixtures/error-contract/provider-timeout.json')
    writeFileSync(path, readFileSync(path, 'utf8').replace('"retryable": true', '"retryable": false'))
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: join(directory, 'out') }),
      /与提交 [0-9a-f]+ 的内容不一致/,
    )
  }))

test('同步：--commit 与 HEAD 不一致必须失败', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, commit: '0'.repeat(40), outDir: join(directory, 'out') }),
      /与 Runtime HEAD [0-9a-f]+ 不一致/,
    )
  }))

test('同步：fixture 数量不符必须失败', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    rmSync(join(repo, 'tests/fixtures/error-contract/skill-unavailable.json'))
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: join(directory, 'out') }),
      /Runtime fixture 数量必须是 9，实际 8/,
    )
  }))

test('同步：未显式给出 Runtime 目录必须失败', () =>
  assert.throws(() => syncSnapshot({}), /需要显式 --runtime-root/))

test('同步：非 git 目录必须失败', () =>
  withTempDir((directory) => {
    assert.throws(
      () => syncSnapshot({ runtimeRoot: directory, outDir: join(directory, 'out') }),
      /不是 git 仓库/,
    )
  }))

test('同步：--out 仓库根被拒绝且内容不变', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const before = readFileSync(join(GUI_ROOT, 'package.json'), 'utf8')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: GUI_ROOT }),
      /拒绝把快照写到仓库根或其祖先/,
    )
    assert.equal(readFileSync(join(GUI_ROOT, 'package.json'), 'utf8'), before)
  }))

test('同步：Runtime 源目录被拒绝且内容不变', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const before = readFileSync(join(repo, 'pyproject.toml'), 'utf8')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: repo }),
      /Runtime 源目录或其祖先\/子目录/,
    )
    assert.equal(readFileSync(join(repo, 'pyproject.toml'), 'utf8'), before)
  }))

test('同步：既有非快照目录被拒绝且内容不变', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = join(directory, 'existing')
    mkdirSync(outDir)
    writeFileSync(join(outDir, 'keep.txt'), 'keep')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir }),
      /既有输出目录不是快照目录/,
    )
    assert.equal(readFileSync(join(outDir, 'keep.txt'), 'utf8'), 'keep')
  }))

test('同步：校验失败的既有快照不被删除', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = copySnapshot(directory)
    writeFileSync(join(outDir, 'manifest.json'), '{}\n')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir }),
      /不支持的快照格式版本/,
    )
    assert.equal(readFileSync(join(outDir, 'manifest.json'), 'utf8'), '{}\n')
  }))

test('同步：符号链接输出路径被拒绝且目标内容不变', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const real = join(directory, 'real')
    mkdirSync(real)
    writeFileSync(join(real, 'keep.txt'), 'keep')
    const link = join(directory, 'link')
    symlinkSync(real, link, 'dir')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: link }),
      /输出路径不能是符号链接/,
    )
    assert.equal(readFileSync(join(real, 'keep.txt'), 'utf8'), 'keep')
  }))

test('同步：可安全替换已验证的既有快照', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = join(directory, 'snapshot')
    syncSnapshot({ runtimeRoot: repo, outDir })
    const first = readSnapshotManifest(outDir)
    syncSnapshot({ runtimeRoot: repo, outDir })
    const second = readSnapshotManifest(outDir)
    assert.equal(second.source.commit, first.source.commit)
    assert.equal(verifySnapshot(outDir).fixtures.length, 9)
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.includes('.staging-') || name.includes('.backup-')),
      [],
    )
  }))

test('替换失败时回滚旧快照且不丢内容', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = join(directory, 'snapshot')
    syncSnapshot({ runtimeRoot: repo, outDir })
    const before = verifySnapshot(outDir)
    const resumeOnFailure = (from, to) => {
      if (String(from).includes('.staging-')) throw new Error('simulated rename failure')
      renameSync(from, to)
    }
    assert.throws(
      () => writeSnapshot(outDir, before.fixtures, before.manifest, {
        rename: resumeOnFailure,
        runtimeRoot: repo,
      }),
      /simulated rename failure/,
    )
    const after = verifySnapshot(outDir)
    assert.equal(after.manifest.source.commit, before.manifest.source.commit)
    assert.deepEqual(
      after.fixtures.map((fixture) => fixture.name),
      before.fixtures.map((fixture) => fixture.name),
    )
    for (const fixture of after.fixtures) {
      const original = before.fixtures.find((candidate) => candidate.name === fixture.name)
      assert.equal(fixture.bytes.toString('hex'), original.bytes.toString('hex'))
    }
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.includes('.staging-') || name.includes('.backup-')),
      [],
    )
  }))

test('同步：来源错误的凭据不出现在错误信息里', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    git(repo, 'remote', 'set-url', 'origin', 'https://user:secret-token@example.com/other/agent-runtime.git')
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: join(directory, 'out') }),
      (error) => {
        const message = String(error.message)
        assert.ok(!message.includes('secret-token'), '错误信息泄露了 token')
        assert.ok(!message.includes('user:'), '错误信息泄露了用户名')
        assert.match(message, /example\.com\/other\/agent-runtime/)
        return true
      },
    )
  }))

test('同步：文件系统根被拒绝', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: '/' }),
      /拒绝把快照写到文件系统根/,
    )
    assert.ok(existsSync('/'))
  }))

test('同步：仓库根的祖先被拒绝且内容不变', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const ancestor = dirname(GUI_ROOT)
    assert.throws(
      () => syncSnapshot({ runtimeRoot: repo, outDir: ancestor }),
      /拒绝把快照写到仓库根或其祖先/,
    )
    assert.ok(existsSync(ancestor))
  }))

test('替换与回滚都失败时保留备份而不是丢旧快照', () =>
  withTempDir((directory) => {
    const repo = createRuntimeRepo(directory)
    const outDir = join(directory, 'snapshot')
    syncSnapshot({ runtimeRoot: repo, outDir })
    const before = verifySnapshot(outDir)
    const failOnTemp = (from, to) => {
      if (String(from).includes('.staging-') || String(from).includes('.backup-')) {
        throw new Error('simulated rename failure')
      }
      renameSync(from, to)
    }
    assert.throws(
      () => writeSnapshot(outDir, before.fixtures, before.manifest, {
        rename: failOnTemp,
        runtimeRoot: repo,
      }),
      /替换快照失败且回滚失败.*旧快照保留在/,
    )
    const backups = readdirSync(directory).filter((name) => name.includes('.backup-'))
    assert.equal(backups.length, 1)
    const preserved = verifySnapshot(join(directory, backups[0]))
    assert.equal(preserved.manifest.source.commit, before.manifest.source.commit)
    assert.equal(preserved.fixtures.length, 9)
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.includes('.staging-')),
      [],
    )
  }))
