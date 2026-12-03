import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliSource = readFileSync(
  path.join(repoRoot, 'src-tauri', 'src', 'runtime', 'cli.rs'),
  'utf8'
)
const deliveryGuide = readFileSync(
  path.join(repoRoot, 'docs', 'development', 'agent-delivery.md'),
  'utf8'
)

const cliRegressionTests = [
  'time_approval_requires_one_safe_action_and_both_decisions',
  'cli_approval_resolution_binds_original_identity_and_digest',
  'approval_terminal_only_accepts_explicit_y_and_discards_cancelled_input',
  'execute_prompt_reads_pty_y_and_n_decisions',
  'execute_prompt_denies_time_approval_when_wait_limit_expires',
  'execute_prompt_denies_time_approval_on_injected_interrupt',
  'approval_receipts_distinguish_denial_from_uncertain_results',
  'denied_approval_does_not_render_run_completion_as_success',
]

test('CLI time approval regression suite remains discoverable and runnable', () => {
  for (const testName of cliRegressionTests) {
    assert.match(
      cliSource,
      new RegExp(`\\bfn\\s+${testName}\\s*\\(`),
      `missing inline Rust regression: ${testName}`
    )
  }
  assert.match(deliveryGuide, /cargo test --locked --lib runtime::cli/)
  assert.match(deliveryGuide, /CLI 时间审批/)
})
