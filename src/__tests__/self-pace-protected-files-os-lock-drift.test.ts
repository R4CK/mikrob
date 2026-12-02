// Card dd7c7488 fix round (CYBERSEC NO-GO 41007 F-3 / 41010 N-5, CYBERED NO-GO 41011 N-5, MikroB
// decision 41013): pins TARGETS in self-pace-protected-files-os-lock.sh against self-pace-gate.mjs's
// PROTECTED_STORE_FILES, so a seventh entry added to either list, or a rename on either side, goes
// red instead of silently leaving a target unlocked (or locking one that was never added to the
// software gate). config-overrides.json is the one documented exclusion (the dashboard process is
// its legitimate runtime writer -- see the script's own header and DECISIONS.md) and is subtracted
// from PROTECTED_STORE_FILES before comparing.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { PROTECTED_STORE_FILES } from '../../scripts/self-pace-gate.mjs'

const SCRIPT_PATH = join(__dirname, '..', '..', 'store', 'self-pace-protected-files-os-lock.sh')
const DOCUMENTED_EXCLUSION = 'config-overrides.json'

function parseTargets(): string[] {
  const src = readFileSync(SCRIPT_PATH, 'utf-8')
  const m = src.match(/\nTARGETS=\(\n([\s\S]*?)\n\)\n/)
  if (!m) throw new Error('could not find the TARGETS=( ... ) assignment in self-pace-protected-files-os-lock.sh')
  const names = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
  if (names.length === 0) throw new Error('TARGETS=( ... ) parsed to zero entries -- the regex matched the wrong block')
  return names
}

describe('self-pace-protected-files-os-lock.sh TARGETS drift (card dd7c7488 F-3)', () => {
  it('PROTECTED_STORE_FILES itself is non-empty (sanity on the import)', () => {
    expect(PROTECTED_STORE_FILES.size).toBeGreaterThan(0)
  })

  it('the documented exclusion IS still a member of PROTECTED_STORE_FILES (the software gate stays)', () => {
    expect(PROTECTED_STORE_FILES.has(DOCUMENTED_EXCLUSION)).toBe(true)
  })

  it('TARGETS equals PROTECTED_STORE_FILES minus the one documented exclusion', () => {
    const expected = [...(PROTECTED_STORE_FILES as Set<string>)].filter((f) => f !== DOCUMENTED_EXCLUSION).sort()
    expect(parseTargets().sort()).toEqual(expected)
  })

  it('the documented exclusion is NOT silently a member of TARGETS', () => {
    expect(parseTargets()).not.toContain(DOCUMENTED_EXCLUSION)
  })

  it('a seventh, undocumented name in TARGETS would be caught (negative control on the comparison itself)', () => {
    const expected = [...(PROTECTED_STORE_FILES as Set<string>)].filter((f) => f !== DOCUMENTED_EXCLUSION).sort()
    const mutated = [...parseTargets(), 'rogue-extra-target.json'].sort()
    expect(mutated).not.toEqual(expected)
  })
})
