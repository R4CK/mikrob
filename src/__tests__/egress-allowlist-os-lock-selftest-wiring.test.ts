// Card 4d923262 round 3 (CYBERED NO-GO 40728 B-3): grep found 0 references to
// store/egress-allowlist-os-lock.selftest.sh from any suite, test or package script -- its 25
// cases never ran in a fleet-test, only when someone ran it by hand. Same pattern and same
// reason as degraded-orchestrator-land-guard-selftest.test.ts (that file's own header explains
// it): a guard that is not wired into the suite the gate actually runs only protects a hand-run
// habit, not the repo.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const SH = join(REPO_ROOT, 'store', 'egress-allowlist-os-lock.selftest.sh')
const PY = join(REPO_ROOT, 'store', 'egress-allowlist-os-lock-fd.selftest.py')

describe('egress-allowlist-os-lock.selftest.sh (card 4d923262)', () => {
  it('the script exists', () => {
    expect(existsSync(SH)).toBe(true)
  })

  it('its selftest passes, no root needed', () => {
    const out = execFileSync('bash', [SH], { encoding: 'utf-8', timeout: 60_000 })
    expect(out).toMatch(/PASS=\d+ FAIL=0/)
    expect(out).not.toContain('NOT OK')
  }, 60_000)
})

describe('egress-allowlist-os-lock-fd.selftest.py (card 4d923262 round 3, CYBERED NO-GO 40728 B-3)', () => {
  it('the script exists', () => {
    expect(existsSync(PY)).toBe(true)
  })

  it('its mutation-checked selftest passes -- simulated kernel, real fds, real O_NOFOLLOW', () => {
    let out = ''
    try {
      out = execFileSync('python3', [PY], { encoding: 'utf-8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      const err = e as { stderr?: string; stdout?: string }
      throw new Error(`egress-allowlist-os-lock-fd.selftest.py failed:\n${err.stderr ?? ''}\n${err.stdout ?? ''}`)
    }
    // unittest's own summary goes to stderr by default; execFileSync above only captures stdout
    // on success, so a non-zero exit (any failed/errored case) throws and is caught above instead.
    void out
  }, 30_000)
})
