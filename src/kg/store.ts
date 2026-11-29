// Connection + CRUD for the knowledge graph (MT-01/MT-13 alap, card ee9ee17b).
//
// Deliberately a SEPARATE file from store/claudeclaw.db (see the MODULTERV, section 1): a
// backfill or embedding write must never contend with the kanban/message hot path. Opened the
// same way src/channel-coordinator/ingest.ts opens its own handle onto a different file --
// own connection, own WAL assertion, own busy_timeout.
//
// Write authority (MT-13 jogosultság tábla): only the capture worker (MT-05, a later card) and
// mikrob create/mutate nodes in production. This module itself does not enforce WHO calls it --
// that is the HTTP route layer's job (F1b/F2/F3, not yet built) -- it only enforces WHAT a write
// may contain (secret-shape rejection, length bounds via the CHECK constraints already in the
// schema) and that every status change is audited.

import Database from 'better-sqlite3'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR, EMBED_MODEL } from '../config.js'
import { SECRET_PATTERNS } from '../security/secret-gate.js'
import { MIGRATIONS, KG_SCHEMA_VERSION, type KgNodeType, type KgEdgeRel } from './schema.js'
import { generateEmbedding } from '../db.js'

export const KG_DB_FILENAME = 'knowledge-graph.db'

// Shared with upsertNode's re-import guard and setNodeStatus callers (e.g. MT-09's anchor-staleness
// module): 'archived'/'superseded' are terminal, deliberately-set statuses (section 5 állapotgép) --
// a drift check marking a node 'stale' must not override one, same reasoning the re-import guard
// below already applies to a kanban_relations re-run.
export const PROTECTED_STATUSES = new Set(['archived', 'superseded'])

// Card 5ecf6133 (CYBERSEC NO-GO F-1, comment 39014): a whole-file anchor on one of these paths is
// touched by nearly every landing -- loadAnchors (search.ts) already treats DECISIONS.md as a
// non-discriminator for display ORDER, but an anchor on it still flips the owning node to 'stale'
// on the very next landing regardless of topic (measured: 195/298 backfilled nodes, active
// 288->113). Both the forward fix and the backfill filter these out at write time, not just
// deprioritize them, so no anchor on this list is ever created in the first place.
export const NON_DISCRIMINATING_ANCHOR_PATHS = new Set([
  'DECISIONS.md',
  'README.md',
  'CLAUDE.md',
  'package.json',
  'package-lock.json',
])

export class KgSecretError extends Error {
  constructor(public readonly field: string, public readonly patternName: string) {
    super(`kg write refused: ${field} matches secret pattern '${patternName}'`)
    this.name = 'KgSecretError'
  }
}

export class KgValidationError extends Error {
  constructor(public readonly field: string, reason: string) {
    super(`kg write refused: ${field} ${reason}`)
    this.name = 'KgValidationError'
  }
}

// F4 (eeb57483, WhiteHat GO condition on ee9ee17b): id/source_ref/gate_sha are built by this
// module's own callers today (`card:<id>`, `git:<sha>`, `kanban_cards:<id>`), but a future caller
// (the capture worker, MT-05) is untrusted input -- validate the shape here, at the one place
// every write already passes through, rather than trusting every future caller to repeat it.
const SAFE_ID_PATTERN = /^[A-Za-z0-9:_.-]+$/
const GATE_SHA_PATTERN = /^[0-9a-f]{7,64}(,[0-9a-f]{7,64})*$/i
const MAX_ID_LENGTH = 300
const MAX_SOURCE_REF_LENGTH = 500
const MAX_GATE_SHA_LENGTH = 200

function assertValidIdentifiers(input: KgNodeInput): void {
  if (!input.id || input.id.length > MAX_ID_LENGTH || !SAFE_ID_PATTERN.test(input.id)) {
    throw new KgValidationError('id', `must be 1-${MAX_ID_LENGTH} chars of [A-Za-z0-9:_.-]`)
  }
  if (
    !input.source_ref ||
    input.source_ref.length > MAX_SOURCE_REF_LENGTH ||
    !SAFE_ID_PATTERN.test(input.source_ref)
  ) {
    throw new KgValidationError('source_ref', `must be 1-${MAX_SOURCE_REF_LENGTH} chars of [A-Za-z0-9:_.-]`)
  }
  if (input.gate_sha != null && input.gate_sha !== '') {
    if (input.gate_sha.length > MAX_GATE_SHA_LENGTH || !GATE_SHA_PATTERN.test(input.gate_sha)) {
      throw new KgValidationError('gate_sha', 'must be one or more comma-separated 7-64 char hex shas')
    }
  }
}

// F2 (eeb57483): the schema's CHECK constraints (title<=200, body<=8000, snippet<=12000) reject
// the row outright -- measured on the live table, 16/811 card titles exceed 200 chars (max 270).
// Truncate rather than reject: a long title is a card someone actually titled that way, not a
// malformed input, and the MODULTERV calls this cosmetic metadata, not identity (the id column
// carries identity). Truncation beats silent corruption of "the whole import stops here".
function capLength(text: string | null | undefined, max: number): string | null | undefined {
  if (text == null) return text
  return text.length > max ? text.slice(0, max) : text
}

// F-a (card 4ecd75d0, WhiteHat 22805/23292): upsertNode is the ONE write path every kg-* importer
// goes through, but it stored title/body/snippet/keywords UNFILTERED -- invisible/BIDI/control
// characters (a Unicode tag character, an RLO override, a ZWSP, a C0/C1 control) all passed
// straight into a node that the capture pipeline's OWN output-side check (isSafeDraftField,
// capture-pipeline.ts) would have rejected outright had it arrived through that path instead. Every
// kg-importer (comments, DECISIONS.md entries, cold-memory rows, kanban card titles pulled in as
// `card` nodes) shares this same unfiltered gap, so the fix belongs HERE, once, not per-importer.
// The regex is the SAME one capture-pipeline.ts's isSafeDraftField/frameReviewAsData already use on
// LLM input/output (imported from here, not duplicated back -- capture-pipeline.ts already imports
// upsertNode/findSecretShape from this module, so the dependency only runs one way).
// NO 'g' FLAG on the exported constant, deliberately: capture-pipeline.ts's isSafeDraftField calls
// `.test()` on this exact object repeatedly across many parseDraft() calls, and a global regex's
// `.test()` advances `lastIndex` as a SIDE EFFECT -- the next call then resumes mid-string instead
// of from the start, silently missing a real match. sanitizeKgText below needs global replacement,
// so it builds its OWN throwaway global instance from `.source` instead of mutating this one --
// same pattern capture-pipeline.ts's frameReviewAsData already uses for the identical reason.
// "szomszéd-karakter" gap (card f66b3652, RedHat 23202/23225, landed on develop while this move was
// in flight): the class is a hand-picked list, not a Unicode category, so the Cf/Cc neighbors of
// every character above were still unfiltered -- measured against Unicode 16.0 unicodedata:
// interlinear annotation terminator, Khmer vowel inherent AA, more musical-notation format chars,
// the full Mongolian free-variation-selector block, and the Arabic/Syriac/Kaithi/Egyptian-
// hieroglyph/shorthand format-control blocks. Carried forward here rather than re-landed on the
// narrower pre-f66b3652 list.
//
// Card 80ab5067 (WhiteHat LOW on 4ecd75d0, Gate-SHA 45237719, F1): an AWS-key-shaped value
// survived sanitize in 14 of 16 crafted variants, built from code points this list still missed:
// - \u{E0000}-\u{E0FFF} widened from the two narrower sub-ranges this file already had
//   (\u{E0000}-\u{E007F} tags, \u{E0100}-\u{E01EF} variation selectors supplement) to the WHOLE
//   contiguous Supplementary Special-purpose Plane allocation (the reserved \u{E0080}-\u{E00FF}
//   and \u{E01F0}-\u{E0FFF} gaps between and after them are Default_Ignorable too -- Unicode
//   reserves the entire plane 14 range for this purpose, assigned or not).
// - ￰-￸ added next to the existing ￹-￻ (deliberately still excludes
//   ￼/�, OBJECT REPLACEMENT CHARACTER / REPLACEMENT CHARACTER -- those are visible
//   mojibake markers, not invisible carriers).
// - ￾￿ and one pair per astral plane (\u{xFFFE}-\u{xFFFF} for every plane 1-16) added:
//   the full Unicode NONCHARACTER set (together with the existing ﷐-﷯ range below),
//   66 code points total -- guaranteed never assigned a meaning, so a value using one to dodge a
//   literal denylist is unambiguous.
// - ⠀ (BRAILLE PATTERN BLANK) added: visually empty like the rest of this list even though
//   it is a real assigned Lo-category letter, not Default_Ignorable -- the same practical risk
//   (a "blank" separator inside a value that defeats a secret-shape regex) as the intentionally
//   invisible characters above.
// NFKC normalization runs in sanitizeKgText BEFORE this strip (not folded into the regex itself):
// a compatibility-equivalent character that NFKC rewrites INTO one of the ranges here must still
// be caught, and normalizing first is the only order that guarantees it.
export const UNSAFE_CHARS_RX = new RegExp(
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u00ad\\u061c' +
    '\\u0600-\\u0605\\u06dd\\u070f\\u0890-\\u0891\\u08e2\\u180b-\\u180f' +
    '\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\u2800\\u3164\\ufeff' +
    '\\u034f\\u115f\\u1160\\u17b4-\\u17b5\\u206a-\\u206f\\ufe00-\\ufe0f\\uffa0' +
    '\\ufdd0-\\ufdef\\ufff0-\\ufff8\\ufff9-\\ufffb\\ufffe\\uffff' +
    '\\u{1fffe}-\\u{1ffff}\\u{2fffe}-\\u{2ffff}\\u{3fffe}-\\u{3ffff}\\u{4fffe}-\\u{4ffff}' +
    '\\u{5fffe}-\\u{5ffff}\\u{6fffe}-\\u{6ffff}\\u{7fffe}-\\u{7ffff}\\u{8fffe}-\\u{8ffff}' +
    '\\u{9fffe}-\\u{9ffff}\\u{afffe}-\\u{affff}\\u{bfffe}-\\u{bffff}\\u{cfffe}-\\u{cffff}' +
    '\\u{dfffe}-\\u{dffff}\\u{efffe}-\\u{effff}\\u{ffffe}-\\u{fffff}\\u{10fffe}-\\u{10ffff}' +
    '\\u{110BD}\\u{110CD}\\u{13430}-\\u{1343F}\\u{1BCA0}-\\u{1BCA3}' +
    '\\u{E0000}-\\u{E0FFF}\\u{1D173}-\\u{1D17A}]',
  'u',
)

/** Strips (never rejects -- these are importer rows, not adversarial LLM output) every invisible,
 *  BIDI-override and control character from a kg_nodes text field. Exported so every kg-importer
 *  can apply the SAME sanitization to text that reaches upsertNode by a path other than its own
 *  string fields (e.g. a card title copied in as a `card` node's title) -- still cheap/idempotent
 *  to call twice.
 *
 *  Card 80ab5067 (WhiteHat LOW on 4ecd75d0, F1): NFKC-normalizes FIRST, strips UNSAFE_CHARS_RX
 *  second. Order matters both ways: a compatibility-equivalent character can NFKC-decompose INTO
 *  one of the code points UNSAFE_CHARS_RX strips (stripping first would miss it), and normalizing
 *  the text that is actually STORED (not a copy used only for a downstream check) closes the
 *  compatibility-character half of the same gap the widened UNSAFE_CHARS_RX closes for the
 *  literal-code-point half -- the two are independent escape routes to the same problem, so both
 *  letters of the finding ("ranges" and "no NFKC") need a fix, not either alone. */
export function sanitizeKgText<T extends string | null | undefined>(text: T): T {
  if (text == null) return text
  const normalized = text.normalize('NFKC')
  return normalized.replace(new RegExp(UNSAFE_CHARS_RX.source, 'gu'), '') as T
}

/** Reuses the SAME patterns the commit-time secret-gate scans diffs with (src/security/
 *  secret-gate.ts), so a node body is held to the same bar as a commit -- one source of truth
 *  for "what a secret shape looks like", not a second regex list that can drift from the first. */
export function findSecretShape(text: string | null | undefined): string | null {
  if (!text) return null
  for (const { name, pattern } of SECRET_PATTERNS) {
    // SECRET_PATTERNS entries may carry the `g`/`y` flag from prior use elsewhere; .test() on a
    // global regex advances lastIndex, which would make a second call on the same pattern silently
    // skip matches. A fresh RegExp per call sidesteps that without touching the shared constant.
    const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    if (re.test(text)) return name
  }
  return null
}

function assertNoSecretShape(fields: Record<string, string | null | undefined>): void {
  for (const [field, value] of Object.entries(fields)) {
    const hit = findSecretShape(value)
    if (hit) throw new KgSecretError(field, hit)
  }
}

// --- KG-local secret/PII shapes (card 03dff487, Cybersec MEDIUM-2 on 4e9ad774/81593084) ---
//
// These stay OUT of the shared src/security/secret-gate.ts SECRET_PATTERNS on purpose: the
// tracked tree itself has bare 64-hex in 15 files and password-shaped assignments in 37
// (measured by Cybersec, comment 32780 on 4e9ad774) -- a blanket addition there would reject the
// repo's own content. A kg_nodes field is extracted memory/finding prose, not source code, so a
// tighter, KG-only screen applies here instead. MikroB's decision (card description): phase 1 is
// key=value assignments with a length floor and placeholder exclusions; bare 64-hex/base64 only
// reject with a key-ish word nearby, otherwise report-only (left to the backfill dry-run,
// scripts/kg-secret-shape-scan.ts); email/phone are REDACTED, not rejected, so one PII token does
// not cost the whole node.

const KG_LOCAL_PLACEHOLDER_RX = /^(x+|changeme|example|\.{3}|<.*>|\$\{.*\})$/i

function isKgLocalPlaceholderValue(value: string): boolean {
  return KG_LOCAL_PLACEHOLDER_RX.test(value.trim())
}

// `*_API_KEY=`/`password=` assignment shape: an unprefixed `API_KEY=...`, an underscore-prefixed
// `SOME_SERVICE_API_KEY=...` or `DB_PASSWORD=...`, a JSON-quoted key (`"password": "..."`), or a
// quoted value containing spaces (`password = "my long pass phrase"`), case-insensitive key, with
// a minimum value length (8) so a one-character placeholder slips through before it even reaches
// the exclusion list.
//
// Cybersec NO-GO 33019 F3: the prior version missed all of the above. (a) the keyword alternation
// required an underscore BEFORE "API_KEY" (no bare `API_KEY=` alt) and had no `passwd`/`secret`/
// `token` alternatives at all. (b) `\b` in front of a bare `password`/`secret`/... fails right
// after a `_` (both are \w, so there is no boundary) -- `DB_PASSWORD=`/`JWT_SECRET=` never
// matched. (c) a JSON key's closing quote (`"password":`) sat between the keyword and the
// separator, which the old pattern never accounted for. (d) the value class excluded whitespace
// unconditionally, so a quoted value containing a space broke the backreference before reaching
// the closing quote. Fixed: `passwd`/`secret`/`token` added to the keyword alternation, an
// optional quote consumed right after the keyword, and two value forms -- quoted (any non-newline
// char up to the matching quote) or unquoted (no whitespace/quote/comma/semicolon). No separator
// prefix is needed: the keyword alternation already matches as a substring inside
// DB_PASSWORD=/SERVICE_API_KEY=/JWT_SECRET= without one.
//
// Cybersec NO-GO 33019 round 2 (F4): an earlier version of this regex added an unanchored
// `(?:[A-Za-z0-9]*[_ -])?` prefix group to treat a leading `_`/`-`/space as a separator -- but an
// OPTIONAL unbounded quantifier right before the keyword retries from every failed start position
// on a long alphanumeric run with no separator in it, giving the same O(n^2) class as F1 (measured
// 35.2s on a 200KB all-"a" run). The prefix was never needed (see above), so it is simply dropped.
const KG_LOCAL_KV_SECRET_RX =
  /(api[_-]?key|passwd|password|secret|token)(?:['"])?\s*[:=]\s*(?:(['"])([^\n]{1,200}?)\2|([^\s'",;]{1,200}))/gi

export function findKgLocalKvSecret(text: string): string | null {
  for (const m of text.matchAll(KG_LOCAL_KV_SECRET_RX)) {
    const value = m[3] ?? m[4]
    if (value && value.length >= 8 && !isKgLocalPlaceholderValue(value)) return `${m[1].toLowerCase()}=`
  }
  return null
}

// Bare 64-hex and base64 blobs are high-false-positive on their own (a git sha, a hash digest, a
// base64-encoded image are all benign) -- reject only with a key-ish word nearby, the same
// "report, don't block, unless there's context" the card's description asks for.
//
// Cybersec NO-GO 33019 F3: `\b` on both sides of the context word missed `JWT_SECRET=`/
// `SIGNING_KEY=` (the `_` before the word is \w, same boundary gap as the KV regex above), and
// the window only looked BEFORE the value, missing "<64hex> is the token" phrasing. Fixed: the
// lookaround now excludes only LETTERS on either side (digits/underscore no longer block a
// match), and the window checks both a 40-char span before and a 20-char span after the match.
const KG_LOCAL_HEX64_RX = /\b[0-9a-f]{64}\b/gi
const KG_LOCAL_BASE64_BLOB_RX = /\b[A-Za-z0-9+/]{40,}={0,2}\b/g
const KG_LOCAL_KEY_CONTEXT_RX = /(?<![A-Za-z])(key|secret|token|password|credential|api)(?![A-Za-z])/i
const KG_LOCAL_CONTEXT_BEFORE = 40
const KG_LOCAL_CONTEXT_AFTER = 20

function hasKgLocalKeyContext(text: string, index: number, matchLength: number): boolean {
  const before = text.slice(Math.max(0, index - KG_LOCAL_CONTEXT_BEFORE), index)
  const after = text.slice(index + matchLength, index + matchLength + KG_LOCAL_CONTEXT_AFTER)
  return KG_LOCAL_KEY_CONTEXT_RX.test(before) || KG_LOCAL_KEY_CONTEXT_RX.test(after)
}

function findKgLocalContextualSecret(text: string): string | null {
  for (const m of text.matchAll(KG_LOCAL_HEX64_RX)) {
    if (hasKgLocalKeyContext(text, m.index ?? 0, m[0].length)) return 'bare 64-hex (key context)'
  }
  for (const m of text.matchAll(KG_LOCAL_BASE64_BLOB_RX)) {
    if (hasKgLocalKeyContext(text, m.index ?? 0, m[0].length)) return 'base64 blob (key context)'
  }
  return null
}

/** KG-local reject-worthy shapes only (used by upsertNode, in addition to the shared
 *  SECRET_PATTERNS check) -- the 64-hex/base64 shapes here REQUIRE key context; without it they
 *  are report-only (see kgLocalSecretShapeCounts, used by the backfill dry-run instead). */
export function findKgLocalSecretShape(text: string | null | undefined): string | null {
  if (!text) return null
  return findKgLocalKvSecret(text) ?? findKgLocalContextualSecret(text)
}

function assertNoKgLocalSecretShape(fields: Record<string, string | null | undefined>): void {
  for (const [field, value] of Object.entries(fields)) {
    const hit = findKgLocalSecretShape(value)
    if (hit) throw new KgSecretError(field, hit)
  }
}

// Email / Hungarian phone number: redact rather than reject (MikroB's decision in the card
// description) -- an email or phone number inside otherwise-legitimate memory/finding prose
// should not cost the whole node, unlike a key=value secret or a high-confidence key blob, where
// the field is either not worth keeping or trivially reconstructed from the rest.
// Same shapes src/skill-scan.ts already uses for its own PII rules (email-address,
// hu-phone-number) -- reused here as literal regexes rather than imported, since skill-scan.ts
// is an unrelated feature (skill-body scanning) and this module should not depend on it.
// Cybersec NO-GO 33019 F1: unbounded `+` quantifiers made this O(n^2) on adversarial input (a
// field full of "a." repeats retries the local-part match from every boundary) -- measured 33 s
// synchronous, inside the KG write transaction, on 200 KB of such text. Bounded to the longest
// legal local-part (64 octets, RFC 5321) and a generous domain length (255) so every match
// attempt costs at most ~320 chars, making the whole scan linear in input length.
const KG_LOCAL_EMAIL_RX = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}\b/g
const KG_LOCAL_HU_PHONE_RX = /(?<!\d)(\+36|0036|06)[ -]?(\d{1,2})[ -]?\d{3}[ -]?\d{3,4}(?!\d)/g

/** Replaces every email/phone match with a fixed placeholder, in place of findSecretShape's
 *  reject-and-throw -- the card's decision for PII specifically. Exported like sanitizeKgText so
 *  an importer that builds a field outside upsertNode's own string inputs can apply the same
 *  redaction before the text reaches upsertNode. */
export function redactKgLocalPii<T extends string | null | undefined>(text: T): T {
  if (text == null) return text
  return (text as string)
    .replace(KG_LOCAL_EMAIL_RX, '[redacted:email]')
    .replace(KG_LOCAL_HU_PHONE_RX, '[redacted:phone]') as T
}

/** Redacts (not rejects) every KG-local secret shape -- kv-secret AND the context-gated
 *  64-hex/base64 blobs -- for text that must still be STORED after the operation it came from
 *  already ran (card a1d57d99: a search query that looks secret-shaped must still execute and
 *  return results; only the logged copy of the query text needs scrubbing). upsertNode's
 *  assertNoKgLocalSecretShape (reject) and this function (redact) are deliberately separate:
 *  a write-time reject can ask the caller to fix the node body, a post-hoc search-log write
 *  cannot ask anyone to retype a query that already ran. Reuses the same regexes findKgLocalKvSecret/
 *  findKgLocalContextualSecret match on, already ReDoS-fixed (Cybersec NO-GO 33019 F1/F3/F4) --
 *  no new pattern introduced here. */
export function redactKgLocalSecretsForLog<T extends string | null | undefined>(text: T): T {
  if (text == null) return text
  let out = (text as string).replace(KG_LOCAL_KV_SECRET_RX, (m, keyword: string) => `${String(keyword).toLowerCase()}=[redacted:secret]`)
  out = out.replace(KG_LOCAL_HEX64_RX, (m: string, offset: number) =>
    hasKgLocalKeyContext(out, offset, m.length) ? '[redacted:hex64]' : m
  )
  out = out.replace(KG_LOCAL_BASE64_BLOB_RX, (m: string, offset: number) =>
    hasKgLocalKeyContext(out, offset, m.length) ? '[redacted:base64]' : m
  )
  return out as T
}

/** Report-only counts for the backfill dry-run (Kesz-ha point 3): how many matches of EACH of
 *  the 5 shapes exist in this text, WITHOUT the write-path's context requirement for 64-hex/
 *  base64 -- a wider net on purpose, so the dry-run tells the operator the true collision
 *  surface, not just what the write path would currently block. Never called from upsertNode. */
export function kgLocalSecretShapeCounts(text: string | null | undefined): Record<string, number> {
  const counts: Record<string, number> = {
    'kv-secret (password=/*_API_KEY=)': 0,
    'bare-64-hex': 0,
    'base64-blob': 0,
    email: 0,
    phone: 0,
  }
  if (!text) return counts
  for (const m of text.matchAll(KG_LOCAL_KV_SECRET_RX)) {
    const value = m[3] ?? m[4]
    if (value && value.length >= 8 && !isKgLocalPlaceholderValue(value)) counts['kv-secret (password=/*_API_KEY=)']++
  }
  counts['bare-64-hex'] = [...text.matchAll(KG_LOCAL_HEX64_RX)].length
  counts['base64-blob'] = [...text.matchAll(KG_LOCAL_BASE64_BLOB_RX)].length
  counts.email = [...text.matchAll(KG_LOCAL_EMAIL_RX)].length
  counts.phone = [...text.matchAll(KG_LOCAL_HU_PHONE_RX)].length
  return counts
}

export interface KgNodeInput {
  id: string
  type: KgNodeType
  project: string
  title: string
  body?: string | null
  snippet?: string | null
  snippet_lang?: string | null
  keywords?: string | null
  status?: 'draft' | 'active' | 'stale' | 'superseded' | 'archived'
  source_ref: string
  gate_sha?: string | null
  extractor: string
  embedding?: Buffer | null
  embed_model?: string | null
}

export interface KgEdgeInput {
  src: string
  dst: string
  rel: KgEdgeRel
  weight?: number
  source: string
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

export function kgDbPath(storeDir: string = STORE_DIR): string {
  return join(storeDir, KG_DB_FILENAME)
}

function currentVersion(db: Database.Database): number {
  const row = db.pragma('user_version', { simple: true }) as number
  return row
}

/** Runs every migration whose version is above the DB's current user_version, in order. A fresh
 *  file starts at user_version 0, so this also IS the initial schema creation -- there is no
 *  separate "create" path to drift from "migrate". */
export function migrate(db: Database.Database, toVersion: number = KG_SCHEMA_VERSION): void {
  const have = currentVersion(db)
  if (have >= toVersion) return
  const tx = db.transaction(() => {
    for (const m of MIGRATIONS) {
      if (m.version <= have || m.version > toVersion) continue
      for (const stmt of m.up) db.exec(stmt)
      db.pragma(`user_version = ${m.version}`)
    }
  })
  tx()
}

/** The tested rollback path (EK-MT-1): runs down-migrations in reverse version order until the
 *  DB's user_version reaches toVersion. toVersion=0 drops every kg_* table/trigger/FTS index the
 *  schema created, leaving a plain empty SQLite file -- the "rm + rebuild" recovery path (section
 *  4 of the MODULTERV) is then just migrate() again on that same emptied file, exercised by
 *  rebuild() below. */
export function migrateDown(db: Database.Database, toVersion: number = 0): void {
  const have = currentVersion(db)
  if (have <= toVersion) return
  const tx = db.transaction(() => {
    for (const m of [...MIGRATIONS].sort((a, b) => b.version - a.version)) {
      if (m.version > have || m.version <= toVersion) continue
      for (const stmt of m.down) db.exec(stmt)
      db.pragma(`user_version = ${m.version - 1}`)
    }
  })
  tx()
}

export function openKgDb(dbPath: string = kgDbPath()): Database.Database {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  // Concurrent-write risk flagged in the plan-grilling verdict (3f6fc4ce comment 20727): multiple
  // agents landing/closing cards at once can both touch this file. WAL lets readers proceed
  // during a writer; busy_timeout (not asserted by WAL mode itself) turns a second writer's
  // contention into a bounded wait instead of an immediate SQLITE_BUSY throw, following the same
  // pattern already proven on claudeclaw.db (src/channel-coordinator/ingest.ts).
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  migrate(db)
  return db
}

/** The "teljes újraépítés" recovery path (section 4): close the handle, delete the file (and its
 *  WAL/SHM sidecars), then reopen+migrate on a clean file. Tested directly (not just described)
 *  by kg-store.test.ts, since the graph is fully derivable from source data and this IS the
 *  documented disaster-recovery procedure, not a hypothetical one. */
export function rebuild(db: Database.Database, dbPath: string): Database.Database {
  db.close()
  for (const suffix of ['', '-wal', '-shm']) {
    const p = dbPath + suffix
    if (existsSync(p)) unlinkSync(p)
  }
  return openKgDb(dbPath)
}

/** The text sent to the embedding backend for a node -- same "fields joined by a space, skip
 *  empty/null" shape src/db.ts's scheduleEmbedding/backfillEmbeddings use for memories (content +
 *  keywords). Exported so the backfill and the auto-embed write path can never drift apart on
 *  what "the node's text" means. */
export function kgEmbedText(
  title: string,
  body?: string | null,
  snippet?: string | null,
  keywords?: string | null,
): string {
  return [title, body, snippet, keywords]
    .filter((s): s is string => !!s && s.trim() !== '')
    .join(' ')
}

// F-1b (card 6d542dc9, CYBERSEC comment 24952): an unbounded fire-and-forget fan-out (one
// generateEmbedding call per upsertNode) let a bulk re-import spawn far more concurrent Ollama
// calls than it could finish before an external abort, leaving most rows NULL. Capped at a small
// concurrency limit with a bounded queue -- requests beyond the bound are dropped (the row stays
// NULL -- see upsertNode's embedding CASE -- and backfillKgNodeEmbeddings picks it up), never
// queued without limit.
export const EMBED_CONCURRENCY_LIMIT = 4
export const EMBED_QUEUE_BOUND = 50

// N-3 HARD CONDITION (card 7f3cbe92, CYBERSEC comment on 6d542dc9's GO): a drop used to be
// completely silent (no log, no counter) and backfillKgNodeEmbeddings had no caller, so a bulk
// import past the concurrency+queue bound (e.g. 900 new nodes in one tick -> 54 embedded, 846
// dropped) left most rows NULL forever. Every drop and every in-flight failure (backend down,
// generateEmbedding throws/returns falsy) is now counted and visible (getEmbedDropCount/
// getEmbedFailedCount), and schedules a debounced backfill sweep -- this gives
// backfillKgNodeEmbeddings a caller that needs no change to any importer: whichever path writes
// through upsertNode (including a future node type/importer this file doesn't know about yet,
// e.g. 01b10349's finding/decision ingestion) is covered automatically.
let embedDroppedCount = 0
let embedFailedCount = 0
let backfillSweepTimer: ReturnType<typeof setTimeout> | null = null
// F-3 (card 7f3cbe92, CYBERSEC NO-GO 39145): backfillSweepTimer is cleared to null the MOMENT the
// timer fires, before the (long-running, up to BACKFILL_SWEEP_LIMIT rows x 100ms each)
// backfillKgNodeEmbeddings call even starts -- so a drop/failure arriving while that call is still
// in flight saw no pending timer and scheduled a SECOND, fully concurrent sweep over the same NULL
// rows. Measured: backend down + a write every 3s -> 10,761 embed calls in 120s (repeated,
// overlapping re-selection of the same backlog, not a single clean drain). This flag covers the
// gap the timer alone cannot: "currently executing", not just "currently pending".
let backfillSweepRunning = false
// CYBERSEC NO-GO 39187 N-A (card 7f3cbe92): the single-flight guard above silently discarded
// every trigger that arrived while a sweep was already running, and nothing recorded "run again"
// -- a second write batch landing mid-sweep (a healthy backend, no outage) left its drops
// permanently NULL, because the running sweep's SELECT snapshot predates them and the normal
// re-arm (attempted >= limit) never fires for a backlog that fit under the cap. Recorded here
// instead, consumed once the current sweep finishes.
let sweepRerunRequested = false
// L-2 (same NO-GO): `attempted >= limit` ignores whether the pass actually embedded anything, so
// a permanently-down backend re-armed forever at the base cadence (measured: ~6k calls/10min).
// Bounded exponential backoff: grows only on a zero-progress pass, resets the moment any pass
// embeds something again.
let sweepBackoffMs = 0
const BACKFILL_SWEEP_MAX_BACKOFF_MS = 60_000
const BACKFILL_SWEEP_DELAY_MS = 2000
const BACKFILL_SWEEP_LIMIT = 2000

export function getEmbedDropCount(): number {
  return embedDroppedCount
}

export function getEmbedFailedCount(): number {
  return embedFailedCount
}

// CYBERSEC NO-GO 39145 F-5: resetEmbedCountersForTest() below (needed so one test's leaked
// elevated embedActive cannot silently starve the NEXT test's slots) also wipes out the ONLY
// thing that used to pin slot release at all: a deleted `embedActive--` in runEmbedSlot's
// finally() left embedActive permanently elevated and leaked into the following test, which then
// failed for an unrelated reason -- an implicit, accidental pin, and resetting between tests
// erases exactly that leak before the next test can see it, so the mutant survives here while
// still dying on develop (which has no such reset). Pin it explicitly and directly instead of
// depending on cross-test leakage (guards-that-pin-behaviour point 1: ask for the resolved value).
export function getEmbedActiveForTest(): number {
  return embedActive
}

/** Test-only: the counters, the active/queue slot state and the pending-sweep timer are all
 *  module state, shared across every test in the same file/worker (the exact class of leak
 *  F-1b's own tests already had to guard against -- a test using a never-resolving mock to force
 *  a drop leaves embedActive permanently elevated otherwise, silently starving the NEXT test's
 *  slots). A test exercising drops/failures must reset this before and after. */
export function resetEmbedCountersForTest(): void {
  embedDroppedCount = 0
  embedFailedCount = 0
  embedActive = 0
  embedQueue.length = 0
  if (backfillSweepTimer) {
    clearTimeout(backfillSweepTimer)
    backfillSweepTimer = null
  }
  backfillSweepRunning = false
  sweepRerunRequested = false
  sweepBackoffMs = 0
}

function scheduleBackfillSweep(db: Database.Database, delayMs: number = BACKFILL_SWEEP_DELAY_MS): void {
  // N-A fix: a trigger arriving while a sweep is RUNNING no longer falls on the floor -- it is
  // recorded so the sweep re-arms itself once done, instead of being silently dropped.
  if (backfillSweepRunning) {
    sweepRerunRequested = true
    return
  }
  // F-3: a sweep already PENDING (timer set) skips scheduling a second one; the pending timer
  // will read the backlog fresh when it fires regardless of what triggered this call.
  if (backfillSweepTimer) return
  backfillSweepTimer = setTimeout(() => {
    backfillSweepTimer = null
    backfillSweepRunning = true
    // sweepRerunRequested is read INSIDE .then(), not captured here: a trigger that arrives WHILE
    // backfillKgNodeEmbeddings below is still running (the whole point of N-A) sets it AFTER this
    // line runs but BEFORE the async call resolves -- capturing it here would silently read the
    // stale pre-sweep value (always false at this point) and miss exactly the case this fixes.
    void backfillKgNodeEmbeddings(db, BACKFILL_SWEEP_LIMIT)
      .then((result) => {
        // Cleared BEFORE the possible re-arm call below, not in a trailing .finally(): the
        // single-flight guard above would otherwise block that exact call.
        backfillSweepRunning = false
        const rerunRequested = sweepRerunRequested
        sweepRerunRequested = false
        const madeProgress = result.embedded > 0
        // F-2: a single sweep only ever closed up to BACKFILL_SWEEP_LIMIT rows (attempted hit the
        // cap, more may remain). N-A: OR a trigger arrived mid-sweep and asked for another pass.
        // N-A/backend's 39167 note: OR this pass itself left failures behind (embedded < attempted
        // -- some rows in THIS backlog did not embed, e.g. a flaky backend) -- these do not wait
        // for an unrelated future write to accidentally re-trigger them.
        const moreWorkLikely =
          rerunRequested || result.attempted >= BACKFILL_SWEEP_LIMIT || result.embedded < result.attempted
        if (!moreWorkLikely) {
          sweepBackoffMs = 0
          return
        }
        if (madeProgress) {
          // Progress resumed (or this was the first pass) -- back to the normal cadence.
          sweepBackoffMs = 0
          scheduleBackfillSweep(db)
          return
        }
        // L-2: a pass that embedded NOTHING (the shape a permanently-down backend produces) does
        // not keep re-arming at the base 2s cadence -- that measured ~6k calls/10min with zero
        // effect. Bounded exponential backoff instead: it still eventually retries (the backend
        // may recover), but at a capped, shrinking rate rather than hammering forever.
        sweepBackoffMs = sweepBackoffMs === 0 ? BACKFILL_SWEEP_DELAY_MS : Math.min(sweepBackoffMs * 2, BACKFILL_SWEEP_MAX_BACKOFF_MS)
        scheduleBackfillSweep(db, sweepBackoffMs)
      })
      .catch(() => {
        backfillSweepRunning = false
        // best-effort self-heal; a failed sweep leaves rows NULL for the next trigger or an
        // operator-run backfill, same posture as any other embed failure in this module.
      })
  }, delayMs)
}

function runEmbedSlot(db: Database.Database, run: () => Promise<boolean>): void {
  const start = (): void => {
    embedActive++
    // CYBERSEC NO-GO 39145 F-1: this chain was `void`-marked on 6d542dc9 (no-floating-promises)
    // and the `void` was lost in the conflict resolution that rebased this card onto that landing
    // -- restoring it here, not just satisfying the linter: a floating promise here is also a
    // promise whose rejection the runtime can surface unhandled (none of run()/then()/finally()
    // currently reject, but the rest of this file never relies on that holding forever either).
    void run()
      .then((ok) => {
        if (!ok) {
          embedFailedCount++
          scheduleBackfillSweep(db)
        }
      })
      .finally(() => {
        embedActive--
        const next = embedQueue.shift()
        if (next) next()
      })
  }
  if (embedActive < EMBED_CONCURRENCY_LIMIT) {
    start()
  } else if (embedQueue.length < EMBED_QUEUE_BOUND) {
    embedQueue.push(start)
  } else {
    embedDroppedCount++
    console.warn(`kg embed: dropped, queue full (bound=${EMBED_QUEUE_BOUND}), total dropped=${embedDroppedCount}`)
    scheduleBackfillSweep(db)
  }
}

let embedActive = 0
const embedQueue: Array<() => void> = []

/** Fire-and-forget, same posture as src/db.ts's scheduleEmbedding for memories: a down/missing
 *  Ollama backend leaves the column NULL and backfillKgNodeEmbeddings picks the row up later --
 *  caught, not thrown, so a write never fails because the embedding backend is unavailable.
 *  Returns success/failure to runEmbedSlot so a failed attempt counts (N-3) the same way a
 *  dropped one does. */
function scheduleKgNodeEmbedding(db: Database.Database, id: string, text: string): void {
  runEmbedSlot(db, async () => {
    try {
      // generateEmbedding itself can throw synchronously, not just reject -- e.g. a test double
      // (several kg capture-pipeline tests mock '../db.js' down to only getKanbanCard/
      // getKanbanComments) leaves it undefined, and calling undefined() inside this async
      // function turns the throw into a rejection the catch below still sees. Caught here so
      // that stays a silent no-embedding outcome, same as a real Ollama outage, instead of
      // failing the whole node write.
      const emb = await generateEmbedding(text)
      if (emb) {
        // N-B (card 7f3cbe92, CYBERSEC NO-GO 39187): this is the OTHER half of the stale-write
        // race F-4 closed only for the backfill sweep's own UPDATE -- generateEmbedding above can
        // take long enough that two overlapping calls for the SAME node (e.g. two quick edits)
        // finish out of order. An unconditional UPDATE here let the OLDER text's vector land
        // AFTER the newer one, permanently (the column is no longer NULL, so no sweep repairs
        // it). Same guard as the backfill UPDATE: apply only if the row is still NULL and its
        // current fields still produce exactly the text that was embedded.
        const current = db
          .prepare('SELECT title, body, snippet, keywords, embedding FROM kg_nodes WHERE id = ?')
          .get(id) as
          | { title: string; body: string | null; snippet: string | null; keywords: string | null; embedding: Buffer | null }
          | undefined
        if (
          current &&
          current.embedding === null &&
          kgEmbedText(current.title, current.body, current.snippet, current.keywords) === text
        ) {
          db.prepare('UPDATE kg_nodes SET embedding = ?, embed_model = ? WHERE id = ? AND embedding IS NULL').run(
            Buffer.from(JSON.stringify(emb)),
            EMBED_MODEL,
            id,
          )
        }
        return true
      }
      return false
    } catch {
      return false
    }
  })
}

export function upsertNode(db: Database.Database, input: KgNodeInput): void {
  assertValidIdentifiers(input)
  // F-a (card 4ecd75d0): sanitize BEFORE the secret-shape check, not after -- an invisible
  // character inserted inside a token (e.g. a ZWSP mid-hash) could otherwise dodge
  // findSecretShape's regexes while still reconstituting into the real secret on display/copy.
  const sanitizedTitle = sanitizeKgText(input.title)
  const sanitizedBody = sanitizeKgText(input.body)
  const sanitizedSnippet = sanitizeKgText(input.snippet)
  const sanitizedKeywords = sanitizeKgText(input.keywords)
  // Cybersec NO-GO 33019 F2: PII redaction running BEFORE the secret checks let a phone-shaped
  // digit run INSIDE a 64-hex/base64 secret defeat the contextual checks (the redaction splits
  // the hex/base64 run around the matched digits, so the now-broken-up text no longer matches
  // KG_LOCAL_HEX64_RX/KG_LOCAL_BASE64_BLOB_RX at all) -- e.g. a 64-hex value containing a
  // Hungarian-phone-shaped digit run inside it passed straight through. The secret checks must
  // run on the SANITIZED, NOT-YET-REDACTED text (sanitizeKgText only strips invisible/control
  // characters, so it does not have this problem); redaction happens afterwards, for storage only.
  assertNoSecretShape({
    title: sanitizedTitle,
    body: sanitizedBody,
    snippet: sanitizedSnippet,
    keywords: sanitizedKeywords,
  })
  assertNoKgLocalSecretShape({
    title: sanitizedTitle,
    body: sanitizedBody,
    snippet: sanitizedSnippet,
    keywords: sanitizedKeywords,
  })
  const piiRedactedTitle = redactKgLocalPii(sanitizedTitle)
  const piiRedactedBody = redactKgLocalPii(sanitizedBody)
  const piiRedactedSnippet = redactKgLocalPii(sanitizedSnippet)
  const piiRedactedKeywords = redactKgLocalPii(sanitizedKeywords)
  const now = nowSec()
  const title = capLength(piiRedactedTitle, 200) as string
  const body = capLength(piiRedactedBody ?? null, 8000)
  const snippet = capLength(piiRedactedSnippet ?? null, 12000)
  const newEmbedText = kgEmbedText(title, body, snippet, piiRedactedKeywords ?? null)
  let textChanged = true
  let embeddingWasNull = true
  // N-4 (CYBERSEC comment on 6d542dc9's GO, carried into card 7f3cbe92): undefined ("caller
  // didn't touch it, preserve whatever is there") and explicit null ("caller wants it cleared")
  // used to collapse into the same bound parameter (`input.embedding ?? null`), so an explicit
  // clear request silently stopped clearing anything once F-1a's COALESCE landed. Distinguished
  // here so the SQL below can tell them apart.
  const embeddingProvided = input.embedding !== undefined ? 1 : 0

  const tx = db.transaction(() => {
    // F1 (eeb57483, WhiteHat GO condition on ee9ee17b): a re-import (e.g. importFromRelations
    // running again after a card was archived) must not silently reactivate an archived node --
    // the archived state is a deliberate decision (setNodeStatus), not metadata a later import run
    // should be able to overwrite. Preserve it and audit the blocked attempt instead of applying
    // the caller's requested status.
    // F1-a (card eeb57483 RedHat, card 0deb6893): the protection above covered ONLY 'archived' --
    // 'superseded' is set by the exact same sanctioned, audited path (setNodeStatus) and is just
    // as deliberate a decision, but a re-import still silently flipped it back to 'active'
    // with no audit trail at all. Protect both terminal-ish states the same way.
    // F-1a (card 6d542dc9, CYBERSEC comment 24952): also fetch the fields that feed the embedding
    // text, so a re-import that changes nothing about the embedded text can skip recomputing it
    // (see textChanged below) -- avoids both a wasted Ollama call and the fan-out F-1b caps.
    // N-2 (card 7f3cbe92): also fetch embedding itself, so an unchanged re-import over a row that
    // is STILL NULL (a prior write's embed attempt was dropped/failed and nothing since has
    // healed it) gets another attempt instead of waiting indefinitely for an unrelated text
    // change or an operator-run backfill.
    const existing = db
      .prepare('SELECT status, title, body, snippet, keywords, embedding FROM kg_nodes WHERE id = ?')
      .get(input.id) as
      | {
          status: string
          title: string
          body: string | null
          snippet: string | null
          keywords: string | null
          embedding: Buffer | null
        }
      | undefined
    const requestedStatus = input.status ?? 'active'
    const isProtected = existing?.status !== undefined && PROTECTED_STATUSES.has(existing.status)
    let finalStatus = isProtected ? existing!.status : requestedStatus
    if (isProtected && requestedStatus !== existing!.status) {
      db.prepare(
        'INSERT INTO kg_audit (node_id, action, actor, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(input.id, 'import_reactivation_blocked', input.extractor, existing!.status, requestedStatus, now)
    }

    // Fix round 2 (MikroB decision 40149, binding point 4) + round 3 (MikroB decision 40198,
    // generalized after Cybered NO-GO 40196 B-2): a caller that OMITS `status` used to fall
    // through to the 'active' default above even on an UPDATE -- round 2 only fixed this for an
    // EXISTING, already-'active' node. Cybered 40196 found the other half: a DRAFT or STALE node
    // re-upserted without a status (same body, or a changed body) silently became ACTIVE too --
    // the same silent re-activation, from a different starting state. Generalized: for ANY
    // existing row where the caller omits `status`, the result is NEVER re-defaulted to 'active'
    // -- it is either 'draft' (the body/snippet actually changed, no fresh verification) or
    // whatever the existing row's status already was (content unchanged, nothing to reconfirm).
    // capture-pipeline.ts always passes `status` explicitly on every write (its own
    // AGREE+done+gate_sha decision for THIS run), so this never fires for it. Scoped to
    // body/snippet only (not title) so a title-only re-import of an unrelated reference/card node
    // (no body ever set) is unaffected -- see "does NOT audit when the node was never archived"
    // below, which relies on exactly that.
    if (!isProtected && input.status === undefined && existing !== undefined) {
      const contentChanged = (body ?? null) !== (existing.body ?? null) || (snippet ?? null) !== (existing.snippet ?? null)
      finalStatus = contentChanged ? 'draft' : existing.status
    }

    textChanged =
      existing === undefined ||
      kgEmbedText(existing.title, existing.body, existing.snippet, existing.keywords) !== newEmbedText
    embeddingWasNull = existing === undefined || existing.embedding === null

    // N-1 (regression, card 7f3cbe92): F-1a's COALESCE kept the OLD embedding on a changed-text
    // re-import whenever the caller omitted `embedding` (the normal case) -- so a failed/dropped
    // re-embed left a STALE vector (matching the OLD text) in place instead of NULL, and
    // backfillKgNodeEmbeddings (WHERE embedding IS NULL) never saw it to repair it. Search then
    // silently scored the node against text it no longer has. Fixed with a three-way CASE: an
    // explicitly caller-provided value (including an explicit null -- N-4) always wins; otherwise
    // a text change clears to NULL synchronously (the row is genuinely un-embedded for its new
    // text until the fire-and-forget recompute below succeeds, or the backfill sweep repairs it
    // if it doesn't); otherwise the old value is kept untouched.
    db.prepare(
      `INSERT INTO kg_nodes
         (id, type, project, title, body, snippet, snippet_lang, keywords, status, source_ref,
          gate_sha, quality, extractor, embedding, embed_model, created_at, updated_at)
       VALUES (@id, @type, @project, @title, @body, @snippet, @snippet_lang, @keywords, @status,
          @source_ref, @gate_sha, 0, @extractor, @embedding, @embed_model, @created_at, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, body=excluded.body, snippet=excluded.snippet,
         snippet_lang=excluded.snippet_lang, keywords=excluded.keywords, status=excluded.status,
         source_ref=excluded.source_ref, gate_sha=excluded.gate_sha, extractor=excluded.extractor,
         embedding=CASE
           WHEN @embeddingProvided = 1 THEN @embedding
           WHEN @textChanged = 1 THEN NULL
           ELSE embedding
         END,
         embed_model=CASE
           WHEN @embeddingProvided = 1 THEN @embed_model
           WHEN @textChanged = 1 THEN NULL
           ELSE embed_model
         END,
         updated_at=excluded.updated_at`,
    ).run({
      id: input.id,
      type: input.type,
      project: input.project,
      title,
      body,
      snippet,
      snippet_lang: input.snippet_lang ?? null,
      keywords: piiRedactedKeywords ?? null,
      status: finalStatus,
      source_ref: input.source_ref,
      gate_sha: input.gate_sha ?? null,
      extractor: input.extractor,
      embedding: input.embedding ?? null,
      embed_model: input.embed_model ?? null,
      embeddingProvided,
      textChanged: textChanged ? 1 : 0,
      created_at: now,
      updated_at: now,
    })
  })
  tx()
  // Card 6d542dc9 root cause: upsertNode never generated an embedding, so 0/890 kg_nodes had one
  // and hybridKgSearch's semantic branch was dead graph-wide. Auto-embed every new/changed write
  // UNLESS the caller already supplied one (even explicitly null, e.g. a caller doing its own
  // backfill pass) -- same "don't duplicate what the caller already decided" reasoning as
  // defaultCaptureEnabled's single read of the kill switch. F-1a: skip when the embedded text
  // itself did not change (a re-import), since recomputing an identical embedding would just be
  // a wasted Ollama call -- EXCEPT (N-2, card 7f3cbe92) when the row is still NULL regardless:
  // an unchanged re-import over a node nothing has ever successfully embedded is a free chance to
  // heal it, not a duplicate computation.
  if (input.embedding === undefined && (textChanged || embeddingWasNull)) {
    scheduleKgNodeEmbedding(db, input.id, newEmbedText)
  }
}

export interface KgEmbedBackfillResult {
  attempted: number
  embedded: number
  failed: number
}

/** Drains existing kg_nodes with no embedding (the 0/890 backlog), same shape as src/db.ts's
 *  backfillEmbeddings() for memories: local Ollama only (generateEmbedding), a small delay
 *  between calls so a large backlog does not hammer the backend, attempted/embedded/failed
 *  reported separately so "nothing to do" and "every call failed" are never the same 0. */
export async function backfillKgNodeEmbeddings(
  db: Database.Database,
  limit: number = 1000,
): Promise<KgEmbedBackfillResult> {
  const rows = db
    .prepare('SELECT id, title, body, snippet, keywords FROM kg_nodes WHERE embedding IS NULL LIMIT ?')
    .all(limit) as { id: string; title: string; body: string | null; snippet: string | null; keywords: string | null }[]
  let embedded = 0
  for (const row of rows) {
    const text = kgEmbedText(row.title, row.body, row.snippet, row.keywords)
    const emb = await generateEmbedding(text)
    if (emb) {
      // F-4 (card 7f3cbe92, CYBERSEC NO-GO 39145): generateEmbedding above can take long enough
      // for the node's text to change, or for its OWN fire-and-forget re-embed to already have
      // succeeded, while this call was in flight. An unconditional UPDATE here would overwrite
      // either outcome with a vector computed from TEXT THIS ROW NO LONGER HAS -- and since the
      // column is then no longer NULL, this WHERE embedding IS NULL sweep would never see it
      // again to repair it. Guarded on embedding IS NULL (nobody already wrote a fresher one) AND
      // every field the embedded text was built from still matching what was read above -- if
      // either moved, this UPDATE becomes a no-op and the row (still NULL) is caught by the next
      // sweep instead of being clobbered with a stale-but-present vector.
      db.prepare(
        `UPDATE kg_nodes SET embedding = ?, embed_model = ?
         WHERE id = ? AND embedding IS NULL
           AND title = ? AND COALESCE(body, '') = COALESCE(?, '')
           AND COALESCE(snippet, '') = COALESCE(?, '') AND COALESCE(keywords, '') = COALESCE(?, '')`,
      ).run(
        Buffer.from(JSON.stringify(emb)),
        EMBED_MODEL,
        row.id,
        row.title,
        row.body,
        row.snippet,
        row.keywords,
      )
      embedded++
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return { attempted: rows.length, embedded, failed: rows.length - embedded }
}

/** INSERT OR IGNORE: the composite primary key (src,dst,rel) already gives idempotency, same
 *  pattern as kanban_relations (src/db.ts writeRelationEdges) -- re-running an import is a no-op
 *  rather than a duplicate-row problem. */
export function upsertEdge(db: Database.Database, input: KgEdgeInput): number {
  const now = nowSec()
  return db.prepare(
    `INSERT OR IGNORE INTO kg_edges (src, dst, rel, weight, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(input.src, input.dst, input.rel, input.weight ?? 1.0, input.source, now).changes
}

/** The only sanctioned way to change a node's status (section 5 állapotgép): every transition is
 *  audited (kg_audit), which a raw `UPDATE kg_nodes SET status=...` would silently skip. */
export function setNodeStatus(
  db: Database.Database,
  nodeId: string,
  status: 'draft' | 'active' | 'stale' | 'superseded' | 'archived',
  actor: string,
): void {
  const before = db.prepare('SELECT status FROM kg_nodes WHERE id = ?').get(nodeId) as
    | { status: string }
    | undefined
  if (!before) throw new Error(`kg node not found: ${nodeId}`)
  const now = nowSec()
  const tx = db.transaction(() => {
    db.prepare('UPDATE kg_nodes SET status = ?, updated_at = ? WHERE id = ?').run(status, now, nodeId)
    db.prepare(
      'INSERT INTO kg_audit (node_id, action, actor, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(nodeId, 'status_change', actor, before.status, status, now)
  })
  tx()
}

export function getNode(db: Database.Database, id: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM kg_nodes WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
}

// MT-09 (card 9e2c33c2): anchor CRUD. repo/path/sha are untrusted the same way id/source_ref are
// (a future capture worker, MT-05, is the eventual caller) -- repo and sha get the same tight
// patterns id already uses; path gets its own pattern because a git `show <sha>:<path>` call is
// the whole point of an anchor, and an unchecked ".." or a leading "/" would let a bad anchor read
// outside the intended repo tree (the caller still scopes `git -C <repo-dir>`, but the row itself
// should not be able to claim a path that was never a valid in-repo path to begin with).
const SAFE_REPO_PATTERN = /^[A-Za-z0-9_-]+$/
// Allows both real in-repo file paths (src/kg/store.ts) and synthetic DB-record references
// (kanban_comments:abc123, kanban_cards:abc123) used by the capture pipeline (MT-02/MT-05).
// The colon is safe here: the path-traversal concern is ".." segments and a leading "/", not
// namespace separators that never appear in a `git show <sha>:<path>` context.
const SAFE_ANCHOR_PATH_PATTERN = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_.:/-]+$/
const ANCHOR_SHA_PATTERN = /^[0-9a-f]{7,64}$/i

export interface KgAnchorInput {
  node_id: string
  repo: string
  path: string
  symbol?: string | null
  line_start?: number | null
  line_end?: number | null
  sha: string
  content_hash?: string | null
  state?: 'fresh' | 'drifted' | 'gone'
}

export interface KgAnchorRow {
  id: number
  node_id: string
  repo: string
  path: string
  symbol: string | null
  line_start: number | null
  line_end: number | null
  sha: string
  content_hash: string | null
  state: 'fresh' | 'drifted' | 'gone'
  checked_at: number
}

function assertValidAnchor(input: KgAnchorInput): void {
  if (!SAFE_REPO_PATTERN.test(input.repo)) {
    throw new KgValidationError('repo', 'must match [A-Za-z0-9_-]+')
  }
  if (!SAFE_ANCHOR_PATH_PATTERN.test(input.path)) {
    throw new KgValidationError('path', 'must be a relative in-repo path with no ".." segment')
  }
  if (!ANCHOR_SHA_PATTERN.test(input.sha)) {
    throw new KgValidationError('sha', 'must be a 7-64 char hex sha')
  }
}

/** Upsert keyed on (node_id, repo, path, symbol), looked up with `symbol IS ?` rather than relying
 *  on the schema's UNIQUE constraint + ON CONFLICT: SQLite treats NULL != NULL in a unique index,
 *  so an anchor with no symbol (whole-file anchor) would silently accumulate duplicate rows under
 *  ON CONFLICT instead of updating in place. This lookup works the same for both cases. */
export function upsertAnchor(db: Database.Database, input: KgAnchorInput): number {
  assertValidAnchor(input)
  const now = nowSec()
  const existing = db
    .prepare('SELECT id FROM kg_anchors WHERE node_id = ? AND repo = ? AND path = ? AND symbol IS ?')
    .get(input.node_id, input.repo, input.path, input.symbol ?? null) as { id: number } | undefined
  if (existing) {
    db.prepare(
      `UPDATE kg_anchors SET line_start = ?, line_end = ?, sha = ?, content_hash = ?, state = ?,
         checked_at = ? WHERE id = ?`,
    ).run(
      input.line_start ?? null,
      input.line_end ?? null,
      input.sha,
      input.content_hash ?? null,
      input.state ?? 'fresh',
      now,
      existing.id,
    )
    return existing.id
  }
  const info = db
    .prepare(
      `INSERT INTO kg_anchors
         (node_id, repo, path, symbol, line_start, line_end, sha, content_hash, state, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.node_id,
      input.repo,
      input.path,
      input.symbol ?? null,
      input.line_start ?? null,
      input.line_end ?? null,
      input.sha,
      input.content_hash ?? null,
      input.state ?? 'fresh',
      now,
    )
  return Number(info.lastInsertRowid)
}

export function getAnchorsForPath(db: Database.Database, repo: string, path: string): KgAnchorRow[] {
  return db
    .prepare('SELECT * FROM kg_anchors WHERE repo = ? AND path = ?')
    .all(repo, path) as KgAnchorRow[]
}

/** The only sanctioned way to change an anchor's state (mirrors setNodeStatus): audits every actual
 *  state transition to kg_audit under the anchor's owning node_id, so "why did this go stale" is
 *  answerable the same way "why did this node change status" already is. A same-state refresh (only
 *  checked_at/content_hash moving, e.g. re-confirming 'fresh') is not an audited transition. */
export function setAnchorState(
  db: Database.Database,
  anchorId: number,
  state: 'fresh' | 'drifted' | 'gone',
  contentHash: string | null,
  actor: string,
): void {
  const before = db.prepare('SELECT node_id, state FROM kg_anchors WHERE id = ?').get(anchorId) as
    | { node_id: string; state: string }
    | undefined
  if (!before) throw new Error(`kg anchor not found: ${anchorId}`)
  const now = nowSec()
  const tx = db.transaction(() => {
    db.prepare('UPDATE kg_anchors SET state = ?, content_hash = ?, checked_at = ? WHERE id = ?').run(
      state,
      contentHash,
      now,
      anchorId,
    )
    if (before.state !== state) {
      db.prepare(
        'INSERT INTO kg_audit (node_id, action, actor, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(before.node_id, 'anchor_state_change', actor, before.state, state, now)
    }
  })
  tx()
}
