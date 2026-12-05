import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Card 6821cde8 (CYBERSEC NO-GO 41876 F-3, pre-existing on develop): the same-command
// literal resolver (_ia_resolve_local_vars) treated its one visible NAME=value assignment
// as effective even when the SAME command rewrites NAME afterwards via a shape the regex
// cannot see (bare printf -v, a computed name, the dot builtin after a keyword, quote-split
// eval). CI wrapper for scripts/__tests__/outgoing-copy-gate-ia-same-command-reassign.test.py,
// same pattern as outgoing-copy-gate-ia-var-cache.test.ts.
const ROOT = join(__dirname, '..', '..')

describe('outgoing-copy-gate same-command reassignment (F-3) contract', () => {
  it('the python suite passes (each named reassignment shape is LOUD, the control still resolves)', () => {
    const res = spawnSync('python3', [join(ROOT, 'scripts', '__tests__', 'outgoing-copy-gate-ia-same-command-reassign.test.py')], {
      encoding: 'utf-8',
      timeout: 30_000,
    })
    if (res.status !== 0) {
      console.error(res.stdout)
      console.error(res.stderr)
    }
    expect(res.status).toBe(0)
  }, 35_000)
})
