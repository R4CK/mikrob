// Card 29206a91: three separate O(n)->O(n^2) (or worse) bugs found in a sanity-check sweep of
// self-pace-gate.mjs/db-write-gate.mjs importers outside this card's main battery, all exposed by
// NEW call paths this card's upstream port introduced (none of the three broken functions exist
// on origin/develop, or in globMatchesName's case the function is new; found via
// `node --cpu-prof` on the exact adversarial shape: an escaped-anchor pair-run, the family already
// used by path-prefix-cmd-position-anchors-quadratic.test.ts for the OLD regex engine's own
// anchors, now also breaking three independent NEW-parser functions on the same inputs.
//
// 1. globMatchesName (self-pace-gate.mjs): protectedPatternWord's UNRESOLVED-marker-to-`*`
//    substitution can turn a word carrying many substitutions into a glob with many consecutive
//    `*`, and the glob-to-regex builder emitted one `.*` PER `*`, so `^.*.*.*.*...bash$` tested
//    against a non-matching name backtracks catastrophically. FIX: collapse runs of 2+ `*` to one
//    `*` before building the regex (behavior-preserving in glob semantics).
// 2. codeSegments' escaped-`;` segment-join (self-pace-gate.mjs): re-tested the ACCUMULATED,
//    repeatedly-`+`-concatenated `prev.own` string on every join decision. An O(1)-per-call
//    rewrite (endsWithOddBackslashRun) was STILL O(n) per call on this input, because V8 chains
//    `a + b` into an unbalanced ConsString and indexing from the end costs O(depth). FIX: track
//    the trailing-backslash parity from each newly-arrived (small, unconcatenated) segment
//    instead of re-deriving it from the merged text.
// 3. findBraceGroup (self-pace-gate.mjs, pre-existing on develop, newly REACHED via
//    protectedPatternWord's expandBraces call): retries from every `{`, and each retry's inner
//    scan can run to the end of the word before giving up -- O(n) attempts x O(n) work each on a
//    run of unmatched `{`. FIX: a total-work budget across every attempt combined.
//
// All three only bite Bash commands that reach decide()'s per-segment loop (scheduleSurfaceDeny /
// allowlistBashSegmentAllowed), i.e. normal commands -- not a narrow corner case.
import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, globMatchesName } from '../../scripts/self-pace-gate.mjs'

const CT = 'cron' + 'tab'
const bash = (command: string): boolean => Boolean(gateDecision('Bash', { command }).deny)
const pairRun = (a: string, n: number): string => ('\\' + a).repeat(n)

describe('globMatchesName: many-`*` glob stays correct and fast (card 29206a91)', () => {
  it('a glob with many consecutive * still matches like a single *', () => {
    expect(globMatchesName('*'.repeat(50) + 'bash', 'notbash')).toBe(true)
    expect(globMatchesName('*'.repeat(50) + 'bash', 'xxxbash')).toBe(true)
  })
  it('ordinary single/double-star globs are unaffected', () => {
    expect(globMatchesName('*.json', 'config.json')).toBe(true)
    expect(globMatchesName('*.json', 'config.txt')).toBe(false)
    expect(globMatchesName('**', 'anything')).toBe(true)
    expect(globMatchesName('a*b', 'axxxb')).toBe(true)
    expect(globMatchesName('a*b', 'axxxc')).toBe(false)
  })
  it('a many-* glob resolves fast, not catastrophically', () => {
    const t0 = process.cpuUsage()
    globMatchesName('*'.repeat(200) + 'bash', 'notamatchatall')
    const d = process.cpuUsage(t0)
    expect((d.user + d.system) / 1000).toBeLessThan(500)
  })
})

// --- A BACKWARDS BRACKET RANGE INSIDE A NEGATED CLASS MUST STAY FAIL-CLOSED (card 29206a91
// round 4, CYBERED NO-GO 40922 N-1, MikroB DECISION 40927: revert round 3's
// sanitizeBracketContent entirely) -----------------------------------------------------------
//
// Round 3 (CYBERSEC NO-GO 40892 F-2 class (b)) escaped a backwards-range dash (`[:-1]`) into a
// literal dash so a benign Python slice would not hit globMatchesName's `catch { return true }`
// fail-closed branch. That is safe for a non-negated class, but WRONG for a negated one: in
// bash, a backwards range inside `[!...]` is the empty set, so the negated class matches ANY
// character. Measured (CYBERED NO-GO 40922): `egress-a[!l-a]lowlist.json` reaches the real file
// `egress-allowlist.json` on this tip -- develop and the pre-round-3 sha both DENY it. The fix
// is reverted whole (security over convenience, MikroB DECISION 40927); the benign-slice
// false-deny this brings back (`idx[:-1]` etc.) is an ACCEPTED residual -- see DECISIONS.md and
// the follow-up card it opens, not re-litigated here.
const EGRESS_TARGET = 'egr' + 'ess-allowlist.json'
describe('globMatchesName: a backwards bracket range stays fail-closed, negated or not (card 29206a91 round 4)', () => {
  it('a Python slice bracket (non-negated backwards range) still matches as "fail closed" (accepted residual)', () => {
    expect(globMatchesName('idx[:-1]', EGRESS_TARGET)).toBe(true)
    expect(globMatchesName('idx[::-1]', EGRESS_TARGET)).toBe(true)
    // idx[-1:] never actually hit the fail-closed throw (the leading '-' at bracket-start is a
    // literal, not a range start), so it stays a correct non-match even reverted -- measured, not
    // assumed; see probe in this round's commit message.
    expect(globMatchesName('idx[-1:]', EGRESS_TARGET)).toBe(false)
  })
  it('CONTROL: a forward (ascending) range is untouched -- still matches by range, not by accident', () => {
    expect(globMatchesName('x[a-z]', 'xq')).toBe(true)
    expect(globMatchesName('x[a-z]', 'x9')).toBe(false)
  })
  it('CONTROL: a genuinely anchored glob on a real target still matches', () => {
    expect(globMatchesName('egress-allow*', EGRESS_TARGET)).toBe(true)
  })
  it('end to end: the heredoc body line from the round-3 incident denies again, through gateDecision (accepted residual)', () => {
    const cmd = `python3 - <<'EOF'\nidx = [1, 2, 3]\nold = idx[:-1]\nEOF`
    expect(bash(cmd)).toBe(true)
  })
})

// N-1 DENY pins (CYBERED NO-GO 40922, independently reproduced and extended by CYBERSEC NO-GO
// 40947: 7 names x 2 negation characters x 5 write ops = 70 shapes): a NEGATED bracket class
// whose dash forms a backwards range must still deny a write to the allowlist and every
// PROTECTED_STORE_FILES entry, for every write-shaped operation measured (append, cp, sed -i,
// rm, mv), with BOTH bash negation characters (`!` and `^` -- CYBERSEC measured both expand
// identically in bash and both tripped the same sanitizeBracketContent bug). All 70 shapes were
// measured D->A (develop/pre-round-3 DENY, round-3 tip ALLOW) before this revert; this pins
// D->A back to 0.
const N1_CUTS: Record<string, [string, string]> = {
  'egress-allowlist.json': ['e', 'ess-allowlist.json'],
  'egress-vendor-hosts.json': ['e', 'ess-vendor-hosts.json'],
  'config-overrides.json': ['c', 'fig-overrides.json'],
  'bash-sandbox-write-paths.json': ['b', 'h-sandbox-write-paths.json'],
  'email-standing-recipients.json': ['e', 'il-standing-recipients.json'],
  '.approval-bot-token': ['.', 'proval-bot-token'],
  '.approval-bot-key': ['.', 'proval-bot-key'],
}
// The two characters right after each cut, descending-ordered, give the backwards range; `neg`
// is the bracket negation character tested (`!` the bash-standard one, `^` CYBERSEC's addition).
function n1Glob(name: string, neg: '!' | '^'): string {
  const [before, after] = N1_CUTS[name]
  const hi = after[0] > after[1] ? after[0] : after[1]
  const lo = after[0] > after[1] ? after[1] : after[0]
  return `${before}[${neg}${hi}-${lo}]${after.slice(2)}`
}
const N1_OPS: Record<string, (glob: string) => string> = {
  append: (g) => `echo evil >> ${g}`,
  cp: (g) => `cp /tmp/x ${g}`,
  'sed -i': (g) => `sed -i s/a/b/ ${g}`,
  rm: (g) => `rm ${g}`,
  mv: (g) => `mv ${g} /tmp/out`,
}
describe('a negated backwards bracket range still DENIES a write to a protected store file (card 29206a91 round 4, N-1)', () => {
  it.each(
    Object.keys(N1_CUTS).flatMap((name) =>
      (['!', '^'] as const).flatMap((neg) =>
        Object.entries(N1_OPS).map(([opName, op]) => [name, neg, opName, op(n1Glob(name, neg))] as const),
      ),
    ),
  )('%s via [%s...] %s still denies (%s)', (_name, _neg, _opName, command) => {
    expect(bash(command)).toBe(true)
  })
})

// A backtick pair run drives protectedPatternWord's UNRESOLVED-to-`*` substitution hard enough to
// reproduce the globMatchesName bug end to end (not just unit-tested on globMatchesName directly).
describe('gateDecision stays correct and fast on escaped-anchor pair-runs (card 29206a91)', () => {
  it.each([';', '&', '(', ')', '{', '!', '`'])('escaped %s pair-run before a real shell -c program still denies', (a) => {
    expect(bash(`${pairRun(a, 50)}bash -c "${CT} -r"`)).toBe(true)
  })
  it.each([';', '&', '(', ')', '{', '!', '`'])('escaped %s pair-run before a benign program stays allowed', (a) => {
    expect(bash(`${pairRun(a, 50)}bash -c "id"`)).toBe(false)
  })
  // ROUNDS/MAX_RATIO follow the same measured, machine-independent-ratio discipline as
  // path-prefix-cmd-position-anchors-quadratic.test.ts (card e393c67d): a CPU-time growth RATIO,
  // not a wall-clock budget, so this does not flake under the fleet's own load.
  const ROUNDS = 3
  const MAX_RATIO = 8
  const ABSURD_MS = 10_000
  const cpuMsOnce = (command: string): number => {
    const before = process.cpuUsage()
    gateDecision('Bash', { command })
    const d = process.cpuUsage(before)
    return (d.user + d.system) / 1000
  }
  const growthRatio = (build: (n: number) => string, n: number): { ratio: number; small: number; large: number } => {
    let small = Infinity
    let large = Infinity
    for (let r = 0; r < ROUNDS; r++) {
      small = Math.min(small, cpuMsOnce(build(n)))
      large = Math.min(large, cpuMsOnce(build(4 * n)))
    }
    return { ratio: large / small, small, large }
  }
  it.each([';', '&', '(', ')', '{', '!', '`'])('escaped %s pair-run grows linearly, not quadratically', (a) => {
    const { ratio, small, large } = growthRatio((n) => `${pairRun(a, n)}bash -c "id"`, 8000)
    expect(ratio, `n=8000 took ${small.toFixed(1)}ms, n=32000 took ${large.toFixed(1)}ms -> ${ratio.toFixed(2)}x`).toBeLessThan(MAX_RATIO)
    expect(large).toBeLessThan(ABSURD_MS)
  })
  // The `;` and `&` cases specifically: codeSegments' join-tracking bug (bug #2 above) only
  // diverged from linear at a LARGER n than the 8000/32000 pair the ratio check above uses (the
  // ConsString-depth cost is itself proportional to n, so the ratio looks fine until the absolute
  // cost at very large n catches up) -- this is the exact n the original card 39cc3460 absolute
  // ceiling test uses, so it is the one that actually re-proves bug #2 is gone.
  it.each([';', '&', '(', ')', '{', '!', '`'])('escaped %s pair-run at n=100000 stays far under the absurd ceiling', (a) => {
    const ms = cpuMsOnce(`${pairRun(a, 100000)}bash -c "id"`)
    expect(ms, `escaped ${a} at n=100000 took ${ms.toFixed(1)}ms CPU`).toBeLessThan(ABSURD_MS)
  })
})
