// Card a8a83d48 (Fazis ed332869), MikroB rescope comment 27940 point 6: POST /api/card-landings
// must independently VERIFY a claimed landing before writing the row, not trust the caller's say-so.
// db.ts's recordCardLanding() does no verification by design (its own doc comment says so) -- this
// module is the caller that must do it first, kept OUT of db.ts for the same reason
// kanban-relations-git.ts stays out of it: db.ts must never shell out to git.
//
// Deliberately async (execFile, not execFileSync): this runs on every landing's write call, and a
// synchronous git fetch would stall the whole single-process server (Telegram polling, every other
// request) for however long the network fetch takes.
//
// Cybersec2 NO-GO (card a8a83d48, Gate-SHA 6cc529f3d, F1 HIGH): the original version of this file
// only proved "merge_sha is SOME ancestor of origin/<branch>" -- nothing bound the row to the card
// or to work_sha. Measured live: an unrelated already-landed sha recorded ANY card as landed, a
// non-sha string ("origin/develop", a 7-char prefix) was accepted and stored verbatim, and work_sha
// was never checked at all. verifyCardLanding() below closes all three: full-hex format, each sha
// resolved to a real commit object (rev-parse --verify --end-of-options <sha>^{commit}, which
// rejects anything option-shaped and anything that isn't a commit), and work_sha required to be an
// ancestor of merge_sha.
//
// Cybersec2 NO-GO round 2 (Gate-SHA 77e8a3751, F4 HIGH + F5 MEDIUM): the first round's card-binding
// step (now removed) built a RegExp from the caller-supplied card_id and ran it over every commit
// subject in a caller-chosen range. That let a crafted card_id (e.g. '(.*)*z') hang the whole
// single-process dashboard for 30+ seconds via catastrophic backtracking (F4), and even a benign
// card_id could be bound to work that was never that card's, because a subject merely MENTIONING a
// card counts the same as that card's own commit, and the range was caller-chosen (F5). Both are
// closed the same way: card_id is validated against the board's real id shape (8 lowercase hex
// chars) before anything else runs, no RegExp is ever built from it, and the binding proof is
// structural rather than text-based -- work_sha must equal merge_sha's SECOND PARENT, i.e. exactly
// the branch tip the land script itself merged in (see secondParent() below), not anything a
// committer typed into a subject line.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { envCompatGet } from './env-compat.js'

const execFileAsync = promisify(execFile)

// F2 (MEDIUM, Cybersec2): a hung remote (the card text's own example: a GitHub SSH flap) left
// `git fetch` pending indefinitely -- one hung child process and one open HTTP request per POST,
// unbounded. Every git call below is capped. Read live per call (like repoConfig reads
// MARVEEN_MAIN), not cached at module load: a test overriding the env var after this module was
// already imported must still see the override take effect.
function gitTimeoutMs(): number {
  return Number(process.env.CARD_LANDING_GIT_TIMEOUT_MS) || 20_000
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i

// Cybersec2 NO-GO (card a8a83d48, Gate-SHA 77e8a3751, F4 HIGH + F5 MEDIUM): cardBoundToRange()
// below used to build a RegExp from the caller-supplied cardId and run it against every commit
// subject in a caller-chosen range. Measured live: a pattern like '(.*)*z' against a real ~190-char
// subject never returned (catastrophic backtracking blocks the single-process event loop -- no
// timer-based guard can even fire), and the match itself was agent-typed: a subject merely
// mentioning another card's id, or a caller-chosen wide range, bound a row to work that was never
// that card's. Fixed by removing the regex-over-text check entirely: card_id is now validated
// against the board's real id shape (8 lowercase hex chars, src/web/routes/kanban.ts's
// `randomUUID().slice(0, 8)`) before anything else -- no RegExp is ever built from it -- and the
// binding proof is structural instead of text-based (see secondParentOf below).
const CARD_ID_RE = /^[0-9a-f]{8}$/

/** Repo name -> {path, fallback default branch if origin/HEAD can't be read}.
 *
 *  Deliberately its OWN table, not a reuse of kanban-relations-git.ts's defaultRepos(): that
 *  module keys the mopsion repo as "cleancore" (CLAUDE.md: the internal id was never renamed on
 *  purpose, only the display name was). card_landings is read by cards and humans (F2.2's
 *  done-guard, the dashboard), so its `repo` column uses the CURRENT canonical name
 *  ("mopsion" -- project-names-canonical memory), and this table is the one place that maps it
 *  to a path -- same env vars the land scripts already use (MARVEEN_MAIN, CLEANCORE_MAIN). */
function repoConfig(repo: string): { path: string; fallbackBranch: string } | null {
  if (repo === 'marveen') {
    return { path: process.env.MARVEEN_MAIN || '/home/neon/marveen', fallbackBranch: 'develop' }
  }
  if (repo === 'mopsion') {
    return {
      path: envCompatGet('MOPSION_MAIN', 'CLEANCORE_MAIN', '/mnt/h/LM_Studio_Workdir/mopsion'),
      fallbackBranch: 'main',
    }
  }
  return null
}

/** The caller's name for each repo this server knows how to verify against. */
export function knownRepos(): string[] {
  return ['marveen', 'mopsion']
}

// CYBERSEC NO-GO 40015 / CYBERED NO-GO 40020 (card c9404974, F-1/B-1): rev-list on a long
// first-parent line can exceed Node's execFile default 1 MiB stdout cap (measured: ~27000
// first-parent commits -> the overflow throws, isOnFirstParentLine's catch returns false, and a
// perfectly legit landing reads as refused). marveen's own history is nowhere near that today
// (3783 first-parent commits measured), but the failure direction under LANDING_GUARD=enforce
// would be silent and fleet-wide. An explicit, generous cap (64 MiB) removes the dependency on
// Node's default without changing anything else about how any call here behaves.
const GIT_MAX_BUFFER = 64 * 1024 * 1024

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repoPath, ...args], {
    timeout: gitTimeoutMs(),
    maxBuffer: GIT_MAX_BUFFER,
  })
  return stdout.trim()
}

// CYBERSEC NO-GO 40015 (F-3) / CYBERED NO-GO 40020 (H2): `symbolic-ref --short` asks git to
// print the SHORTEST ref name that still resolves unambiguously -- if a tag or local branch is
// ALSO named "origin/<branch>", git's own disambiguation logic lengthens the short form (e.g.
// "remotes/origin/develop" instead of "origin/develop") to stay unique, which `.replace(/^origin
// \//, '')` then fails to strip, returning the garbage ref name itself as the "branch". Every
// landing then refuses with "could not fetch origin/remotes/origin/develop" -- a board-wide
// denial-of-service from one locally created tag, no push or shared-clone write needed. Reading
// the FULL ref (no --short) instead of the shortened form and stripping a known, literal prefix
// is immune to this: git never shortens or disambiguates an UNABBREVIATED symbolic-ref read, so
// no tag or branch anywhere can change what this call returns.
async function defaultBranch(repoPath: string, fallback: string): Promise<string> {
  const prefix = 'refs/remotes/origin/'
  try {
    const ref = await git(repoPath, ['symbolic-ref', 'refs/remotes/origin/HEAD'])
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : fallback
  } catch {
    return fallback
  }
}

/**
 * Resolves `sha` to itself only if it is a real commit object -- never a tag, tree, blob, ref
 * name ("origin/develop") or a hex PREFIX. `--end-of-options` stops git from reading a
 * dash-leading value as a flag; `^{commit}` forces dereferencing to a commit, so a tag or
 * annotated-tag-wrapped object is rejected rather than silently accepted. Returns null on any
 * failure (never throws) -- the caller treats null the same as "not verified".
 */
async function resolveCommit(repoPath: string, sha: string): Promise<string | null> {
  if (!FULL_SHA_RE.test(sha)) return null
  try {
    const resolved = await git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])
    return resolved.toLowerCase() === sha.toLowerCase() ? resolved : null
  } catch {
    return null
  }
}

async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

/**
 * True only if `candidate` sits on `tip`'s own FIRST-PARENT line -- the mainline a real land
 * script builds by checking out the branch and running `git merge --no-ff`, where the result's
 * first parent is always the previous tip. `isAncestor` alone is NOT this: a merge commit nested
 * INSIDE a feature branch (made before that branch ever touched develop) is also an "ancestor" of
 * origin/<branch> once the branch lands, but it was never on the mainline itself -- only reachable
 * via the SECOND-parent side of the real land merge. CYBERED GO 37571 (card c9404974, F-1 MEDIUM):
 * this was the actual gap -- a card_landings row could be forged for a card that never landed by
 * pointing merge_sha at such an inner merge (its own commit message can name any card_id; its
 * second parent is some real, reachable commit either way), because the old check only asked
 * "is merge_sha reachable from origin/<branch> at all", never "is merge_sha one of the mainline's
 * own merges". `git rev-list --first-parent` walks exactly that mainline.
 */
async function isOnFirstParentLine(repoPath: string, candidate: string, tip: string): Promise<boolean> {
  try {
    const chain = await git(repoPath, ['rev-list', '--first-parent', tip])
    return chain.split('\n').includes(candidate)
  } catch {
    return false
  }
}

/**
 * Resolves `mergeSha`'s SECOND parent (`<mergeSha>^2`) -- the branch tip that was merged IN --
 * never a text match. A merge commit with only one parent (a fast-forward, or not a merge at
 * all) has no second parent and `rev-parse` fails, which this treats as "not bound" rather than
 * throwing. This is what both land scripts actually produce: marveen-land.sh captures
 * work_sha from the card/agent branch tip BEFORE `git merge --no-ff "$branch"`, and
 * mopsion-land.sh resolves GFULL from the gated sha BEFORE `git merge --no-ff "$SHA"` -- in both
 * cases the merge's second parent IS that same work_sha by construction, so this check binds to
 * what the land script itself did, not to anything a committer typed into a subject line.
 */
async function secondParent(repoPath: string, mergeSha: string): Promise<string | null> {
  try {
    const resolved = await git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${mergeSha}^2`])
    return FULL_SHA_RE.test(resolved) ? resolved.toLowerCase() : null
  } catch {
    return null
  }
}

/**
 * True only if `cardId` (already validated as exactly 8 lowercase hex chars by CARD_ID_RE, so
 * this can never backtrack) appears, hex-delimited, in `mergeSha`'s OWN commit message -- never
 * the version-bump child, never a caller-chosen range. Cybersec2 NO-GO 28230 F7: removing the
 * subject-range scan (F4/F5 fix) closed the ReDoS and the caller-chosen-range forgery, but left
 * card_id completely unverified -- any holder of the shared fleet token could claim any real
 * card_id for someone else's genuine landing. Both land scripts now put the card id INTO the
 * merge commit they themselves create (card mode: "card/<id>" is already a substring of the
 * merge subject; agent mode: an explicit "Cards: <id> <id>" trailer; mopsion-land.sh: "(card
 * <id>, ...)"), so this checks what the land script wrote, not what a committer typed into an
 * arbitrary commit along the way. Plain string scanning, not a RegExp built from input -- with
 * cardId's shape already fixed-length and metacharacter-free this would be safe either way, but
 * the F4 lesson (never build a RegExp from caller input, even "safe-looking" input) is kept as a
 * blanket rule here, not re-litigated per call site.
 */
async function mergeMessageNamesCard(repoPath: string, mergeSha: string, cardId: string): Promise<boolean> {
  try {
    const body = await git(repoPath, ['log', '-1', '--format=%B', mergeSha])
    const lower = body.toLowerCase()
    const isHex = (c: string) => c >= '0' && c <= '9' || (c >= 'a' && c <= 'f')
    let idx = lower.indexOf(cardId)
    while (idx !== -1) {
      const before = idx === 0 ? '' : lower[idx - 1]!
      const afterPos = idx + cardId.length
      const after = afterPos >= lower.length ? '' : lower[afterPos]!
      if (!(before && isHex(before)) && !(after && isHex(after))) return true
      idx = lower.indexOf(cardId, idx + 1)
    }
    return false
  } catch {
    return false
  }
}

export type CardLandingVerdict =
  | { ok: true; workSha: string; mergeSha: string }
  | { ok: false; reason: string }

/**
 * The full check a card_landings write must pass before the row is trusted by any future reader
 * (F2.2's done-guard, F2.3's gate-closure-check): both shas are real commit objects in `repo`,
 * mergeSha is a verified-fresh ancestor of origin's default branch, workSha is an ancestor of
 * mergeSha (the gated work is actually IN the landed merge, not just coincidentally alongside
 * it), and cardId is named in a commit subject somewhere in that range (the row is actually
 * about this card, not an unrelated one). Every failure returns `{ok:false, reason}`; nothing
 * here writes anything.
 */
export async function verifyCardLanding(
  repo: string,
  cardId: string,
  workSha: string,
  mergeSha: string,
): Promise<CardLandingVerdict> {
  // Checked FIRST, before any git call: a malformed/attack-shaped card_id must never reach a
  // RegExp (there is none left below) or even a git subprocess. This is the fast, synchronous
  // rejection the ReDoS finding (F4) requires -- no network fetch, no process spawn.
  if (!CARD_ID_RE.test(cardId)) {
    return { ok: false, reason: 'card_id must be an 8-character lowercase hex id' }
  }

  const cfg = repoConfig(repo)
  if (!cfg) return { ok: false, reason: `unknown repo "${repo}"` }

  // Fetch BEFORE resolving either sha: a landing pushed moments ago by the land script's own
  // worktree is a real object only reachable from origin's branch, not yet in this checkout's
  // object database -- resolving first would reject a perfectly real, just-landed commit.
  const branch = await defaultBranch(cfg.path, cfg.fallbackBranch)
  try {
    await git(cfg.path, ['fetch', '-q', 'origin', branch])
  } catch {
    return { ok: false, reason: `could not fetch origin/${branch}` }
  }

  const resolvedMerge = await resolveCommit(cfg.path, mergeSha)
  if (!resolvedMerge) return { ok: false, reason: 'merge_sha is not a real full-sha commit object' }
  const resolvedWork = await resolveCommit(cfg.path, workSha)
  if (!resolvedWork) return { ok: false, reason: 'work_sha is not a real full-sha commit object' }

  // CYBERSEC NO-GO 40015 / CYBERED NO-GO 40020 (F-1/B-1, MEDIUM, blocking): a short ref like
  // "origin/develop" is resolved by git against refs/, then refs/tags/, then refs/heads/, and
  // only AFTER that against refs/remotes/ -- so a local tag or branch named "origin/develop"
  // wins over the real remote-tracking ref of the same short name. Measured by both gates: with
  // origin/HEAD deleted (falling back to the configured default branch name) and a tag or branch
  // called "origin/<branch>" pointing at a forged merge, the short name resolved to the FORGERY,
  // not to the actual remote-tracking ref, and the forged landing verified. The fully qualified
  // `refs/remotes/origin/<branch>` is looked up directly with no shortname resolution at all, so
  // no tag or branch anywhere in the repo can shift what this call sees.
  if (!(await isOnFirstParentLine(cfg.path, resolvedMerge, `refs/remotes/origin/${branch}`))) {
    return {
      ok: false,
      reason: `merge_sha is not on origin/${branch}'s first-parent line (not a top-level landing merge)`,
    }
  }
  if (!(await isAncestor(cfg.path, resolvedWork, resolvedMerge))) {
    return { ok: false, reason: 'work_sha is not an ancestor of merge_sha' }
  }
  const resolvedSecondParent = await secondParent(cfg.path, resolvedMerge)
  if (!resolvedSecondParent) {
    return { ok: false, reason: 'merge_sha is not a merge commit (no second parent)' }
  }
  if (resolvedSecondParent !== resolvedWork) {
    return { ok: false, reason: "work_sha is not merge_sha's second parent" }
  }
  if (!(await mergeMessageNamesCard(cfg.path, resolvedMerge, cardId))) {
    return { ok: false, reason: `card_id "${cardId}" is not named in merge_sha's own commit message` }
  }

  return { ok: true, workSha: resolvedWork, mergeSha: resolvedMerge }
}
