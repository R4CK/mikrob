// store/pre-dispatch-check.sh's write_hard_stop() -- card b73722e1, WhiteHat2 NO-GO F1+F2.
//
// Before this fix, `updatedAt` was the ONLY timestamp in weekly-hard-stop.json, and it was
// rewritten on EVERY run, including while newDevStopActive stayed continuously true. The newDevStop
// linked-card exception anchored its anti-bypass check on that field, so the anchor drifted forward
// every few minutes with no action from anyone -- the bypass window reopened after each write.
// This file proves write_hard_stop() now stamps `newDevStopActivatedAt` and `inProgressAtActivation`
// ONCE, at the real false->true transition, and holds both STEADY across every subsequent write
// while the stop stays active -- only `updatedAt` is allowed to keep moving.
//
// The script is copied into a temp dir with fixture state files (same harness as
// pre-dispatch-warnings.test.ts), so this runs against the REAL script without touching the live
// store. A minimal claudeclaw.db (just the one table write_hard_stop's snapshot query needs) is
// built with better-sqlite3, matching the real schema's columns.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const STORE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store')
const REAL = join(STORE_DIR, 'pre-dispatch-check.sh')

let dir: string
let script: string
let tmuxTmpDir: string
let dbPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pre-dispatch-activation-'))
  script = join(dir, 'pre-dispatch-check.sh')
  copyFileSync(REAL, script)
  chmodSync(script, 0o755)
  copyFileSync(join(STORE_DIR, 'session-limit-pattern.sh'), join(dir, 'session-limit-pattern.sh'))
  copyFileSync(join(STORE_DIR, 'session-limit-pattern.json'), join(dir, 'session-limit-pattern.json'))
  tmuxTmpDir = mkdtempSync(join(tmpdir(), 'pre-dispatch-activation-tmux-'))

  dbPath = join(dir, 'claudeclaw.db')
  const db = new Database(dbPath)
  db.exec('CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER)')
  db.close()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(tmuxTmpDir, { recursive: true, force: true })
})

function seedCards(rows: Array<{ id: string; status: string; archived_at?: number | null }>) {
  const db = new Database(dbPath)
  const stmt = db.prepare('INSERT INTO kanban_cards (id, status, archived_at) VALUES (?, ?, ?)')
  for (const r of rows) stmt.run(r.id, r.status, r.archived_at ?? null)
  db.close()
}

function writePercent(pct: number) {
  writeFileSync(join(dir, 'weekly-usage.json'), JSON.stringify({ percent: pct, reset: '' }))
}

function readFlag(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'weekly-hard-stop.json'), 'utf-8'))
}

/** Push the flag's bridge-state timestamp into the past, so the NEXT run sees a deactivation
 *  that is genuinely older than the hysteresis window -- deterministic, unlike sleeping, and
 *  realistic, unlike an env override: in production the gap is real elapsed time, not a
 *  configured-to-zero window. */
function backdateDeactivation(secondsAgo: number) {
  const flag = readFlag()
  flag.newDevStopLastDeactivatedAt = Math.floor(Date.now() / 1000) - secondsAgo
  writeFileSync(join(dir, 'weekly-hard-stop.json'), JSON.stringify(flag))
}

/** Run the copied script once. spawnSync, not execFileSync: a HOLD exits 0 and execFileSync only
 *  surfaces stderr on a nonzero exit, which would hide the normal path entirely. */
function run(extraEnv: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir, ...extraEnv }
  delete env.TMUX
  const r = spawnSync('bash', [script], { encoding: 'utf-8', env })
  return { stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') }
}

describe('write_hard_stop(): newDevStopActivatedAt + inProgressAtActivation (card b73722e1)', () => {
  it('a false->true transition stamps a FRESH activation timestamp and snapshots the currently in_progress cards', () => {
    seedCards([
      { id: 'anchor1', status: 'in_progress' },
      { id: 'anchor2', status: 'in_progress' },
      { id: 'not-in-progress', status: 'planned' },
    ])
    writePercent(95) // above the default newDevStop (90), below testStop (97)
    run()
    const flag = readFlag()
    expect(flag.newDevStopActive).toBe(true)
    expect(typeof flag.newDevStopActivatedAt).toBe('number')
    expect(flag.inProgressAtActivation).toEqual(['anchor1', 'anchor2'])
  })

  it('an ARCHIVED in_progress card is excluded from the snapshot (closes WhiteHat2 L1)', () => {
    seedCards([
      { id: 'live', status: 'in_progress' },
      { id: 'archived', status: 'in_progress', archived_at: 123 },
    ])
    writePercent(95)
    run()
    expect(readFlag().inProgressAtActivation).toEqual(['live'])
  })

  it('a SECOND run while the stop stays continuously active carries the activation fields forward UNCHANGED -- only updatedAt moves', () => {
    seedCards([{ id: 'anchor', status: 'in_progress' }])
    writePercent(95)
    run()
    const first = readFlag()

    // A new card goes in_progress BETWEEN the two runs -- if the snapshot were retaken, it would
    // show up; the whole point of the fix is that it must NOT.
    seedCards([{ id: 'late-arrival', status: 'in_progress' }])
    run()
    const second = readFlag()

    // newDevStopActivatedAt and inProgressAtActivation are the two fields this card's fix cares
    // about -- they must stay IDENTICAL across the two runs. `updatedAt` is int(time.time())
    // second-resolution and the two runs can legitimately land in the same wall-clock second, so
    // asserting it "moved" would be a flaky assertion about timing, not about this fix.
    expect(second.newDevStopActivatedAt).toBe(first.newDevStopActivatedAt)
    expect(second.inProgressAtActivation).toEqual(first.inProgressAtActivation)
  })

  it('the stop lifting (back below threshold) clears the activation fields, ready for a FRESH one next time', () => {
    seedCards([{ id: 'anchor', status: 'in_progress' }])
    writePercent(95)
    run()
    expect(readFlag().newDevStopActivatedAt).not.toBeNull()

    writePercent(10) // well below newDevStop
    run()
    const cleared = readFlag()
    expect(cleared.newDevStopActive).toBe(false)
    expect(cleared.newDevStopActivatedAt).toBeNull()
    expect(cleared.inProgressAtActivation).toEqual([])
  })

  it('reactivating after a full lift-and-reset takes a FRESH snapshot, not the stale one', () => {
    seedCards([{ id: 'first-anchor', status: 'in_progress' }])
    writePercent(95)
    run()

    writePercent(10)
    run()
    // Card ab6f0aa7 (F3): a deactivation this close in wall-clock time to the reactivation below
    // would otherwise be bridged (treated as the same episode) by the hysteresis fix -- backdate
    // it so this test still represents what it always meant to: a GENUINE stand-down, long past
    // the bridge window, not a sub-second blip.
    backdateDeactivation(99999)

    // Different in_progress set for the second activation episode.
    const db = new Database(dbPath)
    db.prepare("UPDATE kanban_cards SET status = 'done' WHERE id = 'first-anchor'").run()
    db.prepare("INSERT INTO kanban_cards (id, status) VALUES ('second-anchor', 'in_progress')").run()
    db.close()
    writePercent(95)
    run()
    const secondActivation = readFlag()

    // The snapshot content changing (not a stale carry-over of 'first-anchor') is the real proof
    // of a fresh activation.
    expect(secondActivation.inProgressAtActivation).toEqual(['second-anchor'])
  })

  it('an unreadable/missing claudeclaw.db fails safe -- empty snapshot, not a crashed script', () => {
    rmSync(dbPath) // no DB at all for this run
    writePercent(95)
    const { stdout } = run()
    expect(stdout).toContain('DISPATCH:HOLD')
    const flag = readFlag()
    expect(flag.newDevStopActive).toBe(true) // the gate decision itself is unaffected
    expect(flag.inProgressAtActivation).toEqual([])
    expect(existsSync(join(dir, 'weekly-hard-stop.json'))).toBe(true)
  })
})

describe('write_hard_stop(): short false->true blip bridges the episode (card ab6f0aa7, WhiteHat2 CYBERSEC GO F3)', () => {
  it('a SHORT deactivation (within the hysteresis window) followed by reactivation resumes the SAME anchor+snapshot, not a fresh one', () => {
    seedCards([{ id: 'anchor', status: 'in_progress' }])
    writePercent(95)
    run()
    const first = readFlag()
    expect(typeof first.newDevStopActivatedAt).toBe('number')
    expect(first.inProgressAtActivation).toEqual(['anchor'])

    // A transient bad % read (or a brief manual toggle) dips below the threshold...
    writePercent(10)
    run()
    expect(readFlag().newDevStopActive).toBe(false)

    // ...and a card not present at the FIRST activation goes in_progress during the blip. If the
    // reactivation below took a fresh snapshot, this card would show up in it -- the whole point
    // of bridging is that it must NOT, because the blip was too short to be a real stand-down.
    seedCards([{ id: 'during-blip', status: 'in_progress' }])

    // ...then recovers immediately (default window is 120s, this test runs in well under 1s).
    writePercent(95)
    run()
    const resumed = readFlag()

    expect(resumed.newDevStopActivatedAt).toBe(first.newDevStopActivatedAt)
    expect(resumed.inProgressAtActivation).toEqual(['anchor'])
  })

  it('a deactivation LONGER than the configured hysteresis window still gets a FRESH activation (no stale bridge)', () => {
    // newDevStopActivatedAt is int(time.time()) second-resolution, and this whole test can
    // legitimately complete within one wall-clock second -- a timestamp-equality assertion would
    // be flaky about timing, not about the fix (same reasoning as the pre-existing test above).
    // The real proof of a FRESH (re-queried, not carried-over) snapshot is its CONTENT: the stale
    // single-card snapshot from the first episode vs. a freshly re-queried one covering both cards.
    seedCards([{ id: 'first-anchor', status: 'in_progress' }])
    writePercent(95)
    run()

    writePercent(10)
    run()
    backdateDeactivation(99999) // older than any sane window, default included

    seedCards([{ id: 'second-anchor', status: 'in_progress' }])
    writePercent(95)
    run()
    const second = readFlag()

    expect(second.inProgressAtActivation).toEqual(['first-anchor', 'second-anchor'])
  })

  it('NEW_DEV_STOP_HYSTERESIS_SEC overrides the default window', () => {
    seedCards([{ id: 'anchor', status: 'in_progress' }])
    writePercent(95)
    run()

    writePercent(10)
    run()
    backdateDeactivation(10) // within the default (120s) window, but not a configured 5s one

    seedCards([{ id: 'during-blip', status: 'in_progress' }])
    writePercent(95)
    run({ NEW_DEV_STOP_HYSTERESIS_SEC: '5' })
    const second = readFlag()

    // A fresh (re-queried) activation sees BOTH cards; a bridged one would show only 'anchor'.
    expect(second.inProgressAtActivation).toEqual(['anchor', 'during-blip'])
  })

  it('while inactive, the publicly-exposed anchor/snapshot stay null/empty immediately (unchanged contract, b73722e1 test above)', () => {
    seedCards([{ id: 'anchor', status: 'in_progress' }])
    writePercent(95)
    run()

    writePercent(10)
    run()
    const deactivated = readFlag()
    expect(deactivated.newDevStopActive).toBe(false)
    expect(deactivated.newDevStopActivatedAt).toBeNull()
    expect(deactivated.inProgressAtActivation).toEqual([])
  })
})
