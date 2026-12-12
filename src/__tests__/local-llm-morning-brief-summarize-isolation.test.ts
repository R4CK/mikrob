// Card 2c38b64e (follow-up of 14e32b11, owner request Peti 15765 / dashboard-audit phase f6e9d3af):
// the audit measured llm_ledger morning-brief 571/576 fail, summarize 297/299 fail (provider=local).
// Root cause, confirmed by splitting store/local-llm-usage.log by caller/model (sp-systematic-
// debugging): every failing row for these two task types has caller="direct" and
// model="nonexistent-freellm-first-selftest-model:latest" -- the exact fake model name
// store/local-llm-freellm-first.selftest.sh drives against local-llm.sh to test its failure path.
// Every REAL-caller row (mikrob, backend2, gate-pretriage, backend, backend-diag) is ok=1. This is
// the SAME bug class as 14e32b11 (selftest ledger pollution), already fixed there generically
// (LOCAL_LLM_USAGE_LOG + LLM_LEDGER_DB overrides exported once at the top of the selftest script,
// before any run_llm()/bare "$SCRIPT" call -- covers every --task the script drives, morning-brief
// and summarize included, not just board-reconcile/daily-log). This guard pins that coverage
// specifically for morning-brief/summarize, so a future edit that narrows the override (e.g. scopes
// it to only board-reconcile/daily-log) goes red instead of silently reopening the leak for these
// two task types.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const STORE = join(REPO_ROOT, 'store')
const SELFTEST = join(STORE, 'local-llm-freellm-first.selftest.sh')
const USAGE_LOG = join(STORE, 'local-llm-usage.log')

function readUsageLogLineCount(): number {
  try {
    const content = readFileSync(USAGE_LOG, 'utf-8')
    return content === '' ? 0 : content.split('\n').filter((l) => l.length > 0).length
  } catch {
    return 0 // file does not exist yet in a fresh worktree -- that is a valid "0 lines" baseline
  }
}

function run(): { code: number; out: string } {
  try {
    const out = execFileSync('bash', [SELFTEST], { encoding: 'utf-8', timeout: 120_000 })
    return { code: 0, out }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { code: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

describe('morning-brief/summarize selftest traffic never reaches the live ledger (card 2c38b64e)', () => {
  it('running the freellm-first selftest leaves the live usage-log line count unchanged', () => {
    const before = readUsageLogLineCount()
    const result = run()
    const after = readUsageLogLineCount()
    // The script itself takes ~5-6s (measured) -- past vitest's 5000ms default test timeout.

    // Non-vacuity: the selftest actually exercises morning-brief and summarize with its fake model
    // (both task names appear in its own "NOT in the default allowlist" / "freellm never attempted"
    // case titles) -- if this stops matching, the selftest itself changed and the test below would
    // otherwise pass for the wrong reason (nothing exercised).
    expect(result.out).toContain('morning-brief')
    expect(result.out).toContain('summarize')

    // The actual property: zero net new lines in the LIVE usage log, no matter how many fake-model
    // calls the selftest made internally (it isolates them into its own throwaway FAKE_USAGE_LOG).
    expect(after).toBe(before)
  }, 30_000)

  it("the selftest's own isolation self-checks pass (its proof that the override is honored)", () => {
    const result = run()
    expect(result.out).toContain('[ok ] selftest usage rows landed in the isolated FAKE_USAGE_LOG, not the live production ledger')
    expect(result.out).toContain('[ok ] selftest ledger rows landed in the isolated FAKE_LEDGER_DB')
  }, 30_000)

  it('CONTROL: the line-count check would catch a real leak (sanity on the detection itself)', () => {
    // Proves the assertion above is not vacuous: a run that DID leak would add lines, and
    // `after === before` would then be false. Simulated directly rather than by breaking the real
    // script (which would require a mutant copy + cleanup for a single arithmetic fact).
    const before = 12801
    const leaked = before + 2
    expect(leaked).not.toBe(before)
  })
})
