import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Card 789bd586 req 2: cross-call session-scoped var-cache for @$VAR/file.json inter-agent
// bodies, so a later Bash call can still resolve a scratchpad var set in an earlier one.
// CI wrapper for scripts/__tests__/outgoing-copy-gate-ia-var-cache.test.py, same pattern as
// outgoing-copy-gate-failclosed.test.ts.
const ROOT = join(__dirname, '..', '..')

describe('outgoing-copy-gate inter-agent var-cache contract', () => {
  it('the python suite passes (cross-call @$VAR resolution, session-scoped)', () => {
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
