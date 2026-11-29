// Card 9cfed589 (Cybered's cron-shell-pane-writers survey, 7560bb6a/3325f71): this monitor wrote
// straight into a tmux pane from a scheduled-task process, the SAME race fleet-nudger.sh had
// (card 7560bb6a, see fleet-nudger-no-direct-pane-write.test.ts) -- an in-process pane mutex
// cannot reach a separate process, and the old line sent the text and the Enter as two calls with
// a `sleep 1` between them, a full second in which another writer's keystrokes could land in the
// middle of '/compact'.
//
// This is NOT a copy-paste of the nudger fix: /api/messages wraps every delivery with a
// "[Uzenet @X-tol ...]" trusted-peer prefix (agent-message-wrap.ts), so a literal '/compact' sent
// through it would arrive as prose, not as the built-in slash command Claude Code only recognizes
// as the first thing typed into an idle input. The fix here is POST /api/agents/:name/compact
// instead -- a new route mirroring the existing /api/agents/:name/auth/init, which already sends a
// literal '/login' the same way, through sendPromptToSession's in-process pane lock.
//
// Asserted against the script text: there is no unit to import, and the property IS textual.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store', 'context-compact-monitor.sh')
const src = readFileSync(SCRIPT, 'utf-8')
/** Lines that actually run, so a mention inside an explanatory comment does not count as a write. */
const code = src
  .split('\n')
  .filter((l) => !/^\s*#/.test(l))
  .join('\n')

describe('context-compact-monitor.sh never writes into a pane directly (card 9cfed589)', () => {
  it('sends no keystrokes to any tmux pane', () => {
    // The exact regression: this is the line the card's survey flagged as still open.
    expect(code, 'the monitor is writing into a pane again -- an in-process lock cannot reach a scheduled-task process').not.toMatch(
      /tmux[^\n]*send[-\s]keys/,
    )
  })

  it('has no sleep between a text write and an Enter -- the one-second interleave window', () => {
    expect(code).not.toMatch(/send[-\s]keys[^\n]*;\s*sleep/)
  })

  it('delivers through the agent-scoped compact API instead', () => {
    // Positive half: without it, deleting the fix entirely would pass the two checks above.
    expect(code).toMatch(/\/api\/agents\/\$\{?agent\}?\/compact/)
    expect(code).toMatch(/-X POST/)
  })

  it('never puts the bearer token in argv', () => {
    // The pre-existing property (card edb7559f): /proc/<pid>/cmdline is world-readable. The
    // request must keep using the 0600 header file already set up for the token-usage refresh.
    expect(code).not.toMatch(/-H\s+['"]?Authorization:/)
    expect(code).toMatch(/-H "@\$HDR_FILE"/)
  })

  it('skips the compact rather than crashing when no token is available', () => {
    // Under `set -u`, an unguarded reference to an unset HDR_FILE would abort the WHOLE run (every
    // remaining agent in the loop), not just this one compact.
    expect(code).toMatch(/HDR_FILE=""/)
    expect(code).toMatch(/\[\s*-z\s*"\$HDR_FILE"\s*\]/)
  })

  it('still resolves the ceiling reading from the DB before acting -- the fix did not remove the guard rails', () => {
    expect(code).toContain('token_usage')
    expect(code).toContain('COOLDOWN')
  })
})

// Card 9309c0f8 (Prompty's 41-70%-of-turns-above-200k measurement): the compact POST used a 15s
// client timeout (-m 15) against a route whose own server-side wait-for-idle-pane budget is 12s
// (PANE_IDLE_WAIT_TIMEOUT_MS, agent-process.ts) plus lock-queue/overhead on top -- MEASURED from
// context-compact-monitor.log: 468 of 667 historical SKIPs are curl exit 28, every single one at
// exactly the 15000ms ceiling, across every agent. Raised to 60s, matching the budget this same
// script already gives the token-usage/collect call just above it.
describe('context-compact-monitor.sh gives the compact POST enough client-side budget (card 9309c0f8)', () => {
  // Isolate the exact curl invocation that hits the compact endpoint, not the OTHER -m 15 calls
  // in this file (the agents-list read and the MikroB alert) -- those are fast reads/writes with
  // no pane-idle-wait behind them and are correctly left at 15s.
  const compactCallBlock = (() => {
    const idx = code.indexOf('/api/agents/${agent}/compact')
    expect(idx, 'could not find the compact POST call to isolate it').toBeGreaterThan(-1)
    // The curl invocation starts a line or two above the URL (resp="$(curl ... \<newline> -H ...)")
    return code.slice(Math.max(0, idx - 200), idx + 50)
  })()

  it('the compact POST curl call budgets at least 60s, not the old insufficient 15s', () => {
    expect(compactCallBlock, `expected '-m 60' near the compact call, got: ${compactCallBlock}`).toMatch(/-m 60\b/)
    expect(compactCallBlock).not.toMatch(/-m 15\b/)
  })

  it('the OTHER curl calls in this script (fast reads/writes, no pane-idle-wait) are unchanged at -m 15', () => {
    // Negative control: proves the fix is scoped to the one slow call, not a blanket timeout bump.
    const agentsListIdx = code.indexOf('/api/agents"')
    const agentsListBlock = code.slice(Math.max(0, agentsListIdx - 100), agentsListIdx)
    expect(agentsListBlock).toMatch(/-m 15\b/)
  })

  it('the token-usage/collect call keeps its own pre-existing -m 60 (precedent this fix follows)', () => {
    const idx = code.indexOf('token-usage/collect')
    const block = code.slice(Math.max(0, idx - 100), idx)
    expect(block).toMatch(/-m 60\b/)
  })
})
