// Regression for the land refusal on 0efdb5921 (comment 44809, card 39f52399): fleet_test_on_exit
// now gates notify on `$$ = $FLEET_TEST_ROOT_PID`, but store/fleet-test-notify-injection.selftest.sh
// only sources the extracted FUNCTIONS -- never the top-level line that assigns FLEET_TEST_ROOT_PID
// in the first place -- so its own notify cases (6/6b/6c) failed BOTH standalone (measured: the
// self-assignment is simply missing from the sourced environment) and nested under a real
// fleet-test.sh run (the ambient pid leaks in and never matches the child's own $$). The gate's own
// standalone-only reproduction masked the first half ("a standalone run... passes, which is likely
// why the gate did not see it" -- comment 44809's hypothesis was the SECOND half only).
//
// Fixed in store/fleet-test-notify-injection.selftest.sh: the ROOT_PID self-assignment line is now
// extracted from the real script into FUNCS_WITH_TRAP (same anchor-checked pattern as the EXIT/TERM/
// INT/HUP trap lines already there), and each notify-asserting child `unset`s any inherited
// FLEET_TEST_ROOT_PID before sourcing it, so it always re-derives to that child's own $$ -- a
// genuine top-level invocation, regardless of what the parent process happened to inherit.
//
// This test runs the selftest script itself (not fleet-test.sh) as a real child process, twice: once
// with the ambient env exactly as a bare run would see it, and once with FLEET_TEST_ROOT_PID forced
// to an unrelated pid first (card/39f52399's land-refusal env, mikrob msg_id:32020/comment 44809's
// explicit ask). Both must still report PASS.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SELFTEST = join(ROOT, 'store', 'fleet-test-notify-injection.selftest.sh')

function run(env: Record<string, string | undefined>): { code: number; out: string } {
  try {
    const out = execFileSync('bash', [SELFTEST], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: { ...process.env, ...env },
    })
    return { code: 0, out }
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string; message?: string }
    return { code: err.status ?? -1, out: err.stdout ?? err.message ?? '' }
  }
}

describe('fleet-test-notify-injection.selftest.sh survives an inherited FLEET_TEST_ROOT_PID', () => {
  it('passes with no FLEET_TEST_ROOT_PID in the environment (bare run)', () => {
    const { code, out } = run({ FLEET_TEST_ROOT_PID: undefined })
    expect(out).toContain('fleet-test-notify-injection.selftest: 26 case(s), PASS')
    expect(code).toBe(0)
  }, 60_000)

  it('passes with FLEET_TEST_ROOT_PID pre-exported to an unrelated pid (simulated nested run)', () => {
    const { code, out } = run({ FLEET_TEST_ROOT_PID: '99999' })
    expect(out).toContain('fleet-test-notify-injection.selftest: 26 case(s), PASS')
    expect(code).toBe(0)
  }, 60_000)

  it('MUTANT: without the FLEET_TEST_ROOT_PID self-assignment extraction, the nested case goes red', () => {
    const source = readFileSync(SELFTEST, 'utf-8')
    const anchor = 'grep -m1 \'^FLEET_TEST_ROOT_PID="\\${FLEET_TEST_ROOT_PID:-\\$\\$}"$\' "$SRC" >> "$FUNCS_WITH_TRAP"'
    if (!source.includes(anchor)) {
      throw new Error('selftest script text drifted: the ROOT_PID self-assignment extraction line is gone')
    }
    const mutated = source.replace(anchor, '# removed by mutation test')
    const tmp = join(tmpdir(), `39f52399-mutant-${process.pid}.sh`)
    writeFileSync(tmp, mutated)
    try {
      let code = 0
      let out = ''
      try {
        out = execFileSync('bash', [tmp], {
          encoding: 'utf-8',
          timeout: 60_000,
          env: { ...process.env, FLEET_TEST_ROOT_PID: '99999' },
        })
      } catch (e) {
        const err = e as { status?: number | null; stdout?: string }
        code = err.status ?? -1
        out = err.stdout ?? ''
      }
      expect(code).not.toBe(0)
      expect(out).not.toContain('26 case(s), PASS')
    } finally {
      rmSync(tmp, { force: true })
    }
  }, 60_000)
})
