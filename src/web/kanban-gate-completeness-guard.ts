// Refuse to close a card whose OWN "Gate: X (+ Y (+ Z))" line names gate agents that never
// verdicted (card fca19f33, Cybered's finding on 243de9b9).
//
// THE INCIDENT: a `Gate: QA + Cybersec + Cybered` card was closed to `done` by QA alone, on its own
// PASS, while Cybersec and Cybered had not commented at all. Both later gave NO-GO on a real,
// shipped, page-breaking regression (a script-load-order bug) that was already live in production
// by the time anyone looked again. The close API (`PUT`/`POST .../move` to `status: done`) never
// read the card's own Gate: line at all -- any single gate agent (or MikroB) could close a
// multi-gate card on one PASS, and nothing noticed the missing two.
//
// THE PRECEDENT THIS FOLLOWS: kanban-landed-guard.ts already does the same shape of thing for a
// different claim -- "the REVIEW names a commit that reached origin/main" -- gated on the same
// close paths, same force-actor escape hatch, same fail-open-on-internal-error rule (a guard that
// throws must not become a guard that freezes the board), same "distinguish unverifiable from
// verified-and-passed" logging discipline. This file mirrors that shape deliberately rather than
// inventing a second one.
//
// PARSING, reused rather than reinvented: store/gate-dispatch-check.sh already solved "which gates
// does THIS card's Gate: line actually designate" the hard way, closing two real false-positive
// classes along the way (cards 241532d8, 35533cca -- an EXCLUDED gate named inside its own
// exclusion-reasoning parenthetical, e.g. "QA (... trust boundary, ezért Cybersec, nem Cybered)."
// used to wake the excluded gate because its name appeared anywhere in the line). The fix there was
// clause-scoping: only the text BEFORE the first `.`/`(`/`!`/`?` is the actual designation clause.
// Ported here verbatim rather than re-derived, so this guard inherits that hardening instead of
// re-introducing the bug it fixed.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { getKanbanCard, getKanbanComments, listKanbanCards, getKanbanVerdictsForGate, type GateVerdictGate, type GateVerdictWord, type KanbanVerdict } from '../db.js'
import { isForceActor } from '../kanban-force-actors.js'
import { logger } from '../logger.js'
import { PROJECT_ROOT } from '../config.js'
import { isAgentVerdictRecordEnabled, GATE_ROLE_AGENTS, shasMatch } from './kanban-verdicts.js'
import { isGeneratedCommentAuthor, type LandedVerdict } from './kanban-landed-guard.js'

// KNOWN TRUST-BOUNDARY LIMIT (F-N3, card c188f357, documented per MikroB decision -- option A:
// document + pin-test, no code change; option B, widening authenticated agent-key issuance so
// comment authorship can also be verified, is deferred to card 2e10de7c and is blocked on it).
//
// Every `comments[].author` value this whole file reads (via getKanbanComments) is a plain string
// column, written by whoever called POST /api/kanban/<id>/comments -- under the ONE shared
// dashboard token, ANY caller can write a comment with `author: "qa"` (or any other gate's name)
// and a first line like "QA PASS". `freshVerdictStatus` falls back to `commentOnlyFresh` whenever
// no STRUCTURED (AGENT_VERDICT_RECORD, kanban-verdicts.ts) row exists for that gate -- which is the
// case whenever AGENT_VERDICT_RECORD is off, or simply whenever nobody happened to call that
// authenticated endpoint for this particular gate/round. In that (very common) case, this
// comment-forgery closes a card exactly as completely as a real PASS/GO would: nothing here
// distinguishes a forged comment from a genuine one, because nothing about a kanban comment's
// `author` field is itself authenticated.
//
// This is NOT a new bug this file introduces -- it is the SAME forgeability the structured verdict
// record (kanban-verdicts.ts) was built to supersede for the write path it covers (device-key
// authentication, role-allowlist, proposer-exclusion). The structured path is additive (see the
// "Card 2bfa4c67 (F2)" comment further down): when it is used, a forged comment cannot FORCE a
// disagreement past an authenticated row (freshVerdictStatus checks commentHasFreshNegative against
// the row), but it CAN still satisfy the requirement from scratch when no structured row exists at
// all for that gate. A round-trip through this file alone cannot close that gap: the fix is
// authenticating the comment's own author, which is exactly what widening agent-key issuance
// (deferred to 2e10de7c) is for. See the pin test "F-N3 KNOWN GAP" in
// kanban-gate-completeness-guard.test.ts for a live, runnable demonstration of this exact shape.

export type GateAgent = 'qa' | 'qa2' | 'cybersec' | 'cybersec2' | 'cybered'

/** Only agents allowed to close a card despite a missing gate verdict -- same actor set as the
 *  landing guard, same reasoning: MikroB is the orchestrator with final call. */

const GATE_LINE_RX = /\bGate\s*:\s*(.+)$/gim

/** The card's own "Gate: ..." line, from its description. LAST match wins (card 84fd2839's shape,
 *  mirrored from the shell tool): an earlier tier decision can be superseded by a later one
 *  appended to the description rather than edited in place, and the newest line is the live one. */
export function extractGateLine(description: string | null): string | null {
  if (!description) return null
  GATE_LINE_RX.lastIndex = 0
  let last: string | null = null
  let m: RegExpExecArray | null
  while ((m = GATE_LINE_RX.exec(description)) !== null) last = m[1] ?? null
  return last
}

function widenQa(names: Set<GateAgent>): Set<GateAgent> {
  if (names.has('qa') || names.has('qa2')) {
    names.add('qa')
    names.add('qa2')
  }
  return names
}

// WhiteHat2/cybersec2 (card 21abfe0b, RedHat NO-GO B1): the SAME sibling-widening shape as
// widenQa above, ported from the shell side's widen_cybersec() (store/gate_designation.py) so the
// two stay in agreement rather than drifting the way this file already drifted from
// gate_designation.py once (B2/F2 history on the same card).
function widenCybersec(names: Set<GateAgent>): Set<GateAgent> {
  if (names.has('cybersec') || names.has('cybersec2')) {
    names.add('cybersec')
    names.add('cybersec2')
  }
  return names
}

// FILENAME-SHAPED TOKENS (card bd5241b7, MikroB's scoping on backend2's root-cause finding): a
// gate keyword occurring only as PART of a file/script reference -- "cybersec-gate-scan.py",
// "scripts/hooks/x.sh" -- must not count as a designation. Card b474e1b9's description says
// "NINCS Gate: sora -- ... a deklaracio-vezerelt cybersec-gate-scan.py nem fogja latni" (there
// is NO Gate: line, discussing the absence); GATE_LINE_RX (unanchored, see its own comment --
// anchoring to line-start would regress card 165ff1af's legitimate mid-sentence declaration)
// captures everything up to the clause boundary, and "cybersec-gate-scan" sits inside that
// clause before the first '.', so \bcybersec\b matched it (a hyphen is a non-word character, so
// it counts as a word boundary) and the guard demanded a Cybersec verdict nobody asked for.
// Scoped to the TOKEN shape, not a blanket hyphen exclusion: "Gate: Cybersec-only" must keep
// matching (measured contradiction in backend2's first draft), because "Cybersec-only" does not
// end in a file extension and contains no '/'.
//
// NARROWED (CYBERSEC NO-GO 26331 on the first version of this rule): a bare "contains '/'" check
// took "QA/Cybersec" as ONE token and blanked BOTH names (fail-open: the done-guard's null-means-
// nothing-to-check path let a card close with no verdict at all), and the generic 1-4-letter
// dot-suffix shape matched ordinary prose continuations ("Cybersec.Then", "Cybersec.Next") as if
// they were extensions, silently dropping the gate. A token now only reads as a filename/path
// reference -- and gets blanked -- when it BOTH (a) has path-like structure (a hyphenated
// compound or a slash-joined path) AND (b) ends in a KNOWN extension from a closed list, never a
// generic short-suffix shape. "QA/Cybersec" has (a) but not (b) (ends in "Cybersec", not an
// extension) and survives untouched; "Cybersec.py"/"Cybersec.md" have (b) but not (a) (no hyphen,
// no slash) and also survive; "cybersec-gate-scan.py" and "scripts/cybersec/x.sh" have both and
// are blanked, same as before.
const FILENAME_TOKEN_RX = /[A-Za-z0-9_./-]+/g
const FILENAME_EXT_RX = /\.(py|sh|bash|md|markdown|ts|tsx|js|jsx|mjs|cjs|json|yml|yaml|txt|sql|go|rs|rb|php|html|htm|css|toml|ini|cfg|conf|log|csv|xml|env)$/i

function stripFilenameShapedTokens(text: string): string {
  return text.replace(FILENAME_TOKEN_RX, (token) => {
    const pathLike = token.includes('-') || token.includes('/')
    return pathLike && FILENAME_EXT_RX.test(token) ? ' ' : token
  })
}

// Pure name-matching, no truncation and no widening -- shared by the clause-scoped primary parse
// and the fail-closed fallback below, so the two never drift on which tokens count as a gate name.
function namesInText(text: string): Set<GateAgent> {
  const low = text.toLowerCase()
  const names = new Set<GateAgent>()
  if (/\bqa2\b/.test(low)) names.add('qa2')
  if (/\bqa\b/.test(low)) names.add('qa')
  if (/\bcybersec\b/.test(low) || /\bwhitehat\b/.test(low)) names.add('cybersec')
  if (/\bcybersec2\b/.test(low) || /\bwhitehat2\b/.test(low)) names.add('cybersec2')
  if (/\bcybered\b/.test(low) || /\bredhat\b/.test(low)) names.add('cybered')
  return names
}

/** Which gate agents a Gate: line actually designates -- `null` if it names none (an unparseable or
 *  free-text line makes no verifiable claim, so this guard has nothing to check, same silent-vs-
 *  verified split as the landing guard's `allowUnverified`). */
export function parseGateDesignation(gateLine: string): Set<GateAgent> | null {
  // Strip filename-shaped tokens BEFORE clause-truncation: the clause-ending dot in
  // "cybersec-gate-scan.py" is itself the extension's dot, so truncating the clause first would
  // cut the ".py" suffix off and leave the bare "cybersec-gate-scan" token looking unshaped.
  const stripped = stripFilenameShapedTokens(gateLine)
  // REMOVE PARENTHESISED PARTS FIRST, innermost-first until the text stops changing, THEN cut at
  // sentence-ending punctuation (card ba25db04, found by cybersec on bd5241b7's own gate, comment
  // 26589) -- ported from gate_designation.py's designated_from_gate_line verbatim, because this
  // file had drifted from it once already (see the widenCybersec comment above). The OLD single
  // regex `/[.(!?]/` cut the clause at the FIRST of '.', '(', '!', '?' -- so "QA (vegigkattintva) +
  // WhiteHat." truncated at the '(' and lost "+ WhiteHat" entirely, designating QA alone and
  // silently dropping the security gate from the server-side done-guard. A parenthetical is
  // explanatory context, not the end of the clause; only real sentence-ending punctuation is.
  // Innermost-first (not a single non-nested-paren regex) so NESTED parentheses cannot leave a
  // stray closing/opening fragment behind -- the same reasoning gate_designation.py's own comment
  // gives. Measured against the live board (723-line frozen corpus, store/gate-designation-
  // corpus.json, built from gate_designation.py as the reference): the old clause-truncation
  // disagreed with the Python side on 42 of 723 real Gate: lines; this port disagrees on 0.
  let withoutParens = stripped
  for (let i = 0; i < 8; i++) {
    const next = withoutParens.replace(/\([^()]*\)/g, '')
    if (next === withoutParens) break
    withoutParens = next
  }
  const clauseEnd = /[.!?]/.exec(withoutParens)
  const clause = clauseEnd ? withoutParens.slice(0, clauseEnd.index) : withoutParens
  // WHITEHAT/REDHAT (card cf0a8c0b, WhiteHat F1): display-name aliases for the same cybersec/
  // cybered roles. Without this, a "Gate: QA + WhiteHat" line designated QA alone, and a
  // "Gate: WhiteHat" line (or any line naming ONLY the new display name) designated nothing at
  // all -- parseGateDesignation returning null reads as "no verifiable claim, nothing to check"
  // (this function's own docstring), so the SERVER-SIDE done-guard let the card close without the
  // security gate's verdict, force-free. Measured live on the real function: "QA + WhiteHat" ->
  // {qa, qa2}, "WhiteHat" alone -> null.
  // WhiteHat2/cybersec2 (card 21abfe0b, RedHat NO-GO B1): bare `\bcybersec\b`/`\bwhitehat\b` above
  // never matched "cybersec2"/"whitehat2" at all -- the trailing digit is a word character, so the
  // `\b` after the base word never found a boundary there. Measured on the real function before
  // this fix: "QA + WhiteHat2" -> {qa, qa2} (Cybersec silently dropped), "WhiteHat2" ALONE -> null
  // (no gate recognised at all, so the guard allowed ANY close, force-free -- the fail-open this
  // NO-GO is about).
  const names = namesInText(clause)
  if (names.size > 0) return widenQa(widenCybersec(names))
  // FAIL-CLOSED FALLBACK (card d8074d78, N3 on ba25db04's own gate, cybersec2 comment 26643,
  // non-blocking but fixed here): the clause-scoped parse above can legitimately find no names at
  // all even though a gate name IS written somewhere on the line -- either because it sits entirely
  // inside a parenthetical ("(QA + Cybersec)"), or because 8+ layers of nesting with a '.' inside
  // outlive the removal loop's cap and the stray '.' cuts the clause before any name is reached.
  // Returning null in either case reads as "no verifiable claim, nothing to check" (this function's
  // own docstring) -- the SAME fail-open direction every alias fix above this comment already
  // closed for a different cause. A Gate: line that names a gate ANYWHERE must never silently
  // designate nothing. So: if the clause-scoped parse is empty, fall back to scanning `stripped`
  // (filename-tokens already removed, same protection as the primary parse -- but parens and
  // sentence punctuation still intact, unlike `clause`) for the same names, and if that finds any,
  // require ALL of them -- fail closed, not a null that lets the done-guard skip every gate.
  const fallbackNames = namesInText(stripped)
  return fallbackNames.size > 0 ? widenQa(widenCybersec(fallbackNames)) : null
}

// `m` (multiline): a comment conventionally opens with `Gate-SHA: ...` on its OWN first line (root
// CLAUDE.md rule 4b) and "REVIEW" on the line after it -- without `m`, `^` anchors to the absolute
// start of the whole comment, so that (very common) shape never matched at all (card b68ddae8's own
// completion comment, 13817, is exactly this shape).
// Exported (MT-05, card c991508f) so the knowledge-graph capture pipeline finds "the latest
// builder REVIEW comment" with the exact same regex this guard already uses -- a second,
// independently-drifting copy of "what counts as a REVIEW comment" is exactly the parser-fragility
// class rule 4b/4c were written to stop (see this file's own header).
// CYBERSEC NO-GO 43746 (F-3b, MEDIUM, round 4): `[ \t]*`, not bare `\s*` -- with `m`, `^` already
// re-anchors at every line start, so a leading `\s*` (which itself matches `\n`) lets the engine
// try extending across many blank lines before backtracking to look for "REVIEW" at each of the
// O(n) anchor positions it passed through -- O(n^2) on an all-newline body. Measured (32768 bare
// `\n`): 827 ms before this fix. `[ \t]*` cannot cross a line, so there is nothing to backtrack
// across; `m`'s own per-line `^` anchors still find the same match starting at the REVIEW line's
// own beginning (verified identical on every existing case, blank-line-prefixed included), so this
// changes performance only, not which comments match.
export const REVIEW_RX = /^[ \t]*REVIEW\b/im
/** QA's own verdict convention prefixes with "REVIEW: QA PASS/FAIL" -- the SAME word builders use
 *  to announce a new round. Counting a gate's own verdict comment as a round-marker made every
 *  OTHER gate's verdict posted BEFORE it look stale, even when nothing had changed (card b68ddae8:
 *  Cybered's GO landed before QA's "REVIEW: QA PASS", so QA's own comment "started a new round" a
 *  moment after Cybered had already verdicted the SAME commit -- Cybered's real, fresh GO was
 *  discarded as pre-round). Only a non-gate author (the builder, MikroB, ...) can open a new round. */
export const GATE_AGENT_NAMES: ReadonlySet<string> = new Set<GateAgent>(['qa', 'qa2', 'cybersec', 'cybersec2', 'cybered'])

interface Comment {
  readonly author: string
  readonly content: string
  readonly created_at: number
}

/** The timestamp of the newest REVIEW comment, or null if the card carries none. A verdict that
 *  predates the newest REVIEW answered an EARLIER round -- a fix can land after a NO-GO, and the
 *  old NO-GO must not keep counting as "Cybersec looked at this" for the new commit. Same freshness
 *  rule gate-dispatch-check.sh already applies per-gate, generalised here to "every designated
 *  gate must have looked at the CURRENT round", not just the one a dispatch happened to target.
 *
 *  FALLBACK ONLY (Cybersec NO-GO on this card, HIGH): a round-boundary defined purely by "who wrote
 *  a REVIEW-shaped comment" breaks the moment a builder hands off a new round WITHOUT the literal
 *  word "REVIEW" (a terse status ping, an inter-agent message summarised into the comment, ...) --
 *  nothing then marks the round change at all, and an OLD verdict for OLD code keeps reading as
 *  fresh forever. currentRoundStartTs (below) anchors to the Gate-SHA identity instead, which is
 *  immune to that gap; this function only runs when NO comment on the card ever used that
 *  convention at all (the field stays optional, CLAUDE.md 4b). */
function latestReviewAt(comments: readonly Comment[]): number | null {
  const stamps = comments
    .filter((c) => {
      const author = (c.author ?? '').toLowerCase()
      // GENERATED_COMMENT_AUTHORS (card e7f91eb9, WhiteHat2 L1 on 1aeae282's own gate): the same
      // unescaped-model-output risk as kanban-landed-guard.ts and gate-dispatch-check.sh already
      // guard against, applied to THIS boundary -- a local-llm draft comment opening with "REVIEW"
      // must never move the round boundary, any more than a real gate agent's own verdict can
      // (the GATE_AGENT_NAMES check right beside this one).
      return REVIEW_RX.test(c.content ?? '') && !GATE_AGENT_NAMES.has(author) && !isGeneratedCommentAuthor(c.author)
    })
    .map((c) => c.created_at)
  return stamps.length ? Math.max(...stamps) : null
}

// `m`: a Gate-SHA line can sit on any line of a comment (CLAUDE.md 4b: "line-initial", not
// necessarily comment-initial), same reasoning as REVIEW_RX above.
const GATE_SHA_LINE_RX = /^\s*Gate-SHA\s*:\s*(.+)$/gim

/** The single sha the most recent builder hand-off (a non-gate, non-generated REVIEW comment)
 *  declared on its OWN "Gate-SHA: ..." line -- card 2bfa4c67 round 2 (WhiteHat2 N1/W2): a verdict
 *  or fix-proposal record is only trustworthy as "about the current round" if its own `sha` field
 *  is bound to this value (kanban-verdicts.ts enforces the match; this function only looks it up).
 *  Deliberately simpler than {@link currentRoundStartTs}'s whole-card sha-citation sweep: that
 *  function answers "which round is CURRENTLY open" from every citation on the card, including
 *  gate replies; this one answers a narrower question -- "what did the LATEST hand-off itself
 *  declare" -- so a gate's own Gate-SHA line (restating the same commit back) never counts, and
 *  wrong-sha confusion from an older, superseded hand-off cannot leak in either. Null when no
 *  qualifying REVIEW ever used the Gate-SHA convention (the same permissive default every other
 *  guard in this file applies to an unverifiable claim). */
export function latestReviewGateSha(comments: readonly Comment[]): string | null {
  let best: { ts: number; content: string } | null = null
  for (const c of comments) {
    const author = (c.author ?? '').toLowerCase()
    if (GATE_AGENT_NAMES.has(author) || isGeneratedCommentAuthor(c.author)) continue
    if (!REVIEW_RX.test(c.content ?? '')) continue
    // `>=`, not `>`: comments come in ascending (ties: insertion) order, and two REVIEW hand-offs
    // written within the same second (common in tests, and possible live) must resolve to the
    // LATER one, not whichever happened to be seen first.
    if (!best || c.created_at >= best.ts) best = { ts: c.created_at, content: c.content ?? '' }
  }
  if (!best) return null
  GATE_SHA_LINE_RX.lastIndex = 0
  let shaLine: string | null = null
  let m: RegExpExecArray | null
  // Last Gate-SHA line in the comment wins, same convention as extractGateLine's own "last wins".
  while ((m = GATE_SHA_LINE_RX.exec(best.content)) !== null) shaLine = m[1] ?? null
  if (shaLine === null) return null
  const tok = /\b[0-9a-f]{6,40}\b/i.exec(shaLine)
  return tok ? tok[0].toLowerCase() : null
}

// Card 367c23a9, real incident on d0b4f003: three gate agents cited the SAME round's Gate-SHA in
// three different shapes on one line -- "bc7ceddc (a sajat munka merge-je: f3380837, alap
// dc7a6451)", "dc7a6451 + bc7ceddc (a kartya sajat munkaja), landolt f3380837", "bc7ceddc
// (landolt merge f3380837)". The old extraction only trusted the FIRST hex run at the very START
// of each comma-separated segment, so a "+"-joined citation (Cybersec's shape) lost its second
// sha entirely, and a trailing "landolt <sha>" clause (present in all three) was never read at
// all. That silently attributed Cybersec's comment to the WRONG (earlier) sha, pulled the round
// boundary later than QA's genuinely-fresh verdict, and produced "QA verdikt hianyzik" on a card
// QA had already passed -- MikroB had to force:true past it. A Gate-SHA line's value is short and
// already scoped to this one declared field (not free-flowing prose), so trusting every
// word-bounded hex run on it -- any separator, any surrounding parenthetical -- is the same class
// of widening kanban-landed-guard.ts already applies to a WHOLE comment body, just narrower.
const GATE_SHA_TOKEN_RX = /\b[0-9a-f]{6,40}\b/gi

// Card 4ae2d3f5, real incident on 5a50bc69: a `status:done` PUT answered 409 "QA verdikt hianyzik"
// while BOTH a QA PASS and a CYBERSEC GO existed, correctly shaped, for the SAME Gate-SHA.
//
// The cause is the interaction between card 367c23a9's (correct) widening and one very common
// citation habit in this fleet. Cybersec's line was
//     Gate-SHA: 5f7abb6c (szulo 9f0f75ef, ugyanaz a backend-ag)
// where `9f0f75ef` is the PARENT commit, named as CONTEXT -- not a second commit this round was
// gated on. Every hex run on the line counts as a cited sha, so `9f0f75ef` became one; its FIRST
// mention on the card is that Cybersec comment, which is later than QA's genuinely-fresh PASS; and
// `currentRoundStartTs` takes Math.max over first-mention times, so the round boundary jumped
// forward to the Cybersec comment and invalidated the QA PASS that belonged to the very same round.
//
// A PARENT REFERENCE IS AN ANCESTOR BY DEFINITION -- older code, never the round's own subject. So
// only tokens introduced by a parent-marker word are dropped, and only that OCCURRENCE of them: the
// same sha cited bare elsewhere on the card still counts, and every shape card 367c23a9 fixed is
// untouched, because none of them use a parent marker. In particular `alap <sha>` ("base") and
// `landolt <sha>` ("landed") stay INCLUDED -- narrowing to "everything before the parenthesis", the
// other obvious repair, would have reopened 367c23a9's incident wholesale.
// NO TRAILING `\b` AFTER THE MARKER, and that is not an oversight: JavaScript's `\b` is
// ASCII-only, so after the accented `szülő` (the `ő` is not an ASCII word character) it would
// require a word/non-word transition that never happens before a space -- the accented spelling,
// which is the correct Hungarian one and the one CLAUDE.md mandates in prose, would silently never
// match. A required separator (`[\s:]+`) does the same job for every spelling and additionally
// stops `parentab12cd` from reading as marker + sha.
// `merge-base` joins the marker list (card a20f0aa7, real incident 5bc8f740). A merge-base IS an
// ancestor by definition -- the same argument the list already rests on -- and Cybersec wrote
// `Gate-SHA: 8b8377cf (..., merge-base 0d5ebb6c, NEM landolt)`, which dragged the boundary past a QA
// PASS for the very same commit. `alap`/`base` deliberately stay OUT: the block above states they are
// genuine co-citations (card 367c23a9), and the board measurement agrees.
const PARENT_MARKED_SHA_RX = /\b(?:szulo|szülő|parent|merge-base)[\s:]+[0-9a-f]{6,40}\b/gi

// A `/`-BEARING TOKEN IS A BRANCH NAME OR A PATH, NOT A CITATION (card a20f0aa7, incident 5bc8f740).
//
// `Gate-SHA: 8b8377cf (CleanCore, ag fix/platform-admin-append-tail-5bc8f740, ...)` carries the
// CARD'S OWN ID inside the branch name, and a card ID is eight hex chars -- indistinguishable in
// SHAPE from a short sha, which is the exact class CLAUDE.md 4b names. No marker word can precede it,
// so the parent-marker mechanism above cannot reach it. Its POSITION can: a sha that is cited stands
// alone between separators, while a card ID hides inside a slash-joined path token.
//
// NARROWED TWICE, each time by a false drop the previous cut produced on the real board (3301
// Gate-SHA lines):
//   * keying on the ADJACENT CHARACTER dropped two genuine citation idioms this fleet uses daily --
//     a backticked sha (`3dcbbefc`) and a Hungarian-suffixed one (`a21e5528-on`, `9f0a8639-ben`).
//   * keying on "the token contains a slash" then swallowed `89665d8a/06200298`, which is not a path
//     but the fleet's "both commits" idiom -- and it invalidated a real QA2 verdict on card 67807f6f.
// So a slash-bearing token only counts as a path when some slash-separated segment is NOT itself a
// bare sha: `fix/...`, `agent/...`, `origin/main@...` qualify; `A/B` does not.
//
// MEASURED: 60 of 3301 lines change (55 branch/path, 7 merge-base, nothing unexplained, nothing
// added); 8 cards' boundary moves; 6 gate verdicts go stale -> fresh and EVERY ONE of them names its
// own round's subject sha; 0 go fresh -> stale. In five of those six the pre-fix "newest sha" was
// literally the card's own ID, so 5bc8f740 was not a one-off. The four earlier incidents this file
// already fixes (d0b4f003, 4ae2d3f5, d4a2130d, 67807f6f) are all unchanged.
const HEX_ONLY_SEGMENT_RX = /^[0-9a-f]{6,40}$/i
function isPathToken(tok: string): boolean {
  if (!tok.includes('/')) return false
  return tok
    .replace(/^[`'"(),;]+|[`'"(),;]+$/g, '')
    .split('/')
    .filter(Boolean)
    .some((seg) => !HEX_ONLY_SEGMENT_RX.test(seg))
}

// A BARE KANBAN CARD-ID MENTION IS NOT A SHA CITATION (card 4b72ef85, real incident: a QA verdict
// citing three tokens where one, "4b9688f6", was a plain "lasd Cybered leletet a 4b9688f6
// kartyan" reference to ANOTHER card, not a commit). A card ID is 8 hex chars -- the same SHAPE as
// a short sha (CLAUDE.md 4b already names this ambiguity for path-tokens; this is the bare-mention
// case the path check cannot reach, because nothing here is slash-joined).
//
// GATED ON AN ID-LOOKUP, NOT ON WORD-ADJACENCY ALONE (Cybersec NO-GO on this card, HIGH). The first
// shipped version blanked ANY hex run word-adjacent to "kartya"/"card", which UNSAFELY deleted real
// Gate-SHAs too: "34ff8cae kártyán" -> [] erased a genuine commit citation, and the greedy `\w*` word
// stem also fired on ordinary words that merely start the same way ("cardinal directions",
// "cardholder data", "kártyázik" -- a different verb, not an inflection of "kártya"). A round-boundary
// mechanism that can delete a real Gate-SHA is worse than the incident it was built to fix: it does not
// just miss a stale verdict, it can make a STALE one read as fresh. So word-adjacency is still used to
// find CANDIDATE tokens (the two ordinary words above always will match it, and that is fine now), but
// a candidate is only actually blanked when the hex value equals some OTHER real kanban card's id
// (`knownOtherCardIds`, sourced from listKanbanCards(), excluding this card's own id) -- a value that
// STRUCTURALLY cannot be the current round's own commit. Real Gate-SHAs are never card ids, so this
// closes the deletion path without needing the word-matching regex to be lexically perfect.
//
// THE ACCENTED CHARACTER CLASS (QA2 FAIL on this card): JavaScript's `\w` is ASCII-only, so the WORD-
// BEFORE-HEX direction ("kártyán 4b9688f6") used to stop matching at the accented vowel ("kárty|án"),
// and the required `[\s:]+` separator then failed on the leftover accented suffix -- so the exact
// spelling CLAUDE.md's own mandatory-diacritics rule requires ("kártyán", not "kartyan") was the ONE
// direction that did not gate. The HEX-BEFORE-WORD direction happened to work by accident (the ASCII
// word-boundary landed right after the un-accented stem, before the suffix even needed matching).
// `[\wáéíóöőúüű]*` continues the stem through the accented ragozott suffixes ("kártyán", "kártyája",
// "kártyájában", "kártyáé", ...) in EITHER direction, closing that asymmetry -- at the cost of also
// now fully matching "kártyázik" in both directions, which is exactly why the blanking decision no
// longer rests on this regex alone (see the id-lookup paragraph above).
//
// Same blanking discipline as PARENT_MARKED_SHA_RX: only the OCCURRENCE next to the card-word is
// dropped, not the value -- the same id cited bare elsewhere on the card, as a genuine Gate-SHA,
// must still count. The immediate `[\s:]+`/`\s+` adjacency requirement (word and token touching,
// nothing else between) bounds the candidate set the way it does for the parent marker: "kartya-ID
// (8 hex karakter, pl. 4b9688f6)" -- this file's OWN doc comment style -- does NOT match, because
// "pl." sits between the word and the token.
const CARD_MENTION_WORD_RX_SRC = String.raw`(?:k[aá]rty[\wáéíóöőúüű]*|card\w*)`
const CARD_MENTION_SHA_RX = new RegExp(
  String.raw`\b${CARD_MENTION_WORD_RX_SRC}[\s:]+([0-9a-f]{6,40})\b` +
    '|' +
    String.raw`\b([0-9a-f]{6,40})\b\s+${CARD_MENTION_WORD_RX_SRC}\b`,
  'gi'
)

// "SAJÁT REVIEW-JA/KOMMENTJE" -- A BARE CARD-ID IN A POSSESSIVE REFERENCE TO ANOTHER CARD'S OWN
// REVIEW/COMMENT IS NOT A SHA CITATION (card 211686ab, real incident 6980f9c7). Cybersec's own
// Gate-SHA line read "ugyanaz a konvenció mint a 4bf530eb saját REVIEW-ja" -- 4bf530eb is a card
// ID, not a commit, and it carries NONE of the three existing exclusion triggers: no "kártya"/
// "card" marker word (CARD_MENTION_SHA_RX), no slash (isPathToken), no parent-marker word
// (PARENT_MARKED_SHA_RX). The guard extracted it as the round's newest sha and moved the boundary
// to that comment's own timestamp, making an EARLIER, genuinely-still-current QA PASS read as
// stale; MikroB had to force:true past it.
//
// SAME GATING DISCIPLINE AS CARD_MENTION_SHA_RX (card 4b72ef85): word-adjacency alone cannot
// decide "this hex run is a card mention, not a real Gate-SHA" -- "Gate-SHA: e46f9968 (saját
// kommentem szerint)" is a genuine restated sha whose surrounding text happens to say "saját
// komment" without the hex being a card-ID reference at all. So, like the card-mention case, this
// candidate is only actually blanked when its value equals some OTHER real kanban card's id.
const OWN_REVIEW_MENTION_SHA_RX = /\b([0-9a-f]{6,40})\b\s+saj[aá]t\s+(?:review|komment)[\wáéíóöőúüű-]*\b/gi

/** Every short-sha token declared on a Gate-SHA line in `content` (lowercased, deduped), EXCEPT the
 *  ones introduced as a parent/ancestor reference (see {@link PARENT_MARKED_SHA_RX}). A card can
 *  legitimately cite more than one commit on one line, in any separator shape ("Gate-SHA: e46f9968,
 *  9e9a79bc", "Gate-SHA: e46f9968 + 9e9a79bc (...)", "Gate-SHA: e46f9968 (landolt 9e9a79bc)").
 *
 *  `knownOtherCardIds` gates both the card-mention blanking (see CARD_MENTION_SHA_RX above) and the
 *  own-review-mention blanking (see OWN_REVIEW_MENTION_SHA_RX above): a word-adjacent hex run is
 *  only dropped when its value is actually another card's id, never by word-adjacency alone. */
function extractGateShas(content: string, knownOtherCardIds: ReadonlySet<string>): ReadonlySet<string> {
  GATE_SHA_LINE_RX.lastIndex = 0
  const out = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = GATE_SHA_LINE_RX.exec(content)) !== null) {
    // Blank the parent-marked and card-mention runs rather than filtering the extracted VALUES:
    // the same sha (or card ID) may legitimately appear bare on another line (or another comment)
    // as the round's real subject, and dropping it by value would silently discard that citation
    // too (see CARD_MENTION_SHA_RX above for the card-mention case).
    const line = (m[1] ?? '')
      .replace(PARENT_MARKED_SHA_RX, (run) => ' '.repeat(run.length))
      .replace(CARD_MENTION_SHA_RX, (run: string, g1?: string, g2?: string) => {
        const hex = (g1 ?? g2 ?? '').toLowerCase()
        return knownOtherCardIds.has(hex) ? ' '.repeat(run.length) : run
      })
      .replace(OWN_REVIEW_MENTION_SHA_RX, (run: string, g1: string) => {
        const hex = g1.toLowerCase()
        return knownOtherCardIds.has(hex) ? ' '.repeat(run.length) : run
      })
    // Token by token, so a hex run can be judged by the company it keeps (see isPathToken).
    for (const tok of line.split(/\s+/)) {
      if (isPathToken(tok)) continue
      GATE_SHA_TOKEN_RX.lastIndex = 0
      let tm: RegExpExecArray | null
      while ((tm = GATE_SHA_TOKEN_RX.exec(tok)) !== null) out.add(tm[0].toLowerCase())
    }
  }
  return out
}

/** The PRIMARY round-boundary (Cybersec's suggested direction, round 1; corrected round 3 and round
 *  4 after their second and third HIGH NO-GO). "The current round" is defined by whichever Gate-SHA
 *  was EVER introduced most recently on the card -- its own first-mention time is the round start.
 *  Anchoring to the actual commit identity, not to comment wording, closes the round-1 bypass: a
 *  builder hand-off with no literal "REVIEW" still moves the boundary, as long as it states the new
 *  Gate-SHA.
 *
 *  ROUND-4 CORRECTION: the boundary is `Math.max` over EVERY cited sha's own earliest-introduction
 *  time, full stop -- not scoped to whichever single comment happens to be chronologically last.
 *  Round 3 picked "the latest comment" first and only then looked at that ONE comment's own sha set;
 *  that still broke when a LATER comment re-cited a single OLD, already-superseded sha on its own
 *  (Cybersec's probe: aaaaaaa1 introduced t=100, a real new round starts at bbbbbbb2, introduced
 *  t=200, QA verdicts bbbbbbb2 at t=220 -- then a t=300 comment, e.g. a retrospective "the regression
 *  traces to aaaaaaa1", cites ONLY aaaaaaa1 again). Being chronologically last, that t=300 comment's
 *  own sha set (`{aaaaaaa1}`) became `latestShas` under round 3's logic, pulling the boundary back to
 *  aaaaaaa1's t=100 and making Cybersec's stale t=120 GO for aaaaaaa1 read as fresh again, even
 *  though the real current round (bbbbbbb2) had already closed with its own fresh QA PASS. There is
 *  no need to single out "the latest comment" at all: every sha's first-introduction time is already
 *  fixed and comment-order-independent, so the round start is simply the latest of those times across
 *  every sha the card has ever cited -- whichever sha that turns out to be is, by construction, the
 *  most recently introduced one, regardless of which comment last happened to mention it.
 *
 *  Returns null when NOT ONE comment on the card ever used the Gate-SHA convention -- the caller
 *  falls back to {@link latestReviewAt} for that card, unchanged. */
// SHORT-VS-FULL FORMAT (card 85c87024, real incident d4a2130d): two gates citing the SAME commit
// in different Gate-SHA lengths -- QA's full 40-char form, Cybersec's short 8-char form -- used to
// key `introducedAt` on the literal extracted string, so the two citations of one commit became
// TWO map entries with two different introduction times. Math.max then picked whichever length
// happened to be cited later, and the OTHER gate's genuinely-fresh verdict (posted before that
// later citation) read as pre-round-boundary and therefore stale, blocking a close both gates had
// actually already approved. A short-sha is by git convention a PREFIX of the full sha: two
// citations refer to the same commit when one sha is a prefix of the other, so we group by
// prefix-containment, NOT by fixed truncation (which would collapse genuinely different commits
// that happen to share the first N chars -- the CONTROL test in the test suite covers exactly that
// failure mode).
// ROUND-5 CORRECTION (card 9ce3181c, real incident 29609ec6): a GATE's OWN Gate-SHA citation used
// to be able to OPEN a brand-new entry in `entries`, exactly like a builder hand-off could. QA's
// verdict cited the fleet's "both commits" idiom ("Gate-SHA: 7132429b..., ad85d4cb" -- merge plus
// the work-commit); ad85d4cb had never been cited by anyone else on the card, so QA's OWN comment
// became that sha's first-ever introduction, and `Math.max` pulled the round boundary forward to
// QA's verdict timestamp -- past Cybersec's genuinely fresh GO for the very same round, 94 seconds
// earlier. The REVIEW_RX branch (latestReviewAt, above) already excludes GATE_AGENT_NAMES from
// opening a round for exactly this reason ("Only a non-gate author can open a new round"); this
// primary, sha-anchored mechanism never had the same author-based exclusion, because nothing about
// citing a sha distinguishes "the builder is telling everyone the round changed" from "a gate is
// restating which commit it looked at" -- until now.
//
// FIRST FIX ATTEMPT (rejected by the card's own mandatory pre-fix measurement): a strict two-pass
// split -- entries built ONLY from non-gate comments, gate comments allowed to widen but never
// introduce -- looked right but moved 11 verdicts from fresh to stale on the live board (0 is the
// card's own go/no-go bar). The live case that broke it (card 0ded9d1e): the BUILDER's own REVIEW
// never used the literal "Gate-SHA:" line at all (non-compliant with CLAUDE.md 4b, but real), so
// QA's verdict comment was the FIRST ever properly-formatted citation of that commit -- under the
// strict two-pass split, QA (a gate) could not "introduce" it, so the entry's start time fell
// through to a LATER, purely-restating "Gate-SHA: <same sha>" line in a subsequent landing comment,
// pushing the boundary past QA's own still-valid verdict for the unchanged commit.
//
// ACTUAL FIX: single pass, same entry-building as before (any comment, gate or not, can extend an
// existing entry's ts/canonical-sha), but each entry also tracks whether ANY non-gate,
// non-generated comment ever contributed to it. An entry with NO non-gate confirmation at all is
// dropped before taking the max -- this is exactly "a gate citation alone cannot open a round" (the
// ad85d4cb case: only QA ever cited it, so it is dropped entirely and never reaches Math.max), while
// an entry a non-gate author DOES confirm keeps its true earliest ts regardless of which comment
// (gate or not) happened to state it first (the 0ded9d1e case: QA's earlier citation and the
// builder's later restatement are the SAME sha, so the entry survives with its original, earlier ts
// -- no flip).
function currentRoundStartTs(comments: readonly Comment[], knownOtherCardIds: ReadonlySet<string>): number | null {
  // Pairs of (canonical sha, earliest introduction timestamp, whether a non-gate author ever
  // contributed). "Canonical" prefers the longer (more specific) form; earlier timestamp wins.
  const entries: Array<{ sha: string; ts: number; nonGateConfirmed: boolean }> = []

  for (const c of comments) {
    // GENERATED_COMMENT_AUTHORS (card e7f91eb9): a local-llm draft's unescaped output can contain a
    // line that LOOKS like "Gate-SHA: <sha>" even though nobody declared that commit for this round
    // -- the same risk latestReviewAt() above guards against, applied to this (PRIMARY) boundary
    // mechanism, since it reads Gate-SHA lines from every comment with no author filter at all.
    const author = (c.author ?? '').toLowerCase()
    if (isGeneratedCommentAuthor(c.author)) continue
    const isNonGate = !GATE_AGENT_NAMES.has(author)
    for (const s of extractGateShas(c.content ?? '', knownOtherCardIds)) {
      const idx = entries.findIndex((e) => s.startsWith(e.sha) || e.sha.startsWith(s))
      if (idx === -1) {
        entries.push({ sha: s, ts: c.created_at, nonGateConfirmed: isNonGate })
      } else {
        if (s.length > entries[idx].sha.length) entries[idx].sha = s
        if (c.created_at < entries[idx].ts) entries[idx].ts = c.created_at
        if (isNonGate) entries[idx].nonGateConfirmed = true
      }
    }
  }

  const confirmed = entries.filter((e) => e.nonGateConfirmed)
  if (confirmed.length === 0) return null
  return Math.max(...confirmed.map((e) => e.ts))
}

// Card 2bfa4c67 (F2): the structured kanban_verdicts table is an ADDITIVE second source -- a gate
// counts as having verdicted if EITHER this comment-parse says so OR a fresh structured PASS/GO
// row exists, never a replacement for the comment-parse itself (that machinery stays exactly as
// it was, see the long regex history above). Flag-gated: when AGENT_VERDICT_RECORD is off, this
// always returns false and the OR below degrades to a no-op, byte-identical to before this card.
const GATE_AGENT_TO_CANONICAL: Readonly<Record<GateAgent, GateVerdictGate>> = {
  qa: 'QA', qa2: 'QA', cybersec: 'CYBERSEC', cybersec2: 'CYBERSEC', cybered: 'CYBERED',
}

const NEGATIVE_WORDS: ReadonlySet<GateVerdictWord> = new Set(['FAIL', 'NO-GO'])

/** Card 2bfa4c67 round 2 (WhiteHat2 N2, HIGH): "the latest row wins" let an UNVERIFIED PASS/GO
 *  record silently override an earlier, AUTHENTICATED FAIL/NO-GO for the same gate -- author_verified
 *  was stored but nothing ever compared it across rows. Precedence, scanning oldest to newest: a
 *  negative row always becomes the new effective row (fail-closed bias -- a gate saying "no" is
 *  never the side that is safe to drop silently); a positive row overrides UNLESS the current
 *  effective row is a VERIFIED negative and the positive row is itself unverified -- an unverified
 *  claim must not be the thing that clears an authenticated "no". Two unverified rows, or a
 *  verified positive answering a verified negative, still behave exactly as before (latest wins). */
function effectiveStructuredRow(rows: readonly KanbanVerdict[]): KanbanVerdict | null {
  let effective: KanbanVerdict | null = null
  for (const row of rows) {
    if (NEGATIVE_WORDS.has(row.verdict)) {
      effective = row
      continue
    }
    const blockedByVerifiedNegative =
      effective !== null && NEGATIVE_WORDS.has(effective.verdict) && effective.author_verified === 1 && row.author_verified !== 1
    if (blockedByVerifiedNegative) continue
    effective = row
  }
  return effective
}

/** The EFFECTIVE structured verdict row for `agent`'s canonical gate (see
 *  {@link effectiveStructuredRow}), or null if there is none, the flag is off, or the read failed.
 *  B1 (b), defense in depth: re-checks the SAME role-allowlist the POST route (kanban-verdicts.ts)
 *  already enforces -- a row from a non-gate-role author is dropped from the sequence entirely,
 *  never trusted here either, even if that route-level check is ever bypassed or regresses. */
function freshStructuredRow(
  cardId: string,
  agent: GateAgent,
  sinceTs: number | null,
  comments: readonly Comment[],
): KanbanVerdict | null {
  if (!isAgentVerdictRecordEnabled()) return null
  try {
    const canonical = GATE_AGENT_TO_CANONICAL[agent]
    // B1' (RedHat NO-GO, 2bfa4c67 comment 16824, HIGH), defense in depth: an UNVERIFIED row must
    // never count towards closing a card, even if it somehow reached the table (the POST route in
    // kanban-verdicts.ts now refuses to write one at all; this re-checks the same invariant here
    // rather than trusting that route alone, same posture as the role-allowlist check beside it).
    //
    // O2 (WhiteHat2 GO comment 17107 on 2bfa4c67, card 9c7ad372): `sinceTs` alone is a TIMESTAMP
    // boundary, and a record written in the SAME SECOND as the new round's REVIEW still counted as
    // fresh (`created_at >= sinceTs`) -- measured: a round-1 PASS and the round-2 REVIEW in the same
    // second, 1-second apart it correctly blocked, same-second it was wrongly ALLOWED. The POST-side
    // sha binding (shaBindingError in kanban-verdicts.ts) only checks a record at WRITE time, so it
    // cannot retroactively cover a record written before the round boundary moved. The guard itself
    // now also compares the row's OWN sha against the latest REVIEW's Gate-SHA, content not time: a
    // row whose sha does not match the current Gate-SHA is dropped, regardless of its timestamp. A
    // row with no sha at all (written before the Gate-SHA convention existed, or on a card with no
    // Gate-SHA at all) is left to the timestamp filter alone -- same permissive default every sha
    // check in this codebase applies to an unverifiable claim.
    const latestSha = latestReviewGateSha(comments)
    const rows = getKanbanVerdictsForGate(cardId, canonical, sinceTs).filter((row) => {
      if (!(GATE_ROLE_AGENTS[canonical] as readonly string[]).includes(row.author.toLowerCase())) return false
      if (row.author_verified !== 1) return false
      if (latestSha !== null && row.sha !== null && !shasMatch(row.sha, latestSha)) return false
      return true
    })
    return effectiveStructuredRow(rows)
  } catch (err) {
    // Same fail-open rule as the rest of this guard: a read failure here must never BLOCK a close
    // that the comment-parse path would otherwise allow.
    logger.warn({ err, cardId, agent }, 'gate-completeness-guard: structured verdict read failed, ignored')
    return null
  }
}

// COMMON VERDICT RECOGNIZER (card 1e763f16, RedHat follow-up F1/F2/F3a on e87eef21 comment 21526):
// ported from store/gate-closure-check.py's `_LEAD_SKIP` + `_VERDICT`, not re-derived, so the TS
// guard and the Python closure-check agree on what counts as an opening verdict (a shared corpus
// fixture, store/gate-verdict-corpus.json, is loaded by both tools' test suites to keep them from
// drifting apart again).
//
// F1 (4 live cases: comments 8753/17906/17941/6821): the OLD `VERDICT_RX.test(firstLine(...))`
// check matched "PASS"/"SKIP"/"GO" ANYWHERE on the first line, so a retracting "QA FAIL
// (visszavonom a korabbi PASS-omat)" -- the single most dangerous shape, a gate reversing its own
// earlier approval -- still read as a fresh POSITIVE, because the word "PASS" appears in the same
// line even though the line's own verdict is FAIL. A verdict must OPEN the line as ROLE[n]?
// [GATE|VERDICT]? :? WORD (CLAUDE.md 4c), not merely contain the word anywhere in it.
// F3a (2 live cases: comments 8478/8481): a `Gate-SHA: <sha>` line (or a blank line) BEFORE the
// verdict line is legitimate (rule 4b allows either order) -- the Python tool's `_LEAD_SKIP`
// already strips it before matching; this mirrors that instead of reading only the LITERAL first
// line of the whole comment.
const ANCHORED_LEAD_SKIP_RX = /^(?:[ \t]*Gate-SHA\s*:[^\n]*\n|[ \t]*\n)*/i
// `(?:REVIEW\s*:?\s*)?`: QA's own self-built convention prefixes its verdict with "REVIEW: " (card
// b68ddae8/1da2367a, the round-marker tests below) -- not one of RedHat's named findings, but a
// shape this anchor must keep recognising, since the OLD anywhere-on-the-first-line check matched
// it (and the F1 bug) as the SAME side effect of being unanchored. The role word must still follow
// immediately (only whitespace between), so a generic "REVIEW: kesz, ... QA PASS run..." does not
// match -- only the literal "REVIEW: QA PASS"-shaped shape does.
// F1 HIGH (WhiteHat comment 21917, re-gate on this card's own first shipment): three adjacent
// `\s*` groups separated only by optional elements let the regex engine partition the SAME
// whitespace run across them in exponentially many ways, giving cubic backtracking on a long
// run of whitespace that is not followed by a verdict character -- measured on the real guard:
// 503 bytes 26ms, 1003 bytes 205ms, 2003 bytes 1561ms, 3003 bytes 5181ms (doubling ~8x, cubic).
// This runs synchronously on the dashboard's event loop on every close attempt
// (gateCompletenessGuardVerdict, routes/kanban.ts), with no length cap, so a single comment POST
// under the shared token (self-attested author) freezes the whole control plane. Fix: restrict
// the ambiguous horizontal-whitespace runs to `[ \t]*` (no `\n` repetition to backtrack across)
// and fold each colon into its own optional group with its trailing space, so there is only ONE
// way to partition a given run -- removing the ambiguity, not just shrinking it. Measured on the
// fixed guard: 80 KB of whitespace in <=0.7ms (vs. 25.7s on 5KB pre-fix).
const ANCHORED_VERDICT_RX =
  /^\s*(?:REVIEW[ \t]*(?::[ \t]*)?)?(QA|CYBERSEC|WHITEHAT|CYBERED|REDHAT)(\d*)(?:[ \t]*(?:GATE|VERDICT))?[ \t]*(?::[ \t]*)?(PASS|FAIL|GO|NO-GO|SKIP)(?![-\w])/i
const ANCHORED_ROLE_BASE: Readonly<Record<string, GateAgent>> = {
  QA: 'qa', CYBERSEC: 'cybersec', WHITEHAT: 'cybersec', CYBERED: 'cybered', REDHAT: 'cybered',
}

export interface AnchoredVerdict {
  readonly agent: GateAgent
  readonly outcome: 'PASS' | 'FAIL' | 'GO' | 'NO-GO' | 'SKIP'
}

/** The verdict a comment OPENS with (after skipping a leading Gate-SHA/blank line), or `null` if it
 *  does not open with one -- a non-verdict gate comment (audit note, INFO, a dispatch
 *  acknowledgement) that merely MENTIONS "GO"/"PASS" mid-sentence does not match, closing F3's
 *  other half (75 live non-verdict comments that used to read as positive under the old
 *  anywhere-on-the-first-line check). */
export function anchoredGateVerdict(content: string): AnchoredVerdict | null {
  const skip = ANCHORED_LEAD_SKIP_RX.exec(content)
  const body = skip ? content.slice(skip[0].length) : content
  const m = ANCHORED_VERDICT_RX.exec(body)
  if (!m) return null
  const base = ANCHORED_ROLE_BASE[m[1].toUpperCase()]
  if (!base) return null
  const agent = (m[2] === '2' && (base === 'qa' || base === 'cybersec') ? `${base}2` : base) as GateAgent
  return { agent, outcome: m[3].toUpperCase() as AnchoredVerdict['outcome'] }
}

// Presence-only (no capture, non-global): card 2e10de7c only needs to know WHETHER a Gate-SHA line
// exists, never which sha -- GATE_SHA_LINE_RX above is a global/stateful regex used for extraction
// elsewhere in this file, and reusing a global regex's .test() across calls without resetting
// lastIndex is its own bug class, so this gets its own non-global instance instead.
// CYBERSEC NO-GO 43746 (F-3b, MEDIUM, round 4): `[ \t]*`, not `\s*` -- same quadratic class as
// REVIEW_RX above (measured, 32768 bare `\n`: 761 ms before this fix; same equivalence).
const GATE_SHA_PRESENT_RX = /^[ \t]*Gate-SHA\s*:/im

// CYBERED NO-GO 42713 B-2: the consumer this classifier must not drift from includes
// kanban-verdicts.ts's FIX_DIRECTION_LINE_RX (authorStatedFixDirection) -- a shared-token comment
// carrying a `Fix-Direction:` line records that author as the fix's proposer, which later excludes
// them from re-gating their own fix. Presence-only, same reasoning as GATE_SHA_PRESENT_RX.
//
// CYBERSEC NO-GO 43734/43746 (F-2/F-2b, MEDIUM): the WORD-TO-COLON gap must be `\s*`, not `[ \t]*`
// -- kanban-verdicts.ts:111's real `FIX_DIRECTION_LINE_RX` is `/^\s*Fix-Direction\s*:\s*(.+)$/im`,
// and JS's `\s` between "Fix-Direction" and the colon matches LF/CR/U+2028/U+2029 there too, so
// "Fix-Direction<LF>: pin" is read as a real Fix-Direction line by the consumer but was missed by
// this presence-only pre-filter's `[ \t]*` gap.
const FIX_DIRECTION_PRESENT_RX = /^[ \t]*Fix-Direction\s*:/im

// CYBERED NO-GO 42713 B-1 (HIGH): the classifiers below are plain ASCII-oriented regexes, but the
// consumers that actually decide a land (store/landing-gate-verdict-parse.py, gate-closure-check.py)
// use Python's Unicode-aware `\s` and Unicode case-insensitive matching. Measured live: a Gate-SHA
// line spelling SHA with U+017F (LATIN SMALL LETTER LONG S) instead of S, or a verdict line with a
// Unicode space (e.g. U+2003 EM SPACE) between the role and the outcome where this file's
// `ANCHORED_VERDICT_RX` only allows `[ \t]`, reads as a real verdict to the Python side while this
// classifier said no -- a shared-token forger could post a fake PASS/GO (or neutralise a real
// NO-GO) that this gate waves through. Canonicalising ONCE before classifying closes the gap at the
// root instead of chasing each confusable: NFKC folds compatibility-equivalent characters to their
// plain ASCII form (U+017F -> "s", the Kelvin sign U+212A -> "K", fullwidth forms, etc. -- the same
// normalization a diff-based or display-based defense would also need), and collapsing every
// Unicode space/tab (category Zs, plus literal tab) to a single ASCII space makes the `[ \t]*` gaps
// in ANCHORED_VERDICT_RX match a confusable the same way they already match a plain one. Format and
// control characters (categories Cf/Cc -- NEL U+0085, the C0 separators, zero-width characters) are
// stripped outright, since none of them carry meaning in a verdict comment; `\n`/`\r` are kept so
// line-anchored (`^`/`$`/multiline) matching is unaffected.
function canonicalizeForVerdictClassification(content: string): string {
  return content
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\n' || ch === '\r' ? ch : ''))
    .replace(/[\t\p{Zs}]/gu, ' ')
}

/** Fast, in-process pre-filter: does this comment carry a round-opening REVIEW, a Gate-SHA line, a
 *  Fix-Direction line, or a gate verdict (TS-only SKIP included) by the ASCII/canonicalised shapes
 *  this file already knew about? This is deliberately kept NARROWER-OR-EQUAL to, never wider than,
 *  the real consumers it approximates -- its "yes" is trusted standalone (no subprocess round
 *  trip needed to refuse), but its "no" is NOT: see {@link isGateVerdictCommentContent} below. */
function isGateVerdictCommentContentFast(content: string): boolean {
  const canonical = canonicalizeForVerdictClassification(content)
  return (
    REVIEW_RX.test(canonical) ||
    GATE_SHA_PRESENT_RX.test(canonical) ||
    FIX_DIRECTION_PRESENT_RX.test(canonical) ||
    anchoredGateVerdict(canonical) !== null
  )
}

// CARD 2e10de7c, STOP-RULE ARCHITECTURE CHANGE (MikroB decision, after three rounds of THIS exact
// function drifting from the real consumers it was built to approximate -- CYBERED NO-GO
// 42713/42731, CYBERSEC NO-GO 42729, each finding more Unicode-confusable shapes the Python
// readers accept and the TS regex above missed). Re-synchronising the regex a fourth time just
// restarts the same race. Ground truth now lives in store/gate_verdict_protocol.py, which answers
// the question by IMPORTING the real readers' own regex objects (gate-closure-check.py,
// landing-gate-verdict-parse.py) rather than retyping them -- there is nothing left to drift,
// because there is only one copy. This file calls that ground truth through a small CLI wrapper
// (store/gate-verdict-protocol-check.py) instead of maintaining a second implementation.
const GATE_VERDICT_PROTOCOL_CLI = join(PROJECT_ROOT, 'store', 'gate-verdict-protocol-check.py')
// Dashboard comment bodies are short prose; this cap is already generous and exists only so an
// absurdly large body cannot be used to stall the CLI call -- an oversized body fails CLOSED
// (treated as protocol) rather than being truncated and silently misread.
//
// CYBERSEC NO-GO 43746 (F-3b, MEDIUM, round 4): shrunk from 64 KiB to 16 KiB per MikroB's required
// list (comment 43745 item 3, "8-16 KiB"). The 64 KiB cap bounded the pre-filter cost (fixed
// above, F-4) but not the real worst case of this file's OWN quadratic `^\s*` regexes (measured
// before that fix: ~830 ms at 32 KiB of bare `\n`, ~7.4 s at 70 KiB) nor the CLI's own quadratic
// Python regexes (now fixed, see gate-closure-check.py), nor the 2 s `execFileSync` timeout, which
// still blocks the event loop for its full duration on a spawn error. 16 KiB keeps headroom above
// every real comment measured on this card (max 11.7 KiB, 89 comments) while bounding worst-case
// cost tightly: measured post-fix, a 16 KiB adversarial (all-newline) body classifies via the full
// ingress (pre-filter + CLI spawn) in well under 50 ms (see the replacement cap-order test below).
const GATE_VERDICT_PROTOCOL_MAX_BYTES = 16 * 1024
const GATE_VERDICT_PROTOCOL_TIMEOUT_MS = 2000

/** Calls the ground-truth CLI and fails CLOSED on every edge: an oversized body, a timeout, a
 *  spawn error, or ANY non-zero exit (1 = is-protocol, 2 = oversized, 3 = internal error) all read
 *  as "yes, this is protocol-shaped" -- only a clean exit 0 means "no". `execFileSync` throws for
 *  every one of those non-zero/timeout/spawn-error cases, which is exactly why the catch-all
 *  below can return `true` unconditionally: there is no exit code this function must inspect to
 *  decide the fail-closed direction, because every failure mode already IS that direction. */
function gateVerdictProtocolCli(content: string): boolean {
  try {
    execFileSync(
      'python3',
      [GATE_VERDICT_PROTOCOL_CLI, '--max-bytes', String(GATE_VERDICT_PROTOCOL_MAX_BYTES)],
      { input: content, timeout: GATE_VERDICT_PROTOCOL_TIMEOUT_MS, stdio: ['pipe', 'ignore', 'ignore'] },
    )
    return false
  } catch {
    return true
  }
}

/** Card 2e10de7c (b) + CYBERED NO-GO 42713 (B-1/B-2) + the stop-rule architecture change above:
 *  does this comment carry a round-opening REVIEW, a Gate-SHA line, a Fix-Direction line, a
 *  Supersedes line, a RETRACTED/VISSZAVONVA marker, a GATE-KIJELOLES designation, or a gate
 *  verdict -- the content subset the agent-key requirement protects when AGENT_TOKENS is on? The
 *  fast pre-filter can independently say YES without a subprocess round trip (it also covers the
 *  TS-only SKIP convention, which no Python reader recognises as a verdict word at all); its NO is
 *  never trusted alone -- only the CLI's ground-truth NO, on top of the pre-filter's NO, allows a
 *  comment through under the shared token.
 *
 *  CYBERSEC NO-GO 43734 (MEDIUM, F-4): the 64 KiB cap must be checked BEFORE the fast pre-filter
 *  runs, not only before the CLI spawn. `isGateVerdictCommentContentFast` canonicalises (NFKC
 *  normalise + two global Unicode-class regex passes) and then runs `ANCHORED_VERDICT_RX` over the
 *  WHOLE body -- on an oversized body that cost was previously paid in full before the cap (checked
 *  only inside `gateVerdictProtocolCli`) ever got a chance to short-circuit it. */
export function isGateVerdictCommentContent(content: string): boolean {
  if (Buffer.byteLength(content, 'utf8') > GATE_VERDICT_PROTOCOL_MAX_BYTES) return true
  if (isGateVerdictCommentContentFast(content)) return true
  return gateVerdictProtocolCli(content)
}

// F2 (RedHat, latent on the live board: 0 of 2062 gate-rounds hit this order today, but the gap is
// real): the OLD checks were independent `.some()` scans -- ANY positive comment anywhere in the
// round satisfied commentOnlyFresh, and ANY negative anywhere satisfied commentHasFreshNegative,
// so a GO followed by a later NO-GO from the SAME gate satisfied BOTH checks at once (an open
// contradiction the guard never noticed) instead of the later verdict overriding the earlier one.
// `latest_per_gate` in gate-closure-check.py already takes "the LAST verdict each gate gave" --
// this takes the single most recent anchored-verdict comment from `agent` in the round and lets
// both callers below derive their answer from that ONE outcome, the same latest-wins semantics.
function latestCommentVerdict(
  comments: readonly Comment[],
  agent: GateAgent,
  sinceTs: number | null,
): AnchoredVerdict['outcome'] | null {
  let best: { ts: number; outcome: AnchoredVerdict['outcome'] } | null = null
  for (const c of comments) {
    if ((c.author ?? '').toLowerCase() !== agent) continue
    if (sinceTs !== null && c.created_at < sinceTs) continue
    const v = anchoredGateVerdict(c.content ?? '')
    if (!v) continue
    if (!best || c.created_at >= best.ts) best = { ts: c.created_at, outcome: v.outcome }
  }
  return best ? best.outcome : null
}

function commentOnlyFresh(comments: readonly Comment[], agent: GateAgent, sinceTs: number | null): boolean {
  const outcome = latestCommentVerdict(comments, agent, sinceTs)
  return outcome === 'PASS' || outcome === 'GO' || outcome === 'SKIP'
}

function commentHasFreshNegative(comments: readonly Comment[], agent: GateAgent, afterTs: number): boolean {
  const outcome = latestCommentVerdict(comments, agent, afterTs)
  return outcome === 'FAIL' || outcome === 'NO-GO'
}

type VerdictStatus = 'ok' | 'missing' | 'disagree'

/** Card 2bfa4c67 delta (RedHat B3 + QA FAIL, comment 16564): a fresh structured record is now
 *  AUTHORITATIVE when one exists, not a one-way OR falling back into the comment-parse path. The
 *  old OR let a structured FAIL/NO-GO be silently bypassed by a forgeable "PASS" comment (QA's
 *  measured repro: an authenticated FAIL record sat next to a comment-only PASS, and the close
 *  was allowed) -- a structured FAIL/NO-GO now NEVER falls back to the comment-parse path. A
 *  structured GO/PASS that a LATER comment from the SAME gate contradicts is `disagree`, not a
 *  silent `ok` either: the two sources disagree and the guard must not pick a side. */
function freshVerdictStatus(cardId: string, comments: readonly Comment[], agent: GateAgent, sinceTs: number | null): VerdictStatus {
  const row = freshStructuredRow(cardId, agent, sinceTs, comments)
  if (!row) return commentOnlyFresh(comments, agent, sinceTs) ? 'ok' : 'missing'
  const structuredPositive = row.verdict === 'PASS' || row.verdict === 'GO'
  if (!structuredPositive) return 'missing'
  // N3 (WhiteHat2, card 2bfa4c67 round 2): checked ONLY for a negative comment at-or-after the
  // structured row's own timestamp, so a genuine FAIL comment written FIRST, with a (forgeable)
  // structured PASS arriving LATER, was invisible to this check -- the comment-order, not the
  // round, decided whether the disagreement was caught. Any negative comment anywhere in the
  // CURRENT round (since sinceTs) now counts, regardless of which side came first.
  if (commentHasFreshNegative(comments, agent, sinceTs ?? 0)) return 'disagree'
  // B1' fix: freshStructuredRow (above) now only ever returns a VERIFIED row, so there is nothing
  // left to log here -- an unverified record no longer reaches this point at all.
  return 'ok'
}

/** QA/QA2 (and Cybersec/Cybersec2) are ONE requirement -- a `disagree` on either sibling blocks
 *  the whole family, even if the other sibling reads `ok`: the disagreement itself is the unsafe
 *  signal, and the guard must not quietly prefer whichever sibling happens to agree with it. */
function familyStatus(cardId: string, comments: readonly Comment[], agents: readonly GateAgent[], sinceTs: number | null): VerdictStatus {
  const statuses = agents.map((a) => freshVerdictStatus(cardId, comments, a, sinceTs))
  if (statuses.includes('disagree')) return 'disagree'
  if (statuses.includes('ok')) return 'ok'
  return 'missing'
}

function allowUnverified(cardId: string, reason: string, extra: Record<string, unknown> = {}): LandedVerdict {
  logger.info({ cardId, reason, ...extra }, 'gate-completeness-guard: allowing a close it could NOT verify')
  return { blocked: false }
}

/** Blocks a move to `done` when the card's own Gate: line designates an agent that has not posted a
 *  fresh PASS/GO/SKIP-shaped comment for the current round. */
export function gateCompletenessGuardVerdict(cardId: string, nextStatus: unknown, force: boolean, actor?: string): LandedVerdict {
  if (nextStatus !== 'done') return { blocked: false }
  if (isForceActor(force, actor)) return { blocked: false }

  let card: ReturnType<typeof getKanbanCard>
  let comments: Comment[]
  try {
    card = getKanbanCard(cardId)
    comments = getKanbanComments(cardId)
  } catch (err) {
    // Same rule as the landing guard: a guard that throws must not become a guard that freezes the
    // board. The failure is in the checker, not the claim, so stand aside.
    logger.warn({ err, cardId }, 'gate-completeness-guard could not read the card; allowing the close')
    return { blocked: false }
  }

  // For the id-lookup gate on CARD_MENTION_SHA_RX: a word-adjacent hex run only blanks when it is
  // some OTHER real card's id, never this card's own (a card cannot "bare-mention" itself into
  // dropping its own Gate-SHA, and excluding it here removes any need for the regex to know).
  //
  // SEPARATE try/catch from the read above (MikroB delta, card 4b72ef85): a listKanbanCards()
  // failure is not a reason to stand aside the WHOLE completeness check -- unlike a failure to read
  // THIS card, it says nothing about whether this close is verified. Falling back to an empty set
  // blanks nothing, which is the SAFE direction (more tokens count as cited shas, never fewer, so
  // the round boundary can only move LATER or stay the same), and the rest of the guard still runs.
  let knownOtherCardIds: ReadonlySet<string>
  try {
    const own = cardId.toLowerCase()
    knownOtherCardIds = new Set(
      listKanbanCards()
        .map((c) => (c.id ?? '').toLowerCase())
        .filter((id) => id !== '' && id !== own),
    )
  } catch (err) {
    logger.warn(
      { err, cardId },
      'gate-completeness-guard could not list cards for the id-lookup gate; blanking nothing',
    )
    knownOtherCardIds = new Set()
  }

  const gateLine = extractGateLine(card?.description ?? null)
  if (gateLine === null) return allowUnverified(cardId, 'no-gate-line')

  const designated = parseGateDesignation(gateLine)
  if (designated === null) return allowUnverified(cardId, 'gate-line-names-no-known-agent', { gateLine })

  // SHA-anchored round boundary (closes the Cybersec NO-GO bypass) is the PRIMARY signal, but it is
  // not the only one a builder hand-off can move: a second REVIEW that forgets the (optional,
  // CLAUDE.md 4b) Gate-SHA line still ends the round in spirit -- it is a new hand-off asking for a
  // re-check -- yet introduces no sha for currentRoundStartTs to anchor on, so the old `??` fallback
  // (only consult latestReviewAt when currentRoundStartTs is null) left the boundary stuck at the
  // FIRST round's sha, and an old PASS from before the second hand-off kept reading as fresh for it
  // (WhiteHat2 F1 on 9ce3181c). The boundary is the LATER of the two signals, not an either/or: a
  // round can only end later than whichever of "a new sha was cited" / "a new hand-off happened"
  // came last, never earlier than either.
  const roundStartTs = currentRoundStartTs(comments, knownOtherCardIds)
  const reviewStartTs = latestReviewAt(comments)
  const sinceTs =
    roundStartTs === null ? reviewStartTs : reviewStartTs === null ? roundStartTs : Math.max(roundStartTs, reviewStartTs)
  // QA/QA2 are ONE requirement, not two (widenQa above is about not falsely EXCLUDING qa2 from
  // acting, not about requiring both). A Gate line naming only "QA" must not demand a qa2 verdict
  // that nothing ever asked for -- either one satisfies the QA-family requirement.
  const missing: string[] = []
  const disagree: string[] = []
  if (designated.has('qa') || designated.has('qa2')) {
    const s = familyStatus(cardId, comments, ['qa', 'qa2'], sinceTs)
    if (s === 'disagree') disagree.push('QA')
    else if (s === 'missing') missing.push('QA')
  }
  // Cybersec/Cybersec2 are ONE requirement, same reasoning as the QA/QA2 family check above --
  // card 21abfe0b, RedHat NO-GO B1.
  if (designated.has('cybersec') || designated.has('cybersec2')) {
    const s = familyStatus(cardId, comments, ['cybersec', 'cybersec2'], sinceTs)
    if (s === 'disagree') disagree.push('Cybersec')
    else if (s === 'missing') missing.push('Cybersec')
  }
  if (designated.has('cybered')) {
    const s = familyStatus(cardId, comments, ['cybered'], sinceTs)
    if (s === 'disagree') disagree.push('Cybered')
    else if (s === 'missing') missing.push('Cybered')
  }
  if (missing.length === 0 && disagree.length === 0) return { blocked: false }

  // B3: a disagreement between the structured record and the comment-parse path is its own
  // blocking reason -- distinct wording from "missing", so MikroB (or whoever force:true's past
  // it) can tell the two apart instead of re-dispatching a gate that already DID verdict.
  if (disagree.length > 0) {
    const disagreeNames = disagree.join(', ')
    return {
      blocked: true,
      message:
        `DISAGREE-SOURCE: ez a kártya nem zárható: ${disagreeNames} esetén a strukturált verdikt-rekord és a ` +
        `komment-alapú verdikt ELLENTMOND egymásnak a jelenlegi körre (RedHat B3 / QA 16564) -- a guard a két ` +
        `forrás közül nem választ csendben. MikroB döntse el, melyik hiteles, és ha szükséges, force:true-val zárja.`,
    }
  }

  const names = missing.join(', ')
  return {
    blocked: true,
    message:
      `Ez a kártya nem zárható: a kártya saját "Gate: ${gateLine.trim()}" sora ${names} verdiktjét is megköveteli, ` +
      `de ${missing.length === 1 ? 'tőle' : 'tőlük'} még nincs friss PASS/GO/SKIP-verdikt-komment (egy NO-GO/FAIL nem számít annak -- az nyitott "nem") a jelenlegi ` +
      `körre (kártya 243de9b9: egy 3-gate kártyát QA egyedül zárt, a másik két gate NO-GO-t adott volna egy éles ` +
      `regresszióra). Dispatcheld a hiányzó gate(ek)nek, és csak a verdikt(ek) beérkezése után zárd. ` +
      `Ha tudatosan mégis zárni kell, MikroB force: true-val megteheti.`,
  }
}
