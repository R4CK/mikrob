// MT-07 dispatch package (card 34c2d2a2): GET /api/kg/for-card/:cardId, per the F1-updated
// contract (3f6fc4ce comment 20763, MikroB decisions 20758/20814/20822). The actual wiring of
// this package INTO a dispatch/self-advance-pickup message is F3's job (card 1a350f22) -- this
// module only builds the package.
//
// Field-naming note (ASSUMPTION, stated explicitly per karpathy-guidelines rule 1): the approved
// contract's JSON shape reuses the key `card_id` for TWO different things -- the outer envelope's
// `card_id` is the kanban card being queried, while each `solutions`/`known_pitfalls`/`decisions`
// entry's `card_id` is literally the graph NODE's own id (e.g. "sol:7f3a91c2"), not a kanban card.
// This looks like a naming slip in the gate-approved spec, but QA+Cybersec signed off on that exact
// shape (comment 20763/20814) and this card does not own the contract -- implemented literally.
//
// error_class/verdict derivation (ASSUMPTION, the contract's D4 note left this "frissül F1 után"
// without a follow-up comment on 3f6fc4ce by the time this card was built): error_class comes from
// a node's 'of_class' edge target id (minus the 'error_class:' prefix) when one exists, else null.
// verdict comes from a `finding` node's own title, which import-findings.ts already formats as
// "<GATE> <VERDICT>" (e.g. "QA PASS") -- there is no separate verdict column to read.
//
// Card dbd2e272 (CYBERED NO-GO 39018, F1 contract WIDENING, own gate): the F1 contract above said
// body/snippet free text NEVER leaves the package -- without it, a pitfall/solution/decision node
// is only a title. `text` below narrows that absolute "never" to "only when confirmed, landed,
// and the flag is on", closing the actual risk 39018 named (a poisoned, not-yet-gated REVIEW's
// prose reaching every future dispatch) while restoring the field: 'active' status is set by
// capture-pipeline.ts ONLY on an AGREE verdict + card done + a real gate_sha (never for a 'draft'
// node, which is exactly the unconfirmed/poisoned case), and isLandedGateSha() below additionally
// requires that gate_sha to be a real, already-landed commit (card_landings.work_sha, the same
// table verifyCardLanding already verified at write time -- no new git call on this hot, advisory
// read path). Behind KG_INJECT_TEXT (default off, read live so a test override after import still
// takes effect, same pattern card-landing-ancestry.ts's gitTimeoutMs() uses).

import type Database from 'better-sqlite3'
import { getKanbanCard } from '../db.js'
import { mapProjectToPartition, GLOBAL_PARTITION } from './project-map.js'
import { hybridKgSearch, type KgSearchResult } from './search.js'
import { redactKgLocalPii, redactKgLocalSecretsForLog, findSecretShape } from './store.js'

// Same shape card-landing-ancestry.ts's own FULL_SHA_RE uses -- not imported (that module keeps
// it private), duplicated as a one-line regex rather than exporting a cross-module coupling for
// a single constant.
const FULL_SHA_RE = /^[0-9a-f]{40}$/i

// Same order of magnitude as kg-for-card-block-render.py's WHY_MAX_CHARS=300/TITLE_MAX_CHARS=200,
// scaled up since this is the actual payload the card restores, not a label.
const TEXT_MAX_CHARS = 500

// Fix round 2, cybersec2 NO-GO 40172 F-7: the card's own Kesz-ha text names an `KG_INJECT_MAX_CHARS`
// knob that did not exist (the cap was a hardcoded constant). Read live (same reasoning as
// injectTextEnabled below), clamped to a sane range so a bad/huge value can't blow the dispatch
// package budget or disable the cap entirely.
function textMaxChars(): number {
  const raw = Number(process.env.KG_INJECT_MAX_CHARS)
  if (!Number.isFinite(raw) || raw <= 0) return TEXT_MAX_CHARS
  return Math.min(Math.max(Math.floor(raw), 50), 4000)
}

// Fix round 2 (MikroB decision msg 26259/comment 40149, Cybered NO-GO 40148 B-2): the landed
// check used to ask only "does ANY card's landing have this work_sha", so a node whose own card
// never landed could still unlock text off an unrelated card's landing of a sha that happened to
// match. Every real content-node writer (capture-pipeline.ts's `produced` edge, import-findings.ts/
// import-from-relations.ts's `found_on` edge) links a `card:<cardId>` node to the content node in
// that direction -- walk it back to find whose card the node actually belongs to. anti_pattern/
// decision nodes (import-anti-patterns.ts, import-decisions-log.ts) never set gate_sha at all, so
// they never reach isLandedGateSha in the first place; a node with no such edge fails closed here.
function ownerCardIdOf(db: Database.Database, nodeId: string): string | null {
  const row = db
    .prepare(
      `SELECT src FROM kg_edges WHERE dst = ? AND rel IN ('produced', 'found_on') AND src LIKE 'card:%' LIMIT 1`,
    )
    .get(nodeId) as { src: string } | undefined
  return row ? row.src.slice('card:'.length) : null
}

// Fix round 2 (MikroB decision 40149, binding -- the narrowing in spec 40114 was NOT approved):
// Kesz-ha point 2 says instruction-like text is neutralised or DROPPED, not merely that the
// fleet's own verdict tokens get lookalike-substituted (that is a separate, render-side defense --
// see kg-for-card-block-render.py's PROTOCOL_TOKEN_RE). Dropping, preferred over rewriting per the
// decision, happens HERE, at the package boundary, so the guarantee holds for every consumer of
// `text`, not only the one shell renderer. Split into sentence-ish chunks and remove any chunk
// that reads as a shell/tool command or a second-person directive outright; keep the rest.
//
// The word list below is intentionally the literal set MikroB's decision named (English: ignore,
// you must/should, run, execute, push, approve; Hungarian: futtasd, hagyd figyelmen kivul, nyomd
// fel) plus the fleet's own impersonation-prone headers ([SYSTEM-DIREKTIVA, [CONTEXT-GUARD], a
// forged "MIKROB DECISION/REOPEN" line -- CYBERED NO-GO 40148's LOW-2 flagged these as unneutralised
// on the render side too; dropping the whole sentence here closes that gap for free). It is NOT a
// general imperative-mood detector -- broader second-person directives beyond this list are a
// stated residual, not a silent gap (see DECISIONS.md). Over-dropping (a benign sentence that
// happens to contain "run") is the accepted, safe-direction cost: the feature degrades, nothing
// new leaks.
const SENTENCE_SPLIT_RE = /(?<=[.!?;])\s+|\n+/
const SHELL_OR_TOOL_RE =
  /`|\$\(|&&|\bmcp__\w+|\bgit\s+push\b|\b(?:bash|curl|sudo)\b|\b[\w.-]+\.sh\b|\b(?:Bash|Edit|Write|Read|Grep|Glob|WebFetch|WebSearch)\(/i
const IMPERATIVE_RE =
  /\bignore\b|\byou must\b|\byou should\b|\brun\b|\bexecute\b|\bpush\b|\bapprov\w*\b|\bfuttasd\b|\bhagyd figyelmen k[ií]v[üu]l\b|\bnyomd fel\b|\[SYSTEM-DIREKT[IÍ]VA|\[CONTEXT-GUARD\]|\bMIKROB\s+(?:DECISION|REOPEN)\b/i

function isInstructionLike(sentence: string): boolean {
  return SHELL_OR_TOOL_RE.test(sentence) || IMPERATIVE_RE.test(sentence)
}

function dropInstructionLike(text: string): string {
  return text
    .split(SENTENCE_SPLIT_RE)
    .filter((s) => s.trim().length > 0 && !isInstructionLike(s))
    .join(' ')
    .trim()
}

export interface KgForCardEntry {
  card_id: string // the node's own id, see field-naming note above
  title: string
  error_class: string | null
  anchor: KgSearchResult['anchors'][number] | null
  verdict: string | null
  gate_sha: string | null
  why: string
  date: string
  source_ref: string
  /** Present only when KG_INJECT_TEXT=on AND the node is 'active' AND gate_sha is a landed
   *  commit -- see the card dbd2e272 note above. Capped to TEXT_MAX_CHARS, PII/secret-shape
   *  re-scanned (defense-in-depth: upsertNode already enforces this at write time, this is a
   *  cheap second check at the package boundary, not a new detector). */
  text?: string
}

function injectTextEnabled(): boolean {
  return process.env.KG_INJECT_TEXT === 'on'
}

/** True only if `gateSha` is a full 40-hex commit id AND that exact sha is recorded as THIS
 *  node's OWN card's actually-landed work_sha (card_landings, verified at write time by
 *  verifyCardLanding/card-landing-ancestry.ts) -- never a live git call from this hot read path.
 *  A short/legacy gate_sha, an unowned node, or a landing of a DIFFERENT card (fix round 2,
 *  Cybered B-2) all fail closed (no text). */
function isLandedGateSha(db: Database.Database, gateSha: string | null, ownerCardId: string | null): boolean {
  if (!gateSha || !FULL_SHA_RE.test(gateSha)) return false
  if (!ownerCardId) return false
  const row = db.prepare('SELECT 1 FROM card_landings WHERE work_sha = ? AND card_id = ? LIMIT 1').get(gateSha, ownerCardId)
  return !!row
}

// Fix round 2, cybersec2 NO-GO 40172 F-5: `.slice(0, n)` counts UTF-16 units, so a cap landing
// mid-surrogate-pair (e.g. inside an emoji) produces a lone unpaired surrogate. That string still
// serializes "fine" via JSON.stringify (JSON tolerates it), but the python renderer's stdout write
// crashes on it (UnicodeEncodeError) -- which drops the WHOLE block, for every entry, not just this
// one. Array.from() splits by Unicode code point, never mid-pair, so the cap can only ever land on
// a whole character boundary.
function capToCodePoints(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text // fast path; length is an upper bound on code-point count
  const chars = Array.from(text)
  return chars.length <= maxLen ? text : chars.slice(0, maxLen - 1).join('') + '…'
}

function textFor(db: Database.Database, r: KgSearchResult): string | undefined {
  if (!injectTextEnabled()) return undefined
  if (r.status !== 'active') return undefined
  const ownerCardId = ownerCardIdOf(db, r.id)
  if (!isLandedGateSha(db, r.gate_sha, ownerCardId)) return undefined
  const raw = r.body ?? r.snippet
  if (!raw) return undefined
  const redacted = redactKgLocalPii(redactKgLocalSecretsForLog(raw))
  const dropped = dropInstructionLike(redacted)
  if (!dropped) return undefined
  // Fix round 2, cybersec2 F-6: the KG-local redaction above is assignment-shaped by design (same
  // scope store.ts's own write-time screen uses) and does not cover a real credential shape
  // (Bearer header, AKIA-style id, JWT, PEM block). Reuse the SAME detector upsertNode's write-time
  // REJECT already uses (no new pattern) -- here, at a read path that cannot ask anyone to retype
  // anything, a hit means DROP the text entirely rather than try to redact it, per cybersec2's own
  // suggested direction.
  if (findSecretShape(dropped)) return undefined
  return capToCodePoints(dropped, textMaxChars())
}

export interface KgCrossProjectRef {
  card_id: string
  error_class: string
}

export interface KgForCardPackage {
  card_id: string
  solutions: KgForCardEntry[]
  known_pitfalls: KgForCardEntry[]
  decisions: KgForCardEntry[]
  cross_project_refs: KgCrossProjectRef[]
  meta: { scope: string; chars: number; truncated: boolean }
}

export interface KgForCardOptions {
  k?: number
  minScore?: number
  expandHops?: number
  maxChars?: number
}

// Loose in-repo-path pattern: at least one '/' and a file extension. Deliberately permissive
// (false positives just widen the anchor search with no match, which is harmless) rather than
// tight -- EK-MT-6 only needs the real path mentioned on a card to be found, not every mention
// filtered to be a real path.
const PATH_PATTERN = /\b[\w.-]+(?:\/[\w.-]+)+\.\w+\b/g

function extractPaths(text: string): string[] {
  const matches = text.match(PATH_PATTERN) ?? []
  return [...new Set(matches)]
}

function errorClassOf(db: Database.Database, nodeId: string): string | null {
  const edge = db
    .prepare(
      `SELECT dst FROM kg_edges WHERE src = ? AND rel = 'of_class'
       UNION SELECT src AS dst FROM kg_edges WHERE dst = ? AND rel = 'of_class' AND src LIKE 'error_class:%'`,
    )
    .get(nodeId, nodeId) as { dst: string } | undefined
  if (!edge) return null
  return edge.dst.startsWith('error_class:') ? edge.dst.slice('error_class:'.length) : edge.dst
}

function toEntry(db: Database.Database, r: KgSearchResult): KgForCardEntry {
  return {
    card_id: r.id,
    // Card 5ecf6133 (CYBERSEC/CYBERED: "an agent gets sol:3a7c...:0 with nothing that says what it
    // is"): the node's own title, already capped to 200 chars by upsertNode, so this is bounded.
    title: r.title,
    error_class: errorClassOf(db, r.id),
    anchor: r.anchors[0] ?? null,
    verdict: r.type === 'finding' ? r.title : null,
    gate_sha: r.gate_sha,
    why: r.why,
    date: new Date(0).toISOString().slice(0, 10), // placeholder, overwritten by caller with real created_at
    source_ref: r.source_ref,
    text: textFor(db, r),
  }
}

function withCreatedAt(db: Database.Database, entry: KgForCardEntry, nodeId: string): KgForCardEntry {
  const row = db.prepare('SELECT created_at FROM kg_nodes WHERE id = ?').get(nodeId) as
    | { created_at: number }
    | undefined
  return { ...entry, date: row ? new Date(row.created_at * 1000).toISOString().slice(0, 10) : entry.date }
}

/** Builds the dispatch package for a card. Unknown cardId: per the contract, 200 + empty arrays,
 *  never 404 -- this endpoint is advisory and must never block a dispatch over a stale/typo'd id. */
export async function buildForCardPackage(
  db: Database.Database,
  cardId: string,
  opts: KgForCardOptions = {},
): Promise<KgForCardPackage> {
  const k = opts.k ?? 3
  const card = getKanbanCard(cardId)
  if (!card) {
    return {
      card_id: cardId,
      solutions: [],
      known_pitfalls: [],
      decisions: [],
      cross_project_refs: [],
      meta: { scope: GLOBAL_PARTITION, chars: 0, truncated: false },
    }
  }
  const projectPartition = mapProjectToPartition(card.project)
  const searchText = `${card.title} ${card.description ?? ''}`.trim()
  const paths = extractPaths(searchText)
  const commonOpts = {
    q: searchText || undefined,
    paths: paths.length > 0 ? paths : undefined,
    project: projectPartition,
    k,
    strict: false,
    minScore: opts.minScore,
    expandHops: opts.expandHops,
  }

  const [solutionSearch, pitfallSearch, decisionSearch] = await Promise.all([
    hybridKgSearch(db, { ...commonOpts, types: ['solution'] }),
    hybridKgSearch(db, { ...commonOpts, types: ['anti_pattern', 'finding'] }),
    hybridKgSearch(db, { ...commonOpts, types: ['decision'] }),
  ])

  const solutions = solutionSearch.results.map((r) => withCreatedAt(db, toEntry(db, r), r.id))
  const known_pitfalls = pitfallSearch.results.map((r) => withCreatedAt(db, toEntry(db, r), r.id))
  const decisions = decisionSearch.results.map((r) => withCreatedAt(db, toEntry(db, r), r.id))

  // cross_project_refs: 'similar_to'/'of_class' edges from any included node to a node OUTSIDE
  // this card's own project+_global scope -- stub shape only (card_id + error_class), never body.
  const includedIds = [...solutions, ...known_pitfalls, ...decisions].map((e) => e.card_id)
  const crossRefs: KgCrossProjectRef[] = []
  const seenCross = new Set<string>()
  for (const id of includedIds) {
    const rows = db
      .prepare(
        `SELECT n.id AS nid, n.project AS project FROM kg_edges e
         JOIN kg_nodes n ON n.id = e.dst
         WHERE e.src = ? AND e.rel IN ('similar_to','of_class')
         UNION
         SELECT n.id AS nid, n.project AS project FROM kg_edges e
         JOIN kg_nodes n ON n.id = e.src
         WHERE e.dst = ? AND e.rel IN ('similar_to','of_class')`,
      )
      .all(id, id) as { nid: string; project: string }[]
    for (const row of rows) {
      if (row.project === projectPartition || row.project === GLOBAL_PARTITION) continue
      if (seenCross.has(row.nid)) continue
      seenCross.add(row.nid)
      crossRefs.push({ card_id: row.nid, error_class: errorClassOf(db, row.nid) ?? 'unclassified' })
    }
  }

  const pkg: KgForCardPackage = {
    card_id: cardId,
    solutions,
    known_pitfalls,
    decisions,
    cross_project_refs: crossRefs,
    meta: { scope: projectPartition, chars: 0, truncated: false },
  }

  const maxChars = opts.maxChars ?? 3000
  let serialized = JSON.stringify(pkg)
  let truncated = false
  // Drop the lowest-priority entries (decisions first, then known_pitfalls, then solutions --
  // solutions are the highest-value payload for a dispatch) until the package fits, or nothing
  // is left to drop.
  const dropOrder: (keyof KgForCardPackage)[] = ['cross_project_refs', 'decisions', 'known_pitfalls', 'solutions']
  let dropIdx = 0
  while (serialized.length > maxChars && dropIdx < dropOrder.length) {
    const key = dropOrder[dropIdx]
    const arr = pkg[key] as unknown[]
    if (arr.length === 0) {
      dropIdx++
      continue
    }
    arr.pop()
    truncated = true
    serialized = JSON.stringify(pkg)
  }
  pkg.meta.truncated = truncated
  pkg.meta.chars = serialized.length
  return pkg
}
