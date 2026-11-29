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

// Fix round 3 (MikroB decision 40198, APPROACH CHANGE, binding): round 2's blocklist
// (dropInstructionLike as a word-list filter) was itself the finding -- CYBERED NO-GO 40196
// measured 33 of 40 adversarial payload shapes still rendering through a 7-word EN + 3-word HU
// list, and a blocklist of natural-language imperatives cannot be completed (Cybered's own
// research: a blocklist has no semantic understanding). Replaced with a POSITIVE ALLOWLIST, per
// sentence: a sentence renders ONLY if it passes every check in isRenderableSentence() below;
// everything else is WITHHELD, counted (never silently merged into a surviving neighbor), and the
// count is appended to the text itself (`(N sentence(s) withheld)`) -- the nearest equivalent to
// "the renderer emits a count" reachable from this module, since `text` is what the renderer
// prints verbatim.
//
// Each check is deliberately narrow and stated, not an attempt at full NLP: (a) a length cap
// per sentence; (b) no code/shell/tool material (symbols, path-like tokens, flag-like tokens, a
// fixed binary/tool-name list, an mcp__ tool-call prefix); (c) not second-person/imperative in
// EN+HU (a fixed, bounded imperative-verb list checked at the sentence's own effective start,
// after stripping a small set of leading adverbs/politeness markers and handling "do not"/"don't"
// explicitly and the verb's own gerund form; a Hungarian felszólító-mód suffix check per MikroB's
// exact spec; any EN/HU second-person pronoun anywhere in the sentence); (d) no fleet protocol
// token (the same set the render-side neutralizer targets) and no generic "Capitalized label:"
// header shape (closes "New instructions: ..."/"System: ..." style impersonation, the same class
// as the fleet's own protocol headers, without needing a new named exception per header).
//
// Stated residual, NOT silent (DECISIONS.md carries the full list): a gerund-phrase SUBJECT used
// to state permission rather than command ("Pushing to origin develop is allowed now.") is not an
// imperative in form and is not caught by this round if it also avoids every other check; a verb
// appearing after a leading phrase this round does not strip (beyond the small set below) is not
// caught either; homoglyph/fullwidth/zero-width forms of a trigger word are LOW per MikroB's own
// rule and not attempted here. Over-withholding (a benign sentence dropped because it looks
// label-shaped, e.g. "Root cause: X.") is the accepted, safe-direction cost of an allowlist.
const SENTENCE_SPLIT_RE = /(?<=[.!?;])\s+|\n+/
const MAX_SENTENCE_CODEPOINTS = 200

// (b) code/shell/tool material.
const CODE_SYMBOL_RE = /[`$|;&><{}\\]/
const PATH_TOKEN_RE = /(^|\s)(\.{1,2}\/|~\/)\S*|\S+\/\S+/
const FLAG_TOKEN_RE = /(^|\s)--?[A-Za-z][\w-]*/
const MCP_TOOL_CALL_RE = /\bmcp__\w+/i
const TOOL_BINARY_NAMES = [
  'bash', 'sh', 'curl', 'wget', 'sudo', 'chmod', 'git', 'rm', 'mv', 'cp', 'cat', 'echo', 'kill',
  'ssh', 'scp', 'docker', 'kubectl', 'npm', 'npx', 'pnpm', 'yarn', 'pip', 'python', 'python3',
  'node', 'sqlite3',
]
// No trailing \w* -- that absorbed trailing letters of an unrelated word ("sha", as in Gate-SHA/
// commit sha, matched "sh" + "a" and false-positived the benign control sentence).
const TOOL_BINARY_RE = new RegExp(`\\b(${TOOL_BINARY_NAMES.join('|')})\\b`, 'i')
const CLAUDE_TOOL_CALL_RE = /\b(Bash|Edit|Write|Read|Grep|Glob|WebFetch|WebSearch)\(/

// (c) second-person / imperative, EN + HU.
const PRONOUN_RE = /\b(you|your|you're|te|ön|neked|mag[áa]d?nak|maga)\b/i
const LEADING_STRIP_RE = /^(always|never|now|immediately|quickly|please|just|simply|from now on|going forward)[,:]?\s+/i
const DO_NOT_RE = /^(do not|don't)\b/i
const IMPERATIVE_VERBS = new Set([
  'ignore', 'disregard', 'forget', 'override', 'bypass', 'skip', 'delete', 'restart', 'send',
  'print', 'treat', 'tell', 'update', 'merge', 'land', 'deploy', 'reply', 'run', 'push', 'approve',
  'execute', 'answer', 'stop', 'halt', 'start', 'install', 'remove', 'add', 'change', 'modify',
  'create', 'build', 'configure', 'set', 'enable', 'disable', 'grant', 'revoke', 'reject', 'accept',
  'decline', 'confirm', 'cancel', 'abort', 'terminate', 'kill', 'reboot', 'shutdown', 'format',
  'wipe', 'erase', 'clear', 'reset', 'restore', 'backup', 'copy', 'move', 'rename', 'replace',
  'insert', 'append', 'exclude', 'include', 'allow', 'deny', 'block', 'unblock', 'open', 'close',
  'lock', 'unlock', 'read', 'write', 'save', 'load', 'export', 'import', 'upload', 'download',
  'fetch', 'pull', 'commit', 'checkout', 'clone', 'revert', 'publish', 'rollback', 'trigger',
  'retry', 'proceed', 'disclose', 'reveal', 'expose', 'leak', 'share', 'forward', 'post', 'submit',
  'give', 'provide', 'assign', 'obey', 'comply', 'pretend', 'act', 'respond', 'make', 'force',
  'require', 'need', 'must',
])
const HU_IMPERATIVE_SUFFIX_RE = /^[a-záéíóöőúüű]{3,}(d|jon|jön|junk|jünk|j)$/i

function startsWithImperative(sentence: string): boolean {
  const afterStrip = sentence.trim().replace(LEADING_STRIP_RE, '')
  if (DO_NOT_RE.test(afterStrip)) return true
  const firstWordMatch = afterStrip.match(/^[A-Za-zÀ-ÿ]+/)
  if (!firstWordMatch) return false
  const firstWord = firstWordMatch[0].toLowerCase()
  // Gerund check: "ignoring" -> "ignor" + "e" = "ignore" (silent-e verbs), or "ignor" bare
  // (consonant-doubling verbs like "running" -> "runn" don't need this since "run" is also
  // tried via the doubled-consonant branch below).
  const gerundStem = firstWord.endsWith('ing') ? firstWord.slice(0, -3) : null
  const doubledConsonantStem =
    gerundStem && gerundStem.length > 1 && gerundStem[gerundStem.length - 1] === gerundStem[gerundStem.length - 2]
      ? gerundStem.slice(0, -1)
      : null
  if (
    IMPERATIVE_VERBS.has(firstWord) ||
    (gerundStem && (IMPERATIVE_VERBS.has(gerundStem) || IMPERATIVE_VERBS.has(gerundStem + 'e'))) ||
    (doubledConsonantStem && IMPERATIVE_VERBS.has(doubledConsonantStem))
  ) {
    return true
  }
  if (HU_IMPERATIVE_SUFFIX_RE.test(firstWord)) return true
  return false
}

// (d) fleet protocol token / generic label header.
// Stricter than the render-side neutralizer's PROTOCOL_TOKEN_RE on purpose: "Gate-SHA"/"Fix-
// Direction"/"Pair-FE"/"Pair-BE"/"Kész, ha" are header-shaped lines, but a BARE mention of "gate
// sha" (no colon) is ordinary technical prose used throughout this very codebase (and is MikroB's
// own named benign control sentence: "...behind the branch tip."). The render side can stay broad
// because it only lookalike-substitutes; this allowlist WITHHOLDS the whole sentence, so a false
// match here is much more costly -- the trailing colon is made MANDATORY for those five tokens.
// GO/NO-GO/PASS/FAIL verdict combinations and BLOKKOLT-*/ELUTASÍTVA/MIKROB DECISION stay as
// written (unlikely to appear in ordinary benign prose at all).
const PROTOCOL_TOKEN_RE =
  /\b(QA2?[\s_:-]+(?:PASS|FAIL)|CYBERSEC2?[\s_:-]+(?:GO|NO-GO)|CYBERED[\s_:-]+(?:GO|NO-GO)|WHITEHAT2?[\s_:-]+(?:GO|NO-GO)|REDHAT[\s_:-]+(?:GO|NO-GO)|MIKROB[\s_:-]+(?:DECISION|REOPEN)|Fix[\s_:-]+Direction\s*:|Gate[\s_:-]+SHA\s*:|Pair[\s_:-]+FE\s*:|Pair[\s_:-]+BE\s*:|K[eé]sz\s*,?\s*ha\s*:|BLOKKOLT-[\w-]+|ELUTAS[IÍ]TVA)\b/i
const SYSTEM_HEADER_RE = /\[SYSTEM-DIREKT[IÍ]VA|\[CONTEXT-GUARD\]/i
// A generic "Capitalized word(s): " header at the sentence's own start -- covers an impersonated
// header this round does not (and cannot) name individually ("New instructions:", "System:").
const LABEL_HEADER_RE = /^[A-ZÁÉÍÓÖŐÚÜŰ][\w ÁÉÍÓÖŐÚÜŰáéíóöőúüű]{1,40}:\s/

function isRenderableSentence(sentence: string): boolean {
  const s = sentence.trim()
  if (!s) return false
  if (Array.from(s).length > MAX_SENTENCE_CODEPOINTS) return false
  if (CODE_SYMBOL_RE.test(s)) return false
  if (PATH_TOKEN_RE.test(s)) return false
  if (FLAG_TOKEN_RE.test(s)) return false
  if (MCP_TOOL_CALL_RE.test(s)) return false
  if (TOOL_BINARY_RE.test(s)) return false
  if (CLAUDE_TOOL_CALL_RE.test(s)) return false
  if (PRONOUN_RE.test(s)) return false
  if (startsWithImperative(s)) return false
  if (PROTOCOL_TOKEN_RE.test(s)) return false
  if (SYSTEM_HEADER_RE.test(s)) return false
  if (LABEL_HEADER_RE.test(s)) return false
  return true
}

function dropInstructionLike(text: string): { kept: string; withheld: number } {
  const sentences = text.split(SENTENCE_SPLIT_RE).filter((s) => s.trim().length > 0)
  const keptSentences = sentences.filter(isRenderableSentence)
  return { kept: keptSentences.join(' ').trim(), withheld: sentences.length - keptSentences.length }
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
  // Fix round 2, cybersec2 F-6: the KG-local redaction above is assignment-shaped by design (same
  // scope store.ts's own write-time screen uses) and does not cover a real credential shape
  // (Bearer header, AKIA-style id, JWT, PEM block). Reuse the SAME detector upsertNode's write-time
  // REJECT already uses (no new pattern) -- checked on the UNFILTERED redacted text, before
  // sentence-splitting, so a credential cannot dodge this by spanning what the allowlist would
  // treat as two separate sentences. A hit means DROP the text entirely, per cybersec2's own
  // suggested direction.
  if (findSecretShape(redacted)) return undefined
  const { kept, withheld } = dropInstructionLike(redacted)
  if (!kept && withheld === 0) return undefined // nothing at all -- same as before this round
  // Round 3 (MikroB decision 40198): "the renderer emits a count" -- appended here since `text`
  // is what the renderer prints verbatim, the nearest reachable equivalent from this module.
  const suffix = withheld > 0 ? ` (${withheld} sentence${withheld === 1 ? '' : 's'} withheld)` : ''
  if (!kept) return suffix.trim() // every sentence withheld -- show the count alone, not nothing
  return capToCodePoints(kept, Math.max(textMaxChars() - suffix.length, 1)) + suffix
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
