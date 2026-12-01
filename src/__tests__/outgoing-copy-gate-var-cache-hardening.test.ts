import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Card 789bd586 fix round (MikroB decision 41024, CYBERSEC NO-GO 41020/41021 on the first
// var-cache REVIEW): F-1 (never answer a reassigned name from the stale cache), F-2 (never
// cache a secret-looking name or a non-path value; hardened dir/file modes; TTL purge on
// write), F-5 (no session_id -> no record, no read). CI wrapper for
// scripts/__tests__/outgoing-copy-gate-var-cache-hardening.test.py, same pattern as the
// sibling ia-var-cache wrapper.
const ROOT = join(__dirname, '..', '..')

describe('outgoing-copy-gate var-cache hardening contract (card 789bd586 fix round)', () => {
  it('the python suite passes (F-1/F-2/F-5/F-4 pins)', () => {
    const res = spawnSync(
      'python3',
      [join(ROOT, 'scripts', '__tests__', 'outgoing-copy-gate-var-cache-hardening.test.py')],
      { encoding: 'utf-8', timeout: 30_000 },
    )
    if (res.status !== 0) {
      console.error(res.stdout)
      console.error(res.stderr)
    }
    expect(res.status).toBe(0)
  }, 35_000)
})
