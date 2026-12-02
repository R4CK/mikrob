import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Card 789bd586 LAST fix round (MikroB decision 41288, on CYBERSEC NO-GO 41286 and QA FAIL
// 41290 against Gate-SHA d734b9c10): F-2 (inversion-based reassignment guard closing the
// shapes the old allow-list missed -- printf -v, mapfile, +=, index-assign, getopts,
// select, eval, source, the dot builtin), F-1 (record-side non-dict-cache crash), F-4
// (credential-shaped values and secret-looking names, modes pinned under an explicit
// umask, read-side TTL). CI wrapper for
// scripts/__tests__/outgoing-copy-gate-var-cache-last-round.test.py, same pattern as the
// sibling hardening wrapper.
const ROOT = join(__dirname, '..', '..')

describe('outgoing-copy-gate var-cache LAST round contract (card 789bd586, decision 41288)', () => {
  it('the python suite passes (F-1/F-2/F-4 pins)', () => {
    const res = spawnSync(
      'python3',
      [join(ROOT, 'scripts', '__tests__', 'outgoing-copy-gate-var-cache-last-round.test.py')],
      { encoding: 'utf-8', timeout: 30_000 },
    )
    if (res.status !== 0) {
      console.error(res.stdout)
      console.error(res.stderr)
    }
    expect(res.status).toBe(0)
  }, 35_000)
})
