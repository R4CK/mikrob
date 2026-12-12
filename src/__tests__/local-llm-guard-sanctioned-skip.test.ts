// Card afdd60f9: store/local-llm-model-routing.selftest.sh no longer depends on the REAL Ollama's
// up/down state, sanctioned or not. This file used to pin the opposite property for card
// 970156ce/ca2d7873 (see git history for the original 9 tests: a sanctioned
// store/.gpu-crashloop-guard-masked.json flag skipped cases 1/3, and an UNsanctioned "Ollama down"
// had to still FAIL -- a deliberate decision over Cybersec's recorded objection, comment 21246,
// that "no answer -> skip" would hide real regressions).
//
// WHY THAT WHOLE MECHANISM IS GONE, not just relaxed. Measured 2026-11-29: Peti stopped Ollama by
// hand for the GPU (Telegram 14912) -- not the crashloop guard, so no flag existed -- and cases 1/3
// tried the real OLLAMA_HOST, got connection-refused, and went [FAIL], blocking every land in the
// fleet over a routing selftest that was not testing routing at that moment. The fix (this card)
// gives the selftest its own hermetic stub Ollama (same technique the OLD test 9 here already used
// to prove the fake-curl-on-PATH trick works: an empty /api/tags model list makes "model not
// pulled" still name whatever model actually reached the check, which is the real proof cases 1/3
// need) and makes the selftest use ONLY that stub, always. There is no more "down" state left for
// a flag to sanction, so the flag-reading mechanism itself is retired, not widened.
//
// THE 9 OLD TESTS AND WHAT REPLACES EACH ONE (rule 7: a disappearing test is a FAIL unless
// replaced):
//  1. "NO flag + Ollama down still FAILS"                    -> INVERTED on purpose: see
//     "the real OLLAMA_HOST is never reached" below, which proves a closed-port OLLAMA_HOST now
//     changes NOTHING (that old failure mode is exactly what this card closes).
//  2. "a flag naming ollama.service SKIPS... PRINTS reason"  -> "a stale guard flag changes
//     nothing" below (there is no skip left to trigger).
//  3. "summary still satisfies the wrapper on a skipped run" -> moot: skip no longer exists, so
//     every passing run is the ordinary non-zero-passed case, covered by every test below.
//  4. "flag path resolves through the SHARED state-dir helper" -> "the script no longer reads any
//     guard-flag or state-dir path at all" below (source-text pin).
//  5. "a flag naming a DIFFERENT unit does not license skip"  -> subsumed by "a stale guard flag
//     changes nothing" (any content, including this shape, changes nothing).
//  6. "a unit that merely CONTAINS the name is not the name"  -> subsumed, same as #5.
//  7. "a malformed flag fails CLOSED"                          -> subsumed, same as #5.
//  8. "a sanctioned flag with NO reason still skips"           -> subsumed, same as #5.
//  9. "a sanctioned flag does NOT skip once Ollama is actually answering again (ca2d7873)" ->
//     PROMOTED, not replaced: this was the proof that a fake-curl stub makes cases 1/3 run for real
//     and pass. The new "a routing regression still turns the matching case red" tests below are
//     that same proof applied unconditionally (every run, not just this one edge case), using a
//     real local-llm.sh mutant instead of a hand-written fake curl, which is the stronger form.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const STORE = join(REPO_ROOT, 'store')
const SELFTEST_SRC = join(STORE, 'local-llm-model-routing.selftest.sh')
const LOCAL_LLM_SRC = join(STORE, 'local-llm.sh')
const STATE_DIR_SRC = join(STORE, 'local-llm-state-dir.sh')
const LEDGER_APPEND_SRC = join(STORE, 'llm-ledger-append.py')

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'routing-selftest-hermetic-'))
})
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

/** A private copy of the selftest + local-llm.sh + its state-dir helper, so a mutation test can
 * edit the COPY of local-llm.sh without touching the real file every other concurrent worker/test
 * is reading (the same per-test-sed-copy technique store/gemini-local-subtask.selftest.sh already
 * documents, chosen over mutating the shared file in place). */
function makeWorkingCopy(): { selftest: string; localLlm: string } {
  const selftest = join(workDir, 'local-llm-model-routing.selftest.sh')
  const localLlm = join(workDir, 'local-llm.sh')
  copyFileSync(SELFTEST_SRC, selftest)
  copyFileSync(LOCAL_LLM_SRC, localLlm)
  copyFileSync(STATE_DIR_SRC, join(workDir, 'local-llm-state-dir.sh'))
  // card 14e32b11: local-llm.sh's log_usage() resolves llm-ledger-append.py via $HERE (its own
  // directory, i.e. workDir here) -- without this copy, the ledger write silently fails inside the
  // copy, and the ledger-isolation/fail_reason checks this card added to the selftest go [FAIL].
  copyFileSync(LEDGER_APPEND_SRC, join(workDir, 'llm-ledger-append.py'))
  // local-llm.sh's state-dir resolver falls back to $HERE itself (workDir) when workDir is not
  // inside a recognizable checkout -- so the model name + per-task skill prompts it reads need to
  // exist right here, the same files the cases below actually exercise (board-reconcile, code).
  copyFileSync(join(STORE, 'local-llm-model'), join(workDir, 'local-llm-model'))
  mkdirSync(join(workDir, 'local-llm-skills'))
  for (const skill of ['board-reconcile.txt', 'code.txt']) {
    copyFileSync(join(STORE, 'local-llm-skills', skill), join(workDir, 'local-llm-skills', skill))
  }
  return { selftest, localLlm }
}

function run(selftest: string, env: Record<string, string> = {}): { code: number; out: string } {
  try {
    const out = execFileSync('bash', [selftest], {
      encoding: 'utf-8',
      timeout: 120_000,
      env: { ...process.env, ...env },
    })
    return { code: 0, out }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { code: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

describe('the routing selftest is hermetic -- it never needs the real Ollama (card afdd60f9)', () => {
  it('the real OLLAMA_HOST is never reached: a closed-port override changes nothing', () => {
    // Property (c): this is the exact failure mode measured 2026-11-29 -- Ollama stopped by hand,
    // no gpu-crashloop-guard flag. Before this card that produced [FAIL] on cases 1 and 3. Now it
    // must be byte-for-byte the same result as not setting OLLAMA_HOST at all.
    const baseline = run(SELFTEST_SRC)
    const withDeadHost = run(SELFTEST_SRC, { OLLAMA_HOST: 'http://127.0.0.1:1' })
    expect(baseline.code).toBe(0)
    expect(withDeadHost.code).toBe(0)
    expect(withDeadHost.out).toBe(baseline.out)
    expect(withDeadHost.out).not.toContain('[FAIL]')
  })

  it('an unreachable internal stub still fails closed -- never silently skips or passes', () => {
    // Property (b): if the hermetic mechanism itself is broken, the run must go loud (FAIL), never
    // quiet. Simulated with a copy whose stub URL is pinned to a permanently-closed port instead of
    // the one the stub server actually bound (stand-in for "the stub never came up").
    const { selftest } = makeWorkingCopy()
    const src = readFileSync(selftest, 'utf-8')
    const broken = src.replace(
      'STUB_OLLAMA_HOST="http://127.0.0.1:$STUB_PORT"',
      'STUB_OLLAMA_HOST="http://127.0.0.1:1"'
    )
    expect(broken).not.toBe(src) // the replace actually matched; otherwise this proves nothing
    writeFileSync(selftest, broken)
    const { code, out } = run(selftest)
    expect(code).not.toBe(0)
    expect(out).toContain('[FAIL]')
    expect(out).not.toContain('[skip]') // the word, and the concept, no longer exist
  })

  it('a stale .gpu-crashloop-guard-masked.json flag changes nothing -- it is never read any more', () => {
    // Property (d). Written at every location the OLD mechanism could have resolved to (plain
    // $HERE next to the copy, and a GPU_GUARD_STATE_DIR env override), with content that used to be
    // the sanctioned shape.
    const { selftest } = makeWorkingCopy()
    writeFileSync(
      join(workDir, '.gpu-crashloop-guard-masked.json'),
      JSON.stringify({ units: 'ollama.service', reason: 'stale flag, should be inert now' })
    )
    const guardDir = mkdtempSync(join(tmpdir(), 'stale-guard-dir-'))
    writeFileSync(
      join(guardDir, '.gpu-crashloop-guard-masked.json'),
      JSON.stringify({ units: 'ollama.service', reason: 'also stale' })
    )
    try {
      const baseline = run(SELFTEST_SRC)
      const withFlags = run(selftest, { GPU_GUARD_STATE_DIR: guardDir })
      expect(withFlags.code).toBe(0)
      expect(withFlags.out).toBe(baseline.out)
    } finally {
      rmSync(guardDir, { recursive: true, force: true })
    }
  })

  it('the script no longer reads any guard-flag or state-dir path at all', () => {
    // Source-text pin, replacing old test 4 (which asserted the OPPOSITE: that the flag path DID
    // resolve through the shared helper). That helper usage is gone outright now. Comment lines are
    // stripped first (guards-that-pin-behaviour skill): the selftest's own header prose explains
    // WHY the old mechanism is gone and names it while doing so, which is not the thing being
    // pinned here -- the pin is that no RUNNING line still touches it.
    const src = readFileSync(SELFTEST_SRC, 'utf-8')
    const code = src
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n')
    expect(code).not.toContain('gpu-crashloop-guard-masked.json')
    expect(code).not.toContain('GPU_GUARD_STATE')
    expect(code).not.toContain('guard_masked_ollama')
    expect(code).not.toContain('ollama_actually_up')
    expect(code).not.toMatch(/\bskip\(/)
  })

  it('a routing regression (override never threaded to MODEL) still turns case 1 red, nothing else', () => {
    // Property (a). Mutant: force the routed-model branch dead, so MODEL always falls back to the
    // plain default regardless of what local-llm-model-routing.json says. The stub proves this is a
    // REAL regression test, not just always-green scaffolding.
    const { selftest, localLlm } = makeWorkingCopy()
    const src = readFileSync(localLlm, 'utf-8')
    const mutated = src.replace(
      'if [[ -n "$ROUTED" ]]; then MODEL="$ROUTED"; else MODEL="$(read_model)"; fi',
      'if false && [[ -n "$ROUTED" ]]; then MODEL="$ROUTED"; else MODEL="$(read_model)"; fi'
    )
    expect(mutated).not.toBe(src)
    writeFileSync(localLlm, mutated)
    const { code, out } = run(selftest)
    expect(code).not.toBe(0)
    expect(out).toContain('[FAIL] routed --task uses the overridden model')
    expect(out).toContain('explicit --model overrides routing') // case 3 line still printed
    expect(out).not.toContain('[FAIL] explicit --model overrides routing') // ...and still [ok]
  })

  it('a routing regression (explicit --model ignored) still turns case 3 red, nothing else', () => {
    const { selftest, localLlm } = makeWorkingCopy()
    const src = readFileSync(localLlm, 'utf-8')
    const mutated = src.replace('--model)  MODEL="$2"; shift 2 ;;', '--model)  shift 2 ;;')
    expect(mutated).not.toBe(src)
    writeFileSync(localLlm, mutated)
    const { code, out } = run(selftest)
    expect(code).not.toBe(0)
    expect(out).toContain('[FAIL] explicit --model overrides routing')
    expect(out).toContain('routed --task uses the overridden model') // case 1 line still printed
    expect(out).not.toContain('[FAIL] routed --task uses the overridden model') // ...and still [ok]
  })
})
