import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Card 789bd586 (MikroB decision 41288's binding fallback, CYBERSEC NO-GO 41876): the
// cross-call var-cache this file used to pin was removed entirely -- 13 of 13 unlisted
// reassignment shapes still answered silently from it across three fix rounds. The python
// suite now pins the opposite: no cache file/dir is ever created, and $VAR resolution is
// same-command only. CI wrapper for scripts/__tests__/outgoing-copy-gate-ia-var-cache.test.py,
// same pattern as outgoing-copy-gate-failclosed.test.ts.
const ROOT = join(__dirname, '..', '..')

describe('outgoing-copy-gate inter-agent var-cache removal contract', () => {
  it('the python suite passes (no cross-call state, $VAR resolution is same-command only)', () => {
    const res = spawnSync('python3', [join(ROOT, 'scripts', '__tests__', 'outgoing-copy-gate-ia-var-cache.test.py')], {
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
