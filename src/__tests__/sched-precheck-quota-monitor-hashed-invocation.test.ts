import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPreCheckAsync } from '../web/schedule-runner.js'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'

// card ff7e2f96: quota-monitor's precheck is a store/ script (not under scripts/), so the
// runner's registry treats it as a verified, HASHED precheck and runs it via
// `bash -c <bytes> <path>` (preCheckInvocation, schedule-runner.ts). In that invocation form
// $0 is the script path but BASH_SOURCE is empty (documented right there in the comment).
// The script used `${BASH_SOURCE[0]}` to find its own directory (to source
// session-limit-pattern.sh); under `set -u` that is an unbound-variable error, which cascades
// to `cd: null directory` and the script exiting non-zero (measured: status 127 in
// store/dashboard.log, every ~15 min tick all day on 2026-12-05, not just after boot). A
// non-zero exit makes runPreCheckAsync fail open with NO prefix -- the LLM fires with nothing
// to act on and no marker explaining why, which is exactly the symptom MikroB measured.
const SCRIPT_PATH = join(__dirname, '../../store/sched-precheck-quota-monitor.sh')

// card 022d9b89: the script also reads LIVE state directly (store/quota-reset-countdown.json,
// and whatever real tmux sessions/panes exist on the host) -- the original version of this test
// asserted skip===true against THAT live state, so it went red whenever a real limit banner or a
// due countdown happened to be on screen at run time (measured: backend3's e30b6a0a fleet-test
// and the 95b9cdb7 land both failed this way). The script now takes its state inputs from
// SCHED_PRECHECK_COUNTDOWN_FILE / SCHED_PRECHECK_TMUX_BIN env vars (defaulting to the old live
// paths in production), so every test here points those at scratch fixtures and never touches
// the live countdown file or the live tmux server.

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    name: 'quota-monitor',
    description: 'test',
    prompt: 'Do something.',
    schedule: '*/15 * * * *',
    agent: 'mikrob',
    enabled: true,
    createdAt: 0,
    type: 'heartbeat',
    preCheck: SCRIPT_PATH,
    ...overrides,
  }
}

function hashedTask(scriptPath: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  const bytes = readFileSync(scriptPath)
  const preCheckSha256 = createHash('sha256').update(bytes).digest('hex')
  return makeTask({ preCheck: scriptPath, preCheckSha256, contentHash: 'irrelevant-for-this-test', ...overrides })
}

let fixtureDir: string
let fakeTmuxPath: string
let countdownFarFuture: string
const savedEnv: Record<string, string | undefined> = {}

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'sched-precheck-quota-monitor-fixture-'))
  fakeTmuxPath = join(fixtureDir, 'fake-tmux.sh')
  // A fixture stand-in for the real `tmux` binary: no real tmux server, no real panes.
  // `ls` prints the sessions named in FAKE_TMUX_SESSIONS (newline-separated, empty by default);
  // `capture-pane` prints FAKE_TMUX_PANE_TEXT regardless of which session was asked for.
  writeFileSync(
    fakeTmuxPath,
    [
      '#!/usr/bin/env bash',
      'case "$1" in',
      '  ls) printf \'%s\\n\' "${FAKE_TMUX_SESSIONS:-}" ;;',
      '  capture-pane) printf \'%s\\n\' "${FAKE_TMUX_PANE_TEXT:-}" ;;',
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  )
  chmodSync(fakeTmuxPath, 0o755)

  countdownFarFuture = join(fixtureDir, 'countdown-far-future.json')
  writeFileSync(countdownFarFuture, JSON.stringify({ deadline: 9e18 }))
})

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true })
})

afterEach(() => {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
    delete savedEnv[key]
  }
})

function setFixtureEnv(vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

describe('sched-precheck-quota-monitor.sh via the hashed bash -c invocation (card ff7e2f96)', () => {
  it('skips (SKIP, exit 0) when run the way production actually runs it, not just bash <path>', async () => {
    setFixtureEnv({
      SCHED_PRECHECK_COUNTDOWN_FILE: countdownFarFuture,
      SCHED_PRECHECK_TMUX_BIN: fakeTmuxPath,
      FAKE_TMUX_SESSIONS: '',
      FAKE_TMUX_PANE_TEXT: '',
    })
    const task = hashedTask(SCRIPT_PATH)

    const result = await runPreCheckAsync(task)

    // Before the fix: the script dies on `${BASH_SOURCE[0]}: unbound variable` inside the
    // `bash -c` form, exits 127, and runPreCheckAsync fails open with skip=false/no prefix --
    // indistinguishable from "genuinely nothing to do" to anyone reading the result.
    expect(result.skip).toBe(true)
    expect(result.prefix).toBeUndefined()
  })

  it('reports LIMIT-BANNER from the fixture pane text, never touching the live tmux server', async () => {
    setFixtureEnv({
      SCHED_PRECHECK_COUNTDOWN_FILE: countdownFarFuture,
      SCHED_PRECHECK_TMUX_BIN: fakeTmuxPath,
      FAKE_TMUX_SESSIONS: 'agent-fake',
      FAKE_TMUX_PANE_TEXT: 'usage limit reached',
    })
    const task = hashedTask(SCRIPT_PATH)

    const result = await runPreCheckAsync(task)

    expect(result.skip).toBe(false)
    expect(result.prefix).toBe('LIMIT-BANNER')
  })

  it('regression guard: reintroducing ${BASH_SOURCE[0]} fails open (skip=false) instead of resolving SKIP', async () => {
    // Mutates a COPY of the real script, not the one under test elsewhere in this file --
    // proves the hermetic SKIP assertion above is actually sensitive to the ff7e2f96 fix,
    // not vacuously green regardless of what the script does.
    const original = readFileSync(SCRIPT_PATH, 'utf-8')
    const sourceLine = '. "$(cd "$(dirname "$0")" && pwd)/session-limit-pattern.sh"'
    expect(original).toContain(sourceLine)
    const mutated = original.replace(
      sourceLine,
      '. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/session-limit-pattern.sh"',
    )
    expect(mutated).not.toBe(original)

    const mutantPath = join(fixtureDir, 'sched-precheck-quota-monitor.mutant.sh')
    writeFileSync(mutantPath, mutated)
    chmodSync(mutantPath, 0o755)

    setFixtureEnv({
      SCHED_PRECHECK_COUNTDOWN_FILE: countdownFarFuture,
      SCHED_PRECHECK_TMUX_BIN: fakeTmuxPath,
      FAKE_TMUX_SESSIONS: '',
      FAKE_TMUX_PANE_TEXT: '',
    })
    const task = hashedTask(mutantPath)

    const result = await runPreCheckAsync(task)

    // Under `bash -c`, BASH_SOURCE is empty, so `dirname "${BASH_SOURCE[0]}"` is `dirname ""`
    // (= "."), `cd .` succeeds, but the script then fails to source session-limit-pattern.sh
    // from the wrong directory and exits non-zero -- fail-open, not SKIP.
    expect(result.skip).toBe(false)
    expect(result.prefix).toBeUndefined()
  })
})
