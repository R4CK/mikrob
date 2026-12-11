// Card 9906af70 (WhiteHat2 N1 follow-up on 5d9eeaf8, Gate-SHA dcb36eb3, comment 20943):
// scripts/migrate.sh, ported from upstream, carried the Bearer token in curl's own argv
// (-H "$AUTH_HEADER" where AUTH_HEADER="Authorization: Bearer $(cat ...)") -- readable by any
// local process via /proc/<pid>/cmdline. token-argv-doc-sweep.test.ts's repo-wide sweep already
// catches this class generically; this is the dedicated pin the card asked for, specifically on
// this file, so a future edit that reintroduces the pattern fails close to the change that did it.
//
// Card e30b6a0a (10a189bed): moved from a 0600 tempfile to VOICETOKENLEAK1101 round 3 (process
// substitution, -H @<(printf ...)) to match upstream and the other scripts in this codebase
// (doctor.sh, agent-msg.sh, agent-msg-get.sh, watchdog.sh); this pin was updated to match.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = readFileSync(join(import.meta.dirname, '..', '..', 'scripts', 'migrate.sh'), 'utf8')

describe('scripts/migrate.sh: the auth header never reaches curl argv', () => {
  it('builds the header into AUTH_HEADER, export -n\'d so it never carries an inherited export attribute', () => {
    expect(SRC).toMatch(/AUTH_HEADER="Authorization: Bearer \$\(cat "\$TOKEN_FILE"\)"/)
    expect(SRC).toContain('export -n AUTH_HEADER')
  })

  it('both curl calls read the header via process substitution, never -H "$AUTH_HEADER" directly', () => {
    const codeLines = SRC.split('\n').filter((l) => !l.trim().startsWith('#'))
    const curlCalls = codeLines.filter((l) => l.includes('-H @<(printf \'%s\\n\' "$AUTH_HEADER")'))
    expect(curlCalls.length).toBe(2)
    expect(SRC).not.toMatch(/-H "\$AUTH_HEADER"/)
  })

  it('AUTH_HEADER never reaches disk (no tempfile, no HDR_FILE)', () => {
    expect(SRC).not.toContain('HDR_FILE')
    expect(SRC).not.toContain('mktemp')
  })

  it('the no-token fallback still sends a header curl accepts (non-empty -H)', () => {
    expect(SRC).toContain('AUTH_HEADER="X-No-Auth: 1"')
  })
})
