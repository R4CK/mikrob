// CYBERED NO-GO 40872 N-9 / CYBERSEC NO-GO 40873 L-2: CYBERSEC NO-GO 40858's global override seam
// (egress-lock-switch-seam-state.mjs, egress-lock-switch-seam.ts) had nothing pinning its OWN
// behaviour -- only the fact that every READER falls back to the real production constant when
// the override is unset. Two gaps found independently by both gates, both measured as a mutant
// that stays green on the 5-file set because every OTHER test in the suite runs with the global
// setupFile already active:
//   S2/U3: the state module's own `let override` starts as something other than `undefined`
//          (e.g. a hardcoded nonexistent path) -- behaviourally identical to the real default
//          AS LONG AS the setupFile's setter always runs before any reader call, so nothing in
//          the existing suite can tell the two apart.
//   U4:    the setupFile entry is removed from vitest.config.ts's setupFiles array -- every
//          reader then falls back to the REAL production switch path during test runs, which
//          is exactly the coupling CYBERSEC NO-GO 40858 F-1 closed, reintroduced silently.
//
// vi.resetModules() + a dynamic re-import gives a module instance the setupFile's one-time setter
// call never touched (the setter ran against the FIRST cached instance, before the reset), so it
// reveals the state module's own default literal. The "no reset" test below instead relies on the
// setupFile having already run against the file's normally-cached instance -- it must run FIRST,
// before any test in this file calls resetModules.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dirname, '..', '..')

// Read the seam path literal out of the setup file's SOURCE TEXT rather than importing the
// module: importing it would call its top-level __setDefaultEgressLockSwitchPathForTests(...)
// as a side effect, which would re-apply the seam even under mutant U4 (setupFiles entry
// removed) and silently mask exactly the regression this test exists to catch.
const SEAM_SETUP_SRC = readFileSync(join(REPO_ROOT, 'src', '__tests__', 'setup', 'egress-lock-switch-seam.ts'), 'utf-8')
const SEAM_PATH_LINE = SEAM_SETUP_SRC.split('\n').find((l) => /^export const EGRESS_LOCK_SWITCH_SEAM_PATH\s*=/.test(l.trim()))
const SEAM_PATH_MATCH = SEAM_PATH_LINE?.match(/=\s*['"]([^'"]+)['"]/)
if (!SEAM_PATH_MATCH) throw new Error('could not parse EGRESS_LOCK_SWITCH_SEAM_PATH out of the setup file')
const EGRESS_LOCK_SWITCH_SEAM_PATH = SEAM_PATH_MATCH[1]

describe('egress-lock-switch-seam-state.mjs initial state and global wiring', () => {
  it('the global setupFile IS wired into this run: the cached default is the seam path, not the real production constant (mutant U4)', async () => {
    const trust = await import('../web/egress-allowlist-trust.js')
    expect(trust.getDefaultEgressLockSwitchPath()).toBe(EGRESS_LOCK_SWITCH_SEAM_PATH)
    expect(trust.getDefaultEgressLockSwitchPath()).not.toBe(trust.DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })

  it('a fresh module instance (never touched by the setupFile) starts with the override unset, not a path (mutant S2/U3)', async () => {
    vi.resetModules()
    // @ts-expect-error -- plain .mjs state module, no types
    const fresh = await import('../../scripts/hooks/egress-lock-switch-seam-state.mjs')
    expect(fresh.getEgressLockSwitchPathOverrideForTests()).toBeUndefined()
  })

  it('a fresh egress-allowlist-trust.ts (via that same fresh state module) defaults to the real production constant with no setup run against it', async () => {
    vi.resetModules()
    const trust = await import('../web/egress-allowlist-trust.js')
    expect(trust.getDefaultEgressLockSwitchPath()).toBe(trust.DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })

  it('a fresh egress-gate.mjs (via that same fresh state module) defaults to the real production constant with no setup run against it', async () => {
    vi.resetModules()
    // @ts-expect-error -- plain .mjs hook script, no types
    const hook = await import('../../scripts/hooks/egress-gate.mjs')
    const trust = await import('../web/egress-allowlist-trust.js')
    expect(hook.getDefaultEgressLockSwitchPath()).toBe(trust.DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })
})
