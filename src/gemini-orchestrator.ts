// Gemini orchestrator loop (card 23a14c4b, slice 1/4 of cf757409). Plan-grilling verdict
// (cf757409 comment 17552, MikroB) sets seven mandatory conditions this module follows:
// (1) kill switch OFF by default (store/gemini-orchestrator-enabled.json, missing/invalid -> off);
// (2) Gemini receives ONLY title+label metadata for the ordering decision, never description/code
//     (enforced by buildOrderingMetadata's payload shape, not by a text grep);
// (3) fail-closed on any error/timeout/invalid response -- no action taken, a log line only;
// (4) this module NEVER marks a card done and never writes a draft -- it only proposes an order;
// (5) mopsion-project and BLOKKOLT-* cards must never reach Gemini, not even as a title+label;
// (6) reuses the a92e9913 content-gate vocabulary (store/offload-dispatch.sh is_gemini_blocked)
//     rather than inventing a new one;
// (7) everything here sits behind the kill switch -- the pre-existing dispatch path is untouched.
//
// SCOPE: this is ONLY the sequencing decision (which planned/in_progress card Gemini thinks
// should go next when the fleet is already on the gemini route, per gemini-fallback-runner.ts's
// state). It never drafts, never reviews, never writes to a card. Drafting (2/4), Gemini review
// (3/4) and the post-reset draft-review/cleanup (4/4) are separate, later cards.
//
// CONDITION 6 / WHITEHAT F1 FIX (comment 17666, card 23a14c4b re-gate): an earlier version of this
// module PORTED the is_gemini_blocked vocabulary into TypeScript by hand. WhiteHat's NO-GO showed
// the port had already drifted from the landed filter (a92e9913) the moment it shipped -- missing
// the permission/access/szemelyes/hozzaferes stems and the non-ASCII strip, both of which the
// landed filter already covers. This module now calls the LANDED shell filter itself
// (store/offload-dispatch.sh --check-blocked, added for exactly this purpose) as the single
// source of truth, instead of keeping a second copy of the sensitive-word list that can silently
// diverge again on the next edit to either side.
//
// WHITEHAT2 F1' DELTA FIX (comment 17828/17831, same re-gate): --check-blocked now extracts the
// title-prefix "[SEC]"/"[BLOKKOLT-*]" bracket tags ITSELF (store/offload-dispatch.sh, same regex
// tags_for() uses), instead of relying on this module's caller to have already folded them into
// `tags`. isEligibleForGeminiOrdering below still only sends `card.labels` as tags -- that is now
// sufficient, because the wrapper reconstructs the title-prefix half of the tag set on its own
// side. RedHat N1/N2 in the same delta: the exit-code contract moved to the sentinel RC documented
// on isBlockedByLandedFilter below, and offload-dispatch.sh's content gate now also runs on tag
// text, not just title/desc.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { geminiGenerate, DEFAULT_GEMINI_MODEL, redactKey, type GeminiCallOptions, type GeminiResult } from './gemini-client.js'
import { redactLogMessage } from './logger.js'
import { reserveGhostCallSlot, releaseGhostCallSlot, recordGhostCallDetail, randomHivasId } from './gemini-ghost-budget.js'
import { callLocalLlmForGhost, alwaysAvailableSlot, recordLocalGhostCallDetail, GHOST_LOCAL_MODEL } from './gemini-ghost-local.js'
import { initDatabase, listKanbanCards, getLabelsForAllCards } from './db.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const STORE = join(ROOT, 'store')

const KILL_SWITCH_PATH = join(STORE, 'gemini-orchestrator-enabled.json')
const QUEUE_PATH = join(STORE, 'gemini-orchestrator-queue.json')
const FALLBACK_STATE_PATH = join(STORE, 'gemini-fallback-state.json')
/** Missing = OFF: agy is the default call path. Present = ON: REST path used instead. */
const REST_FALLBACK_PATH = join(STORE, 'gemini-rest-fallback-enabled')

/** Condition 1: default OFF. A missing file, invalid JSON, or anything but a literal `true` all
 *  read as disabled -- the safe direction for a kill switch is always "off". */
export function isGeminiOrchestratorEnabled(): boolean {
  try {
    const raw = JSON.parse(readFileSync(KILL_SWITCH_PATH, 'utf-8')) as Record<string, unknown>
    return raw.enabled === true
  } catch {
    return false
  }
}

/** Missing file = OFF (agy path). Present = ON (REST path). Fail-safe toward agy. */
export function isRestFallbackEnabled(): boolean {
  try { readFileSync(REST_FALLBACK_PATH); return true } catch { return false }
}

const AGY_CALL_SCRIPT = join(STORE, 'gemini-agy-call.sh')
// WhiteHat M1 (card b768770a, comment 27860): the wrapper's own seged-hivo.py pause() can sleep up
// to SEGED_SZUNET_MAX_S=720s before even starting the (default 120s) helper call, plus lock-wait on
// the shared hourly flock -- 120_000 was shorter than that worst case, so a ranking call landing
// inside the pause got killed here while the orphaned python child kept running, still spending a
// slot of the 5/hour budget whose answer we then discarded. 900s = 720s pause + 120s helper + 60s
// lock-wait margin.
const AGY_TIMEOUT_MS = 900_000

/**
 * Call Gemini via the Antigravity CLI (agy) instead of the direct REST API.
 * Uses a temp mappa under ~/seged-munka/ as required by gemini-agy-call.sh.
 * The `apiKey` from GeminiCallOptions is intentionally ignored -- agy manages its own auth.
 */
export async function callGeminiViaAgy(prompt: string, cardId: string): Promise<GeminiResult> {
  const mappaDir = join(homedir(), 'seged-munka', `orch-${Date.now()}`)
  const promptFile = join(mappaDir, 'prompt.txt')
  try {
    mkdirSync(mappaDir, { recursive: true })
    writeFileSync(promptFile, prompt, { mode: 0o600 })
    const result = spawnSync('bash', [
      AGY_CALL_SCRIPT,
      '--hivo', 'mikrob',
      '--kartya', cardId,
      // 'adat' (data), not 'ordering': scripts/seged-hivo.py's --feladattipus is a closed
      // argparse enum (kod|kod-atnezes|szoveg|kep|weboldal|kutatas|adat|egyeb) -- 'ordering'
      // was never a valid member and every real call failed with exit 2 before reaching
      // Gemini at all (caught by a real end-to-end round, card b768770a QA2 27856 Kesz-ha #2;
      // no unit test could have caught this, since the mocked spawnSync never validates argv
      // against the real script's argparse).
      '--feladattipus', 'adat',
      '--kategoria', 'safe',
      '--prompt', promptFile,
      '--mappa', mappaDir,
      // `detached` IS honored by the native spawnSync implementation (verified: the child gets
      // its own pgid, distinct from this process's), it is just missing from @types/node's
      // SpawnSyncOptions typing -- cast narrowly for this one field rather than widening the call.
    ], { encoding: 'utf-8', timeout: AGY_TIMEOUT_MS, detached: true } as unknown as SpawnSyncOptionsWithStringEncoding)
    // WhiteHat M1: Node's built-in spawnSync timeout only signals the immediate bash pid, not its
    // python grandchild -- bash was the orphan's session leader (not itself the problem), but on a
    // real timeout the python side kept running and still completed the call. `detached: true`
    // above makes bash the leader of its OWN process group, so once spawnSync returns with a null
    // status (killed by the timeout, or any other signal), kill that whole group to guarantee the
    // python child actually dies instead of silently finishing in the background.
    if (result.status === null && result.pid) {
      try { process.kill(-result.pid, 'SIGKILL') } catch { /* already gone */ }
    }
    if (result.status === 0 && result.stdout?.trim()) {
      return { ok: true, text: result.stdout.trim() }
    }
    if (result.status === 5) return { ok: false, reason: 'quota' }
    if (result.status === 4) return { ok: false, reason: 'network' }
    // exit 3 is the wrapper's own gate/category refusal (blocked), not a credential failure.
    if (result.status === 3) return { ok: false, reason: 'blocked' }
    // Card 5a12a502 (fix4): exit 2 means bad CLI usage -- either gemini-agy-call.sh's own argument
    // validation, or (MikroB's natural tick 2026-12-09 10:52:24) seged-hivo.py's own argparse
    // rejecting an argv the wrapper built (that exact case: --hivo mikrob, which has no agents/
    // folder -- fixed at scripts/seged-hivo.py's --hivo allowlist). Either way this is a
    // caller/contract bug, never a network condition, so it gets its own reason instead of falling
    // into the generic catch-all below and being mislabelled 'network' again. The argparse
    // "error:" line sits at the END of the usage block (measured: 592 chars for the --hivo case),
    // past the first-400-chars cut the catch-all below uses -- log the TAIL of stderr instead, so
    // the one line that actually names the bad argument is visible, not just the usage banner.
    if (result.status === 2) {
      const tail = (s: string | undefined) => redactLogMessage(redactKey(s ?? '')).slice(-400)
      console.error(
        `[gemini-orchestrator] agy call: CLI usage error (exit 2, bad argv -- never network). ` +
        `stderr tail: ${JSON.stringify(tail(result.stderr))}`,
      )
      return { ok: false, reason: 'cli_usage', detail: `agy exit 2: ${tail(result.stderr)}` }
    }
    // Card 5a12a502 (fix3, diagnostic-only): this catch-all was labelling every UNRECOGNISED exit
    // code as reason='network', with zero stderr/stdout anywhere persistent -- MikroB's live check
    // (2026-12-09 08:32:40/08:39:33) hit exactly this branch, and investigation (no raw per-call log
    // under store/seged-hivo/, zero hivo="mikrob" rows ever in seged-hivo-naplo.jsonl) found the real
    // seged-hivo.py engine call is never even reached: the failure is somewhere in gemini-agy-call.sh's
    // OWN pre-engine gates (dashboard-reachability curl, category-check, or the hourly-count heredoc),
    // not a real network/DNS/egress problem despite the label. Surface the actual exit code/signal
    // and the first 400 characters of stderr/stdout here (redacted first, THEN cut -- cybered CYBERED
    // GO 44036 O3/F-1: redacting the full string before truncating is the safe order; cutting first
    // can split a token across the boundary and leave an unredacted fragment in the shorter half) so
    // the NEXT natural tick (never forced) pins the exact failing step instead of guessing again.
    // redactKey only scrubs the Gemini AIza/AQ-dot key shapes; composed with the fleet logger's own
    // redactLogMessage (Bearer, sk-ant, ghp_/gho_/..., a JWT, name=value for token/password/secret/...)
    // widens coverage without duplicating either redactor. Known gap, not closed by this composition
    // (cybered F-1): an AWS AKIA id, a bare PGPASSWORD=/user:password shape, and any key immediately
    // preceded by a word character all still pass through unredacted -- a follow-up, not blocking here.
    // Logged via console.error, which run_tick already redirects into gemini-ghost-runner.log.
    const diagFirst400 = (s: string | undefined) => redactLogMessage(redactKey(s ?? '')).slice(0, 400)
    console.error(
      `[gemini-orchestrator] agy call: unrecognised exit (status=${result.status ?? 'null'}, ` +
      `signal=${result.signal ?? 'null'}). stderr first 400 chars: ${JSON.stringify(diagFirst400(result.stderr))} ` +
      `stdout first 400 chars: ${JSON.stringify(diagFirst400(result.stdout))}`,
    )
    return { ok: false, reason: 'network', detail: `agy exit ${result.status ?? 'null'}` }
  } finally {
    try { rmSync(mappaDir, { recursive: true, force: true }) } catch {}
  }
}

export interface OrchestratorCard {
  id: string
  title: string
  labels: string[]
  project: string | null
  status: 'planned' | 'in_progress'
}

/** The ONLY shape that may ever reach Gemini (condition 2) -- no description, no project, no status. */
export interface OrchestratorCardMeta {
  id: string
  title: string
  labels: string[]
}

const OFFLOAD_DISPATCH_SCRIPT = join(STORE, 'offload-dispatch.sh')

/** Only this exact exit code means a deliberate, completed "allowed" verdict (N1 below). */
const CHECK_BLOCKED_ALLOWED_RC = 42
/** Fail-closed ceiling on the subprocess itself (N4, RedHat 17825): an unbounded spawnSync could
 *  hang the whole sweep forever on a wedged bash/python; a timeout turns that into a (fail-closed)
 *  blocked verdict instead, same as any other abnormal exit below. */
const CHECK_BLOCKED_TIMEOUT_MS = 10_000

/**
 * Calls the landed, already-gated is_gemini_blocked (card a92e9913, store/offload-dispatch.sh) via
 * its --check-blocked entry point, instead of keeping a second copy of its vocabulary.
 *
 * N1 (RedHat 17825/17831): checks for the EXACT sentinel exit code 42, not "anything other than
 * blocked's 0". A plain `status !== 1` reading (the previous shape here) collapses the moment the
 * wrapper's own exit code collides with bash's generic failure code -- which is also 1 -- so a
 * stray BASH_ENV, an unset-variable trip, or any other accidental shell failure on the far side
 * would read as "allowed". The wrapper itself now emits 42 for a deliberate allow and 0 for every
 * other outcome (blocked, or any failure at all) -- this function fails CLOSED (treated as
 * blocked) on anything that is not exactly 42: a missing interpreter, a crashed subprocess, a
 * killed-by-signal or timed-out run (status null) -- because "could not confirm this is safe"
 * must never be read as "safe".
 */
// Exported (card 626df838, Gemini-orch 3/4): the draft-review sweep needs the exact same
// project-allowlist + sensitive-tag screening before anything -- including a card's actual
// title/description, not just title+labels -- reaches Gemini. Re-exporting the single source of
// truth instead of a second copy, same reasoning as readFallbackRoute's export above.
export function isBlockedByLandedFilter(project: string, tags: string, title: string, desc: string): boolean {
  // H2 (WhiteHat2, card 82a81c45 comment 17986): spawnSync THROWS synchronously (not a result.error)
  // when any argv string contains an embedded NUL byte -- a title/tag with a literal NUL crashed this
  // whole function, and because this is called from inside a .filter() callback with no try/catch
  // around it, the throw propagated out and aborted the ENTIRE sweep (every other candidate card too),
  // not just the one with the bad title. Caught here and treated as blocked (fail-closed), same as any
  // other abnormal outcome this function already returns true for -- one card loses its Gemini slot,
  // the sweep keeps going for the rest.
  let result: ReturnType<typeof spawnSync>
  try {
    result = spawnSync('bash', [OFFLOAD_DISPATCH_SCRIPT, '--check-blocked', project, tags, title, desc], {
      encoding: 'utf-8',
      timeout: CHECK_BLOCKED_TIMEOUT_MS,
    })
  } catch {
    return true
  }
  return result.status !== CHECK_BLOCKED_ALLOWED_RC
}

/**
 * Conditions 5+6: a card must never be offered to Gemini -- not even its title+labels -- if the
 * landed filter (a92e9913) would block it: mopsion/unknown project, a BLOKKOLT-* or sensitive-
 * domain label, or a sensitive-domain title. The "@agent" label prefix is stripped before joining,
 * matching offload-dispatch.sh's own tags_for() input shaping; the actual classification
 * (normalization, stems, project allowlist) all happens inside the landed filter itself.
 */
export function isEligibleForGeminiOrdering(card: OrchestratorCard): boolean {
  const tags = card.labels.map((l) => l.replace(/^@/, '')).join(',')
  return !isBlockedByLandedFilter(card.project ?? '', tags, card.title, '')
}

/** Condition 2, enforced structurally: strips every card down to id+title+labels. */
export function buildOrderingMetadata(cards: readonly OrchestratorCard[]): OrchestratorCardMeta[] {
  return cards.map((c) => ({ id: c.id, title: c.title, labels: [...c.labels] }))
}

export function buildOrderingPrompt(metadata: readonly OrchestratorCardMeta[]): string {
  return [
    'You are ordering a backlog of software tasks by priority. You are given ONLY each task\'s',
    'id, title and labels below -- you do not have, and must not assume, any other information',
    '(no description, no code, no comments).',
    '',
    'Return STRICT JSON ONLY: an array of the "id" strings below, ordered from the one that',
    'should be worked on next to the one that should be worked on last. Include every id exactly',
    'once, no duplicates, no additions. No prose, no markdown fences, just the JSON array.',
    '',
    JSON.stringify(metadata),
  ].join('\n')
}

/**
 * Fail-closed response parser (condition 3): anything that is not EXACTLY a JSON array containing
 * every valid id exactly once returns null -- a partial list, an unknown id, a duplicate, a
 * non-array, or unparsable text are all treated the same as a hard failure, never as "do the best
 * we can with what we got".
 */
export function parseOrderingResponse(text: string, validIds: readonly string[]): string[] | null {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null

  const validSet = new Set(validIds)
  const seen = new Set<string>()
  const order: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string' || !validSet.has(item) || seen.has(item)) return null
    seen.add(item)
    order.push(item)
  }
  if (order.length !== validIds.length) return null

  return order
}

export interface OrchestratorDecision {
  ok: boolean
  order?: string[]
  reason?: string
}

/**
 * Pure(ish) decision: given the candidate cards and an injectable Gemini caller, either returns a
 * validated order or a fail-closed reason. Never throws (condition 3): any error from the Gemini
 * call is already caught inside geminiGenerate and returned as `{ ok: false, reason }`.
 */
// Synthetic id for the budget ledger (card 612058c2, mirrors gemini-ghost-runner.sh's own
// "n/a (ghost-sweep tick)" convention): this call ranks the WHOLE eligible set at once, there is
// no single card id to attribute the spent slot to.
const ORDERING_BUDGET_CARD_ID = 'n/a (ordering-sweep)'

export async function decideGeminiOrder(
  cards: readonly OrchestratorCard[],
  apiKey: string | null,
  callGemini: (opts: GeminiCallOptions) => Promise<GeminiResult> = geminiGenerate,
  reserveSlot: (cardId: string, status?: 'ok' | 'error', segedHivoPath?: string, hivasId?: string) => boolean = reserveGhostCallSlot,
  releaseSlot: (cardId: string) => boolean = releaseGhostCallSlot,
  // Card cbeeba61: logs model/duration/outcome/tokens for the reservation row reserveSlot above
  // just wrote (same hivas_id, see recordGhostCallDetail's own header) -- diagnostic only, never
  // changes the decision below. modelName must match whichever backend the injected callGemini
  // actually talks to (card 0291283d: runGeminiOrchestratorSweep passes GHOST_LOCAL_MODEL or
  // DEFAULT_GEMINI_MODEL accordingly); this function has no way to know that on its own, since
  // callGemini is opaque.
  recordDetail: (hivasId: string, cardId: string, detail: {
    model: string; durationMs: number; outcome: 'ok' | 'error' | 'blocked'; totalTokens?: number; taskType: string
  }, segedHivoPath?: string) => boolean = recordGhostCallDetail,
  modelName: string = DEFAULT_GEMINI_MODEL,
): Promise<OrchestratorDecision> {
  const eligible = cards.filter(
    (c) => (c.status === 'planned' || c.status === 'in_progress') && isEligibleForGeminiOrdering(c),
  )
  if (eligible.length === 0) return { ok: false, reason: 'no_eligible_cards' }

  // WhiteHat2 H1 (card 612058c2 NO-GO @c5e5ec28): same shared fleet-wide hourly budget as the
  // draft-review call below, spent right before the real network call, not once per tick.
  const hivasId = randomHivasId()
  if (!reserveSlot(ORDERING_BUDGET_CARD_ID, 'ok', undefined, hivasId)) return { ok: false, reason: 'hourly_cap_reached' }

  const metadata = buildOrderingMetadata(eligible)
  const prompt = buildOrderingPrompt(metadata)

  const startMs = Date.now()
  const result = await callGemini({ apiKey, prompt })
  const durationMs = Date.now() - startMs
  if (!result.ok || !result.text) {
    // Card 5cb861e6: a 503 (provider overloaded) did not come from anything the fleet's own
    // usage caused -- un-spend the slot reserved above so it does not count against the hourly
    // cap. Every other failure reason (auth/quota/model_missing/bad_response) keeps the spend:
    // those reflect a real, attributable call outcome.
    const released = result.httpStatus === 503
    if (released) releaseSlot(ORDERING_BUDGET_CARD_ID)
    // Cybersec2 NO-GO (card cbeeba61, Gate-SHA ab107c21c): recording 'error' here re-spends the
    // slot just released above, since calls_of()/dedupeCalls take the LAST row per hivas_id.
    // 'blocked' marks the row without undoing the release.
    recordDetail(hivasId, ORDERING_BUDGET_CARD_ID, {
      model: modelName, durationMs, outcome: released ? 'blocked' : 'error', taskType: 'ghost-rank',
    })
    return { ok: false, reason: result.reason ?? 'no_response' }
  }
  recordDetail(hivasId, ORDERING_BUDGET_CARD_ID, {
    model: modelName, durationMs, outcome: 'ok', totalTokens: result.totalTokens, taskType: 'ghost-rank',
  })

  const order = parseOrderingResponse(result.text, eligible.map((c) => c.id))
  if (!order) return { ok: false, reason: 'invalid_response_schema' }

  return { ok: true, order }
}

// Exported (card 21fbc293, Gemini-orch 2/4): the draft-driving loop needs the same route check
// before it spends a local-LLM call on anything -- re-exporting the existing single source of
// truth instead of a second copy that could drift (the exact anti-pattern WhiteHat's F1 finding
// on this file's own is_gemini_blocked port already demonstrated once).
export function readFallbackRoute(): 'claude' | 'gemini' {
  try {
    const raw = JSON.parse(readFileSync(FALLBACK_STATE_PATH, 'utf-8')) as Record<string, unknown>
    return raw.route === 'gemini' ? 'gemini' : 'claude'
  } catch {
    return 'claude'
  }
}

/** Card 5a12a502 (Peti 15453): which driver started this sweep. 'quota-bridge' (the default) is
 *  the pre-existing Ghost outage path -- route-gated to 'gemini', local model by default (card
 *  0291283d), unchanged by this card. 'daytime' is store/gemini-day-draft-tick.sh: Claude being
 *  healthy (route=claude) is its NORMAL operating state, not an outage, so it must act regardless
 *  of route, and its ranking call goes to REAL Gemini (the agy path), not the local model. */
export type GhostInvocationMode = 'quota-bridge' | 'daytime'

/** Reads store/gemini-ghost-runner.sh's own GEMINI_GHOST_INVOCATION_MODE env var (set to
 *  "daytime" only when it was itself invoked with --once, i.e. by the daytime tick -- see that
 *  script's header). Fail-safe toward the pre-existing behaviour: anything but the literal string
 *  "daytime" reads as 'quota-bridge', so a missing/unset/garbled env var never accidentally grants
 *  the route-gate bypass. */
export function resolveInvocationModeFromEnv(raw: string | undefined): GhostInvocationMode {
  return raw === 'daytime' ? 'daytime' : 'quota-bridge'
}

/**
 * I/O wrapper (conditions 1, 3, 4, 7): checks the kill switch and the current fallback route
 * before doing anything, calls the pure decision above, and on success ONLY writes a proposed
 * order to a queue file -- it never touches a kanban card, never closes anything. On any
 * fail-closed outcome it writes nothing and leaves whatever queue file already exists untouched
 * (a failed run must never look like a stale success, nor erase a still-valid prior one).
 *
 * Card 0291283d: Ghost's own ranking call goes through the LOCAL model, never Gemini -- no agy
 * path, no REST path, no Gemini API key read. reserveSlot/releaseSlot/recordDetail default to the
 * local, budget-free versions (gemini-ghost-local.ts) accordingly; an injected callGemini (tests)
 * still works exactly as before, since decideGeminiOrder's own shape is unchanged.
 *
 * Card 5a12a502: invocationMode='daytime' (1) skips the route==='gemini' requirement below, and
 * (2) -- only when the caller left callGemini at its default, i.e. did not inject its own mock --
 * swaps the local-model defaults for the real Gemini agy path and the real shared hourly/daily
 * budget (gemini-ghost-budget.ts), so a real call actually happens and actually spends the same
 * 5/hour cap every other real Gemini call already shares. An injected callGemini (tests, or any
 * future caller) is respected exactly as before; the caller is then also responsible for its own
 * matching reserveSlot/releaseSlot override, same convention the existing route='gemini' tests
 * already use.
 */
export async function runGeminiOrchestratorSweep(
  loadCards: () => readonly OrchestratorCard[],
  callGemini: (opts: GeminiCallOptions) => Promise<GeminiResult> = callLocalLlmForGhost,
  reserveSlot: (cardId: string) => boolean = alwaysAvailableSlot,
  releaseSlot: (cardId: string) => boolean = alwaysAvailableSlot,
  invocationMode: GhostInvocationMode = 'quota-bridge',
): Promise<void> {
  if (!isGeminiOrchestratorEnabled()) {
    console.log('[gemini-orchestrator] kill switch is OFF -- no-op.')
    return
  }
  if (invocationMode === 'quota-bridge' && readFallbackRoute() !== 'gemini') {
    console.log('[gemini-orchestrator] route is not gemini -- no-op.')
    return
  }

  const cards = loadCards()

  // Card 5a12a502 fix (comment 43955, Kesz-ha #3 live check): --kartya must be a real, eligible
  // card id -- gemini-agy-call.sh validates it as an 8-hex-char card id (N3, card 09117e0a) and
  // refuses (exit 3, before any network call) on anything else, including the budget-ledger's own
  // ORDERING_BUDGET_CARD_ID sentinel this used to pass. Mirrors the pre-local-LLM-move code
  // (commit 2efbf1f2c), which picked the first eligible card's own id for exactly this reason.
  if (invocationMode === 'daytime' && callGemini === callLocalLlmForGhost) {
    const firstEligible = cards.find(
      (c) => (c.status === 'planned' || c.status === 'in_progress') && isEligibleForGeminiOrdering(c),
    )
    if (firstEligible) {
      const ayCardId = firstEligible.id
      callGemini = (opts: GeminiCallOptions) => callGeminiViaAgy(opts.prompt, ayCardId)
      reserveSlot = reserveGhostCallSlot
      releaseSlot = releaseGhostCallSlot
    }
    // no eligible cards: callGemini stays at its default: decideGeminiOrder returns
    // no_eligible_cards before ever invoking it, so this is never actually called.
  }

  const recordDetail = callGemini === callLocalLlmForGhost ? recordLocalGhostCallDetail : recordGhostCallDetail
  const modelName = callGemini === callLocalLlmForGhost ? GHOST_LOCAL_MODEL : DEFAULT_GEMINI_MODEL

  const decision = await decideGeminiOrder(cards, null, callGemini, reserveSlot, releaseSlot, recordDetail, modelName)

  if (!decision.ok) {
    console.log(`[gemini-orchestrator] fail-closed, no action (reason=${decision.reason ?? 'unknown'}).`)
    return
  }

  writeFileSync(
    QUEUE_PATH,
    JSON.stringify({ order: decision.order, decidedAt: Date.now() }, null, 2) + '\n',
    { mode: 0o600 },
  )
  console.log(`[gemini-orchestrator] wrote proposed order for ${decision.order!.length} card(s).`)
}

/** Production card source: planned/in_progress cards from the live DB, title+labels+project only. */
export function loadOrchestratorCardsFromDb(): OrchestratorCard[] {
  const labelsByCard = getLabelsForAllCards()
  return listKanbanCards()
    .filter((c): c is typeof c & { status: 'planned' | 'in_progress' } => c.status === 'planned' || c.status === 'in_progress')
    .map((c) => ({
      id: c.id,
      title: c.title,
      labels: (labelsByCard.get(c.id) ?? []).map((l) => l.name),
      project: c.project,
      status: c.status,
    }))
}

/**
 * Entry-point body, extracted (RedHat N3, comment 17825) so F2 (initDatabase before the DB read)
 * is directly testable -- the guard below is gated on `process.argv[1]` at module-load time, so
 * a test that merely imports this module can never reach it, and removing initDatabase() here
 * stayed GREEN on every existing test for exactly that reason.
 */
export function runAsEntryPoint(): void {
  initDatabase()
  const invocationMode = resolveInvocationModeFromEnv(process.env.GEMINI_GHOST_INVOCATION_MODE)
  runGeminiOrchestratorSweep(loadOrchestratorCardsFromDb, undefined, undefined, undefined, invocationMode)
    .then(() => process.exit(0))
    .catch((err) => { console.error('[gemini-orchestrator] Fatal:', err); process.exit(1) })
}

// Entry point when run directly: node dist/gemini-orchestrator.js
if (process.argv[1] && fileURLToPath(import.meta.url).endsWith(process.argv[1].replace(/^.*[/\\]/, '/'))) {
  runAsEntryPoint()
}
