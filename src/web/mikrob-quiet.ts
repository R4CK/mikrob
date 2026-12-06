// Quiet-moment check for compacting mikrob (card f419bdae, Peti 15294/15296).
//
// WHY A SEPARATE GATE FOR ONE AGENT. context-compact-monitor.sh excludes mikrob from the ordinary
// threshold sweep by default (COMPACT_EXCLUDE_AGENTS='mikrob') because mikrob is the orchestrator:
// it dispatches, gates, and answers Peti, and a mid-flight /compact there disturbs the whole fleet
// rather than one worker. Measured 2026-12-05 (card f419bdae description): 729 calls, avg 231k
// tokens of context re-read per call -- excluding it from compaction entirely is the more expensive
// side of that trade-off. This gate lets mikrob be compacted, but ONLY at a moment that cannot lose
// anything: pane idle at the prompt, no scheduled task in flight, no unanswered owner (Telegram)
// message, no pending inter-agent message still waiting for it.
//
// FAIL CLOSED (card requirement, explicit). Each signal is `boolean | null`: null means "could not
// be read" (DB error, pane capture failed, API call failed), and null is treated exactly like the
// busy/non-quiet value for that signal, never defaulted to "assume quiet". An unreadable signal is
// a reason to skip this round, not to guess.

import type { ActivityState } from './pane-liveness.js'

export interface MikrobQuietInputs {
  /** From activityState()/paneActivityLabel. null = pane capture or run-state check failed. */
  readonly paneState: ActivityState | null
  /** true = a task_runs row for this agent has completed_at IS NULL. null = DB read failed. */
  readonly taskInFlight: boolean | null
  /** ownerQuestionHolds() for this agent -- an unanswered owner/Telegram inbound. null = read failed. */
  readonly ownerQuestionOpen: boolean | null
  /** A pending (status='pending') inter-agent message addressed to this agent. null = DB read failed. */
  readonly pendingMessage: boolean | null
}

export interface MikrobQuietVerdict {
  readonly quiet: boolean
  /** One of: 'quiet', 'unknown-pane-state', 'pane-busy:<state>', 'unknown-task-in-flight',
   *  'task-in-flight', 'unknown-owner-question', 'unanswered-telegram', 'unknown-pending-message',
   *  'pending-inter-agent-message'. Machine-checkable, logged verbatim by the caller. */
  readonly reason: string
}

/**
 * Pure decision: is this a safe moment to compact mikrob? Checked in a fixed order so the reason
 * reported is always the FIRST blocking signal, not an arbitrary one when several are true at once.
 * Each branch (busy, in-flight, unanswered question, pending message -- and each signal's own
 * unknown case) is its own pinned case in mikrob-quiet.test.ts: flipping any one condition here
 * must turn exactly one of those cases red (guards-that-pin-behaviour).
 */
export function mikrobQuietVerdict(inputs: MikrobQuietInputs): MikrobQuietVerdict {
  if (inputs.paneState === null) return { quiet: false, reason: 'unknown-pane-state' }
  if (inputs.paneState !== 'idle') return { quiet: false, reason: `pane-busy:${inputs.paneState}` }

  if (inputs.taskInFlight === null) return { quiet: false, reason: 'unknown-task-in-flight' }
  if (inputs.taskInFlight) return { quiet: false, reason: 'task-in-flight' }

  if (inputs.ownerQuestionOpen === null) return { quiet: false, reason: 'unknown-owner-question' }
  if (inputs.ownerQuestionOpen) return { quiet: false, reason: 'unanswered-telegram' }

  if (inputs.pendingMessage === null) return { quiet: false, reason: 'unknown-pending-message' }
  if (inputs.pendingMessage) return { quiet: false, reason: 'pending-inter-agent-message' }

  return { quiet: true, reason: 'quiet' }
}
