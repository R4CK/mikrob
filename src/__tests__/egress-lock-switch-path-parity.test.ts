// CYBERSEC NO-GO 40873 L-1 (pre-existing, not weakened by this card): nothing pinned that every
// reader looks at the SAME path the lock script actually creates the switch at. Mutants U5
// (trust.ts's DEFAULT_EGRESS_LOCK_SWITCH_PATH pointed at a nonexistent path) and U6 (the hook's
// own constant) stayed green on both the pre- and post-seam shas, because every test here runs
// with the real switch absent -- a wrong path and the right path are both just "absent" to a
// reader that never checks presence against the lock script's actual target.
//
// This file does not run any reader against a real file; it anchors to the literal assignment
// line in each of the four places the switch path is hardcoded and asserts they are byte-equal,
// so a divergence fails regardless of whether the real switch exists on the host running the
// test.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_EGRESS_LOCK_SWITCH_PATH,
  __setDefaultEgressLockSwitchPathForTests as setTrustOverride,
} from '../web/egress-allowlist-trust.js'
// @ts-expect-error -- plain .mjs hook script, no types
import { getDefaultEgressLockSwitchPath as getHookDefault, __setDefaultEgressLockSwitchPathForTests as setHookOverride } from '../../scripts/hooks/egress-gate.mjs'

const REPO_ROOT = join(import.meta.dirname, '..', '..')

describe('egress-lock switch path parity across every reader and the lock script', () => {
  it("egress-gate.mjs's resolved default (seam reset to undefined) equals trust.ts's DEFAULT_EGRESS_LOCK_SWITCH_PATH (mutant U5/U6)", () => {
    setHookOverride(undefined)
    setTrustOverride(undefined)
    expect(getHookDefault()).toBe(DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })

  it("yt_ingest_lib.py's EGRESS_LOCK_SWITCH_PATH literal equals the TS constant", () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts', 'yt-ingest', 'yt_ingest_lib.py'), 'utf-8')
    const line = src.split('\n').find((l) => /^EGRESS_LOCK_SWITCH_PATH\s*=/.test(l.trim()))
    expect(line, 'EGRESS_LOCK_SWITCH_PATH assignment line not found in yt_ingest_lib.py').toBeDefined()
    const match = line!.match(/=\s*["']([^"']+)["']/)
    expect(match, `could not parse the literal out of: ${line}`).not.toBeNull()
    expect(match![1]).toBe(DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })

  it("the lock script's own EGRESS_LOCK_SWITCH_PATH default literal equals the TS constant", () => {
    const src = readFileSync(join(REPO_ROOT, 'store', 'egress-allowlist-os-lock.sh'), 'utf-8')
    const line = src.split('\n').find((l) => /^EGRESS_LOCK_SWITCH_PATH=/.test(l.trim()))
    expect(line, 'EGRESS_LOCK_SWITCH_PATH assignment line not found in egress-allowlist-os-lock.sh').toBeDefined()
    const match = line!.match(/:-([^}]+)\}/)
    expect(match, `could not parse the default out of: ${line}`).not.toBeNull()
    expect(match![1]).toBe(DEFAULT_EGRESS_LOCK_SWITCH_PATH)
  })
})
