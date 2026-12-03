import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

function findRustc() {
  const candidates = [
    process.env.RUSTC,
    process.env.CARGO_HOME && join(process.env.CARGO_HOME, 'bin', 'rustc'),
    process.env.HOME && join(process.env.HOME, '.cargo', 'bin', 'rustc'),
    '/usr/local/bin/rustc',
  ].filter(Boolean)
  for (const root of ['/home', '/root']) {
    try {
      for (const user of readdirSync(root)) {
        candidates.push(join(root, user, '.cargo', 'bin', 'rustc'))
      }
    } catch {
      // The root may not be readable in a restricted test environment.
    }
  }
  candidates.push('rustc')
  return [...new Set(candidates)].find((candidate) =>
    spawnSync(candidate, ['-vV'], { encoding: 'utf8' }).status === 0
  )
}

const nativeSuites = [
  ['rendered ball geometry keeps fractional-scale input and native following aligned', 'voice_ball_geometry.rs'],
  ['quick overlay settles real focus loss and rejects stale lifecycle operations', 'overlay_lifecycle.rs'],
]

for (const [description, source] of nativeSuites) {
  test(description, () => {
    const directory = mkdtempSync('/var/tmp/bibit-voice-native-')
    try {
      const rustc = findRustc()
      assert.ok(rustc, 'rustc must be available through RUSTC, Cargo home, HOME, or PATH')
      const version = spawnSync(rustc, ['-vV'], { encoding: 'utf8' })
      assert.equal(version.status, 0, version.stderr)
      const host = version.stdout.match(/^host: (.+)$/m)?.[1]
      assert.ok(host, 'rustc must identify its host target')
      const compile = spawnSync(rustc, [
        '--edition=2021', '--test', '--target', host,
        fileURLToPath(new URL(`../src-tauri/src/${source}`, import.meta.url)),
        '-o', `${directory}/native-tests`,
      ], { encoding: 'utf8' })
      assert.equal(compile.status, 0, compile.stderr)
      const run = spawnSync(`${directory}/native-tests`, [], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stdout + run.stderr)
      process.stdout.write(run.stdout)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
