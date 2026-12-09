// Card cbeccdfc (Restart protocol F3, parent 2658f4f8, plan 41735 R3): the boot side's contract
// for a deliberate per-agent stop. One row per agent in store/fleet-drain-state.json:
//   { agent, drain_id, state: 'draining' | 'parked', started_at, ttl_sec }
// `state` has only two values by design (R3): resumption is the ABSENCE of a row, not a third
// "resuming" state, so there is no stuck "resuming" row that would need its own timeout logic.
// A row whose started_at + ttl_sec is in the past is STALE -- a reader (the future gate-selector
// build, F1) treats it as absent rather than as a still-enforced parking intent.
//
// This file writes the 'draining' row at drain-broadcast time (routes/messages.ts, the same
// moment the structural drain_id tag is stored on the message); nothing here reads it back --
// that is the boot-side selector's job (a separate card, per R3/R4), out of scope here.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '../logger.js'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'

export const FLEET_DRAIN_STATE_PATH = join(STORE_DIR, 'fleet-drain-state.json')

export const DEFAULT_DRAIN_TTL_SEC = 600 // 10 minutes: a safe-point stop should land fast

export interface DrainStateRow {
  agent: string
  drain_id: string
  state: 'draining' | 'parked'
  started_at: number
  ttl_sec: number
}

// A corrupt/unreadable file must not look like "no drains active": that would let a stale
// parking intent silently vanish instead of surfacing, the same fail-closed reasoning
// weekly-hard-stop.json and manual-dispatch-pause.json already use elsewhere in this codebase.
// So a read failure returns null (caller decides), never an empty object.
function readState(path: string): Record<string, DrainStateRow> | null {
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, DrainStateRow>
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {}
    return null
  }
}

/**
 * Record (or replace) the drain row for one agent. Exported with the path as a parameter for
 * tests; production callers use recordDrainBroadcast below, which fixes the real path.
 */
export function writeDrainRow(
  path: string,
  agent: string,
  drainId: string,
  ttlSec: number,
  now: number,
): boolean {
  const current = readState(path)
  if (current === null) {
    logger.warn({ path }, 'fleet-drain-state: existing file is present but unreadable -- refusing to overwrite it blind')
    return false
  }
  current[agent] = { agent, drain_id: drainId, state: 'draining', started_at: now, ttl_sec: ttlSec }
  // Card e48e12bf (cybersec2 42726 L-1): a plain writeFileSync here could be interrupted mid-write
  // (crash, kill) between truncating the file and finishing the new bytes, leaving the OTHER
  // agents' rows in this shared file corrupt too -- readState then returns null and the sweep in
  // store/agent-boot-reconcile.sh fails closed (does not close), the same direction a missing row
  // already fails, so no new risk, but a needless outage of the whole mechanism for every agent.
  atomicWriteFileSync(path, JSON.stringify(current, null, 2) + '\n')
  return true
}

/** Production entry point: record a drain broadcast to `agent` at the real state-file path. */
export function recordDrainBroadcast(agent: string, drainId: string, ttlSec = DEFAULT_DRAIN_TTL_SEC): void {
  const ok = writeDrainRow(FLEET_DRAIN_STATE_PATH, agent, drainId, ttlSec, Math.floor(Date.now() / 1000))
  if (!ok) {
    logger.error({ agent, drainId }, 'fleet-drain-state: could not record drain broadcast (state file unreadable) -- the message is still sent and tagged, but the boot-side contract row is missing')
  }
}
