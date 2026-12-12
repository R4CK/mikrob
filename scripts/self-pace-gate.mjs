#!/usr/bin/env node
// PreToolUse hard-gate: blocks SELF-PACE for sub-agents.
//
// Governance control (2026-06-26, after the autonom-kor incident: a sub-agent
// scheduled its own wakeups via ScheduleWakeup, fed itself prompts, and acted
// on a SELF-GENERATED "A) zárjuk le" decision -- dispatching real development
// -- while the operator slept. Two independent adversarial audits confirmed the
// root cause is the agent's own self-pace loop, not an external vector).
//
// A sub-agent must be INPUT-DRIVEN: it acts on operator / peer messages, never
// on prompts it scheduled for itself. This gate blocks every self-pace path:
//   - the Claude Code runtime tools ScheduleWakeup / CronCreate / CronList /
//     CronDelete / RemoteTrigger (the autonomous-loop machinery), AND
//   - the Bash escape routes that achieve the same self-injection: writing the
//     Claude scheduled_tasks.json directly, tmux send-keys into a session, or
//     creating/changing a dashboard schedule -- through /api/schedules with ANY
//     client, or by writing the scheduled-tasks store it lives in (Bash or the
//     native Write/Edit/NotebookEdit tools). See scheduleSurfaceDeny.
//
// Why a hook and not only a permissions deny-list: permissive profiles launch
// with --dangerously-skip-permissions. A whole-tool-name deny DOES survive that
// (deny is checked before the bypass allow), so the scaffold also adds these
// names to permissions.deny -- but the Bash-command routes can ONLY be caught
// by a PreToolUse hook, which runs regardless of permission mode. Defense in
// depth: deny-list for the tool names, this hook for the Bash routes (+ the
// names again, redundantly fail-closed).
//
// Wired into every sub-agent's .claude/settings.json by
// writeAgentSettingsFromProfile() (agent-scaffold.ts), guarded by
// name !== MAIN_AGENT_ID, re-applied on every spawn (respawn-safe).

import { readFileSync, appendFileSync, statSync, realpathSync, lstatSync, readlinkSync, readdirSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { allow, deny, isInvokedDirectly } from './hook-lib.mjs'
import { heredocOwnerSpans } from './bash-ast.mjs'

// AST CUTOVER FLAG (card f16b3165, plan-grilling change 3 -- feature flag, not a direct swap).
//   'shadow' (default) -- run both recognisers, record disagreements, let the WALKER decide.
//                         Costs nothing until the optional tree-sitter dependency is installed:
//                         heredocOwnerSpans returns null and the comparison is skipped.
//   'on'                -- the AST answer decides where it has one (walker still covers null).
//   'off'               -- do not parse at all; byte-for-byte today's behaviour.
// Rollback is an env var, not a revert.
//
// WHAT LICENSES THE CUTOVER TO 'on' -- corrected, because the first answer was wrong in a way that
// mattered (Cybersec F-2, card f16b3165). The shipped criterion was "run shadow until the
// divergence log shows zero disagreements". That is structurally blind to a false NEGATIVE: the
// attacker chooses the shape, and none of the fourteen compound-redirect bypasses F-1 found occurs
// in good-faith fleet traffic. A week of empty log would have delivered exactly the confidence
// needed to enable them.
//
// Dark launch is the right instrument for FALSE POSITIVES -- it genuinely caught a `git commit -F -`
// regression before it shipped -- and the wrong instrument for false negatives. So the criterion is:
// the ADVERSARIAL battery in src/__tests__/bash-ast-boundary.test.ts is green with SELF_PACE_AST=on,
// which is an executable assertion rather than a claim about a log. The divergence log keeps its
// job, which is watching for availability regressions in real traffic.
//
// READ PER CALL, not captured at module load. In production each hook invocation is a fresh
// process, so either would do -- but a load-time constant cannot be exercised by a test that flips
// the variable, and a "shadow mode changes nothing" assertion written against one would compare
// shadow with shadow and pass no matter what the flag did. The cost is one env lookup per command.
function astMode() {
  const v = String(process.env.SELF_PACE_AST ?? '').trim().toLowerCase()
  return v === 'on' || v === 'off' ? v : 'shadow'
}

const AST_DIVERGENCE_LOG =
  process.env.SELF_PACE_AST_LOG ??
  join(dirname(dirname(fileURLToPath(import.meta.url))), 'store', 'ast-divergence.log')

// Record a walker/AST disagreement for the dark-launch review.
//
// DELIBERATELY SHAPE-ONLY, NEVER THE COMMAND TEXT. Agent commands routinely carry bearer tokens
// (`printf 'Authorization: Bearer %s' ... | curl -H @-`), so writing `src` or either span to a log
// file would turn a diagnostic into a credential sink -- the exact trade the fleet's redaction
// rules exist to prevent. A digest identifies a recurring case across runs, and the leading WORD of
// each side names the disagreement class (`curl` vs `python3`), which is what a fix needs.
//
// THE INTENT ABOVE WAS RIGHT AND THE FIRST IMPLEMENTATION STILL LEAKED (Cybersec F-3, card
// f16b3165). "The leading word" is not the binary when the command carries an inline environment
// assignment -- and CURL_LEADING_RX itself lists `[A-Za-z_]\w*=\S*` as an allowed leading form, so
// `DASHBOARD_TOKEN=<secret> curl -d @- ...` put the secret VALUE in the log as the head. Measured
// with a synthetic value. Leading assignments are therefore reduced to their NAME, and only the
// first non-assignment word is reported.
const ASSIGNMENT_WORD_RX = /^([A-Za-z_]\w*)=/
const AST_LOG_MAX_BYTES = 1_048_576

export function divergenceHead(span) {
  for (const word of String(span ?? '').trim().split(/\s+/)) {
    if (!word) continue
    const assigned = ASSIGNMENT_WORD_RX.exec(word)
    // `NAME=` keeps the diagnostic (which variable prefixed the command) and drops the value.
    if (assigned) return `${assigned[1]}=`
    return word.slice(0, 32)
  }
  return ''
}

function recordAstDivergence(src, walkerSpan, astSpan, walkerSays, astSays) {
  try {
    // An attacker can manufacture divergences at will, so the log is capped rather than unbounded.
    // Dropping records is the right failure here: this is a dark-launch diagnostic, not an audit
    // trail, and it must never be the reason a disk fills.
    try {
      if (statSync(AST_DIVERGENCE_LOG).size > AST_LOG_MAX_BYTES) return
    } catch {
      // no log yet -- nothing to cap
    }
    appendFileSync(
      AST_DIVERGENCE_LOG,
      JSON.stringify({
        at: new Date().toISOString(),
        digest: createHash('sha256').update(src).digest('hex').slice(0, 16),
        bytes: src.length,
        walker: { head: divergenceHead(walkerSpan), exempt: walkerSays },
        ast: { head: divergenceHead(astSpan), exempt: astSays },
      }) + '\n',
      // Mode applies at CREATION only; without it the fleet's 0002 umask made this 0664, i.e.
      // group-writable and world-readable for a file whose whole purpose is to be conservative.
      { mode: 0o600 }
    )
  } catch {
    // A logging failure must never change a gate decision, and must never wedge a Bash call.
  }
}
import { mcpFileTargets } from './hooks/mcp-file-targets.mjs'

// The allowlist this install's egress-gate.mjs reads (scripts/ -> repo root -> store/).
const DEFAULT_ALLOWLIST_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'store', 'egress-allowlist.json')

// Claude Code runtime self-pace / scheduling tools. A sub-agent has no
// legitimate need to schedule its own future turns -- it is input-driven.
const SELF_PACE_TOOLS = new Set([
  'ScheduleWakeup',
  'CronCreate',
  'CronDelete',
  'CronList',
  'RemoteTrigger',
])

// Bash command patterns that achieve self-pace by another route. These are
// tested per COMMAND SEGMENT (see splitSegments), so a token in one part of a
// compound command never trips a pattern that belongs to another part.
// Card 9ea8dcb8 round 2 (cybersec NO-GO 32608, Gate-SHA 6dc4c450b): the old
// `/\b(nohup|setsid|disown)\b[\s\S]*\bclaude\b/i` fired on `claude` ANYWHERE after
// nohup/setsid/disown in the segment, including inside a path/argument -- every
// agent scratchpad path is `/tmp/claude-1000/...`, so a backgrounded command
// merely logging there was denied. Round 1's fix (a token-walk past a fixed
// wrapper-word list) traded that false positive for 14 missed respawn shapes
// (setsid -f/--fork, nice -n, timeout, sudo -u, env -i, stdbuf, /usr/bin/env, a
// quoted/substituted command word, bash -c/sh -c bodies, xargs) -- any wrapper
// not on the list, or one followed by its own option, ended the walk on a token
// that was never "claude" at all, so the walk-based narrowing itself was the
// hole, not just an incomplete wrapper list. Round 2 narrowed the old regex's
// word boundary instead (`\bclaude\b` -> `(?<![\w-])claude(?![\w./-])`), which
// closed all 14 but excluded `claude` as a PREFIX/SUFFIX of another token too,
// losing 6 more old-deny shapes (round 3, cybersec NO-GO 32639): claude-code,
// npx @anthropic-ai/claude-code, node .../claude-code/cli.js, relaunch-claude.sh,
// claude.sh, claude.exe -- three of them real relaunches of the same CLI under
// its package name. Fix (cybersec2, comment 32612; reconfirmed by cybersec in
// 32639): don't touch the regex or its word boundary at all -- keep the OLD
// broad scan, and strip only the actual false-positive source, the per-uid
// scratch directory component `claude-<digits>`, from the string before
// testing it. A respawn shape never contains that exact digit-suffixed
// component, so masking it loses nothing a respawn shape needs; a scratchpad
// path like `/tmp/claude-1000/...` no longer contains the bare word "claude"
// once masked, so the old regex no longer fires on it.
const CLAUDE_RELAUNCH_RE = /\b(nohup|setsid|disown)\b[\s\S]*\bclaude\b/i
const SELF_PACE_BASH_PATTERNS = [
  // tmux pane injection -- every write-subcommand that can push keys/text/commands
  // into a pane (the actual incident vector), not just send-keys. [\s\S] (not
  // [^\n]) so an intra-segment newline cannot split the match.
  /\btmux\b[\s\S]*\b(send-keys|paste-buffer|run-shell|set-buffer)\b/i,
  // self-backgrounding that relaunches claude (nohup/setsid/disown + claude).
  // See comment above: OLD broad regex, scratch-dir component masked first.
  {
    test: (s) => CLAUDE_RELAUNCH_RE.test(s.replace(/\/claude-\d+(?=\/|\b)/g, '/uidscratch')),
  },
  // the loop slash-skill driven from a shell. `/loop` must be in SLASH-COMMAND
  // position -- a standalone token (segment-start / whitespace / quote before it,
  // whitespace / quote / end after it) -- never a PATH segment. The old
  // `\/loop\b` fired on any `loop`-prefixed path component whenever `.claude` was
  // in the same command (\bclaude\b matches the `.claude` in every memory/skill
  // path), so reading `.../memory/loop-stop-...md` or `~/.claude/skills/loop/...`
  // was denied (measured 2026-07-26, found by pg: Heli denied a harmless memory
  // read). Same bug class as the at/batch and launchctl fixes below: a keyword in
  // a PATH collided with a call pattern; the fix is to match the invocation SHAPE.
  // Every real form stays denied: `claude /loop 5m`, `claude -p "/loop x"`,
  // `claude '/loop'`, bare `claude /loop`.
  /\bclaude\b[\s\S]*(?:^|[\s'"])\/loop(?=[\s'"]|$)/i,
]

// OS-level schedulers + delayed exec (cron / launchd / systemd / at / batch): the
// shell route to the same self-pace the CronCreate tool-deny blocks at the runtime
// layer. Anchored to command position (segment start), but a leading wrapper is
// allowed before the binary -- sudo/env/command/nice, a VAR=val environment, and
// an absolute/relative path -- so `sudo crontab -r`, `/usr/bin/at now`,
// `PATH=/bin crontab -` are all caught. Trailing \b(?!-) so it never fires on
// "netstat" / "crontab-helper.sh"; (?!\s*=) so a bare NAME=value assignment
// (`at=$(...)`) is not mistaken for the `at` binary.
// A leading PATH on a command word (`/usr/local/bin/bash`, `./tools/sh`). Written with a BOUNDED
// character class, not `\S*`, and that is a security fix rather than a tidy-up (card fa5ef179).
//
// `(?:\S*\/)?` is unanchored and greedy over "any non-space", so on input that contains NO spaces --
// `:|:|:|...` is the measured example -- it scans to the end of the string at EVERY start position
// looking for a `/`, then backtracks. That is O(n^2): measured 36 ms at 8 KB, 2304 ms at 64 KB,
// exactly 4x per doubling, while the bounded form is 0 ms at every size. Since the hook is
// registered with `timeout: 10` and the caller treats a timeout as NON-blocking, a large enough
// inert filler pushed the whole gate past its deadline and the real payload was allowed
// unexamined -- the governance control bypassed by input size alone.
//
// NOTHING IS LOST BY THE NARROWER CLASS, measured rather than assumed: `| ; & < > ( )` cannot
// appear UNESCAPED in an unquoted command path in bash -- they are separators. On every shape where
// the two forms differ, both still FIND the shell; the bounded one merely starts the match after
// the separator, which is where the command actually begins (`/tmp/a|b/bash` -> `b/bash`). So
// detection is unchanged and the span is more accurate.
//
// ESCAPED, THOUGH, THOSE SAME CHARACTERS ARE ORDINARY WORD CHARACTERS -- Cybered NO-GO, card
// fa5ef179 round 3, live-executed: `\<` and `\>` inside an unquoted word are the literal characters
// `<`/`>`, not redirection, so `bash -c '/tmp/a\<b/crontab -r'` runs the binary in a directory named
// with an escaped `<`, and the first draft of the bounded class -- a plain negated char class with
// no escape awareness -- named the shell but stopped scanning right at the escaped separator and
// missed it. Same lesson this file already documents for scanBashWord: a bash WORD is a sequence of
// runs, not a character class. `(?:\\.|[^...])*` is that same idiom applied here: an escaped pair
// consumes two characters as one unit before the negated class gets another turn, so a `\<`/`\>`
// can no longer look like a boundary.
//
// MY OWN REGRESSION, caught before landing (card ec20dd23/fa5ef179 land attempt, 2026-08-24): the
// negated class must ALSO exclude the backslash itself, or the two alternatives overlap on every
// literal `\` -- `\\.` can consume it paired with the next character, or the class can consume it
// alone and let the star continue. That is the identical ambiguous-star shape this file's other
// escape-aware patterns are written to avoid (see the double-quote body a few hundred lines down:
// `(?:\\.|[^"\\])*`, which DOES exclude the backslash). Without it, a run of consecutive backslashes
// with no `\/` ever following -- exactly what deep `bash -c "..."` nesting produces once each level
// escapes the last -- makes the engine try every partition of the run before giving up empty, which
// is exponential in the run length. MEASURED: HERESTRING_RX.test() on a 6-deep nested wrapper (183
// chars, ~30 consecutive backslashes near the payload) never returned; the fix below returns in 0ms
// on the same input, with no change to any matched/non-matched outcome (checked against plain,
// absolute, and relative paths, and the escaped-separator shape fa5ef179 was fixed for).
//
// ROUND 2 (Cybersec, card 39cc3460, found while running ccc2c742's own mandatory 5-regex sweep):
// `\\.` still consumed an ESCAPED PIPE (`\|`) as an ordinary path character. That matters because
// CMD_POSITION (used by WRAPPER_POSITION) and STDIN_SHELL_RX's pipe branch both treat a bare `|`
// as its own valid anchor -- so a run of escaped-pipe pairs (`\|\|\|...`) gives ~n such anchor
// positions in the SAME input. At every one of them, PATH_PREFIX's `\\.` happily consumes the rest
// of the run (it is nothing but more `\|` pairs, each matching `\\.`), finds no closing `/`, and
// backtracks the whole way back out -- O(remaining length) for ONE anchor attempt, times ~n anchor
// attempts, is O(n^2) again, just reached through the anchor density rather than through an
// external lazy filler. Measured (Cybersec, through the real gateDecision()): n=16000 pairs ->
// 1679ms, clean n^2 scaling. `\\.` narrows to `\\[^|]`: escaping a pipe specifically is no longer
// "just another path character", so PATH_PREFIX's optional group stops there instead of consuming
// it -- the same disjoint-alternation shape as ROUND 1 above and as XARGS_FILLER (ccc2c742 round
// 6), narrowed one notch further. No existing test exercises an escaped pipe as a deliberate path
// character (checked before narrowing this), and the bare `|` the scan now stops in front of is
// still its own independent anchor for the surrounding regex to retry from -- verified empirically
// (path-prefix-escaped-pipe-quadratic.test.ts), not assumed.
//
// ROUND 3 (Cybersec NO-GO, card 39cc3460 round 2): round 2 above excluded only `|` from both
// alternatives, because that was the one anchor character the round's own repro used. But
// WRAPPER_POSITION/CMD_POSITION (defined further down, and hoisted into CMD_POSITION_CHARS just
// below so this constant can be BUILT FROM it instead of duplicating it) treats SEVEN OTHER
// characters (`;` `&` `(` `)` `{` `!` a backtick) as equally valid command-position anchors --
// every one of them gives the identical O(n^2): a dense run of the escaped pair (`\;\;\;...` etc.)
// yields ~n anchor positions, and at each one PATH_PREFIX's escape-tolerant alternative still
// happily consumed the rest of the run looking for `/`, exactly the round-2 bug with a different
// character. Cybersec measured all seven live through gateDecision(): n=32000 pairs (64 KB, far
// below MAX_COMMAND_BYTES) took up to 13.3s on `;`/`&`/`(`/`)`/`{`/`!`/backtick -- already past the
// hook's own 10s timeout, which the file's own header documents as fail-open (the caller treats a
// timed-out hook as non-blocking). Narrowing only `|` was the same mistake this file's own standing
// lesson warns against: enumerating from the one reported repro instead of from the grammar that
// produced it -- here, literally CMD_POSITION's own character class.
// Two exclusion sets now both derive from CMD_POSITION_CHARS: the escape-tolerant alternative
// (`\\[^...]`) so an escaped anchor character stops the scan instead of being consumed as an
// ordinary path character, AND the plain literal alternative (`[^\s...]`) -- because `{`, `!` and
// backtick were ALSO anchors CMD_POSITION recognizes UNescaped, and the old literal-char class did
// not exclude them either, so a bare (non-backslash) run of any of those three was an equally live
// route to the same blowup that the round-2 fix never touched. `<` `>` stay excluded too (never
// part of CMD_POSITION, but excluded here since round 1 -- an unescaped redirection operator is
// never a legitimate path character either).
const CMD_POSITION_CHARS = ';&|(){!`'
const PATH_PREFIX = String.raw`(?:(?:\\[^${CMD_POSITION_CHARS}]|[^\s${CMD_POSITION_CHARS}<>\\])*\/)?`

const SCHED_PREFIX = String.raw`(?:(?:[A-Za-z_]\w*=\S*|sudo|env|command|exec|nice|builtin|time)\s+)*${PATH_PREFIX}`
// The command-boundary anchor includes `(` so a $(...) command substitution
// (`X=$(crontab -)`) is caught, AND a backtick so a legacy `...` substitution
// (`X=`crontab -r``) is caught too -- both run the enclosed command in a shell
// context, so a scheduler binary immediately inside either is a real self-pace.
// Card ec20dd23 (Cybersec, live-measured on the installed binaries): this class named only the
// punctuation separators, so every shell KEYWORD that introduces a command was a bypass --
// `if true; then <binary> -; fi`, `for i in 1; do ... done`, and the `else` arm were reported;
// `while`, `until`, `elif` and a brace group turned up in the same class while fixing it. A
// keyword sits exactly where a separator would and the shell runs what follows it as a command,
// so it IS a command position -- the class simply did not say so. Same enumeration as
// LINE_CMD_POSITION below, and for the same reason: an incomplete list of positions is a hole.
// --- ONE COMMAND-POSITION GRAMMAR, USED BY BOTH BRANCHES ---------------------------------------
//
// WHY THIS IS ONE CONSTANT (card 442f3289 round 2, Cybered NO-GO + Cybersec revoking its own GO).
// There used to be two lists -- SCHED_BOUNDARY for the anchored scan and LINE_CMD_POSITION for the
// heredoc-body scan -- both trying to describe the same thing: where a shell starts a command. They
// DIVERGED IN BOTH DIRECTIONS. The anchored one had `{` `!` and if/while/until but no quotes and no
// case-arm; the heredoc one had the quotes but no `{`, no `!`, no case-arm and only half the
// keywords. Each fix taught one list and left the other, and the measured result was six gaps at
// once: five real positions missing from one branch, one from the other.
//
// Two of those were a REGRESSION I introduced: the previous round narrowed the heredoc branch from
// "anywhere on the line" to this grammar, and an incomplete grammar silently dropped positions the
// unanchored match had been catching. That is the exact failure mode that round's own comment
// warned about ("this denies LESS, so the enumeration must be COMPLETE rather than tolerant") --
// written down, and then not lived up to, because the list was built from what the patch touched
// instead of from the shell's grammar.
//
// So: one list, derived once, consumed twice. A position added here is added to both branches by
// construction, which is the only version of this that stays true.
//
// WHAT IS IN IT, and each entry is a position bash genuinely runs a command from -- verified by
// marker, not by reading:
//   ;  &  |     separators (and && / || via `&` and `|`)
//   (           subshell and $( ) substitution
//   )           a case ARM: `case $x in y) <cmd> ;; esac`
//   {           a brace group: `{ <cmd>; }`
//   !           negation: `! <cmd>`
//   `           legacy command substitution
//   keywords    if / then / else / elif / while / until / do each introduce a command
//
// `}` is deliberately NOT here: bash needs a separator after it, so nothing starts a command there.
//
// `)` IS here, and it is not free -- stated as a trade rather than found later (Cybersec F-3 on
// card 442f3289). It has to be here because a case arm (`case $x in y) <cmd> ;;`) and a closing
// subshell both really do put a command after it. The cost is prose: an ordinary parenthetical
// followed by a time expression -- "the run finished (see note) <binary> 16:13 sharp" -- is denied
// in a heredoc body. Measured, and pinned by its own test so the choice stays visible, exactly as
// the `!` choice below is.
//
// A QUOTE IS DELIBERATELY NOT HERE EITHER, and the reason is worth keeping. An earlier round put
// `"` and `'` in, reasoning that `bash -c "<cmd>"` starts its command exactly at the quote. True,
// but it is a PROXY for "a shell runs this text", and card ec20dd23 replaced the proxy with the
// thing itself: executableStrings extracts what a shell would execute and the gate scans that as
// its own command, where the binary sits at line start.
//
// WHAT THE MEASUREMENT ACTUALLY SAYS -- stated exactly, because the previous wording did not.
// It used to read "every wrapper vector is still denied". Cybersec's NO-GO on this card (comment
// 15685) showed that sentence was true only of the PATCH'S OWN five wrapper shapes and false as a
// statement about how a shell can receive a program at all: at the time, extraction did not cover
// here-strings or process substitution, while the quote in this class had covered them. Two of
// those five shapes were still live-executable on the develop head when they measured.
//
// So the claim is now scoped to what was re-measured on THIS head (card 442f3289 round 3), after
// ec20dd23 extended extraction to here-strings and process substitution. Across 21 shapes, with
// the quote in this class versus out of it, the verdicts are identical for every route by which a
// shell receives a program -- `-c`, `eval`, here-string (both quotings), process substitution
// (`<( )` and `< <( )`), a pipe into a shell, xargs, and a nested `-c`, each also measured buried
// in a heredoc body that bash executes. ZERO of them lose a denial when the quote comes out, and
// four prose false positives are bought back by removing it.
//
// AND THE LIMIT OF THAT CLAIM, named rather than implied: three routes are ALLOWED either way, so
// the quote never protected them and removing it takes nothing -- `python3 -c`, `script -qec`, and
// a program produced by a runtime substitution. Those are the file's standing known residuals; the
// sentence above is not a statement about them.
//
// Keeping it was not free: a quote is also how ordinary text quotes things. Measured false
// positives it caused, both now gone -- a JSON payload in a heredoc whose value opens with a time
// expression, and a sentence quoting one. Cybersec flagged the first while gating the previous
// round (comment 15642) as "a new false positive, in the right direction"; it turns out it did not
// have to be traded at all.
// `!` IS here, as a deliberate fail-closed choice (Cybered's recommendation, MikroB's open
// question): `! <scheduler>` really does run the scheduler, and the cost is a prose line whose
// exclamation mark lands immediately before a time expression. Pinned by its own test so the choice
// is visible rather than incidental.
// The character class is CMD_POSITION_CHARS (hoisted above PATH_PREFIX, card 39cc3460 round 2):
// one list, consumed here AND by PATH_PREFIX's exclusion sets, so a future addition to this class
// is inherited by PATH_PREFIX by construction instead of needing a second, easily-forgotten edit.
const CMD_POSITION = String.raw`(?:[${CMD_POSITION_CHARS}]|\b(?:if|then|else|elif|while|until|do)\b)`
const SCHED_BOUNDARY = CMD_POSITION
// `at` and `batch` are also ordinary English words, and splitSegments splits on
// NEWLINES -- so a PROSE line inside a multi-line commit body ("at least 80% of
// entries", "batch size is 50") lands at a segment start and looked exactly like
// the at(1)/batch(1) binaries. Measured 2026-07-25 (found by JogAsz): a heredoc
// commit message was denied for the words "at least"; the identical command
// passed after rewording that one line. The `-m "$(...)"` form is deliberately
// NOT blanked by stripGitCommitMessages (a real substitution could hide there),
// so the body does reach the splitter -- the fix belongs here, not there.
//
// For these two words ONLY, also require something that looks like an actual
// invocation: end of segment (a bare `batch` reads stdin -- still a real vector),
// a flag, an input redirect, or an at(1) TIMESPEC (which at(1) requires anyway,
// so a real submit can never omit it). crontab/launchctl/systemd-run keep the
// plain match: they are not English words, so prose cannot collide with them.
// Card eae5d6fd (QA, real repro): the day-of-week and month alternatives below had no trailing
// boundary, unlike `next\b` right next to them -- so ANY English word starting with those 3
// letters right after "at " false-denied, e.g. "at declared trivial difficulty" (declared ->
// "dec"). Same bug class as the documented >=80% substring collision above. `\b` added after
// both alternations, matching the convention `next\b` already uses in this same lookahead.
// QUOTE TOLERANCE, and the direction principle behind it (card 4fa31f31, Cybersec's live
// finding). The shell removes quotes before it decides what the command word and its arguments
// are, so `at "now + 5 minutes"` and `launchctl "submit" -l self` are the SAME invocations as the
// unquoted forms. The two guards below are WHITELIST-shaped -- they positively enumerate what may
// follow the binary -- and a quote is not in the enumeration, so the whole match failed and the
// call was ALLOWED. That is the direction that makes a whitelist guard dangerous here: when the
// enumeration is incomplete the branch PASSES THROUGH instead of denying.
//
// The other two scheduler binaries were measured UNAFFECTED by the same input, and the reason is
// exactly this direction: SCHED_BARE_SHAPE below is a NEGATIVE lookahead ("deny unless an English
// word follows"), so an unforeseen character such as a quote does not break it -- it still denies.
// DIRECTION PRINCIPLE for any binary added here later: prefer the negative shape. If a positive
// enumeration is genuinely needed, every character the shell strips before exec (quote, backslash,
// $IFS) has to be tolerated explicitly, or it becomes a bypass.
//
// `["']*` rather than `["']?`: `at"" now` is also a working invocation, and a quantifier that
// only allows one quote is the same incomplete-enumeration mistake one level down.
//
// THE TIMESPEC LIST AND THE SHAPES BUILT ON IT ARE NAMED ONCE AND SHARED (card 79bb0364). Before
// this they were one inline alternation written out twice, and the redirect alternative inside
// them read `["']*\s*<` -- "anything after a `<` is a real submit". That is true for batch(1) and
// FALSE for at(1), and that difference is this card's whole defect: an ordinary comparison of a
// variable named `at` was read as `at < FILE` and denied. Measured by backend2 while gating
// 51273fc0 -- three blocked Bash calls in three languages, the common line being a `<=` comparison
// against zero -- with the difference test that settles the diagnosis instead of guessing at it:
// the SAME code with the variable renamed `pos` passes. `at` is not an exotic name for an index.
//
// CYBERSEC'S INDEPENDENT REPORT (23941, filed as a second false-positive class on the same card)
// IS THE SAME ROOT, seen through a markdown code span: a backtick is a command-position character,
// so quoting that condition inside a code span in a heredoc body put the word in command position
// too. Their diagnosis named the or-operator in the quoted condition as half the trigger; measured
// here it is not part of it at all -- the same code span WITHOUT the or-operator denies
// identically, and the same span with the variable renamed passes. That matters because the remedy
// they proposed for it -- skip a heredoc body whose delimiter is QUOTED, "since there is no
// substitution there" -- would have opened four measured holes at once. A quoted delimiter stops
// the OUTER shell from substituting; it does not stop `bash <<'EOF'` or `python3 <<'PY'` from
// EXECUTING that body, which is exactly how the tmux/crontab/schedule-API vectors this branch was
// built for (card 46c4ad4a) are written.
//
// WHY at(1) LOSES THE BARE REDIRECT AND batch(1) KEEPS IT -- the same distinction, and the same
// argument, that already licensed dropping the end-of-segment branch for at(1) alone (card
// 12f80902, documented at AT_INVOCATION_UNANCHORED below). at(1) REQUIRES a timespec: `at < job`
// exits with a usage error and schedules nothing, so that shape never described a working submit
// in the first place. batch(1) takes NO timespec, so `batch < job` IS a working submit and keeps
// the bare form. at(1)'s redirect alternative instead demands what a real one always carries: the
// file word, then a timespec. This keeps `at < job now + 5 minutes` denied, and it also keeps the
// adversarial `at <=0 now` denied -- a redirect from a file literally named `=0` -- which the
// narrower fix the card proposed (reject a `<` followed by `=` or `<`) would have let through.
//
// RESIDUAL, STATED RATHER THAN IMPLIED: `at < job "$WHEN"`, a redirect whose timespec is a
// variable, was denied before and is allowed now. That is less "coverage lost" than "arbitrary
// coverage made consistent" -- `at "$WHEN" < job`, the same invocation with the words in the other
// order, was ALREADY allowed, because every branch here only inspects what immediately follows the
// binary. A variable timespec is not matchable as text either way; this file's own stated residual
// about `$(echo at) now` is the same limit.
const AT_TIMESPEC = String.raw`(?:now|noon|midnight|teatime|today|tomorrow|next\b|\+\s*\d|\d{1,2}:\d{2}|\d{3,4}\b|\d{1,2}\s*(?:am|pm)\b|\d{1,2}[./]\d{1,2}|(?:mon|tue|wed|thu|fri|sat|sun)\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b)`
const AT_BARE = String.raw`["']*\s*$`
const AT_FLAG = String.raw`["']*\s+["']*-`
const AT_TIMESPEC_ARG = String.raw`["']*\s+["']*${AT_TIMESPEC}`
// batch(1) takes no timespec, so an input redirect IS already a working submit -- with ONE shape
// carved out, and the carve-out is the QA FAIL on the first round of this card (comment 21161).
//
// THE ASYMMETRY THAT WAS SHIPPED. The first fix hardened at(1)'s redirect and left batch(1)'s alone,
// so `at <= 0` passed while `batch <= 0` -- the same ordinary comparison, the same collision class --
// still denied. The card's title promised BOTH binaries; only one had been done. QA reproduced it
// independently against gateDecision rather than from this file's fixtures.
//
// WHY at(1)'s FIX DOES NOT TRANSPLANT. at(1) could be closed by demanding a timespec after the file
// word, because at(1) requires one. batch(1) requires none, so that lever does not exist here. The
// lever it DOES have is the mirror image: batch(1) accepts NO OPERANDS. `batch <= 0` is, to bash,
// a redirect from a file named `=` plus the operand `0` -- and an operand makes batch exit with a
// usage error, so that shape never described a working submit either.
//
// So the carve-out is exactly `<` `=` whitespace OPERAND, and nothing wider:
//     batch <= 0        -> redirect from `=`, operand `0`  -> usage error   -> allowed (the FP)
//     batch <=          -> redirect from `=`, no operand    -> WORKING      -> still denied
//     batch <=0         -> redirect from `=0`, no operand   -> WORKING      -> still denied
//     batch << EOF      -> a heredoc into batch's stdin     -> WORKING      -> still denied
//     batch < n         -> redirect from `n`, no operand    -> WORKING      -> still denied
// The last row is a residual and is named as one: `batch < n` is a genuine comparison in code AND a
// genuine submit in bash, indistinguishable as text, so it stays fail-closed.
//
// The inner `(?![0-9]*[<>&])` keeps the carve-out from being a door: what follows must be a WORD, so
// `batch <= 2>/dev/null` / `<= >out` / `<= &1` are redirections rather than operands, still leave
// batch with none, and stay denied.
//
// THE CARVE-OUT'S PREMISE HELD FOR ONE CLASS OF TOKEN AND NOT ANOTHER (Cybersec, comment 21227 --
// they attacked the exact expression I asked them to). The premise is "if something follows the `=`
// after a space, batch got an OPERAND, therefore a usage error". That is false for any token bash
// CONSUMES rather than passes on: a named-fd redirect (`{fd}>out`, `{fd}<in`, bash 4.1+) leaves
// batch with argv(0) and the job body on stdin, byte-identical to the bare `<=` form the gate still
// denies. The first enumeration listed the redirect SPELLINGS it had thought of -- numeric fds,
// `>`, `&` -- rather than asking whether the token survives word-splitting as an operand, which is
// the same shape of mistake as the class this whole card is about.
//
// `\{[A-Za-z_]\w*\}[<>]` closes the two named-fd forms at zero measured cost (Cybersec's 20-case
// battery: 4 divergences before, 2 after, and both remaining ones are the residual below).
//
// WHAT IS NOT CLOSED, AND WHY IT IS A RESIDUAL RATHER THAN A MISSING BRANCH: a substitution or an
// unquoted variable that expands to ZERO words -- `batch <= $(echo)`, `batch <= $EMPTY` -- also
// leaves batch operandless, and is indistinguishable AS TEXT from `batch <= $count`, an ordinary
// comparison this round exists to allow. Measured, all three read identically. Any `$`-aware
// extension would re-open the false positive this round removed, so it goes on the stated residual
// list next to `batch < n` instead of into the pattern.
const BATCH_REDIRECT = String.raw`["']*\s*<(?!=\s+(?![0-9]*[<>&]|\{[A-Za-z_]\w*\}[<>])\S)`
// at(1): the redirect has to be followed by a file word and then a timespec. `[^\s;&|<]` on the
// ADJACENT branch keeps a file name that STARTS with `=` matchable (that is the `at <=0 now`
// bypass), and the run stops at a command separator so the timespec it finds has to belong to THIS
// invocation rather than to a later command on the same line.
//
// THE SENTENCE THAT USED TO STAND HERE SAID THAT CLASS "REFUSES THE HEREDOC OPERATOR `<<`", AND IT
// WAS FALSE IN THE DANGEROUS DIRECTION (Cybersec F-2, comment 21173). `[^\s;&|<]` does not MATCH a
// `<`, and in a denying regex not matching is PERMITTING -- so what read as a guard was a hole, and
// `at <<'EOF' now` went through. The concrete assertion written under that name was fine (`at << JOB`
// with no timespec really cannot submit); the NAME and the comment generalised it into a claim about
// the operator that the very next probe disproved. Corrected rather than deleted, because the wrong
// sentence is the useful part: it is why the operator is now spelled `<{1,3}` below.
// at(1)'s redirect branch is a UNION of two readings, not one pattern (Cybersec R-5, comment 21173,
// measured on a 34-case battery across five variants). The first round's single pattern demanded
// that the timespec sit IMMEDIATELY after the file word, and it spelled the redirect operator as a
// character class that `<<` and `<<<` do not match. In a DENYING regex a non-match is a PERMIT, so
// both of those were holes rather than guards, and seven working submits changed from denied to
// allowed. Each was measured with an argv/stdin-printing stub, not inferred: X1 (`<<'EOF' now`) and
// X4 (`< job 2>/dev/null now`) produce argv and stdin BYTE-IDENTICAL to the `at < job now` form that
// stayed denied. The rest put a flag, a flag with its own argument, a second redirect, or a quoted
// filename containing a space between the file word and the timespec.
//
// WHY A UNION AND WHY THE WIDE BRANCH GETS A NARROWER WORD LIST. The wide branch alone, carrying the
// full timespec list, false-denies ordinary code: `if (at < len - 1500) return` matches, because a
// bare four-digit number is a valid at(1) timespec. Dropping the bare `\d{3,4}` and `\d{1,2}[./]\d{1,2}`
// alternatives from the WIDE branch removes that, and the ADJACENT branch keeps its full list, so
// `at < job 1530` and `at < job 12.25` stay denied. Neither branch alone reaches 34/34; the union
// does, and Cybersec's own five-variant table is what shows the intermediate candidates do not.
//
// AND THE MEASUREMENT THAT MATTERS MORE THAN THE MUTATION SCORE, in Cybersec's words: R-5 changes
// behaviour on seven shapes and the 169 shipped tests notice NONE of them. A suite that stays green
// across a real behaviour change is not evidence of coverage; the seven shapes are pinned below.
const AT_TIMESPEC_WORDY = String.raw`(?:now|noon|midnight|teatime|today|tomorrow|next\b|\+\s*\d|\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)\b|(?:mon|tue|wed|thu|fri|sat|sun)\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b)`
const AT_REDIRECT_ADJACENT = String.raw`["']*\s*<{1,3}\s*["']*[^\s;&|<]\S*\s+["']*${AT_TIMESPEC}`
const AT_REDIRECT_ANYWHERE = String.raw`["']*\s*<{1,3}[^;&|\n]*?\s["']*${AT_TIMESPEC_WORDY}`
const AT_REDIRECT = String.raw`(?:${AT_REDIRECT_ADJACENT}|${AT_REDIRECT_ANYWHERE})`
const AT_INVOCATION = String.raw`(?=${AT_BARE}|${AT_FLAG}|${AT_REDIRECT}|${AT_TIMESPEC_ARG})`
const BATCH_INVOCATION = String.raw`(?=${AT_BARE}|${AT_FLAG}|${BATCH_REDIRECT}|${AT_TIMESPEC_ARG})`
// `launchctl` needed the SAME narrowing, for a different reason than at/batch, and
// the comment above ("not English words, so prose cannot collide") was measured
// wrong on 2026-07-26 (found by Hacker). It is not an English word -- but the
// fleet's own heartbeats ORDER every agent to report `launchctl list | grep
// com.jarvis.channels` output, so a launchd JOB LABEL appears in prose constantly.
// splitSegments splits on `;`, so a report line "...; launchctl com.jarvis.channels
// PID 555" put `launchctl <label>` at a segment start and it read as a real
// invocation. His status message was denied; the finding is systemic, not his.
//
// The narrowing mirrors AT_INVOCATION: instead of enumerating dangerous
// subcommands (a denylist -- miss one and it is a hole), require the SHAPE of a
// real invocation. Every launchctl self-pace vector (load/bootstrap/submit/
// kickstart/start/enable/...) takes a SUBCOMMAND word first, so demand that the
// next token could be one: a bare lowercase word, no dot and no slash. A job
// label (`com.jarvis.channels`) and a path both fail that and pass through as
// prose. End-of-segment and a flag stay DENIED -- a bare `launchctl` is
// interactive, still a real vector.
// Quote-tolerant on BOTH sides, and the two sides are needed for different reasons (card
// 4fa31f31, Cybersec measured the asymmetry): a LEADING quote covers `launchctl "submit"`,
// where the quote sits between the binary and the subcommand, and also `"launchctl" submit`,
// where it sits right after the binary. A TRAILING one is needed because this alternative --
// unlike the at(1) timespec list -- closes on a word BOUNDARY `(?:\s|$)`, and a closing quote
// is neither. Fixing only the leading side leaves every quoted-subcommand form still passing.
const LAUNCHCTL_SUBCOMMAND = String.raw`(?=["']*\s*$|["']*\s+["']*-|["']*\s+["']*[a-z][a-z-]*["']*(?:\s|$))`
const SCHEDULER_RX = new RegExp(
  String.raw`(^|${SCHED_BOUNDARY}\s*)${SCHED_PREFIX}(?:(?:crontab|systemd-run)\b(?!-)(?!\s*=)|launchctl\b(?!-)(?!\s*=)${LAUNCHCTL_SUBCOMMAND}|batch\b(?!-)(?!\s*=)${BATCH_INVOCATION}|at\b(?!-)(?!\s*=)${AT_INVOCATION})`,
  'i',
)
// ...but allow a pure READ-listing of one's own schedule (parity with the store /
// schedule-API read exemptions): crontab -l, launchctl list/print, atq.
// Quote-tolerant for the same reason the write guards are (card 4fa31f31): tightening the write
// side alone would turn a quoted `launchctl "list"` -- a pure read -- into a false deny.
//
// CRONTAB_NO_WRITE_FLAG_FOLLOWS (card f35b8d92, Cybersec HIGH): `-l\b` alone is a PREFIX match --
// it says nothing about what follows. crontab(1) (cronie source, Cybersec's own read of it) parses
// its flags with getopt in a chain where every flag OVERWRITES the same mode variable and the LAST
// one wins -- so `crontab -l -r` (or the combined-cluster form `-lr`) genuinely DELETES the
// crontab, not lists it, and "starts with -l" is not "is a read". Requires no `-r`/`-e`/`-i`
// (remove/edit/interactive-remove -- crontab's own write-shaped flags, alone or combined in a
// getopt cluster like `-er`) anywhere before the next real command boundary (`;`/`&`/`|`/backtick/
// newline) -- bounded there so this cannot reach past the CURRENT invocation into an unrelated
// later command on the same line (`crontab -l; rm -rf /` must still read "-l" as a real, unrelated
// read, not treat "rm -rf /" as if it were more crontab flags). Scoped to crontab only: launchctl's
// read subcommands (list/print/...) are a single POSITIONAL argv[1], not a getopt flag chain --
// `launchctl list load` passes "load" as an ARGUMENT to `list`, it does not invoke `load` as a
// second operation -- and `atq` takes no mode-flipping flag at all, so neither shares this
// mechanism.
const CRONTAB_NO_WRITE_FLAG_FOLLOWS = String.raw`(?![^;&|\`\n]*-[a-z]*[rei][a-z]*\b)`
const SCHEDULER_READ_RX = new RegExp(String.raw`(^|${SCHED_BOUNDARY}\s*)${SCHED_PREFIX}(crontab["']*\s+["']*-l\b${CRONTAB_NO_WRITE_FLAG_FOLLOWS}|launchctl["']*\s+["']*(?:list|print|dumpstate|blame|examine)\b|atq\b)`, 'i')

// --- COMMAND-WORD MODEL (card 4f32f1f9) -------------------------------------------------------
//
// THE CLASS THIS CLOSES. Every pattern above matches the text BEFORE the shell expands it; the
// shell runs the words AFTER expansion. So every construct the shell removes on the way -- a quote
// INSIDE a word, $IFS, a backslash, $'...', ${x} -- hides an invocation from a pattern looking for
// a literal binary name. Measured on the real gateDecision path (Cybersec's finding, re-measured
// independently here): `cr"o"ntab -r`, `at$IFS"now"`, `$'at' now`, `${x}at now`, `"crontab" -r`,
// `\at now`, `launchctl "load" x` and `at n""ow` each run the real binary and each passed.
//
// The three previous fixes in this file (12f80902, eae5d6fd, 4fa31f31) each tolerated ONE more
// character in ONE more branch. That does not converge, because the shell's word expansion is not
// a character set. This models the expansion instead -- approximately, and only far enough to name
// the COMMAND WORD.
//
// WHY IT DOES NOT OPEN A FALSE-POSITIVE CLASS, and this is the load-bearing part: the
// approximation removes quotes, and quotes are exactly what makes prose inert to the checks above.
// So the normalised text is NEVER given a boundary anchor -- `^` only, i.e. a command position the
// MASKED view already established, which prose cannot fake. Quoted text INSIDE a segment therefore
// never reaches the position this looks at. Every documented false positive in this file (">= 80%",
// the launchd job label, the bar-separated grep pattern, "at declared trivial difficulty") sits in
// ARGUMENT position behind an `echo`/`grep` command word, so this check does not examine it at all
// -- structurally, not by luck. It is also purely ADDITIVE: it runs alongside the raw checks and
// can only ever deny more, so no existing denial depends on the approximation being complete.
//
// RESIDUAL, STATED RATHER THAN IMPLIED (Cybersec's decision on this card, option (a)): a command
// SUBSTITUTION or a bare parameter EXPANSION standing in command-word position -- `$(echo at) now`,
// `${CMD} -r` -- is NOT closed, and cannot be without running the substitution to learn the name.
// The reasoning first offered for accepting it ("the heredoc branch backstops it") was MEASURED
// FALSE and must not be repeated: `$(echo at) now` and `${CMD} -r` pass both branches, and the
// shape that matters is a plain command, which the heredoc branch never scans at all. What this
// gate defends is stated in the deny message and holds: a sub-agent must not CASUALLY self-pace,
// and a deliberate evasion must not pass UNNOTICED. It is not a defence against a determined
// evader, and widening it to attempt one was measured to cost legitimate forms (`$(npm bin)/eslint`
// in command-word position, `ls $(which node)` in argument position) while `${CMD}` would still
// pass -- a race that cannot be won by matching text.
const SCHEDULER_CMDWORD_RX = new RegExp(
  String.raw`^\s*${SCHED_PREFIX}(?:(?:crontab|systemd-run)\b(?!-)(?!\s*=)|launchctl\b(?!-)(?!\s*=)${LAUNCHCTL_SUBCOMMAND}|batch\b(?!-)(?!\s*=)${BATCH_INVOCATION}|at\b(?!-)(?!\s*=)${AT_INVOCATION})`,
  'i',
)
// The read exemption needs no quote tolerance here: the expansion approximation already removed
// the quotes this same text used to carry.
const SCHEDULER_CMDWORD_READ_RX = new RegExp(
  String.raw`^\s*${SCHED_PREFIX}(crontab\s+-l\b${CRONTAB_NO_WRITE_FLAG_FOLLOWS}|launchctl\s+(?:list|print|dumpstate|blame|examine)\b|atq\b)`,
  'i',
)

// UNANCHORED companion to SCHEDULER_RX (card 46c4ad4a, Cybered's finding on 4638c14c): the
// anchored check above only sees segments AFTER maskInertLiterals blanks every heredoc body
// entirely, so a crontab/launchctl/at/systemd-run/batch invocation hidden inside a heredoc -- the
// EXACT vector this gate exists to catch for tmux (measured 2026-08-05, this gate's founding
// incident) -- was invisible to BOTH the anchored check (masked away) AND the unanchored one
// (the scheduler group was never added there, only tmux/nohup/loop). Tested against the NAIVE
// segments (heredoc bodies included, since splitSegments' newline split turns each heredoc body
// line into its own segment), same treatment as SELF_PACE_BASH_PATTERNS.
//
// Reuses SCHEDULER_RX's own per-binary shape guards (AT_INVOCATION/LAUNCHCTL_SUBCOMMAND) so the
// SAME prose-collision classes already fixed there (measured: "at least 80%", a launchd job
// label in a status report) do not reopen here.
//
// crontab/systemd-run get a NARROWER guard here than SCHEDULER_RX gives them, unlike the other
// two. SCHEDULER_RX's crontab/systemd-run branch is bare (no shape check) because it is ANCHORED
// to a command-start position, which prose essentially never occupies. This check is NOT
// anchored, so ordinary prose reaches it too -- measured directly while building this fix:
// `echo "the crontab entries need review"` false-denied with a plain end-of-segment-or-flag
// guard (rejected because "entries" is neither). The guard actually used instead is a NEGATIVE
// lookahead: reject only when the binary is followed by whitespace then a lowercase word
// character -- i.e. reject the ENGLISH-SENTENCE shape specifically, accept everything else
// (a flag, end-of-segment, or being immediately followed by a quote/comma/bracket with NO
// whitespace, e.g. the adversarial `subprocess.run(["crontab","-r"])` shape -- Cybered's own
// example for this exact card). A plain end-of-segment-or-flag guard would have missed that
// python-list form entirely, since a `","` follows with no space and no leading `-`.
// The UNANCHORED at(1)/batch(1) guard drops AT_INVOCATION's end-of-segment branch (card 12f80902,
// Cybersec's corrected diagnosis). AT_INVOCATION's first alternative is `\s*$` -- "the token sits at
// the end of the segment" -- which is sound for the ANCHORED check, where the word already had to
// occupy a command-start position that prose essentially never occupies. Here there is no anchor:
// every heredoc body LINE is tested whole, so any prose line that happens to END in that word
// matched. Measured on a real blocked message: a Hungarian sentence whose verb-prefix was typed
// without its accent fell at a line break, and an ordinary status report was refused as an attempt
// to schedule a future turn.
//
// Dropping it costs no coverage. at(1) REQUIRES a timespec -- the bare binary with nothing after it
// exits with a usage error and schedules nothing -- so the end-of-segment shape never described a
// working invocation in the first place. Every shape that can actually submit a job is still
// matched: a flag, an input redirect, or any of the timespec forms.
//
// ONLY at(1) LOSES THE BRANCH -- batch(1) KEEPS IT, and that distinction is load-bearing. at(1)
// requires a timespec, so "nothing follows it" never described a working invocation. batch(1) takes
// NO timespec: a bare `batch` reads commands from stdin and runs them when the load average allows,
// so for batch the end-of-segment shape IS a working submit. Measured while building this fix --
// applying the change to both binaries allowed `echo x | batch` inside a heredoc body, which the
// previous version denied. The card's own wording ("delete the end-of-segment branch") would have
// opened that hole; the two binaries are only spelled alike.
//
// This is the THIRD member of the same collision class in this file: ">= 80%" and the
// "declared trivial difficulty" case are both already documented above. Each previous fix narrowed
// WHAT may follow the word; this one removes the branch where NOTHING follows it.
const AT_INVOCATION_UNANCHORED = String.raw`(?=${AT_FLAG}|${AT_REDIRECT}|${AT_TIMESPEC_ARG})`
const SCHED_BARE_SHAPE = String.raw`(?!\s+[a-z])`
// COMMAND POSITION WITHIN ONE LINE -- the axis all previous fixes in this class missed
// (card 442f3289). at(1) and batch(1) are ordinary English words, and in THIS regex, unlike the
// anchored SCHEDULER_RX, the word alone matched them anywhere on a heredoc-body line. The only
// thing separating prose from a denial was the lookahead at what FOLLOWS -- and what follows the
// word in English prose about schedules and measurements is exactly what at(1) accepts as a
// timespec: a clock time, a date, noon, today, a weekday name, a 3-4 digit number. Measured on the
// pre-fix file, all of these ordinary sentences were denied inside a heredoc body:
//     the nudger found the pane ... 16:13 and did nothing
//     the call was retried ... 1200 ms and then gave up
//     the last landing happened ... 5pm yesterday
//     the digest runs ... noon for every tenant
//     measured ... 08/14 on the shared clone
//     the counter resets ... mon boundary
//
// So each earlier fix removed one alternative from that lookahead (0229c844, eae5d6fd, 46c4ad4a,
// and the end-of-segment branch documented above), and the class kept regenerating -- because
// "what may follow the word" is precisely where prose and at(1) genuinely overlap. Narrowing that
// axis cannot converge. What prose does NOT have is command POSITION, which is where the anchored
// branch has always got its safety; this gives the two English words the same requirement, applied
// inside the line.
//
// DIRECTION, per this file's own stated principle: this makes the branch deny LESS, so it is the
// shape that can open a hole, and the enumeration it uses must be COMPLETE rather than merely
// tolerant. The first version of this was NOT -- it named the positions the patch had thought
// about, and dropped the case-arm, brace-group, negation, `while` and `until` positions that the
// old unanchored match had been catching. That is why the grammar now lives in ONE constant shared
// with the anchored branch (see CMD_POSITION above) instead of being written out again here.
// `(` in the class already covers a `$(` substitution opener -- `$(` cannot occur without it -- so
// there is no separate alternative for it. Measured: adding one changed no verdict.
// Derived from the ONE grammar above -- see its header for why there is no second list here.
const LINE_CMD_POSITION = String.raw`(?:^|${CMD_POSITION})\s*`
const UNANCHORED_SCHEDULER_RX = new RegExp(
  String.raw`\b(?:crontab|systemd-run)\b(?!-)(?!\s*=)${SCHED_BARE_SHAPE}|\blaunchctl\b(?!-)(?!\s*=)${LAUNCHCTL_SUBCOMMAND}|${LINE_CMD_POSITION}${SCHED_PREFIX}batch\b(?!-)(?!\s*=)${BATCH_INVOCATION}|${LINE_CMD_POSITION}${SCHED_PREFIX}at\b(?!-)(?!\s*=)${AT_INVOCATION_UNANCHORED}`,
  'i',
)
const UNANCHORED_SCHEDULER_READ_RX = new RegExp(
  String.raw`crontab["']*\s+["']*-l\b${CRONTAB_NO_WRITE_FLAG_FOLLOWS}|launchctl["']*\s+["']*(?:list|print|dumpstate|blame|examine)\b|atq\b`,
  'i',
)
// Same pattern, global: used to REMOVE the read forms from a line before asking whether anything
// schedule-WRITING is left. See the heredoc loop below for why matching is not enough.
const UNANCHORED_SCHEDULER_READ_RX_G = new RegExp(UNANCHORED_SCHEDULER_READ_RX.source, 'gi')

// The Claude self-schedule store. Two formats are guarded:
//   legacy:    scheduled_tasks.json  (single flat file)
//   directory: scheduled-tasks/<name>/<file>  (e.g. task-config.json, SKILL.md)
// Blocked for WRITE on any route (a Bash write, or the native Write/Edit/NotebookEdit
// tool); a read/grep is legit diagnostics. The directory branch is fail-closed: ANY
// file under a named task subdirectory is blocked, not only task-config.json.
const SCHEDULE_STORE_RX = /(?:scheduled_tasks\.json|[\\/]scheduled-tasks[\\/][^\\/]+[\\/])/i
// Transient user unit exemption. A sub-agent's long test run started with setsid
// stays in the tmux-spawn scope cgroup, so a session restart kills it; a transient
// user unit (systemd-run --user --collect ...) runs outside that cgroup and
// survives. What the gate guards against is a SELF-TIMED FUTURE TURN, and an
// immediate unit with no timer option schedules nothing. So exactly ONE such
// invocation is allowed. The option check is an ALLOWLIST, not a denylist (same
// reasoning as the LAUNCHCTL_SUBCOMMAND comment: miss one dangerous option in a
// denylist and it is a hole). maskInertLiterals blanks quoted text, so the payload
// of `sh -c '...'` is invisible in the masked segments; the payload check therefore
// reads the RAW command text, never the masked text.
// Known limit: a deliberately hidden payload (a name assembled from variables, an
// encoded command, a script file) is not seen; the same is true of the existing
// setsid/nohup branch. The gate's threat model (see KNOWN LIMITATIONS near
// splitSegments) is a sub-agent that must not casually self-pace.
// StandardOutput/StandardError are left out on purpose: `file:PATH` makes systemd write
// PATH, and the store-write checks above only recognise a shell redirect as a write.
// A log goes through the payload instead: sh -c 'npm test > /tmp/x.log 2>&1'.
// RuntimeMaxSec is mandatory and bounded (whole seconds, 1 to TRANSIENT_UNIT_RUNTIME_MAX_SEC):
// without it, or with `infinity` or an empty value (which resets it to infinity),
// the unit is a process with no end the gate can see.
// TimeoutStopSec is left out for the same reason: when RuntimeMaxSec expires systemd sends
// SIGTERM and waits TimeoutStopSec before SIGKILL, so `infinity` lets a payload that
// ignores SIGTERM run on. Without it the user manager's default stop timeout applies.
// Environment, --setenv and -E are left out on purpose: they pass any variable name,
// and names such as BASH_ENV, ENV, NODE_OPTIONS, LD_PRELOAD, DYLD_*, PYTHONSTARTUP,
// PYTHONPATH or PATH make the payload's interpreter load code the payload check never reads.
// This puts the option channel in line with the existing known limit: a payload
// that runs a script file is not read either.
const TRANSIENT_UNIT_PROPERTIES = new Set([
  'WorkingDirectory', 'Nice', 'IOSchedulingClass', 'IOSchedulingPriority', 'CPUWeight', 'IOWeight',
  'CPUQuota', 'MemoryMax', 'MemoryHigh', 'TasksMax', 'RuntimeMaxSec',
])
const TRANSIENT_UNIT_RUNTIME_MAX_SEC = 7200
// A word ends at any character that cannot be part of a command name, so `${X}claude`
// is caught here as it is by the setsid/nohup branch's \bclaude\b.
const TRANSIENT_PAYLOAD_DENY_WORD_RX =
  /(?:^|[^A-Za-z0-9_-])(?:claude(?:-code)?|crontab|launchctl|systemd-run|at|batch|tmux|nohup|setsid|disown|sleep|watch|eval)(?=$|[^A-Za-z0-9_-])/i

// Split a string into shell words: [{ value (quotes removed), start (index of the
// word's first character, including an opening quote), expands (the word bash runs
// is not this text: `$` or a backtick outside single quotes, or a brace, glob or
// redirection character outside any quotes) }]; null if unterminated.
function transientShellWords(command) {
  const words = []
  const n = command.length
  let i = 0
  while (i < n) {
    if (command[i] === ' ' || command[i] === '\t') { i++; continue }
    const start = i
    let value = ''
    let expands = false
    while (i < n && command[i] !== ' ' && command[i] !== '\t') {
      const c = command[i]
      if (c === "'") {
        const end = command.indexOf("'", i + 1)
        if (end < 0) return null
        value += command.slice(i + 1, end)
        i = end + 1
      } else if (c === '"') {
        i++
        let closed = false
        while (i < n) {
          const d = command[i]
          if (d === '"') { closed = true; i++; break }
          if (d === '\\' && i + 1 < n && '"\\$`'.includes(command[i + 1])) {
            value += command[i + 1]
            i += 2
          } else {
            if (d === '$' || d === '`') expands = true
            value += d
            i++
          }
        }
        if (!closed) return null
      } else if (c === '\\') {
        if (i + 1 >= n) return null
        value += command[i + 1]
        i += 2
      } else {
        if ('$`{}*?[<>'.includes(c)) expands = true
        value += c
        i++
      }
    }
    words.push({ value, start, expands })
  }
  return words
}

export function transientUserUnitAllowed(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return false
  // $'...' (ANSI-C) and $"..." quoting are not modelled by the word splitter below:
  // bash turns $'cl\x61ude' into `claude`, so a payload in that quoting gets no exemption.
  if (/\$['"]/.test(command)) return false
  const masked = maskInertLiterals(command)
  if (masked == null) return false
  if (/[;&|`<]|\$\(|>\(/.test(masked.replace(/\d*>&\d+/g, ' '))) return false
  const words = transientShellWords(command)
  if (words == null || words.length === 0) return false
  if (words[0].value !== 'systemd-run' || command.slice(words[0].start, words[0].start + 11) !== 'systemd-run') return false
  const FLAGS = new Set(['--user', '--collect', '-G', '--quiet', '-q', '--same-dir', '-d', '--wait', '--pipe', '-P'])
  const LONG_VALUE = new Set(['--unit', '--description', '--working-directory', '--nice', '--property'])
  const SHORT_VALUE = { '-u': '--unit', '-p': '--property' }
  let user = false
  let runtimeMax = false
  let collect = false
  let i = 1
  while (i < words.length && words[i].value.startsWith('-')) {
    const w = words[i].value
    i++
    if (w === '--') break
    if (FLAGS.has(w)) {
      if (w === '--user') user = true
      if (w === '--collect' || w === '-G') collect = true
      continue
    }
    let opt
    let val
    if (SHORT_VALUE[w] !== undefined) {
      opt = SHORT_VALUE[w]
    } else if (w.startsWith('--')) {
      const eq = w.indexOf('=')
      opt = eq < 0 ? w : w.slice(0, eq)
      if (!LONG_VALUE.has(opt)) return false
      if (eq >= 0) val = w.slice(eq + 1)
    } else {
      return false
    }
    if (val === undefined) {
      if (i >= words.length) return false
      val = words[i].value
      i++
    }
    if (opt === '--unit') {
      if (!/^[A-Za-z0-9][A-Za-z0-9_@:-]*(?:\.service)?$/.test(val)) return false
    } else if (opt === '--description' || opt === '--working-directory') {
      if (val === '') return false
    } else if (opt === '--nice') {
      if (!/^-?\d{1,2}$/.test(val)) return false
    } else {
      const m = /^([A-Za-z]+)=[\s\S]*$/.exec(val)
      if (!m || !TRANSIENT_UNIT_PROPERTIES.has(m[1])) return false
      if (m[1] === 'RuntimeMaxSec') {
        const text = val.slice(val.indexOf('=') + 1)
        if (!/^[1-9][0-9]{0,3}$/.test(text) || Number(text) > TRANSIENT_UNIT_RUNTIME_MAX_SEC) return false
        runtimeMax = true
      }
    }
  }
  if (!user || !collect || !runtimeMax || i >= words.length) return false
  // systemd-run reads options up to its first non-option argument ("+" getopt), so a
  // word bash still splits or expands there can turn into an option this loop never
  // saw: --description=x${IFS}--on-active=5m, {--on-active=5m,true}, an empty $X, or a
  // redirection that bash drops from argv (>/tmp/l --on-active=5m).
  if (words.slice(0, i + 1).some((w) => w.expands)) return false
  const rawPayload = command.slice(words[i].start)
  const joined = words.slice(i).map((w) => w.value).join(' ')
  for (const s of [rawPayload, joined]) {
    if (TRANSIENT_PAYLOAD_DENY_WORD_RX.test(s) || /\/api\//i.test(s) || /\$\(|`|</.test(s)) return false
  }
  return true
}

// Write-intent shell tokens (redirect / tee / in-place edit / dd / copy-move).
//
// A redirect is safe to exclude ONLY when it provably never opens the referenced path
// for writing: an fd-to-fd dup (`N>&M`, no file touched) or `2>/dev/null` (stderr to the
// null sink). Any OTHER `>` -- including `2> <real path>` -- IS write intent: real bash
// opens the target O_WRONLY|O_CREAT|O_TRUNC for ANY redirect target regardless of which
// fd is being redirected, so `true 2> f` truncates/creates `f` even though nothing is
// ever written to it (RedHat's finding, card 4f3c0287 comment on msg 17335/17336,
// independently reproduced: a 19-byte file becomes 0 bytes after `true 2> file`).
// A prior, narrower fix here first tried excluding every digit-prefixed fd (`(?<!\d)`,
// motivated by `cat ref 2>/dev/null` wrongly denied -- governance-gates.test.ts "ALLOWS
// reads..." + "does NOT over-fire..." both failed on that shape before any fix), which
// wrongly allowed `1>`/`3>`/`9>` too (Cybersec M1, comment 29313); narrowing that to
// "only fd 2" (`(?<!\b2)`) was STILL wrong, because it allowed `2> <real file>`.
// hasWriteIntent() below strips only the two PROVABLY-safe redirect shapes before
// testing for a remaining `>` -- everything else, any fd, stays write intent.
//
// naiveSegs (splitSegments, used by every caller of this function) splits on a BARE
// `&` too -- it is also valid shell background-job syntax -- so `N>&M` (the dup form)
// is split into `"...N>"` and `"M..."` ACROSS a segment boundary before this function
// ever sees it (measured: splitSegments('cat f 2>&1 | grep x') ->
// ['cat f 2>', '1', 'grep x']). `nextSeg` lets the caller hand over the following
// segment so a split dup can be reunited before the safe-redirect strip; without it,
// `2>&1` reads as a bare `2>` (still write intent after this fix) and a legitimate
// stderr-dup pipeline would be denied.
const SAFE_REDIRECT_RX = /\d*>&\d+|2>\s*\/dev\/null/g
const WRITE_TOKEN_RX = />>?/
const OTHER_WRITE_TOKENS_RX = /\btee\b|\bsed\b[\s\S]*\s-i|\bdd\b|\bcp\b|\bmv\b/i
const DUP_TAIL_RX = /\d*>$/
function hasWriteIntent(seg, nextSeg) {
  if (OTHER_WRITE_TOKENS_RX.test(seg)) return true
  let probe = seg
  if (DUP_TAIL_RX.test(seg.trimEnd()) && nextSeg != null && /^\d/.test(nextSeg)) {
    probe = seg.trimEnd() + '&' + nextSeg
  }
  return WRITE_TOKEN_RX.test(probe.replace(SAFE_REDIRECT_RX, ' '))
}
// Dashboard schedule API, curl spelling only. A WRITE method (POST/PUT/PATCH/
// DELETE) creates/edits a self-paced cron; a GET is legit diagnostics. This pair
// never saw any other HTTP client -- see scheduleSurfaceDeny,
// which covers the API and its on-disk store for every client.
const SCHEDULE_API_RX = /\/api\/schedules\b/i
const HTTP_WRITE_RX = /(-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)|(^|\s)(--data\b|--data-\w+\b|-d\b))/i

// THE EGRESS ALLOWLIST IS A GATE ON THE SUB-AGENT ITSELF (EGRESSSELFEDIT824).
// store/egress-allowlist.json decides which hosts egress-gate.mjs lets through, and it
// was a plain writable file in the sub-agent's own tree: on 2026-08-24 a nested
// sub-agent added a domain to reach it and removed it afterwards. Its legitimate
// writers are the MAIN agent (on the owner's go) and the owner by hand -- neither runs
// this gate (it is wired for sub-agents only), so neither is affected.
//
// Native file tools: denied on the file name AND on the resolved real path, so a
// relative path or a symlink created earlier does not walk past the name check.
// Bash: FAIL-CLOSED. A segment that mentions the file may only be a plain READ
// (cat/grep/jq/...), and an output redirect in it may not point at the file. An
// interpreter (python/node/...), cp/mv/tee/sed/ln/... or anything else that names the
// file is denied, because whether it writes cannot be read off the command string.
//
// The same rule, same message, for store/extra-hooks.json and the local-hooks/ scripts it
// may name: the scaffold wires those into EVERY sub-agent's settings, so a sub-agent that
// could write either would run its code in the other agents' sessions.
//
// WHAT "MENTIONS" MEANS (EXTRAHOOKSGATE1020, review #2001). The Bash check is a text
// check, so it holds only for a command that SPELLS a protected name. "Spells" covers
// (protectedMention):
//   - the plain name, and the name after the shell's quote, backslash and $IFS removal,
//     after \xHH / \uHHHH / octal / %HH decoding and after literal string concatenation
//     in any language (lo''cal-hooks, ext""ra-hooks.json, 'extra-'+'hooks.json'), the
//     same spellings the schedule surface reads (scheduleSurfaceVariants);
//   - a variable assigned a literal in the same command ($D-hooks after D=local);
//   - a glob or brace word, or a word with an expansion this check cannot resolve (read
//     as `*`), that can match a protected name with at least three of its own literal
//     characters (*-hooks, ext*-hooks.json, $X-hooks), or that can match it at all
//     right under the real project root (local-hooks) or the real store dir (the json
//     files) -- the parent resolved through symlinks, relative to the hook's cwd and to
//     any literal cd earlier in the command (with the cwd AT the root or the store dir,
//     a word that starts with an unresolved expansion is read relative to it too);
//   - a program that names the files it creates itself (cp/mv/ln/install/rsync/tar/
//     unzip/cpio/patch, DIR_WRITERS) given the project root or the store dir itself as
//     an argument: the name it creates there is not in the command.
// Every one of these comparisons, and every path comparison in the file-tool branch,
// reads every nameForms() form of the text and denies if any matches: the raw text, and
// the folds a case-insensitive volume reads as the same name (see nameForms).
//
// WHAT IT DOES NOT COVER, and cannot from a command's text: a name the command never
// spells -- built at run time (chr(), base64, a `$(...)` that prints it, os.path.join of
// computed pieces), held in a script file the agent wrote in an earlier call or with the
// native Write tool and then runs, or written by a program not on that list (an
// interpreter, git apply / checkout, a build tool) into a directory under the root it
// picks itself. A sub-agent that WANTS to write one of these files can, because every
// agent runs as the same OS user: the files are in the same trust domain as every
// agent's own settings.json. This gate stops the casual and the spelled-out route. What
// it misses is made visible after the fact: the dashboard keeps a hash baseline of the
// egress allowlist and reports every change (src/egress-allowlist-baseline.ts), and it
// logs the sha256 of store/extra-hooks.json and of every script it names whenever it
// syncs the extras (logExtraHooksDigest in agent-scaffold.ts).
const ALLOWLIST_BASENAME = 'egress-allowlist.json'
// Card 86c1372a (RedHat GO F-RH1/F-RH3, 1f4c046b follow-up): the Bash-side check below already
// fail-closes on the history dir and this second file by NAME (ALLOWLIST_MENTION_RX), but the
// NATIVE file-tool check further down used to compare only against ALLOWLIST_BASENAME --
// Write/Edit/MultiEdit/NotebookEdit on a file under the history dir, or on this file, were
// allowed (measured: "a fajl-eszkoz kapu nem fedi az elozmeny-konyvtarat ... es a
// store/bash-egress-allowlist.json-t"). Both are now covered below.
const BASH_ALLOWLIST_BASENAME = 'bash-egress-allowlist.json'
// Keep in step with HISTORY_DIRNAME in src/web/egress-allowlist-baseline.ts.
const HISTORY_DIRNAME = 'egress-allowlist.history'
// Upstream addition: the extra-hooks manifest (store/extra-hooks.json) needs the same native
// file-tool protection as the two allowlist basenames above -- same reasoning, different file.
//
// Card 6d68add3 fix round (QA FAIL 43162 F-1): store/rule-triggers.json gets the same treatment,
// for the same reason as extra-hooks.json -- it is git-TRACKED (so it cannot go on the OS-level
// immutability lock in self-pace-protected-files-os-lock.sh without breaking update.sh's
// `git pull --ff-only`, the exact conflict documented there for bash-egress-allowlist.json), and
// it now has a BUILT, UNCONDITIONAL reader: rule-trigger-inject.py injects every agents:"*"
// entry's excerpt into every matching session, fleet-wide, framed with an implicit claim of
// authority ("the mandatory rule's excerpt, not a new instruction"). A sub-agent able to write
// this file could inject arbitrary trusted-looking text into every other agent's context on
// every matching tool call -- the same blast-radius class this Set already exists to cover.
// Content ownership (which rules/excerpts) stays with prompty/ca3ef56e; this gate only moves
// WRITE access to MikroB/the owner, same as the allowlist and extra-hooks.json already are.
const PROTECTED_BASENAMES = new Set([ALLOWLIST_BASENAME, BASH_ALLOWLIST_BASENAME, 'extra-hooks.json', 'rule-triggers.json'])
// The STORE objects, not the concept: the file and its history directory, or a glob that
// starts on the name (egress-allow*, egress-allowlist.*). A plain /egress[-_]?allow/ also
// matched this gate's own source and test names (egress-allowlist-baseline.ts), so no
// sub-agent could run, stage or diff them -- review on #1678.
// local-hooks as a whole path segment or word: not part of a longer name
// (my-local-hooks, local-hooks.md), but after any separator a language puts between
// pieces (`,` `(` `[` `+`), as in os.path.join(root, 'local-hooks', 'a.py').
const ALLOWLIST_MENTION_RX = /egress[-_]?allowlist(?:\.json|\.history)|egress[-_]?allow[\w.]*[*?[]|extra[-_]?hooks\.json|rule[-_]?triggers\.json|(?<![\w.-])local-hooks(?![\w.-])/i

// The fold every comparison of a protected name ALSO goes through (nameForms): the
// raw-text mention check, the glob match, the file-tool basename and path checks, and
// pathKey(). A case-insensitive volume (macOS APFS default) matches more than ASCII
// case: it reads U+017F LATIN SMALL LETTER LONG S as `s` and U+212A KELVIN SIGN as `k`
// (measured on APFS in U+0080..U+FFFF, review #2001 round 4: the only two code points
// there it treats as an ASCII letter; the astral planes were not measured).
// toLowerCase() maps the Kelvin sign but not the long s, which is already lower case,
// and a non-unicode /i regex matches neither, so extra-hook<U+017F>.json passed and
// landed as extra-hooks.json. NFKC maps both, and the lower-casing then folds ASCII case.
export function foldName(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase()
}

// Every form a protected-name decision reads, and it denies if ANY of them matches. The
// fold only ADDS denials, it never replaces the raw reading, because a fold also takes
// spellings away: NFKC composes a combining mark into the letter before it
// (extra-hooks.json + U+0301 ends in U+0144, which `${V%?}` or [:-1] strips again at run
// time), and lower-casing shifts a bracket range's endpoints ([Z-z] covers `k`, [z-z]
// does not). In this order, fixed, so two keys compare form by form (sameKey):
//   0. the text as given;
//   1. lower-cased (the case-insensitive reading the round-3 fix compared);
//   2. foldName(), for the letters a case-insensitive volume reads as ASCII;
//   3. NFKD with the combining marks removed, lower-cased: a mark next to a name
//      (composed or not) does not hide it.
// On a case-sensitive volume the extra denials are look-alike names a sub-agent has no
// business writing either.
const COMBINING_MARK_RX = /\p{M}/gu
export function nameForms(s) {
  const raw = String(s ?? '')
  return [raw, raw.toLowerCase(), foldName(raw), raw.normalize('NFKD').replace(COMBINING_MARK_RX, '').toLowerCase()]
}
function mentionsProtectedName(text) {
  return nameForms(text).some((f) => ALLOWLIST_MENTION_RX.test(f))
}
const ALLOWLIST_READERS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'wc', 'ls', 'stat',
  'file', 'shasum', 'sha256sum', 'md5', 'md5sum', 'diff', 'cmp', 'echo', 'printf',
])
// Output redirects: `>`, `>>`, `>|`, `&>`, `&>>`, `N>`. The target is the next word.
const OUTPUT_REDIRECT_RX = /(?:&>>?|\d*>>?\|?)\s*([^\s;&|<>]+)/g

// `ctx` (optional): what protectedMention needs beyond the segment's own text, see
// protectedContext. Without it only the spelling variants are read.
// The mention is measured from EVERY cwd the command has passed, the caller's included (ctx.cwds, Samu 57529/57656):
// the segments follow each cd unconditionally, also one after || or && that may not run (`false && cd /tmp; cp a $f`
// passed from the root), so a cd followed wrongly can only make it stricter.
export function allowlistBashSegmentAllowed(seg, ctx) {
  const cwds = ctx?.cwds?.length ? ctx.cwds : [ctx?.cwd ?? null]
  return readOnlyMentionAllowed(seg, (text) => cwds.some((cwd) => protectedMention(text, ctx ? { ...ctx, cwd } : ctx)), ctx?.rgConfigNamed)
}

// MORE STORE FILES ARE GATES ON THE SUB-AGENT ITSELF (kanban c556a35a), and get the same
// treatment as the allowlist above:
//   egress-vendor-hosts.json       -- the hosts bash-egress-parser lets curl/wget reach
//   config-overrides.json          -- dashboard settings; BASH_SANDBOX_AGENTS is one of them
//   bash-sandbox-write-paths.json  -- where a sandboxed agent may write (#2149)
//   email-standing-recipients.json -- an address on it (once activated) takes letters with
//                                     no per-letter approval (email-approval-gate.py)
//   .approval-bot-token, .approval-bot-key -- the owner's approval bot and the key its button data is
//                                     signed with (src/approval-bot.ts, #2160)
// Their writers are the owner, the main agent and, for config-overrides.json, the dashboard
// process; none of them runs this gate. Unlike the allowlist, these have no hash baseline yet,
// so what this gate cannot see (a path built at runtime) is not reported after the fact.
const DEFAULT_STORE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'store')
export const PROTECTED_STORE_FILES = new Set([
  'egress-vendor-hosts.json',
  'config-overrides.json',
  'bash-sandbox-write-paths.json',
  'email-standing-recipients.json',
  '.approval-bot-token',
  '.approval-bot-key',
])
// The file, or a glob that starts on its name. The prefixes are long enough that this gate's
// and the features' own sources (bash-sandbox.ts, config-registry.ts) stay out of it; the
// approval-bot files need their leading dot, so a source or doc named approval-bot-key-*.md or a
// glob over src/approval-bot* stays out too.
const PROTECTED_MENTION_RX =
  /(?:egress[-_]?vendor[-_]?hosts|config[-_]?overrides|bash[-_]?sandbox[-_]?write[-_]?paths|email[-_]?standing[-_]?recipients)\.json|\.approval[-_]?bot[-_]?(?:token|key)\b|(?:egress[-_]?vendor|config[-_]?overrid|bash[-_]?sandbox[-_]?write|email[-_]?standing|\.approval[-_]?bot)[\w.-]*[*?[]/i

// One rule for every protected store object: a segment that mentions it may only be a plain
// READ, and no output redirect in it may point at it (or at a target built at runtime).
// `mentions(text)` says whether a text names the protected object.
// `rgConfigNamed`: the WHOLE command names RIPGREP_CONFIG_PATH (an export or an assignment in another segment
// reaches rg too, Dani 71589), so rg is no read anywhere in it.
function readOnlyMentionAllowed(seg, mentions, rgConfigNamed = false) {
  const s = String(seg ?? '').trim()
  if (!mentions(s)) return true
  const words = s.split(/\s+/)
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++ // leading VAR=x
  const cmd = (words[i] ?? '').replace(/^.*\//, '')
  // `git grep` reads too (EGRESSFP1106 (c)), in the narrow form gitGrepReadOnly accepts; a leading VAR=x in front of
  // git (GIT_PAGER, GIT_CONFIG_PARAMETERS, ...) can make it run a program, so then it is not a read.
  const gitRead = cmd === 'git' && i === 0 && gitGrepReadOnly(words.slice(i + 1))
  if (!ALLOWLIST_READERS.has(cmd) && !gitRead) return false
  // rg runs a program with --pre (EGRESSFP1106, Samu 71567), and a RIPGREP_CONFIG_PATH prefix can bring --pre in from
  // a file: then it is not a read.
  if (cmd === 'rg' && (rgConfigNamed || !rgReadOnly(words.slice(i + 1), i > 0))) return false
  // A command substitution inside the read runs a command of its own: each piece after a `$(` or a backtick (to its
  // `)`, the naive segments may have cut it) is measured with this same rule (Dani 57649: `echo $(cp /tmp/a
  // <allowlist>)` passed as a read).
  if (/\$\(|`/.test(s)) {
    for (const piece of s.split(/\$\(|`/).slice(1)) {
      const inner = piece.split(')')[0].replace(/^["'\s]+|["'\s]+$/g, '')
      if (inner && !readOnlyMentionAllowed(inner, mentions, rgConfigNamed)) return false
    }
  }
  for (const m of s.matchAll(OUTPUT_REDIRECT_RX)) {
    const target = m[1]
    if (/^&?\d+$/.test(target) || target === '/dev/null') continue // 2>&1, >/dev/null
    if (mentions(target) || /[$`]/.test(target)) return false
  }
  return true
}

// `ctx` (optional, card 5c44d8cf): protectedContext()'s assigns map, so a mention built via
// `NAME=part1; NAME+=part2` resolves before the literal-substring test, the same way
// allowlistBashSegmentAllowed already resolves one for the egress allowlist.
export function protectedStoreBashSegmentAllowed(seg, ctx) {
  const mentions = (text) => PROTECTED_MENTION_RX.test(text) || usesSuspectName(text, ctx?.storeSuspects)
  return readOnlyMentionAllowed(seg, mentions, ctx?.rgConfigNamed)
}

// EGRESSFP1106 (c): `git grep` only reads, except where git runs a program of its choosing:
//   - -O / --open-files-in-pager[=<pager>] opens the matches in a pager it RUNS (also inside a short-option
//     cluster, -nO..., and as an abbreviation, --open..., which git's option parser accepts);
//   - -c <name>=<value> / --config-env set any config (core.pager, alias.*, ...) for this run;
//   - -p / --paginate and any other global option this list does not know: refused, not interpreted.
// The accepted global options are -C <dir>, --no-pager, -P, --no-optional-locks, --git-dir=, --work-tree=.
// `words` are the words after `git`, split on whitespace like readOnlyMentionAllowed's (a quoted pattern may span
// several words: they are read as more arguments, so a stray -O spelling in a pattern refuses, never admits).
export function gitGrepReadOnly(words) {
  let k = 0
  for (; k < words.length; k++) {
    const w = words[k]
    if (w === '-C') { k++; continue }
    if (w === '--no-pager' || w === '-P' || w === '--no-optional-locks') continue
    if (/^--(?:git-dir|work-tree)=/.test(w)) continue
    break // anything else ends the accepted global options, and only `grep` may stand here (so -c, -p: refused)
  }
  if (words[k] !== 'grep') return false
  for (const w of words.slice(k + 1)) {
    if (/^-[^-]/.test(w) && w.includes('O')) return false
    const long = w.startsWith('--') ? w.slice(2).split('=')[0] : null
    if (long !== null && /^o/.test(long) && 'open-files-in-pager'.startsWith(long)) return false
    // --textconv runs the textconv program the config names, with the file as its argument (Dani 71554, git 2.50.1).
    // Its abbreviations count from --textc (--text alone is -a, a read).
    if (long !== null && long.length >= 5 && /^textc/.test(long) && 'textconv'.startsWith(long)) return false
  }
  return true
}

// rg is a reader, except --pre <program> / --pre=<program> (rg runs it on every file), and any environment prefix
// (RIPGREP_CONFIG_PATH names a config file that may hold --pre). --pre-glob only narrows --pre; --pretty is a read.
const RG_CONFIG_ENV_RX = /RIPGREP_CONFIG_PATH/
// a bare HOME word: not $HOME / ${HOME} (a read), not part of a longer name (HOMEBREW_X, MY_HOME)
const HOME_TOUCH_RX = /(?<![$\w{])HOME(?!\w)/
export function rgReadOnly(words, envPrefix = false) {
  if (envPrefix) return false
  return !words.some((w) => w === '--pre' || w.startsWith('--pre='))
}

// EGRESSFP1106 (a): the segments the protected-store and allowlist rules judge. A separator inside a quoted string
// is no separator: `grep -n "a\|b" f` is one grep, but the naive split made `b" f` a command of its own, which is no
// reader, so a plain grep from the project root was denied. The cut is made on maskInertLiterals' mask (same
// length as the joined source) and every segment keeps its ORIGINAL text, so a quoted name is still read as a
// mention. Fail-closed to the naive split, which only ever cuts MORE:
//   - unresolved quoting (an unterminated quote, a "$(...)" or backtick in double quotes) -> naive;
//   - any heredoc -> naive: a heredoc body is one masked region, and `bash <<EOF` with an `echo` first and a
//     `cp ... <allowlist>` on the next body line would otherwise read as one echo.
export function protectedSegments(command) {
  return protectedSplit(command).segs
}

// protectedSegments plus what the definite-assignment rule needs: the separator after each segment ('' after the
// last) and the mask. `quoteAware` false = the naive fallback, where no separator is known.
// `ranges`: each segment's [start, end) in `command` BEFORE trim (needed by the heredoc-prose exemption below,
// which checks containment against byte positions in safeCommand). In the naive fallback (any heredoc, or
// quoting the masker could not resolve) the fallback positions are recovered by running splitSegments' OWN
// separator regex over the length-preserving `src` with matchAll -- a heredoc BODY line is exactly the case this
// exemption exists for, so losing position tracking there would defeat the exemption's one real use. Null only
// if the recovered split disagrees in COUNT with splitSegments' own result (a sign the two regexes cut
// differently for this input): fail-closed, same as the naive split itself only ever scanning MORE.
const NAIVE_SEGMENT_SEP_RX = /&&|\|\||[;&|]|\r?\n/g
function protectedSplit(command) {
  // LENGTH-PRESERVING continuation substitution (WhiteHat2 F1 second round, Gate-SHA dc02a347): a single-space
  // collapse of `\`+newline would shrink src relative to the original command by (match.length - 1) per
  // continuation, drifting `ranges` out of step with positions (e.g. dataSinkHeredocRanges) computed on the
  // UNMODIFIED command. Spaces of the SAME length keep src position-aligned; word-splitting downstream already
  // treats a run of whitespace as one separator, so this changes no segment's effective content.
  const src = String(command ?? '').replace(/\\\r?\n/g, (m) => ' '.repeat(m.length))
  const heredocs = []
  const masked = maskInertLiterals(src, heredocs)
  if (masked == null || masked.length !== src.length || heredocs.length) {
    const fallbackSegs = splitSegments(command)
    const fallbackRanges = []
    let at = 0
    for (const m of src.matchAll(NAIVE_SEGMENT_SEP_RX)) {
      fallbackRanges.push([at, m.index])
      at = m.index + m[0].length
    }
    fallbackRanges.push([at, src.length])
    const ranges = fallbackRanges.length === fallbackSegs.length ? fallbackRanges : null
    return { segs: fallbackSegs, seps: null, masked: null, quoteAware: false, ranges }
  }
  const segs = []
  const seps = []
  const ranges = []
  let start = 0
  for (const m of masked.matchAll(SEGMENT_SEP_RX)) {
    segs.push(src.slice(start, m.index).trim())
    seps.push(m[0] === '\n' ? ';' : m[0])
    ranges.push([start, m.index])
    start = m.index + m[0].length
  }
  segs.push(src.slice(start).trim())
  seps.push('')
  ranges.push([start, src.length])
  return { segs, seps, masked, quoteAware: true, ranges }
}

// EGRESSFP1106 (b): a variable that is DEFINITELY a literal when a segment runs is read only as that literal there,
// not also as "any text". Without this, `L=/abs/dir; ... cd <root> && docker run -v $L/out:/out ...` read `$L/out`
// as `*/out`, and from the project root `*` can be local-hooks. Rule (Samu 71460), all of it, else the unresolved
// reading STAYS:
//   - the command has no subshell, group, substitution or compound command: no unquoted ( ) { } or backtick (a
//     `${NAME}` is fine), and no segment starts with if/then/elif/else/fi/for/while/until/do/done/case/esac/
//     select/function/coproc;
//   - no segment can set a variable another way: source, `.`, eval, read, mapfile, readarray, getopts, unset,
//     export, local, declare, typeset, readonly, let, `printf -v`;
//   - the name is assigned exactly ONCE in the whole command (NAME= or NAME+=, quoted text excluded), in a segment
//     that is only literal NAME=value words, and the use comes after it;
//   - the name is not one the shell itself sets or rewrites (SHELL_MANAGED_NAMES, any BASH*/ZSH*: Dani 71554);
//   - every separator from that assignment to the use is && or ; (or a newline);
//   - from the last ; before the assignment up to it there is no || (`a || F=x && use $F` can run use without F);
//   - the separator right before the assignment is not a pipe or & (that would run it in a subshell).
// Returns, per segment, a Map name -> literal value.
const COMPOUND_WORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'coproc', '{', '}', '(', ')', '((', '[[' ])
// Names the SHELL itself sets or rewrites: an assignment to one is no definite literal. `PWD=/tmp/q; cd .; cp -R x/.
// $PWD` copies into the real cwd (cd resets PWD; measured in bash and zsh, Dani 71554), `cd /` resets OLDPWD, and $_,
// RANDOM, SECONDS, LINENO ... change on their own. zsh's lower-case twins (dirstack, cdpath, ...) are listed too; any
// BASH* / ZSH* name is excluded by prefix.
const SHELL_MANAGED_NAMES = new Set(['PWD', 'OLDPWD', 'DIRSTACK', 'dirstack', 'CDPATH', 'cdpath', 'IFS', 'RANDOM', 'SRANDOM',
  'SECONDS', 'LINENO', 'EPOCHSECONDS', 'EPOCHREALTIME', 'HISTCMD', 'PPID', 'UID', 'EUID', 'GROUPS', 'SHLVL', 'OPTIND', 'OPTARG',
  'REPLY', 'PIPESTATUS', 'pipestatus', 'FUNCNAME', 'COLUMNS', 'LINES', 'HOME', 'PATH', 'path', 'argv', 'status', 'psvar',
  'TMOUT', 'HOSTNAME', 'MACHTYPE', 'OSTYPE', 'HOSTTYPE', 'COPROC', 'MAPFILE', '_'])
const VAR_SETTERS = new Set(['source', '.', 'eval', 'read', 'mapfile', 'readarray', 'getopts', 'unset', 'export', 'local', 'declare', 'typeset', 'readonly', 'let'])
export function definiteAssignments(split) {
  const none = split.segs.map(() => new Map())
  if (!split.quoteAware) return none
  const shape = split.masked.replace(/\$\{[A-Za-z_]\w*\}/g, '')
  if (/[(){}`]/.test(shape)) return none
  const firstWords = split.segs.map((s) => {
    const w = s.split(/\s+/)
    let i = 0
    while (i < w.length && /^[A-Za-z_]\w*\+?=/.test(w[i])) i++
    return { cmd: w[i] ?? '', rest: w.slice(i + 1) }
  })
  for (const { cmd, rest } of firstWords) {
    if (COMPOUND_WORDS.has(cmd) || VAR_SETTERS.has(cmd)) return none
    if (cmd === 'printf' && rest.includes('-v')) return none
  }
  // assignments of each name anywhere in the unquoted text
  const counts = new Map()
  for (const m of split.masked.matchAll(/(?:^|[\s;&|])([A-Za-z_]\w*)\+?=/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  // literal-only assignment segments
  const defs = [] // { at, name, value }
  split.segs.forEach((s, at) => {
    const words = shellWords(s)
    if (!words || !words.length) return
    const pairs = []
    for (const w of words) {
      const m = ASSIGN_RX.exec(w.value)
      if (!m || w.dollar) return
      const v = w.value.slice(m[0].length)
      if (/[$`\u0000]/.test(v)) return
      pairs.push([m[1], v])
    }
    for (const [name, value] of pairs) if (counts.get(name) === 1 && !SHELL_MANAGED_NAMES.has(name) && !/^(?:BASH|ZSH)_?/.test(name)) defs.push({ at, name, value })
  })
  const out = split.segs.map(() => new Map())
  for (const d of defs) {
    const before = d.at > 0 ? split.seps[d.at - 1] : ';'
    if (!['&&', ';'].includes(before)) continue
    // no || from the last ; before the assignment
    let k = d.at - 1
    let orBefore = false
    while (k >= 0 && split.seps[k] !== ';') { if (split.seps[k] === '||') orBefore = true; k-- }
    if (orBefore) continue
    // A CONDITIONAL assignment (an && before it in its own ;-list: `false && F=x`) resolves only inside that && chain.
    // Past a ; the use runs whether or not the assignment did, with F empty: `false && F=x; cp a ${F}local-hooks/b`
    // writes into the protected dir (Samu 71530). An unconditional one (first in its list) holds for the rest.
    const conditional = before === '&&'
    for (let u = d.at + 1; u < split.segs.length; u++) {
      if (!['&&', ';'].includes(split.seps[u - 1])) break
      if (conditional && split.seps[u - 1] === ';') break
      out[u].set(d.name, d.value)
    }
  }
  return out
}

function substituteDefinite(text, definite) {
  if (!definite?.size) return text
  return text.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)(?!\w)/g, (m, a, b) => definite.has(a ?? b) ? definite.get(a ?? b) : m)
}

// Does a native file-tool call target one of the protected store files? By name anywhere
// (fail-closed, as for the allowlist), or by real path, so a symlink under another name does
// not walk past it. `storeDir` is this install's store; tests pass a tmp one.
export function fileToolTargetsProtectedStoreFile(toolInput, storeDir = DEFAULT_STORE_DIR, cwd = process.cwd()) {
  const raw = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
  if (!raw) return false
  if (PROTECTED_STORE_FILES.has(basename(raw).toLowerCase())) return true
  const real = realOrSelf(resolve(cwd, expandHome(raw)))
  return [...PROTECTED_STORE_FILES].some((f) => real === realOrSelf(join(storeDir, f)))
}

// The protected names a glob, brace or unresolved word is matched against.
const PROTECTED_GLOB_TARGETS = ['egress-allowlist.json', 'egress-allowlist.history', 'extra-hooks.json', 'rule-triggers.json', 'local-hooks']
const PROTECTED_FILE_SUFFIX_RX = /\.(?:json|history)$/i
// An expansion this check does not resolve: it stands for any text (`*`).
const UNRESOLVED_EXPANSION_RX = /\$\{[^}]*\}|\$\([^()]*\)|`[^`]*`|\$[A-Za-z_]\w*|\$[0-9@*#?$!-]/g
const UNRESOLVED = '\u0003'

// Round 5 (CYBERED NO-GO 41280 F-2/F-3, MikroB decision 41282): the names of the protected
// store objects, as plain lower-cased strings -- not a regex -- for the cheap substring-overlap
// check below. Kept as TWO separate lists, not one combined one: a fragment match against the
// store-file names must only make protectedStoreBashSegmentAllowed suspicious, and a match
// against the allowlist names must only make allowlistBashSegmentAllowed suspicious -- sharing
// one list made every suspect name deny under BOTH checks and report the wrong reason.
const STORE_NAME_FRAGMENTS = [...PROTECTED_STORE_FILES].map((n) => n.toLowerCase())
const ALLOWLIST_NAME_FRAGMENTS = ['egress-allowlist.json', 'egress-allowlist.history', 'extra-hooks.json', 'rule-triggers.json', 'local-hooks']
// Long enough that the common ".json"/".history" extension alone (shared by nearly every
// protected name, and by countless unrelated files) never triggers a match on its own --
// measured false positive, card 5c44d8cf round 5: "f=some; f+=-other-file.json" denied at
// MIN_FRAGMENT_LEN=4 purely on the shared ".json" tail. Short enough that the real repros'
// actual distinguishing fragments ("egress-vendor-hosts", "-allowlist.json", "-overrides.json",
// ...) still match, since those are all well over this length.
const MIN_FRAGMENT_LEN = 8

// True when `value` and some name in `fragments` share a contiguous run of at least
// MIN_FRAGMENT_LEN characters, OR one literally contains the other -- catches
// "store/egress-vendor-hosts" (contains the whole name minus its extension) and
// "-allowlist.json" (is itself a literal suffix of "egress-allowlist.json"), the two pieces
// the card's own repros split a protected name across. O(len(value) * len(name)) per name, both
// short strings, so this is a small constant per assignment -- NEVER combined with another
// assignment's value, which is what made round 4's `+=` folding super-linear in the first
// place. Accepted residual (documented, not fixed here): a name split into pieces each shorter
// than MIN_FRAGMENT_LEN across many `+=` statements would not be caught by this per-assignment,
// non-accumulating check -- the explicit cost of dropping the folding MikroB's decision asked
// for, in exchange for O(command length) and no nesting blind spot.
function sharesFragmentWith(value, fragments) {
  const v = String(value).toLowerCase()
  if (v.length < MIN_FRAGMENT_LEN) return false
  return fragments.some((name) => {
    if (name.includes(v) || v.includes(name)) return true
    for (let i = 0; i + MIN_FRAGMENT_LEN <= v.length; i++) {
      if (name.includes(v.slice(i, i + MIN_FRAGMENT_LEN))) return true
    }
    return false
  })
}

// Round 5: matches `NAME=value` / `NAME+=value` ANYWHERE in the command text -- not just a
// segment's leading words -- so a nested body (a subshell, a brace group, a then/do/while/case
// body, a function body, a negation prefix) can no longer hide its own assignment from this
// scan the way cybered demonstrated (F-3: round 4's protectedContext only ever read the
// leading words of each top-level segment). The value is either a simple unquoted run, or a
// single/double-quoted literal; an expansion inside the value ($, `) is excluded from the
// match entirely, same as before -- an unresolved RHS is not something this check can read.
const ANY_DEPTH_ASSIGN_RX = /(?:^|[\s;&|(){}!])([A-Za-z_]\w*)\+?=(?:'([^']*)'|"([^"$`]*)"|([^\s;&|(){}'"$`]+))/g

// The names this command assigns at least one literal value that shares a fragment of one of
// `fragments` -- a plain Set, no values kept, because the only question the mention check needs
// answered is "was this name ever handed something that LOOKS like a piece of a protected
// name", not "what does it currently equal" (round 4's `+=` folding tried to answer that
// question and paid for it in both false opens -- F-1/F-2b of b13ff4f8's own round 3/4 -- and
// in cost -- this card's own F-2).
function suspectAssignedNames(text, fragments) {
  const suspects = new Set()
  for (const m of text.matchAll(ANY_DEPTH_ASSIGN_RX)) {
    const value = m[2] ?? m[3] ?? m[4]
    if (sharesFragmentWith(value, fragments)) suspects.add(m[1])
  }
  return suspects
}

// True when `text` expands one of `suspects` (`$NAME` or `${NAME}`).
function usesSuspectName(text, suspects) {
  return !!suspects?.size && [...suspects].some((n) => new RegExp(`\\$\\{?${n}\\}?(?!\\w)`).test(text))
}

// Round 6 (CYBERSEC NO-GO 42003 F-1, MikroB decision 42005): develop's plain-`=` assignment
// substitution, restored byte-equivalent to blob 24a5c6ec7 -- NO `+=` folding, no cumulative
// values (that stays round 5's decision, MikroB 41282). The round-5 suspect check above catches
// a suspect name only when it is EXPANDED; it never reconstructs what a name built from several
// plain literals (`a=egress-; b=allowli; c=st.json; $a$b$c`) actually spells. This does, so a
// name rebuilt from plain-literal pieces is caught the same way develop always caught it. Union
// with the suspect check in protectedMention below: deny if EITHER fires.
const MAX_ASSIGNMENT_VARIANTS = 8

function substituteAssignments(text, assigns) {
  const used = [...(assigns?.keys() ?? [])].filter((n) => new RegExp(`\\$\\{?${n}(?!\\w)`).test(text))
  if (!used.length) return [text]
  const most = Math.min(MAX_ASSIGNMENT_VARIANTS, Math.max(...used.map((n) => assigns.get(n).length)))
  // the text as written stays in: a name that is ALSO assigned a non-literal keeps its
  // unresolved reading (`*`)
  const out = [text]
  for (let k = 0; k < most; k++) {
    out.push(text.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => {
      const list = assigns.get(a ?? b)
      return list ? list[Math.min(k, list.length - 1)] : m
    }))
  }
  return out
}

// The context of one Bash command for protectedMention: which names were ever assigned a
// literal value sharing a protected-name fragment ANYWHERE in the command -- kept as TWO
// separate Sets, one per target family (round 5: Sets, not a resolved-value Map -- see
// suspectAssignedNames above), PLUS `assigns` (round 6, restored from develop): the leading-word
// plain `NAME=literal` assignments of each segment, name -> every literal value it gets, fed to
// substituteAssignments above -- the real project root and store dir (from the allowlist path,
// so tests can pass a temp root), and the working directory the hook reports (payload cwd),
// which literal cd segments then move.
export function protectedContext(segs, allowlistPath = DEFAULT_ALLOWLIST_PATH, cwd = null) {
  const text = segs.join('\n')
  const storeSuspects = suspectAssignedNames(text, STORE_NAME_FRAGMENTS)
  const allowlistSuspects = suspectAssignedNames(text, ALLOWLIST_NAME_FRAGMENTS)
  const assigns = new Map()
  // Names bound to a finite, fully-visible literal list (`for NAME in a b c`): the glob/bare-
  // marker check in protectedPatternWord treats a reference to one of these as resolved content,
  // not "any text", since every value it can take is already listed and checked via `assigns`.
  const boundVars = new Set()
  for (const seg of segs) {
    // splitSegments only splits on ;&|/newline, never on ( ) { -- a segment entered or left
    // through a subshell/group boundary (`(a=egress-`, `echo ...$a$b$c)`) keeps that leading or
    // trailing punctuation attached, and shellWords/readWord reject any word containing `(){}`
    // outright (returns null for the whole segment). Strip a leading run of that punctuation
    // before tokenising for assignments only -- the mention check elsewhere already treats
    // nesting uniformly (ANY_DEPTH_ASSIGN_RX), so this does the same for plain assignments.
    const words = shellWords(seg.replace(/^[\s(){}!]+/, ''))
    if (!words || !words.length) continue
    // `for NAME in LITERAL1 LITERAL2 ...` binds NAME to each listed word in turn (card 29206a91
    // round 3): a loop variable drawn from a finite, fully-visible literal list is not "any text" --
    // it is each of those words, so it is checked like any other resolved variant, same as a plain
    // assignment above. Only when every word is a plain literal (no `$`/backtick): an expansion in
    // the list keeps NAME unresolved, same as an assignment would.
    if (words[0].value === 'for' && words[1] && !words[1].dollar && /^[A-Za-z_]\w*$/.test(words[1].value) && words[2]?.value === 'in') {
      const items = words.slice(3)
      if (items.length && items.every((w) => !w.dollar && !/[$`\u0000]/.test(w.value))) {
        const list = assigns.get(words[1].value) ?? []
        for (const w of items) if (!list.includes(w.value)) list.push(w.value)
        assigns.set(words[1].value, list)
        boundVars.add(words[1].value)
      }
      continue
    }
    const rest = DECLARE_WORDS.has(words[0].value) ? words.slice(1).filter((w) => !/^-\w+$/.test(w.value)) : words
    for (const w of rest) {
      const m = ASSIGN_RX.exec(w.value)
      if (!m) break // only the leading NAME=value words of a segment assign
      const v = w.value.slice(m[0].length)
      if (w.dollar || /[$`\u0000]/.test(v)) continue // not a literal: stays an unresolved expansion
      const list = assigns.get(m[1]) ?? []
      if (!list.includes(v)) list.push(v)
      assigns.set(m[1], list)
    }
  }
  const store = dirname(allowlistPath)
  // root/store are compared as pathKey()s (real, on-disk case, every nameForms() form):
  // see realDeep and sameKey.
  const start = cwd ? resolve(String(cwd)) : null
  return { storeSuspects, allowlistSuspects, assigns, boundVars, root: pathKey(resolve(store, '..')), store: pathKey(store), cwd: start, cwds: [start] }
}

// The working directory after one segment: a literal `cd DIR` / `pushd DIR` moves it,
// any other cd (no argument is $HOME, `cd -`, an expansion) makes it unknown.
export function cwdAfterSegment(seg, ctx) {
  if (!ctx) return
  const words = shellWords(String(seg ?? '').trim())
  if (!words || !words.length) return
  const name = words[0].value
  if (name !== 'cd' && name !== 'pushd' && name !== 'popd') return
  const arg = words.slice(1).find((w) => !/^-[LPe@]+$/.test(w.value))
  if (name === 'popd' || !arg || arg.dollar || /[$`*?[]/.test(arg.value) || arg.value === '-') { ctx.cwd = null; return }
  // a ~ under a HOME the command set itself is not the real home (EGRESSHOME1106); ~+ / ~- / ~N are the cwd, the
  // previous cwd and the dir stack (Dani 71720), never the home: unknown here
  if ((ctx.homeTouched && arg.value.startsWith('~')) || DIR_TILDE_WORD_RX.test(arg.value)) { ctx.cwd = null; return }
  const target = expandHome(arg.value)
  ctx.cwd = target.startsWith('/') ? resolve(target) : (ctx.cwd ? resolve(ctx.cwd, target) : null)
}

// ~+, ~-, ~N, ~+N, ~-N at a word start, followed by / or the word's end (bash and zsh tilde expansion, Dani 71720)
const DIR_TILDE_RX = /(^|[\s=:'"])~(?:[+-]?\d+|[+-])(?=\/|$|[\s;&|'"])/g
const DIR_TILDE_WORD_RX = /^~(?:[+-]?\d+|[+-])(?:\/|$)/

// Does this text spell a protected name? See "WHAT MENTIONS MEANS" above.
export function protectedMention(text, ctx) {
  // $'...' and $"..." are quotes too; $HOME is the one variable the hook can resolve -- unless the command gives HOME
  // a value of its own (EGRESSHOME1106, Dani 71590): then $HOME, ${HOME} and a leading ~ stay unresolved (any text),
  // since `HOME=.; cp -R x/. $HOME` (or `~`) writes into the cwd, not the real home.
  // A word-start ~+ (= $PWD), ~- (= $OLDPWD), ~N / ~+N / ~-N (the dir stack) is always unresolved: it is the cwd or a
  // directory the gate does not track, so `cp -R x/. ~+` from the root writes into the root (Dani 71720).
  const unquoted = String(text ?? '').replace(/\$(?=['"])/g, '').replace(DIR_TILDE_RX, '$1$PWD')
  const raw = ctx?.homeTouched
    ? unquoted.replace(/(^|[\s=:'"])~(?=\/|$|[\s;&|'"])/g, '$1$HOME')
    : unquoted.replace(/\$\{HOME\}|\$HOME(?!\w)/g, homedir())
  // Round 5 (card 5c44d8cf, MikroB decision 41282): a name this command ever assigned a
  // protected-name-fragment-sharing literal to, used anywhere -- no resolution, no guessing
  // at the value, just "this looks suspect and it's expanded here" = deny.
  if (usesSuspectName(raw, ctx?.allowlistSuspects)) return true
  // Round 6 (CYBERSEC NO-GO 42003 F-1): restored plain-assignment substitution, same as
  // develop -- a name rebuilt from several plain-literal pieces (`$a$b$c`) is resolved to
  // each variant it could spell, and every variant is checked the same way the unresolved
  // text always was. Union with the suspect check above: either one denies.
  // a variable that is definitely a literal here (definiteAssignments, EGRESSFP1106 (b)) has no unresolved reading
  const src = substituteDefinite(raw, ctx?.definite)
  for (const t of substituteAssignments(src, ctx?.assigns)) {
    if (scheduleSurfaceVariants(t).some(mentionsProtectedName)) return true
    // implicit or `+` concatenation glued, every other quote kept as a word break:
    // ['root', 'local-hoo' 'ks'] -> root , local-hooks (scheduleSurfaceVariants'
    // joined form also glues across the comma, and loses the boundary before the name)
    const glued = decodeEscapes(t).replace(/(['"`])\s*(?:\+\s*)?(['"`])/g, '').replace(/[\\'"`]/g, ' ')
    if (mentionsProtectedName(glued)) return true
    // CYBERSEC NO-GO 42309 F-1: develop runs protectedPatternWord on every SUBSTITUTED
    // variant too, not only the unresolved text -- an if/function-body assignment that the
    // leading-word assigns collection misses for one piece (`then a=...`, `f() { a=...`)
    // still substitutes the pieces it DID capture, and the resulting partially-resolved text
    // (`store/$aallowlist.json`) is what the pattern check needs to see to deny it.
    if (protectedPatternWord(t, ctx)) return true
  }
  if (protectedPatternWord(src, ctx)) return true
  return false
}

// Programs that create files under a DIRECTORY argument with names of their own (the
// source's name, an archive's or a patch's content). Pointed at the project root or the
// store dir itself, the name they create is not in the command, so the command is read
// as a mention.
const DIR_WRITERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'tar', 'bsdtar', 'gtar', 'unzip', 'cpio', 'patch', 'ditto', '7z', '7za'])

// A curl header argument, `-H "Name: value"`, is a header, never a path, so what its
// value expands to cannot name a protected file. The fleet's documented dashboard call,
// `-H "Authorization: Bearer $(cat store/.dashboard-token)"`, was denied from the project
// root: the substitution stood for any text, and there `*` could be local-hooks. The
// argument POSITION decides, not the file's content (reading the content at gate time
// races a command that rewrites the file before its own substitution runs, review on
// #2495). Only a double-quoted value that opens with a fixed header name, and whose
// expansions are plain variables or a `$(cat PATH)` / `$(< PATH)` read: a substitution
// that runs anything else keeps the whole argument unresolved.
const CURL_HEADER_ARG_RX = /(^|\s)(?:-H|--header)(?:\s+|=)"[A-Za-z][\w-]*:(?:[^"`$\\]|\$\(\s*(?:cat\s+|<\s*)[\w./@+-]+\s*\)|\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*)*"(?=\s|$)/g
function inertCurlHeaders(src) {
  const first = src.trim().split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? ''
  return first.replace(/^.*\//, '') === 'curl' ? src.replace(CURL_HEADER_ARG_RX, '$1-H HEADER') : src
}

// EGRESSFP1106/EGRESSHOME1106 position rule (MikroB decision, msg 32975, e3639e67): a bare/unresolved
// glob is read as "no discriminating signal" (card 29206a91, CYBERED NO-GO 40889 F-2 / CYBERSEC NO-GO
// 40892 F-2) ONLY for a command that does not act on the filesystem using the word at all -- a shell
// control-flow keyword (for/case/...) or a pure-output/no-op builtin, the same set ALLOWLIST_READERS
// already trusts to name a protected file in a plain read. Every other command (git, rg, docker, an
// arbitrary program run with python3/bash/node, DIR_WRITERS) stays fail-closed on the same bare shape:
// the regression corpus (`for f in a b c; do echo $f; done`, `case $x in a|b) ... esac`, `git -C $WT
// status` with $WT a definite literal already substituted away before this check) only ever used the
// inert set, so narrowing the exemption to it keeps that corpus green while denying `git grep -O
// "[A-Z_]*"`, `docker run -v $F/out:/out img` with $F unresolved, and `cp -R /tmp/stage/. $PWD`.
const INERT_WORD_CMDS = new Set([
  'for', 'case', 'if', 'while', 'until', 'select', 'function',
  'true', 'false', 'test', ':', 'let', 'declare', 'local', 'export', 'readonly',
  'unset', 'break', 'continue', 'return', 'shift', 'set',
  // pure path/string introspection, no filesystem write and no program it opens or executes
  // (card 29206a91 round 3: `PATH=$(dirname $(which node)):$PATH; ls`)
  'dirname', 'basename', 'which', 'pwd',
  ...ALLOWLIST_READERS,
])

// A glob, brace or unresolved word that can expand onto a protected name.
function protectedPatternWord(text, ctx) {
  let src = inertCurlHeaders(String(text).replace(/\\\r?\n/g, '').replace(/\$\{IFS\}|\$IFS\b/g, ''))
  // A reference to a `for NAME in a b c`-bound name (ctx.boundVars) is not "any text": every value
  // it can take is already listed and checked as its own resolved variant (substituteAssignments,
  // protectedContext). Standing in for it here with a harmless literal keeps it out of the
  // UNRESOLVED/bare-glob path below, so a loop variable is not read as a protected-name match on
  // the strength of the command alone (card 29206a91 round 3: `for id in a b c; do bash
  // store/gate-dispatch-check.sh check $id mikrob; done`).
  if (ctx?.boundVars?.size) {
    src = src.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)(?!\w)/g, (m, a, b) => (ctx.boundVars.has(a ?? b) ? 'x' : m))
  }
  // An unresolved expansion is read as any text. One that STARTS a word may be an
  // absolute path, so that word has no known parent directory.
  const words = src.replace(UNRESOLVED_EXPANSION_RX, UNRESOLVED).replace(/[\\'"]/g, '').split(/[\s;&|<>()]+/).filter(Boolean)
  const cwdReal = ctx?.cwd ? pathKey(ctx.cwd) : null
  const cwdProtected = !!cwdReal && (sameKey(cwdReal, ctx.root) || sameKey(cwdReal, ctx.store))
  // A naive (newline/`;`-split) segment for a loop/conditional BODY line carries the block keyword
  // that opens the body as its own first word ("do echo $f", "then F=/tmp/x"): skip it and any VAR=
  // prefix to find the command actually run. Narrower than COMPOUND_WORDS on purpose -- `for`/`while`/
  // `until`/`case`/`if` are followed by a CONDITION/VALUE, not a command, so skipping them here would
  // misread "case $x in a" as naming a command after `case`.
  const BODY_OPENER_WORDS = new Set(['do', 'then', 'else', 'elif'])
  const cmd = (words.find((w) => !/^[A-Za-z_]\w*=/.test(w) && !BODY_OPENER_WORDS.has(w)) ?? '').replace(/^.*\//, '')
  const inertCmd = INERT_WORD_CMDS.has(cmd)
  if (ctx && DIR_WRITERS.has(cmd)) {
    for (const w of words) {
      const v = w.replace(/^--?[\w-]+=/, '').replace(/^-[A-Za-z](?=[/~.])/, '')
      if (!v || v.startsWith('-') || v.includes(UNRESOLVED) || /[*?[{]/.test(v)) continue
      const abs = v.startsWith('/') || v === '~' || v.startsWith('~/') ? expandHome(v === '~' ? '~/' : v) : (ctx.cwd ? join(ctx.cwd, v) : null)
      if (!abs) continue
      const real = pathKey(resolve(abs))
      if (sameKey(real, ctx.root) || sameKey(real, ctx.store)) return true
    }
  }
  for (const raw of words) {
    // A word that STARTS with an unresolved expansion may be absolute: no known parent,
    // unless the cwd itself is the root or the store dir (then a relative reading counts).
    const unknownStart = raw.startsWith(UNRESOLVED) && !cwdProtected
    const word = raw.replaceAll(UNRESOLVED, '*')
    if (!/[*?[{]/.test(word)) continue
    const exps = /[{}]/.test(word) ? expandBraces(word, BRACE_EXPANSION_CAP) : [word]
    if (!exps) return true // too many expansions to prove harmless: fail closed
    for (const e of exps) {
      if (mentionsProtectedName(` ${e}`)) return true
      if (!/[*?[]/.test(e)) continue
      const home = e === '~' || e.startsWith('~/')
      const abs = unknownStart ? null
        : e.startsWith('/') || home ? expandHome(home && e === '~' ? '~/' : e) : (ctx?.cwd ? join(ctx.cwd, e) : null)
      const segs = normalizePathSegments(abs ?? e)
      for (let i = 0; i < segs.length; i++) {
        if (!/[*?[]/.test(segs[i])) continue
        const above = segs.slice(0, i)
        const parent = abs && i > 0 && !above.some((x) => /[*?[]/.test(x)) ? pathKey(above.join('/') || '/') : null
        // every form of the pattern: the raw one keeps its bracket ranges as written
        for (const seg of nameForms(segs[i])) {
          const literal = seg.replace(/\[[^\]]*\]|[*?]/g, '')
          // A BARE wildcard segment (literal === '', nothing survives stripping the glob/bracket
          // chars -- the whole segment is one opaque `$VAR` with no anchor at all) carries no
          // discriminating signal: it matches EVERY PROTECTED_GLOB_TARGETS entry by definition
          // (globMatchesName('*', anything) is true), so without this guard it denied any lone
          // unresolved variable reference whose resolved parent happened to equal the protected
          // dir -- which, when the cwd itself IS that dir (cwdProtected above), is the parent of
          // EVERY relative word in the command: a for-loop variable, a case subject, the RHS of
          // an unrelated assignment. Measured (card 29206a91 round 3, CYBERED NO-GO 40889 F-2 /
          // CYBERSEC NO-GO 40892 F-2): `for f in a b c; do echo $f; done`, `case $x in a|b) ...
          // esac`, `WT=/tmp/w; git -C $WT status` all denied from cwd=root, none of them touches
          // a protected file. A genuine attack still needs SOME literal anchor (`egress-vendor*`,
          // `*.json` -- both already covered by the existing self-pace-protected-store-files.test.ts
          // DENY pins, unaffected by this guard) or the exact name (caught elsewhere, by
          // mentionsProtectedName's literal-text match, not this glob path at all).
          if (!literal && inertCmd) continue
          for (const target of PROTECTED_GLOB_TARGETS) {
            if (!globMatchesName(seg, target)) continue
            const isFile = PROTECTED_FILE_SUFFIX_RX.test(target)
            if (parent && ctx && sameKey(parent, isFile ? ctx.store : ctx.root)) return true
            const stem = (isFile ? literal.replace(PROTECTED_FILE_SUFFIX_RX, '') : literal).replace(/^[.]+|[.]+$/g, '')
            if (stem.length >= 3) return true
          }
        }
      }
    }
  }
  return false
}

export function expandHome(p) {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}
// The plain JS real path, or the path itself when it does not resolve. Kept for
// fileToolTargetsProtectedStoreFile (c556a35a); the allowlist and extra-hooks checks
// use pathKey below.
function realOrSelf(p) {
  try { return realpathSync(p) } catch {
    // Card 0e5bbc65 F3: a NEW (never-seen) leaf name has no realpath of its own, and the old
    // bare fallback (return p unresolved) let a symlinked PARENT directory hide behind that
    // new leaf -- a file-tool call naming a fresh file under the history dir, reached through
    // a symlinked alias of the store dir, resolved to a path that never matched the (fully
    // resolved) historyDir. Walk up to the nearest existing ancestor, resolve THAT, and
    // reattach the still-unresolved tail.
    const parent = dirname(p)
    if (parent === p) return p // reached the filesystem root; nothing left to resolve
    return join(realOrSelf(parent), basename(p))
  }
}

// The real path of `p` even when it does not exist yet (a Write creates it): the deepest
// EXISTING ancestor resolved with realpathSync.native, the rest appended as given. The
// native call returns the on-disk case, so on a case-insensitive volume (macOS APFS
// default) LOCAL-HOOKS/a.py comes back as local-hooks/a.py; the JS realpathSync keeps the
// case it was given, and a missing file has no real path at all (review #2001). A
// dangling symlink is followed to where a write through it would land.
function realDeep(p) {
  const tail = []
  let cur = p
  for (let hops = 0; ; ) {
    try {
      const real = realpathSync.native(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch {
      try {
        if (hops < 40 && lstatSync(cur).isSymbolicLink()) {
          hops++
          cur = resolve(dirname(cur), readlinkSync(cur))
          continue
        }
      } catch { /* missing: walk up */ }
      const up = dirname(cur)
      if (up === cur) return p
      tail.push(basename(cur))
      cur = up
    }
  }
}
// The key every protected-path comparison uses, in the file-tool AND the Bash branch:
// the nameForms() of the real path. Two keys are the same path if any form matches its
// counterpart (sameKey); a path is under a directory the same way (underKey).
export function pathKey(p) {
  return nameForms(realDeep(p))
}
export function sameKey(a, b) {
  return a.some((f, i) => f === b[i])
}
export function underKey(a, dir) {
  return a.some((f, i) => f === dir[i] || f.startsWith(dir[i] + '/'))
}

// Does a native file-tool call target the allowlist, store/extra-hooks.json or a script
// under local-hooks/? `allowlistPath` is the real file this install's egress-gate reads;
// tests pass a tmp one. EVERY comparison here reads every nameForms() form: the filesystem may
// be case-insensitive (review #2001), and on a case-sensitive one the extra denial is a
// look-alike name a sub-agent has no business writing either.
export function fileToolTargetsAllowlist(toolInput, allowlistPath = DEFAULT_ALLOWLIST_PATH, cwd = process.cwd()) {
  const raw = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
  if (!raw) return false
  const forms = nameForms(raw)
  if (forms.some((f) => PROTECTED_BASENAMES.has(basename(f)))) return true
  if (forms.some((f) => /(^|\/)local-hooks(\/|$)/i.test(f))) return true
  // Fork addition: the egress-allowlist history directory needs the same coverage upstream's
  // rewrite gives local-hooks -- upstream has no concept of this dir at all.
  if (forms.some((f) => new RegExp(`(^|/)${HISTORY_DIRNAME}(/|$)`, 'i').test(f))) return true
  const real = pathKey(resolve(cwd, expandHome(raw)))
  if (real.some((f) => PROTECTED_BASENAMES.has(basename(f)))) return true
  if (underKey(real, pathKey(join(dirname(allowlistPath), '..', 'local-hooks')))) return true
  if (underKey(real, pathKey(join(dirname(allowlistPath), HISTORY_DIRNAME)))) return true
  return sameKey(real, pathKey(allowlistPath))
}

// Split a compound command into individual simple commands, so a token in one
// segment cannot trip a check anchored in another (e.g. `cat store && cp a b`).
// Line-continuations (backslash-newline) are collapsed FIRST so a single command
// continued across lines stays ONE segment (this is what keeps the
// tmux\<newline>send-keys vector closed); only real separators split.
//
// KNOWN LIMITATIONS (accepted, defense-in-depth -- the runtime tool-deny is the
// primary guard, this Bash hook is a second layer; a sub-agent is not adversarial
// to its own gate, it just must not casually self-pace):
//   - Not quote-aware: a separator INSIDE quotes (e.g. a commit message
//     `git commit -m "fix; crontab -r"`) splits and could false-deny. Rare
//     enough (the quoted ; must be immediately followed by a blocked binary at a
//     segment start) that a full shell-tokenizer is not warranted here.
//   - A $(...) or backtick substitution that assigns a scheduler result
//     (`X=$(crontab -)`, `X=`crontab -``) is caught by SCHEDULER_RX's boundary
//     anchor, which now includes both `(` and the backtick.
//   - Code piped into a shell (`echo ... | sh`) is not decided.
//   - Code run by another interpreter (`python3 -c`, `node -e`) is not decided.
export function splitSegments(command) {
  return String(command ?? '')
    .replace(/\\\r?\n/g, ' ')
    .split(/&&|\|\||[;&|]|\r?\n/)
    // trim so a leading-separator segment (" at now") anchors at ^ correctly
    .map((s) => s.trim())
}

// Split like splitSegments, but ONLY on separators the shell would actually
// treat as separators -- never on one that sits inside a quoted string or a
// heredoc body. Returns null when the quoting cannot be resolved with
// confidence, and every caller must then fall back to the naive splitter.
//
// WHY THIS EXISTS (measured 2026-08-05, five denials in one morning -- three
// mine, two taric's): splitSegments is not quote-aware, so PROSE can manufacture
// a command position that never existed. All five denials had the same cause: a
// grep pattern quoted inside an inter-agent message,
//   Minta: stop.sh <bar> launchctl <bar> com.janna.dashboard
// The `<bar>` split it, the middle piece trimmed down to the bare word
// `launchctl`, and SCHEDULER_RX's end-of-segment branch reads a bare `launchctl`
// as a real (interactive) invocation -- correctly, for a real command line.
// Nothing was scheduled; five messages simply never went out. From outside, a
// hard-gate denial is indistinguishable from an agent that stayed silent.
//
// The route decided it: the SAME text passes as `curl -d '<json>'` (the payload
// is blanked by stripDataPayloads) and is denied when sent from a python
// heredoc, which has no -d argument to blank. Choosing how to send a message
// had quietly become a security decision. stripDataPayloads' own comment names
// this false-positive class as its target -- it is implemented for exactly one
// route, so the gap is unfinished work, not an oversight.
//
// SCOPE, and this is the part that matters: the result feeds ONLY the anchored
// scheduler check. The unanchored patterns (tmux+send-keys, nohup+claude,
// claude+/loop) keep scanning naive segments, quoted regions included, because
// they do NOT depend on a command position that prose can fake -- and because
// measurement showed the naive scan is what catches a real
// `subprocess.run(['tmux','send-keys',...])` hidden in a heredoc body. Handing
// them quote-aware segments would have removed the detection of the very
// incident vector this gate was built for, under the banner of a structural fix.
//
// FAIL-CLOSED in three places, because "could not parse" must mean "scan more",
// never "scan less":
//   - unterminated quote or heredoc -> null (caller uses the naive split)
//   - a double-quoted region containing $(...) or a backtick -> null; the shell
//     runs what is inside, so a `;` in there IS a real separator
//   - a heredoc with an UNQUOTED tag whose body contains $(...) or a backtick
//     -> null, same reason (an unquoted tag expands the body)
// NOTE ON THE SHAPE OF THIS FIX. The first attempt made the SEGMENTER
// quote-aware and left the regexes alone. It failed one corpus case:
//   echo 'grep: foo <bar> crontab <bar> bar'
// stayed denied, because SCHEDULER_RX carries its OWN boundary anchor
// (SCHED_BOUNDARY includes the bar), so it re-finds a command position INSIDE a
// segment. Keeping the quoted text in the segment at all was the mistake. The
// `launchctl` cases passed only by luck -- LAUNCHCTL_SUBCOMMAND's lookahead
// happened to reject the following bar. So the primitive is not "split more
// carefully", it is "the inert text must not be there": mask it out, then let
// the existing splitter and regexes run unchanged on what remains.
// `heredocs` (optional): when an array is passed, every heredoc the scan resolved
// is pushed onto it as { opStart, bodyStart, bodyEnd, end, quotedTag } in the coordinates
// of the continuation-joined source (which has the same length as the returned
// mask). shellSegments uses it to hand a heredoc body back to the command that
// owns it; the scan itself is unchanged.
// Index of the `)` closing a `$(` whose body starts at `from`, or -1. Quotes
// and nested substitutions inside the body are skipped as bash reads them, so
// `"$(grep -o '"x": "[^"]*"' f)"` closes where bash closes it.
function substEnd(src, from) {
  let depth = 1
  for (let k = from; k < src.length; k++) {
    const c = src[k]
    if (c === '\\') { k++; continue }
    if (c === "'") { const e = src.indexOf("'", k + 1); if (e === -1) return -1; k = e; continue }
    if (c === '"') { const e = dquoteEnd(src, k + 1); if (e === -1) return -1; k = e; continue }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return k
  }
  return -1
}
// Index of the `"` closing a double-quoted string whose body starts at `from`.
function dquoteEnd(src, from) {
  for (let k = from; k < src.length; k++) {
    const c = src[k]
    if (c === '\\') { k++; continue }
    if (c === '"') return k
    if (c === '$' && src[k + 1] === '(') { const e = substEnd(src, k + 2); if (e === -1) return -1; k = e; continue }
    if (c === '`') { const e = src.indexOf('`', k + 1); if (e === -1) return -1; k = e; continue }
  }
  return -1
}

export function maskInertLiterals(command, heredocs, lenient = false, comments = null) {
  const src = String(command ?? '').replace(/\\\r?\n/g, ' ')
  let cur = ''
  let i = 0

  // Inert regions collapse to spaces: the text is gone, and with it every
  // separator inside it -- which is precisely what prose was faking.
  const blank = (s) => ' '.repeat(s.length)

  while (i < src.length) {
    const c = src[i]

    // backslash escape outside quotes: consumes the next character
    if (c === '\\' && i + 1 < src.length) { cur += src.slice(i, i + 2); i += 2; continue }

    // heredoc: <<TAG / <<-TAG / <<'TAG' / <<"TAG"
    const here = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_]\w*))/.exec(src.slice(i))
    if (here) {
      const tag = here[1] ?? here[2] ?? here[3]
      const quotedTag = here[1] != null || here[2] != null
      const opStart = i
      cur += here[0]
      i += here[0].length
      // the body starts after the rest of THIS line
      const nl = src.indexOf('\n', i)
      if (nl === -1) return null // heredoc announced but no body -> cannot resolve
      cur += src.slice(i, nl + 1)
      i = nl + 1
      // find the terminator line (leading tabs allowed for <<-)
      const endRx = new RegExp(`^[ \\t]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm')
      const rel = endRx.exec(src.slice(i))
      if (!rel) return null // unterminated heredoc
      const body = src.slice(i, i + rel.index)
      if (!quotedTag && !lenient && /\$\(|`/.test(body)) return null // unquoted tag expands the body
      cur += blank(body) + rel[0]
      if (Array.isArray(heredocs)) heredocs.push({ opStart, bodyStart: i, bodyEnd: i + rel.index, end: i + rel.index + rel[0].length, quotedTag })
      i += rel.index + rel[0].length
      continue
    }

    if (c === "'") { // literal until the next ' -- a backslash is NOT special here
      const end = src.indexOf("'", i + 1)
      if (end === -1) return null
      cur += blank(src.slice(i, end + 1)); i = end + 1; continue
    }

    if (c === '$' && src[i + 1] === "'") { // ANSI-C: \' does escape
      let j = i + 2
      while (j < src.length && src[j] !== "'") { j += src[j] === '\\' ? 2 : 1 }
      if (j >= src.length) return null
      cur += blank(src.slice(i, j + 1)); i = j + 1; continue
    }

    if (c === '"') {
      let j = i + 1
      if (lenient) { j = dquoteEnd(src, i + 1); if (j === -1) return null } // nested $( ... ) understood
      else while (j < src.length && src[j] !== '"') { j += src[j] === '\\' ? 2 : 1 }
      if (j >= src.length) return null
      const inner = src.slice(i + 1, j)
      if (!lenient && /\$\(|`/.test(inner)) return null // may run a command -> not inert
      cur += blank(src.slice(i, j + 1)); i = j + 1; continue
    }

    // GATECOMMENTQUOTE1104: an unquoted # at a word start comments out the rest of the line. Its text is inert, and a
    // quote character in it must not pair with one on a later line: it did, so a later line read as quoted text and a
    // command there was never judged. A word start is the line start or after whitespace, ; & or | (not after `(`:
    // zsh's `*(#qD)` is a glob qualifier). A comment holding a command substitution or a backtick: not resolved here
    // (null, the caller reads more, not less). `comments` (optional) receives each comment's { start, end }.
    // After `(` or `)` a # comments out the line in bash and zsh too (a subshell, `$(`), but zsh's EXTENDED_GLOB
    // reads `(#i)...` and `(...)#` as glob syntax: not resolved here (null, the whole command is read). Only a `(`
    // that follows a glob character in the same word stays a qualifier (`*(#qD)`).
    if (c === '#' && i > 0 && (src[i - 1] === ')' || (src[i - 1] === '(' && !/[*?\]]/.test(src[i - 2] ?? '')))) return null
    if (c === '#' && (i === 0 || /[\s;&|]/.test(src[i - 1]))) {
      const nl = src.indexOf('\n', i)
      const end = nl < 0 ? src.length : nl
      const body = src.slice(i, end)
      if (/\$\(|`/.test(body)) return null
      if (Array.isArray(comments)) comments.push({ start: i, end })
      cur += blank(body); i = end; continue
    }

    cur += c; i++
  }
  return cur
}

// Collects the text of every heredoc BODY in the command (card 46c4ad4a, Cybered's finding on
// 4638c14c). maskInertLiterals above blanks these to nothing FOR THE ANCHORED SCHEDULER CHECK --
// this is the counterpart that surfaces them instead, for the UNANCHORED scheduler scan
// specifically (see its call site). Mirrors maskInertLiterals' own heredoc-tag matching (this
// file already accepts each function having its own narrowly-scoped heredoc walk -- see
// stripHeredocDataPayloads below -- rather than a shared state machine multiple call sites would
// have to agree on). Best-effort: an unterminated heredoc or one with no body yet simply stops
// collecting further bodies, matching this file's fail-open-on-parse, fail-closed-on-content
// stance (the naive/anchored checks elsewhere still cover whatever this could not resolve).
export function extractHeredocBodies(command) {
  const src = String(command ?? '').replace(/\\\r?\n/g, ' ')
  const bodies = []
  let i = 0
  while (i < src.length) {
    const here = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_]\w*))/.exec(src.slice(i))
    if (!here) { i++; continue }
    const tag = here[1] ?? here[2] ?? here[3]
    i += here[0].length
    const nl = src.indexOf('\n', i)
    if (nl === -1) break // heredoc announced but no body yet
    i = nl + 1
    const endRx = new RegExp(`^[ \\t]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm')
    const rel = endRx.exec(src.slice(i))
    if (!rel) break // unterminated
    bodies.push(src.slice(i, i + rel.index))
    i += rel.index + rel[0].length
  }
  return bodies
}

// Blank out curl/HTTP DATA-PAYLOAD arguments before self-pace matching. A -d /
// --data body is data sent over the wire, NEVER a shell invocation, so a trigger
// token that only appears INSIDE the payload must not false-deny. The classic
// false-positive: an /api/messages inter-agent dispatch (a legit peer message in
// a green, operator-authorised review-loop) whose JSON body happens to mention
// "/api/schedules", "tmux send-keys", "scheduled_tasks.json" or "/loop" -- pure
// text, not an invocation. Only PROVABLY-LITERAL payloads are stripped:
// single-quoted '...', ANSI-C $'...', and double-quoted "..." WITHOUT
// $(...)/backtick. A payload that can run a command substitution (double-quoted
// with $(...) / backticks) is left intact so a real command-substitution payload
// is not blanked. Such a payload is then still denied by SCHEDULER_RX, whose
// boundary anchor recognises both `$(` and the backtick as a command boundary,
// so a scheduler binary inside either substitution form is caught. The data FLAG
// itself is kept, so HTTP-write detection (-d /
// --data) is unchanged; the URL and method args live OUTSIDE the payload, so a
// real WRITE to /api/schedules is still denied.
//
// Quote classes match BASH parsing, not C. Inside a plain '...' a backslash is
// LITERAL and the FIRST following ' always closes the string, so the class is
// '[^']*'. A C-style '(?:[^'\\]|\\.)*' would treat \' as an escaped quote and
// scan PAST bash's real closing quote -- e.g. `curl -d 'x\' ; crontab -r` would
// blank the out-of-band `; crontab -r` and let a real self-pace command slip.
// ANSI-C $'...' DOES process \', so that branch keeps the \\. escape form; "..."
// keeps it too (backslash is special inside bash double quotes).
// Human prose in a command-argument position is DATA, not commands. The heredoc
// fix closed one wrapper; this closes the rest of the family: a PR body, a PR
// comment, a release note. The failure mode is identical -- a sentence like
// "runs at the same time" reads as the `at` scheduler at a segment start, and
// the better the prose, the likelier it contains words like at / cron /
// schedule. Same literal-only rule as the other strippers: a double-quoted
// value with $( or ` may substitute, so it is left alone.
const PROSE_FLAGS = String.raw`--body|--message|--notes|--title|--subject|-b|-m|-t`

export function stripProseArguments(seg) {
  const s = String(seg ?? '')
  // Scoped to the tools these prose flags were written for: gh, git, glab (a PR
  // body, a PR comment, a release note). A short flag means different things to
  // different binaries (`tar -t`, `cut -b`, `sort -t`), so blanking it on an
  // unrelated tool would hide real data from the gate (PR #770 review, Szotasz).
  // Same coarse command-word guard as stripGitCommitMessages just below.
  if (!/\b(?:gh|git|glab)\b/i.test(s)) return s
  return s.replace(
    new RegExp(String.raw`((?:^|\s)(?:${PROSE_FLAGS})(?:\s+|=))('[^']*'|\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")`, 'gi'),
    (full, flag, arg) => {
      const dq = arg.startsWith('"')
      if (dq && (arg.includes('$(') || arg.includes('`'))) return full
      return flag + (dq ? '""' : "''")
    },
  )
}

export function stripDataPayloads(seg) {
  return String(seg ?? '').replace(
    /((?:^|\s)(?:-d|--data(?:-(?:raw|binary|ascii|urlencode))?)(?:\s+|=))('[^']*'|\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gi,
    (full, flag, arg) => {
      const dq = arg.startsWith('"')
      if (dq && (arg.includes('$(') || arg.includes('`'))) return full // may substitute -> keep
      return flag + (dq ? '""' : "''") // literal payload -> blank the content
    },
  )
}

// Blank a heredoc body that feeds curl's OWN `-d @-` / `--data-binary @-` stdin-read
// (card ce159d2b's sibling, 4638c14c; incidents msg 8746/8796/8881 -- three denials in
// one day, all mid security-report). The fleet builds long, accented JSON payloads with
// `python3 - <<'PY' | curl ... -d @- ...` to dodge curl's own UTF-8/quoting traps
// (stripDataPayloads' own header names this exact gap: exempted for `-d '...'`, not for
// a payload PRODUCED via heredoc). splitSegments splits on bare newlines, so each LINE
// of the heredoc body becomes its own "segment" before any of this runs -- a report
// LINE that merely mentions "tmux send-keys" as prose reads as a real invocation.
//
// WHY THIS IS SAFE WHERE maskInertLiterals' heredoc-blanking deliberately is NOT
// (see that function's header, "founding incident" 2026-08-05): its blanking is scoped
// OFF the unanchored checks on purpose, because a heredoc feeding an INTERPRETER
// (`python3 -`, `bash`, `sh`) is CODE -- a real `subprocess.run(['tmux','send-keys'])`
// can hide inside it, indistinguishable by text alone from an inert string literal.
// This function does the opposite of "exempt heredocs generally": it ONLY blanks a
// heredoc whose OWN redirect feeds curl's `-d @-`-shaped stdin-read, i.e. a heredoc
// curl reads and SENDS as HTTP body bytes -- curl never executes what it is given as
// -d/--data, so there is no code path through this heredoc that could run tmux/cron/
// claude at all. A `python3 - <<PY ... PY | curl -d @-` PIPELINE is NOT this shape --
// python3, not curl, reads that heredoc as its OWN program, so it stays fully scanned
// (unfixed, on purpose; flagged in the card's REVIEW rather than guessed at).
//
// PER-HEREDOC, NOT WHOLE-COMMAND: the check is scoped to the text SINCE THE LAST
// command boundary (`;`, `&`, `|`, or a bare newline -- the same separators
// splitSegments treats as boundaries), not "does -d @- appear ANYWHERE in the
// command". A whole-command check would ALSO blank the python3-heredoc-piped-into-
// curl shape above (curl's `-d @-` sits AFTER the pipe, so it technically appears in
// the same command STRING) -- exactly the interpreter-executed heredoc this function
// must NOT touch. Scoping to "since the last boundary" means a preceding `python3 -`
// with no `-d @-` in ITS OWN span leaves that heredoc fully exposed to the scan,
// while `curl ... -d @- <<TAG` (same simple command, no boundary in between) blanks.
//
// SECURITY REGRESSION FOUND BY CYBERSEC BEFORE LANDING (card 4638c14c, NO-GO on
// commit 3e5fe07, fixed here): the boundary span was checked ONLY for the `-d @-`
// FLAG SHAPE, never for the simple command actually BEING curl. `python3 - -d @-
// <<'PY' ... PY` has "-d @-" sitting in python3's own (ignored) argv, matched
// CURL_STDIN_DATA_RX, and blanked a heredoc body that python3 -- not curl --
// genuinely EXECUTES as a program, hiding a real tmux/scheduler call from the
// unanchored scan (deny:false on a live payload proving it). CURL_LEADING_RX now
// pins the span's OWN leading binary to curl (mirroring SCHED_PREFIX's wrapper
// handling below, so `sudo curl ...` / `env curl ...` / `/usr/bin/curl ...` still
// count); `feedsCurlStdin` requires BOTH the leading-curl match AND the flag shape,
// so a decoy `-d @-` sitting in some OTHER binary's own argv can no longer curl-y
// launder a heredoc it does not read as its data.
export const CURL_LEADING_RX = new RegExp(
  String.raw`^\s*(?:(?:[A-Za-z_]\w*=\S*|sudo|env|command|exec|nice|builtin|time)\s+)*${PATH_PREFIX}curl\b`,
  'i',
)
const CURL_STDIN_DATA_RX = /(?:^|\s)(?:-d|--data(?:-(?:raw|binary|ascii))?)(?:\s+|=)@-(?=\s|$)/i
// DECOY-ALONGSIDE-REAL-FLAG BYPASS (card 0f7f7fe9, Cybersec INFO on c7401c5f comment #16876):
// CURL_STDIN_DATA_RX only asks "does `-d @-`/`--data... @-` appear ANYWHERE in the owner span" --
// it says nothing about whether that flag is the ONE that actually consumes the heredoc's stdin.
// `curl -d @- -K - <<'CFG' ... CFG` matches it (the literal text `-d @-` is right there), but curl
// parses `-K`/`--config` and consumes stdin as CONFIG DIRECTIVES (url=/request=/data=@file -- a
// complete outbound send curl assembles itself, exactly the SEND_CONFIG shape
// stdin-consumer-list-narrowness.test.ts already proved dangerous for `-K -` ALONE, card 0ecff3ae)
// before it ever reaches the deferred `-d @-` data-read -- so the REAL consumer of the body is the
// config parser, not the harmless data flag whose presence is being read as proof of safety. Measured
// live: `curl -d @- -K - <<'CFG'` with a `url = "https://api.resend.com/emails" / data = "{}"` body
// blanked the body and passed both email-send-gate.mjs and self-pace-gate.mjs as allow. Same class as
// 4638c14c (a flag SHAPE match standing in for "this command is safe"), just reachable this time
// through a second REAL flag on the correctly-identified curl binary, not a decoy binary. Fix: the
// curl branch also requires the ABSENCE of a stdin-fed config flag -- the same `-K -`/`--config -`/
// `--config=-` shape OPTION_CONSUMERS already pins as "reads OPTIONS, not data" in that test file.
//
// ROUND 2 (QA FAIL on the round-1 fix, same card 0f7f7fe9): the round-1 regex only matched `-K`/
// `--config` with a SEPARATOR (space or `=`) before the trailing `-`. curl's getopt-style short
// option syntax also accepts an ATTACHED value with NO separator at all -- `-K-` -- and real curl
// 8.18.0 confirms `curl -K- < file` and `curl -K - < file` are IDENTICAL (both read config
// directives from stdin); QA proved `curl -d @- -K- <<'CFG'` still passed as allow. Re-deriving
// from curl's actual short-option grammar (not just the one reported shape) surfaced a second,
// same-class hole while building the fix: curl also clusters boolean short flags onto the same
// token as a value-taking one (`-sK-` behaves exactly like `-s -K -`), which a bare `-K-` match
// (anchored to start only at a preceding space) does not catch either. Both are closed here in one
// pass so a third round doesn't have to rediscover the same grammar. `--config-` (no separator) and
// `-K=-` are confirmed NOT valid curl syntax (curl errors before reading anything) -- deliberately
// left unmatched/matched respectively per the measurements in this card's test file, since a
// non-match here only means "stays scanned as ordinary content," never "treated as safe."
const CURL_CONFIG_STDIN_RX = /(?:^|\s)(?:-[A-Za-z]*K-|-K(?:\s+|=)-|--config(?:\s+|=)-)(?=\s|$)/i
// ROUND 3 (Cybered NO-GO, same card 0f7f7fe9): rounds 1-2 closed curl's OWN getopt grammar (attached,
// clustered, separated, `=`) but CURL_CONFIG_STDIN_RX still runs on the RAW owner-span text, before
// shell quote-removal. Any quoting or backslash-escaping around the flag survives byte-for-byte in
// that raw text and breaks the regex while curl (which sees the argv AFTER the shell removes it)
// still reads stdin as config. Live-confirmed with real curl 8.18.0: `"-K" -`, `-"K" -`, `'-K' -`,
// `--"config" -` and `\-K -` all resolve to the identical argv as the already-closed `-K -`, and
// `heredocIsStdinDataSink` returned true (safe to blank) on every one of them pre-fix -- an end-to-end
// gateDecision() on a real api.resend.com send-config heredoc came back allow:true through each.
//
// Per this file's own standing lesson (`build-an-enumeration-from-the-grammar-not-from-the-patch`),
// the fix is not a sixth regex alternative for a sixth quoting spelling -- it is closing the AXIS:
// the flag is checked on the raw span AND on a de-quoted view of the same span, so no future spelling
// of "the same bytes, minus shell quoting" needs its own round. `dequoteCurlSpan` below undoes single
// quotes, double quotes, `$'...'` (via the SAME `readAnsiC` decoder `unquoteWord` already uses -- not
// a second decoder), `$"..."` (locale-quoting, bash manual 3.1.2.5 -- Cybersec r4 NO-GO: this round's
// own "the four mechanisms" framing missed this fifth one, and `curl -d @- $"-K" -` bypassed to
// allow:true pre-fix, 56/245 grammar-derived cases, all this one mechanism, 0 others) and a bare
// backslash-escape, exactly the way bash's own word expansion would.
//
// SCOPED ON PURPOSE: this only widens the CONFIG-FLAG check (the one axis a decoy attacker benefits
// from hiding). `CURL_LEADING_RX` and `CURL_STDIN_DATA_RX` are left reading the raw span -- an
// attacker who quotes the curl binary name or the `-d @-` decoy only defeats their OWN exemption
// (the heredoc stays scanned either way), so there is no bypass incentive on those two axes and no
// reason to touch code this file's history says stays safer the less it moves per round.
//
// ACCEPTED TRADE-OFF, same direction as the pre-existing `-oK-` false positive QA already pinned:
// de-quoting can also unwrap an UNRELATED quoted argument that merely CONTAINS the text `-K -` (e.g.
// a quoted header value), causing a legitimate `-d @-` send to stay scanned instead of being blanked.
// That is over-caution, not a bypass -- the body still gets scanned normally, nothing is silently
// allowed -- and is pinned as a test below so it stays a deliberate choice rather than a surprise.
//
// OUT OF SCOPE, NOT TOUCHED: `GIT_STDIN_MSG_RX` (`-F -`/`--file -`) reads the same kind of raw span
// and is plausibly reachable by the identical quoting trick (`git commit "-F" -`) -- flagged in this
// card's REVIEW as a follow-up, not fixed here, because Cybered's NO-GO and this round's live repro
// are both curl-only and a git-side change would be unreviewed scope creep in a security-critical file.
function dequoteCurlSpan(span) {
  const src = String(span ?? '')
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') {
      const n = src[i + 1]
      if (n === undefined) { out += c; i++; continue }
      out += n
      i += 2
      continue
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1)
      if (j === -1) { out += src.slice(i + 1); break }
      out += src.slice(i + 1, j)
      i = j + 1
      continue
    }
    if (c === '$' && src[i + 1] === "'") {
      const [text, next] = readAnsiC(src, i + 2)
      out += text
      i = next
      continue
    }
    // `$"..."` (locale-quoting): same body-parsing rules as a plain `"..."` (bash strips the `$`
    // and translates the string at runtime, but the byte content curl/git ultimately see is
    // identical) -- skip just the `$` and let the existing `"` branch below do the rest.
    if (c === '$' && src[i + 1] === '"') { i += 1; continue }
    if (c === '"') {
      let j = i + 1
      let body = ''
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\') { body += src[j + 1] ?? ''; j += 2; continue }
        body += src[j]; j++
      }
      out += body
      i = j + 1
      continue
    }
    out += c
    i++
  }
  return out
}
// SECOND STDIN-DATA SHAPE: `git commit -F -` (card 0229c844). Same class as curl's `-d @-`, found
// the same way -- twice, mid-report: a commit message that DESCRIBED a scheduling primitive was
// denied, while the identical text passed once written to a file and given as `-F <file>`. Which
// way an agent chooses to hand git its message had become a security decision, and the workaround
// (write the prose to a temp file first) makes the record no safer, only more roundabout.
//
// Safe for exactly the reason the curl branch is: git reads these bytes as a MESSAGE and never
// executes them. `git commit -F -` cannot run tmux/cron/claude no matter what the body says, so
// blanking removes no detection -- unlike a heredoc feeding python3/bash, which stays fully scanned.
// The same three guards still apply and are the load-bearing part: the span's OWN leading binary
// must be git (a decoy `-F -` in some other argv launders nothing, per Cybersec's 4638c14c
// finding), the subcommand must be one that takes a message file, and an unquoted tag whose body
// can command-substitute is left intact because bash expands it before git ever sees it.
export const GIT_LEADING_RX = new RegExp(
  String.raw`^\s*(?:(?:[A-Za-z_]\w*=\S*|sudo|env|command|exec|nice|builtin|time)\s+)*${PATH_PREFIX}git\b`,
  'i',
)
// commit/tag/notes are the subcommands that read a message from a file; `-F` means something else
// entirely elsewhere in git (e.g. `git branch -F` does not exist, but `git grep -F` is fixed-string
// matching), so the subcommand check is what keeps this from becoming a general `-F -` exemption.
const GIT_MSG_SUBCMD_RX = /(?:^|\s)(?:commit|tag|notes)(?:\s|$)/i
// -F-, -F -, --file -, --file=-
const GIT_STDIN_MSG_RX = /(?:^|\s)(?:-F\s*-|--file(?:\s+|=)-)(?=\s|$)/

// The SAME two-shape exemption stripHeredocDataPayloads's callback decides with, extracted so a
// second consumer (email-send-gate.mjs, card c7401c5f) can ask the identical question about an
// owner span without redefining curl's/git's stdin-data shape a second time. True only for curl's
// OWN `-d @-`/`--data-binary @-`-shaped stdin read or git's OWN `commit|tag|notes -F -` message
// read -- the two shapes that are proven to never execute what they are given, see the CURL_LEADING_RX
// and GIT_LEADING_RX headers above for the incidents that pinned each guard individually. The curl
// branch also requires the ABSENCE of `-K -`/`--config -`/`--config=-` (CURL_CONFIG_STDIN_RX, card
// 0f7f7fe9) -- a `-d @-` shape match proves nothing about who actually reads the heredoc's stdin when
// a real stdin-config flag sits in the same span; see that regex's header for the measured bypass.
// The config check runs on BOTH the raw span and its de-quoted view (`dequoteCurlSpan`, round 3,
// same card) -- see that function's header for why only this one axis needs it.
export function heredocIsStdinDataSink(ownerSpan) {
  const curl =
    CURL_LEADING_RX.test(ownerSpan) &&
    CURL_STDIN_DATA_RX.test(ownerSpan) &&
    !CURL_CONFIG_STDIN_RX.test(ownerSpan) &&
    !CURL_CONFIG_STDIN_RX.test(dequoteCurlSpan(ownerSpan))
  const git =
    GIT_LEADING_RX.test(ownerSpan) && GIT_MSG_SUBCMD_RX.test(ownerSpan) && GIT_STDIN_MSG_RX.test(ownerSpan)
  return curl || git
}
// Skip a balanced parenthesised run starting AT `start` (which must index a `(`), returning the
// index just past its matching `)`. Quoting is honoured, because a `)` inside '...' closes nothing.
// Used by the two constructs the walker consumes WHOLE rather than treating as command contexts.
function skipBalancedParens(src, start) {
  let j = start
  let depth = 0
  while (j < src.length) {
    const ch = src[j]
    if (ch === '\\') { j += 2; continue }
    if (ch === "'") { const k = src.indexOf("'", j + 1); j = k === -1 ? src.length : k + 1; continue }
    if (ch === '(') { depth++; j++; continue }
    if (ch === ')') { depth--; j++; if (depth === 0) return j; continue }
    j++
  }
  return src.length
}

// Skip a `${ ... }` PARAMETER EXPANSION whole, returning the index just past its closing `}`.
// Cybered's sixth-round finding: the walker gained quoting awareness but not bash-grammar awareness,
// and a parameter expansion may carry an UNQUOTED `)` in its default or replacement part
// (`${x:-)}`, `${x/a/)}`) -- which the walker then read as a closer and used to pop a frame bash
// never opened, dropping the boundary back onto the outer curl. All three reported shapes were
// measured executing from inside the blanked body.
//
// Nesting is depth-handled rather than "to the first `}`", because `${x:-$(true))}` puts a REAL
// substitution inside the braces: that `$( )` still has to be consumed as a unit, while the brace's
// OWN `)` must not pop anything. Ending this scan too LATE is fail-closed (a heredoc inside the
// braces is then simply left scanned); ending too EARLY is the bug being fixed, so every construct
// that can carry a `}` is skipped rather than counted through.
function skipParamExpansion(src, start) {
  let j = start + 2 // past `${`
  let depth = 1
  while (j < src.length) {
    const ch = src[j]
    if (ch === '\\') { j += 2; continue }
    if (ch === "'") { const k = src.indexOf("'", j + 1); j = k === -1 ? src.length : k + 1; continue }
    if (ch === '`') { const k = src.indexOf('`', j + 1); j = k === -1 ? src.length : k + 1; continue }
    if (ch === '$' && src[j + 1] === '{') { depth++; j += 2; continue }
    if (ch === '$' && src[j + 1] === '(') { j = skipBalancedParens(src, j + 1); continue }
    if (ch === '}') { depth--; j++; if (depth === 0) return j; continue }
    j++
  }
  return src.length
}

// `case`, `in` and `esac` are RESERVED WORDS, and a case PATTERN's `)` is a separator, not a
// closer (Cybersec F-8). Recognition has to be strict rather than generous: over-recognising the
// keyword is NOT fail-closed, because the pattern rule moves the boundary FORWARD, and an attacker
// who gets a fake pattern recognised gets to choose where the next span starts. `python3 - $(: case
// in x) curl -d @- <<'PY'` is a real bash command where `case` is an argument to `:` -- treating it
// as the keyword would blank a body python3 owns. So the keyword counts only in COMMAND POSITION.
const CASE_KEYWORD_RX = /^(?:case|in|esac)(?![\w-])/
// Everything that may stand between the START of a simple command and the command itself. Bash runs
// the command AFTER these, so the span a heredoc is measured over starts past them. This is also what
// makes the command-position test above work after `then`/`do`, and it removes a standing false
// positive: `for f in a b; do curl ... -d @- <<'JSON'` measured its span from `do`, failed the
// leading-binary check, and denied a legitimate payload. `for`/`select`/`case` are NOT here: the word
// after those is a variable name or a subject, not a command.
//
// ONE alternation on purpose. Cybered's round-9 NO-GO found `coproc` and `function NAME` missing from
// the earlier keyword-only list, and measurement on top of that report found eight more live shapes in
// the same family -- all of them the same idea ("what establishes command position") kept in a second
// place. The set below is enumerated from the BASH GRAMMAR and each member was validated with `bash -n`;
// the words that FEEL like they belong but are not reserved (`sudo`, `command`, `exec`, `env`, `nice`,
// a `FOO=1` assignment, a leading redirection) are all syntax errors in front of a compound command, so
// they are deliberately absent -- a walker ALLOW on a string bash refuses to parse is not a bypass.
//
// Over-recognition here is NOT fail-closed: the rule moves the boundary FORWARD, so a forged member
// would let an attacker choose where the next simple command starts. Hence every alternative is
// anchored at command position by the caller, and the two that can swallow a following WORD are
// pinned to bash's own rule for when that word is a name rather than the command:
//
//   * `coproc [NAME] command` -- NAME is a name only when a COMPOUND command follows it. In
//     `coproc python3 curl -d @- <<'PY'` the command is SIMPLE, so bash takes `python3` as the command
//     word; consuming it as a name would hand the span to the curl standing behind it and blank a body
//     python3 runs.
//   * `function NAME [()]` / the POSIX `NAME ()` form -- both require the compound-command opener
//     (`{` or `(`) to actually be there. `{` was already listed, but the `function NAME ` in front of it
//     left the boundary un-advanced, so the `{` itself then failed the command-position test.
//
// A function BODY, and the command after `coproc [NAME]`, are the SAME production in bash's grammar
// (parse.y `shell_command`): a COMPOUND command, never a simple one. That set is written once, below,
// and reused by all three alternatives that need it -- the first draft of this fix listed only `{`
// and `(`, the two forms one actually writes, and mutation testing separated it immediately:
// `f() case x in x) python3 <<'PY' ... esac` and `function f case ...` are valid definitions whose
// body IS the case statement, so the walker still lost the boundary on both. The members below come
// from the production and each was validated with `bash -n`; `function` is NOT among them (a nested
// definition is a syntax error there), and neither is a simple command -- which is exactly what makes
// `coproc python3 curl -d @- <<'PY'` a coproc with NO name, leaving python3 as the command word.
//
// MEASURED, so the list is not mistaken for one that is fully pinned: only `{` and `case` change any
// verdict today. Mutation testing killed those two and left `(`, `[[`, `if`, `while`, `until`, `for`
// and `select` alive, and a 11232-shape differential sweep found ZERO valid-bash disagreements for
// each -- because every one of them reaches the inner command through a path that already resets the
// boundary (`(` opens a frame of its own; the loops and conditionals carry their own `; do` / `; then`;
// `[[ ]]` cannot contain a heredoc). The same sweep finds 65 / 26 / 42 disagreements when `case`, `{`
// or the whole coproc alternative is removed, so it is not a sweep that cannot detect. They stay in
// the list anyway: it is the grammar's production, and trimming it to whatever the walker happens to
// need today is how the round-9 finding got in.
const COMPOUND_OPENER = String.raw`(?:\{|\(|\[\[|(?:case|if|while|until|for|select)(?![\w-]))`
// The NAME slot -- for both function-definition syntaxes and for `coproc`.
//
// This started as a character class and was wrong three rounds running, each time on a different
// axis: identifier-only (round 10, `deploy-prod` and 24 others live), then the metacharacter set
// (`f{g`), then quoting (`coproc f""`). The reason it kept being wrong is that a bash WORD is not a
// character class at all. It is a sequence of runs, and four of those runs NEST: `$( )`, `${ }`,
// `$(( ))` and backticks. Cybersec reported 4 live shapes here; measuring the space found 10, and 6
// of them -- `f$(y $(z))`, `f$(echo $(echo))`, `` f$(echo `g`) ``, `` f`echo $(y)` ``, `f${u:-$(y)}`,
// `f$((0))` -- are out of reach of ANY single-level regex, which is what a wider character class
// would have been.
//
// So it is a scanner, reusing the depth-correct helpers this file already has for exactly these
// constructs. Ending the scan too LATE is the fail-closed direction here (the boundary lands further
// into the command, so the span starts at something that is not the outer curl); ending too EARLY is
// the bug, because the boundary then never leaves the NAME and the `case` behind it stops counting
// as command position.
//
// WHY THE NAME MATTERS AT ALL, given bash rejects most of these as identifiers: `coproc` validates
// its NAME after EXPANSION and quote removal, so `coproc f$(y) { ... }` really does start a coproc
// called `f`. The function forms do not expand (`f$(y)() { ... }` is "not a valid identifier"), but
// they share the scanner anyway -- one slot, one reader. Consuming a word bash then rejects costs
// nothing: that command does not run, so there is no payload to blank.
//
// Card 1fec67e9 (backend, live-profiled with --prof, not just theorized -- an earlier draft of this
// fix targeted the wrong line entirely): a dense run of literal backticks makes THIS function the
// O(n^2) driver of stripHeredocDataPayloads's DoS. Backtick is not a word terminator (by design, for
// the six nested shapes documented above), so the `c === '`'` branch below just keeps pairing
// backticks and continuing the loop -- for a run of n adjacent backticks it walks to the end of the
// WHOLE remaining run. matchCmdPrefix (the caller) gets invoked at roughly every other position
// across that same run (an artifact of the boundary push/pop ping-pong in stripHeredocDataPayloads,
// untouched by this fix), so the same near-full-length scan repeats ~n/2 times -- O(n^2) total.
// Profiled: n=32000 backticks, scanBashWord/matchCmdPrefix were >40% of total ticks.
//
// SCAN_BASH_WORD_MAX_LEN bounds a single call's work to a constant, which is what actually closes
// the DoS (O(n) calls x O(1) capped cost = O(n), not O(n) x O(n)). Chosen generously against the six
// real shapes this scanner exists for (all under 30 chars: `f$(y $(z))`, `` f`echo $(y)` ``, etc.) --
// no legitimate bash function/coproc NAME is anywhere near 1024 chars, so the cap changes the answer
// for exactly zero shapes bash itself could execute. Past the cap this returns -1 same as an
// unterminated quote/backtick a few lines below -- the file's own established "no answer" value for
// "this cannot be resolved as a word", not a new failure mode.
const SCAN_BASH_WORD_MAX_LEN = 1024
function scanBashWord(src, start) {
  let j = start
  while (j < src.length) {
    if (j - start > SCAN_BASH_WORD_MAX_LEN) return -1
    const c = src[j]
    if (c === '\\') { j += 2; continue }
    // ANSI-C $'...' (card 5c9c15c0, Cybered 84e31b40 round 11): a plain `indexOf("'", ...)` below
    // stops at the FIRST apostrophe, including an ESCAPED one (\') -- wrong only for this form,
    // where bash treats \' as a literal quote inside the string, not the terminator. Not exploitable
    // today (every NAME position this function is called for rejects an apostrophe outright before
    // the body ever runs, so a real `$'...'` word can never reach here as a NAME) -- fixed anyway for
    // the same reason ec20dd23 fixed the QUOTED_LITERAL_RX/unquoteWord copy of this exact blindness:
    // consistency now is cheaper than a live repro later. Reuses readAnsiC (the ONE decoder this file
    // already has) purely for its end-of-string index -- the decoded text itself is not needed here,
    // scanBashWord only ever returns a span.
    if (c === '$' && src[j + 1] === "'") { j = readAnsiC(src, j + 2)[1]; continue }
    if (c === "'") { const k = src.indexOf("'", j + 1); if (k === -1) return -1; j = k + 1; continue }
    if (c === '"') {
      j++
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      if (j >= src.length) return -1
      j++
      continue
    }
    if (c === '`') { const k = src.indexOf('`', j + 1); if (k === -1) return -1; j = k + 1; continue }
    // `$((`, `$(` and `${` all nest, and all three already have a depth-correct reader here.
    if (c === '$' && src[j + 1] === '(') { j = skipBalancedParens(src, j + 1); continue }
    if (c === '$' && src[j + 1] === '{') { j = skipParamExpansion(src, j); continue }
    // Bash METACHARACTERS are the only characters that end a word. `{` and `}` are not among them --
    // they are reserved words only when they stand alone -- which is why `f{g` is a legal name.
    if (c === ' ' || c === '\t' || c === '\n' || c === '|' || c === '&' || c === ';' ||
        c === '(' || c === ')' || c === '<' || c === '>') break
    j++
  }
  return j > start ? j : -1
}
const CMD_PREFIX_KEYWORD_RX = new RegExp(
  '^(?:' +
    String.raw`(?:if|then|elif|else|while|until|do|!|\{)(?=\s|$)` +
    String.raw`|time(?:[ \t]+-p)?(?:[ \t]+--)?(?=\s|$)` +
    String.raw`|coproc(?=\s|$)` +
    ')',
)
const COMPOUND_OPENER_RX = new RegExp('^' + COMPOUND_OPENER)
const WS_RX = /^[ \t]*/

// How far past `src[i]` the CURRENT simple command's prefix reaches, or -1 for "no prefix here".
// Three of the forms take a NAME, and a NAME needs the scanner rather than a class -- see above.
function matchCmdPrefix(src, i) {
  const rest = src.slice(i)
  const kw = CMD_PREFIX_KEYWORD_RX.exec(rest)
  if (kw) {
    let end = i + kw[0].length
    // `coproc [NAME] command`. The NAME is a name only when a COMPOUND command follows it: in
    // `coproc python3 curl -d @- <<'PY'` the command is SIMPLE, so bash takes `python3` as the
    // command word, and consuming it would hand the span to the curl standing behind it.
    if (kw[0] === 'coproc') {
      const ws = WS_RX.exec(src.slice(end))[0].length
      const w = ws > 0 ? scanBashWord(src, end + ws) : -1
      if (w !== -1) {
        const ws2 = WS_RX.exec(src.slice(w))[0].length
        if (ws2 > 0 && COMPOUND_OPENER_RX.test(src.slice(w + ws2))) end = w
      }
    }
    return end
  }
  // `function NAME [()] compound-command`
  const fkw = /^function[ \t]+/.exec(rest)
  if (fkw) {
    const w = scanBashWord(src, i + fkw[0].length)
    if (w !== -1) {
      const after = withOptionalEmptyParens(src, w)
      if (after !== -1) return after
    }
    return -1
  }
  // The POSIX `NAME () compound-command` form, with no `function` keyword.
  const w = scanBashWord(src, i)
  if (w !== -1 && w > i) {
    const after = withOptionalEmptyParens(src, w, true)
    if (after !== -1) return after
  }
  return -1
}

// Past optional whitespace, an optional `()`, and more whitespace -- provided a compound-command
// opener really stands there. `requireParens` is what separates the POSIX form (where the `()` IS
// the syntax) from the `function` keyword form (where it is decoration).
function withOptionalEmptyParens(src, j, requireParens = false) {
  let k = j + WS_RX.exec(src.slice(j))[0].length
  let sawParens = false
  if (src[k] === '(' && src[k + 1] === ')') { k += 2; sawParens = true }
  if (requireParens && !sawParens) return -1
  k += WS_RX.exec(src.slice(k))[0].length
  return COMPOUND_OPENER_RX.test(src.slice(k)) ? k : -1
}
// A word starts here only after whitespace, a separator, or an opener.
const WORD_START_RX = /[\s;&|()`]/

// Card c7401c5f: the OWNERSHIP walk below (quote/nesting/case-statement aware -- the state machine
// stripHeredocDataPayloads has exercised through ~150 adversarial cases) used to be inlined into
// stripHeredocDataPayloads itself, hard-wired to a curl/git-only exemption decision. Extracted here
// so the SAME walk can answer a second, differently-scoped question (email-send-gate.mjs: "which
// heredocs feed an INTERPRETER") without a second copy of the parser -- the anti-duplication rule
// this file already states for `extractHeredocBodies`/`blankHeredocBodies` cuts the other way for
// THIS walk specifically, because those two are deliberately naive (no nesting/case tracking) while
// this one is the hardened one every consumer actually needs. `onHeredoc(record)` is called once per
// heredoc, in source order, with `{ atIndex, ownerSpan, body, quotedTag, substitutable }` --
// `atIndex` is the index of the heredoc's own `<<` token (the same unit bash-ast.mjs's
// heredocOwnerSpans keys its Map by), `ownerSpan` is this walker's answer for "which simple command
// owns it" (`src.slice(boundary, atIndex)`), and the rest mirror what stripHeredocDataPayloads always
// computed inline. The callback returns `true` to blank the body in `out` (length-preserving, spaces)
// or `false` to leave it verbatim -- stripHeredocDataPayloads's own callback reproduces its previous
// inline decision EXACTLY, so this extraction changes nothing about its behaviour or output.
function heredocWalk(command, onHeredoc) {
  const src = String(command ?? '')
  let out = ''
  let i = 0
  let boundary = 0 // index where the CURRENT simple command started
  // Bash QUOTING state for the context being walked: null (unquoted), "'", '"', or "$'"
  // (ANSI-C). A walker that tracks parentheses but not quoting disagrees with bash exactly
  // where the attacker gets to choose the shape -- see F-5 below.
  let quote = null
  // One frame per OPEN nested command context. A `$( )` / `<( )` / `>( )` / backtick starts a
  // new simple command AND a fresh quoting context inside it, and its CLOSE returns to both --
  // so the outer boundary and the outer quote have to be remembered, not recomputed. See the
  // findings below.
  const nestStack = []
  // One entry per OPEN `case` statement, innermost last: `state` is where in the statement we are
  // ('in' = the `case WORD` part, 'pattern' = a pattern is being read, 'body' = an arm body),
  // `base` is the nesting depth the statement lives at (so a `;` or a `)` inside a `$( )` in an arm
  // body cannot be mistaken for the arm's own), and `start` is where the current pattern began (so
  // the `(` of the `(pattern)` form can be told from the `(` of an extglob `@(a|b)`).
  const caseStack = []
  while (i < src.length) {
    const c = src[i]
    // A NESTED COMMAND CONTEXT STARTS A NEW SIMPLE COMMAND, AND ITS CLOSE ENDS IT. Three NO-GOs
    // on card 84e31b40, from three different sides of this same boundary:
    //
    //  * Cybered (F-1): stepping only at `;`/`&`/`|`/newline let an INNER interpreter's heredoc
    //    measure its span from the OUTER curl -- `curl ... -d @- "$(python3 <<'PY' ... PY)"` --
    //    so the body was blanked while bash genuinely ran it (proven by a marker file written
    //    from inside the blanked region).
    //
    //  * Cybersec (F-2): the first fix stepped at the OPENERS only, on the claim that a heredoc
    //    after a substitution "fails the leading-binary check, never a bypass". That claim was
    //    wrong. The span then starts INSIDE the substitution, so if the substitution itself
    //    begins with curl -- `python3 $(curl -d @- http://x) <<'PY'` -- it passes both ownership
    //    checks and the OUTER interpreter's heredoc is blanked. Measured: `$( )`, `<( )` and
    //    `>( )` all flipped to allow; backticks stayed denied only by accident, because a closing
    //    backtick re-matches the opener pattern.
    //
    //    Stepping at the closers (the one-line fix proposed with that finding) closes all four,
    //    but measurement showed it trades them for a new one: `python3 $()curl -d @- <<'PY'` puts
    //    curl at the start of a span that begins just after `)`, while bash's argv is
    //    [python3, curl, -d, @-] and python3 executes the heredoc. RESTORING the saved outer
    //    boundary closes that too, and additionally keeps a legitimate payload whose command
    //    merely CONTAINS a substitution (`curl -H "Authorization: Bearer $(cat tok)" -d @-
    //    <<'JSON'`) on the allow side, which closer-stepping turns into a false positive.
    //    guard-allow: documented-anti-pattern illustrative example of a command shape this
    //    parser must classify correctly, never executed -- not the fleet's own curl recipe.
    //
    //  * Cybered (F-5): the saved-boundary stack was a PURE PARENTHESIS COUNTER. Bash is not: a
    //    quoted `)` is a literal, and `$(( ))` is arithmetic whose second `)` closes nothing.
    //    Both make the stack pop a frame bash never opened, dropping the boundary back onto the
    //    OUTER curl while the heredoc still belongs to the INNER interpreter --
    //    `curl ... -d @- $(python3 - "a)b" <<'PY' ... PY)` and the `$((1+1))` variant were both
    //    measured executing from inside a blanked body. A quoted `)` is not an exotic shape: a
    //    regex, a sentence, a `print('a)b')` all contain one. So the walker now tracks quoting
    //    the way bash does -- inside '...' nothing is live at all, inside "..." only
    //    substitutions are -- and skips `$(( ))` whole.
    //
    // Backslash handling falls out of the same requirement: `\$(` looks like an opener and never
    // opens one (Cybersec S5), and `\<newline>` is a line continuation, not a command boundary.
    if (c === '\\') {
      if (quote === "'") { out += c; i++; continue } // literal inside single quotes
      out += src.slice(i, i + 2); i += 2; continue
    }
    // Inside '...' and $'...' NOTHING is live: not `)`, not a backtick, not a separator.
    if (quote === "'" || quote === "$'") {
      out += c; i++
      if (c === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (c === '"') { out += c; i++; quote = null; continue }
      // inside "..." only substitutions stay live -- fall through to those checks
    } else {
      if (c === "'") { out += c; i++; quote = "'"; continue }
      if (c === '"') { out += c; i++; quote = '"'; continue }
      if (c === '$' && src[i + 1] === "'") { out += "$'"; i += 2; quote = "$'"; continue }
    }
    // BASH GRAMMAR: RESERVED WORDS. `curl ... -d @- $(case x in x) python3 <<'PY' ... PY ;; esac)`
    // had the case PATTERN's `)` pop the frame `$(` opened, handing the boundary back to the OUTER
    // curl while bash gave the heredoc to python3 (Cybersec F-8) -- the same miscount as F-5/F-6/F-7,
    // reached through a third construct, and measured executing from inside the blanked body.
    // Measurement on top of the reported shape found four more live ones in the same family
    // (alternation `a|x)`, extglob `@(a|x))`, a nested `case`, and a newline between `in` and the
    // pattern), plus two that only reach the keyword through another reserved word (`then`, `do`).
    if (quote === null && (i === 0 || WORD_START_RX.test(src[i - 1]))) {
      const rest = src.slice(i)
      const kw = CASE_KEYWORD_RX.exec(rest)
      const ct = caseStack[caseStack.length - 1]
      if (kw && kw[0] === 'in') {
        // `in` closes the `case WORD` part. Gated on the state, not on position, so the `in` of a
        // `for`/`select` header cannot start a pattern.
        if (ct && ct.state === 'in') { ct.state = 'pattern'; ct.base = nestStack.length; ct.start = i + 2 }
      } else if (src.slice(boundary, i).trim() === '') {
        if (kw && kw[0] === 'case') caseStack.push({ state: 'in', base: nestStack.length, start: i })
        else if (kw && kw[0] === 'esac') { if (caseStack.length) caseStack.pop() }
        else {
          const pre = matchCmdPrefix(src, i)
          if (pre !== -1) boundary = pre
        }
      }
    }
    // `$(( ... ))` is ARITHMETIC, not a command context. Consume it whole so its closing `))`
    // cannot pop a frame it never pushed (Cybered N2, Cybersec S1).
    if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
      const j = skipBalancedParens(src, i + 1)
      out += src.slice(i, j); i = j; continue
    }
    // `${ ... }` is a PARAMETER EXPANSION, not a command context either, and its default/replace
    // part may carry an unquoted `)` (Cybered F-7). Consume it whole, at any quoting level -- it is
    // a pure text skip, so it cannot move the boundary or the stack.
    if (c === '$' && src[i + 1] === '{') {
      const j = skipParamExpansion(src, i)
      out += src.slice(i, j); i = j; continue
    }
    // Command separators separate only OUTSIDE quotes -- a `;` or a newline inside "..." is text.
    if (quote === null && (c === ';' || c === '&' || c === '|' || c === '\n')) {
      out += c; i++; boundary = i
      // `;;`, `;&` and `;;&` end a case ARM, so what follows is a pattern again. Only at the case's
      // OWN nesting depth: a `;` inside a `$( )` in the arm body belongs to that substitution, and
      // treating it as an arm terminator would make the substitution's closing `)` look like a
      // pattern terminator -- which would leave a legitimate `curl -H "X: $(case y in a) date; echo
      // 1 ;; esac)" -d @- <<'JSON'` measuring its span from the wrong place.
      const ct = caseStack[caseStack.length - 1]
      if (c === ';' && ct && ct.state === 'body' && nestStack.length === ct.base) {
        ct.state = 'pattern'; ct.start = i
      }
      continue
    }
    if (c === '`') {
      out += c; i++
      // One character, two meanings: it closes the context it opened, otherwise it opens one.
      const top = nestStack[nestStack.length - 1]
      if (top && top.tick) {
        nestStack.pop(); boundary = top.at; quote = top.quote; caseStack.length = top.caseDepth
      } else {
        nestStack.push({ at: boundary, quote, tick: true, caseDepth: caseStack.length })
        boundary = i; quote = null
      }
      continue
    }
    if (c === ')' && quote === null) {
      const ct = caseStack[caseStack.length - 1]
      // The `)` that ENDS A PATTERN closes nothing -- it separates the pattern from the arm body,
      // which is a new simple command. Popping here is the F-8 bug.
      if (ct && ct.state === 'pattern' && nestStack.length === ct.base) {
        out += c; i++; ct.state = 'body'; boundary = i; continue
      }
      if (nestStack.length && !nestStack[nestStack.length - 1].tick) {
        out += c; i++
        const frame = nestStack.pop()
        boundary = frame.at; quote = frame.quote; caseStack.length = frame.caseDepth
        continue
      }
    }
    // Process substitution does not happen inside double quotes; command substitution does. A BARE
    // `(` is a subshell -- a command context bash opens just like the others (Cybersec F-6): before
    // this, its `)` popped a frame it had never pushed, so `$(python3 - $( (:) ) <<'PY' ... PY )`
    // handed the boundary back to the outer curl and blanked a body bash ran. Unquoted `(` cannot
    // appear as ordinary argument text in bash (it is a syntax error), so opening a frame for it
    // costs no legitimate shape: an array assignment, a function header and a subshell all balance,
    // and a balanced frame restores exactly the boundary it saved.
    const nested = (quote === '"' ? /^\$\(/ : /^(?:\$\(|<\(|>\(|\()/).exec(src.slice(i))
    if (nested) {
      const ct = caseStack[caseStack.length - 1]
      // `case x in (a) ...` -- the `(` that OPENS a pattern is grammar, not a subshell, so it must
      // not push a frame its `)` would then have to pop. Only the opener: an extglob `@(a|b)` INSIDE
      // a pattern still balances as a frame, which is what keeps `@(a|x))` from losing one `)`.
      if (nested[0] === '(' && ct && ct.state === 'pattern' && nestStack.length === ct.base &&
          src.slice(ct.start, i).replace(/[;&\s]/g, '') === '') {
        out += '('; i++; continue
      }
      nestStack.push({ at: boundary, quote, tick: false, caseDepth: caseStack.length })
      out += nested[0]; i += nested[0].length; boundary = i; quote = null
      continue
    }
    // A heredoc redirect is a redirect only outside quotes; inside a string `<<TAG` is text.
    const here =
      quote === null ? /^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_]\w*))/.exec(src.slice(i)) : null
    if (!here) { out += c; i++; continue }
    const span = src.slice(boundary, i)
    const atIndex = i
    const tag = here[1] ?? here[2] ?? here[3]
    const quotedTag = here[1] != null || here[2] != null
    out += here[0]
    i += here[0].length
    const nl = src.indexOf('\n', i)
    if (nl === -1) { out += src.slice(i); break } // heredoc announced, no body yet -- leave as-is
    out += src.slice(i, nl + 1)
    i = nl + 1
    const endRx = new RegExp(`^[ \\t]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm')
    const rel = endRx.exec(src.slice(i))
    if (!rel) { out += src.slice(i); break } // unterminated -- leave as-is, naive scan still covers it
    const body = src.slice(i, i + rel.index)
    // unquoted tag -> bash itself expands $(...)/backtick in the body BEFORE curl ever
    // sees it, so a real command could run there regardless of curl's own semantics --
    // same fail-closed rule maskInertLiterals uses, for the same reason.
    const substitutable = !quotedTag && /\$\(|`/.test(body)
    const blank = onHeredoc({ atIndex, ownerSpan: span, body, quotedTag, substitutable })
    if (blank) out += ' '.repeat(body.length)
    else out += body
    out += rel[0]
    i += rel.index + rel[0].length
    boundary = i
  }
  return out
}

export function stripHeredocDataPayloads(command) {
  const src = String(command ?? '')
  // Computed ONCE per call, not per heredoc: the parse is the expensive half (~8 ms p50 over the
  // current gate) and the answer covers every heredoc in the command at once.
  const mode = astMode()
  const astSpans = mode === 'off' ? null : heredocOwnerSpans(src)
  return heredocWalk(src, ({ atIndex, ownerSpan, substitutable }) => {
    // DARK LAUNCH (card f16b3165, plan-grilling change 3). `ownerSpan` is the walker's answer to
    // "which simple command owns this heredoc"; astSpans holds tree-sitter-bash's answer to the
    // same question. Both are computed, the two DECISIONS are compared, and any disagreement is
    // recorded -- but the walker still drives behaviour unless SELF_PACE_AST=on. The ownership
    // CHECKS below are shared by both paths and are not touched: only the span they read changes.
    // The AST supplies only the BOUNDARY; the span is sliced from the same source, the same way,
    // so both recognisers hand the checks below identical units.
    const astBoundary = astSpans === null ? undefined : astSpans.get(atIndex)
    const astSpan = astBoundary === undefined ? null : src.slice(astBoundary, atIndex)
    const walkerSays = heredocIsStdinDataSink(ownerSpan)
    // An absent key is a real answer from a successful parse ("no heredoc owner here"), which for
    // these checks is indistinguishable from an empty span -- both decide false.
    const astSays = astSpans === null ? null : heredocIsStdinDataSink(astSpan ?? '')
    if (astSays !== null && astSays !== walkerSays) {
      recordAstDivergence(src, ownerSpan, astSpan ?? '', walkerSays, astSays)
    }
    // Fail-closed cutover: the AST answer is only allowed to drive when it EXISTS. A null (absent
    // dependency, oversized input, parse error) keeps the current behaviour rather than defaulting
    // to "not an exempt payload", which would turn every parser hiccup into a false deny.
    const feedsStdinData = mode === 'on' && astSays !== null ? astSays : walkerSays
    return feedsStdinData && !substitutable
  })
}

// The general-purpose form of the same walk (card c7401c5f): every heredoc's owner span and body,
// with NO blank/keep decision baked in -- unlike stripHeredocDataPayloads, this never mutates the
// command text, it only reports. email-send-gate.mjs uses this to find heredocs owned by an
// INTERPRETER (a heredoc HEREDOC_RE necessarily strips before tokenizing in isSendInvocation, since
// a heredoc body is not shell syntax) and scan just those bodies -- a different consumer of the same
// ownership answer, not a second parser.
export function heredocOwnerRecords(command) {
  const records = []
  heredocWalk(command, (record) => {
    records.push(record)
    return false // this consumer never blanks -- it only wants to see every record
  })
  return records
}

// Blank out git commit/tag/stash -m/--message LITERAL text before self-pace
// matching. A commit message is prose, NEVER a shell invocation, so a trigger
// token that only appears INSIDE the message must not false-deny (2026-07-13,
// DrCode: a long `git commit -m "...batch...; at..."` blocked twice, the short
// one passed -- the message text was split as shell segments). Same principle
// and same literal-only quote handling as stripDataPayloads: single-quoted,
// ANSI-C $'...', and double-quoted WITHOUT $(...)/backtick are blanked; a
// double-quoted message that CAN command-substitute (`git commit -m "$(crontab
// -r)"`) is left intact so SCHEDULER_RX still catches the real substitution.
// Scoped to git commit/tag/stash so a `-m` on an unrelated binary is untouched.
// Heredoc bodies are DATA, not commands. A worker writing a real commit message
// through `git commit -F - <<EOF … EOF` had the turn denied because one prose
// line happened to start with "at " -- which SCHEDULER_RX reads as the `at`
// scheduler at a segment start. A heredoc body is data, so blank it before any
// pattern runs. Handles <<- for tab-indented bodies.
//
// EXCEPT when the body can still run something. A QUOTED marker (<<'EOF' or
// <<"EOF") is literal: the shell performs no expansion inside it, so blanking is
// safe. An UNQUOTED marker (<<EOF) is not -- the shell expands $(...) and
// backticks in that body at exec time, so blanking one would hide a live
// command substitution from SCHEDULER_RX and the gate would stop seeing
// something that really runs:
//
//     git commit -m "$(cat <<EOF
//     fix
//     $(at now)
//     EOF
//     )"
//
// This is the same rule the other strippers already apply: stripDataPayloads,
// stripGitCommitMessages and stripProseArguments all leave a double-quoted
// value alone when it contains `$(` or a backtick. An unquoted heredoc is the
// same category; it was simply missing the guard. Reported on PR #770.
// Whether the command word owning a heredoc redirect EXECUTES the body. The
// shell-literal guard above is not enough: a quoted marker (<<'EOF') is literal
// to the SHELL, so blanking looks safe, but `bash <<'EOF'`, `sh`, `ssh box`,
// `python - <<'EOF'` feed the body to an interpreter that runs it -- blanking
// would hide a live scheduler command from the gate (PR #770 review, Szotasz).
// `git commit -F - <<'EOF'` feeds the body to git as DATA, so that stays safe to
// blank. So: keep the body visible when its redirect owner is an interpreter or
// remote/container executor.
const HEREDOC_INTERPRETER_RX = /^(?:bash|sh|zsh|dash|ksh|ash|python[0-9.]*|node|nodejs|ruby|perl|php|ssh)$/

function heredocOwnerRunsBody(before) {
  // `before` is the command text up to the << redirect; the owner is the first
  // word of the last command segment.
  const seg = before.split(/\n|;|\|\|?|&&?|\(|\{/).pop() ?? ''
  const tokens = seg.trim().split(/\s+/).filter(Boolean)
  // Pass-through prefixes that do not change what runs the body.
  while (tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) ||
    ['sudo', 'env', 'nice', 'time', 'exec', 'command', 'nohup', 'stdbuf'].includes(tokens[0]))) {
    tokens.shift()
  }
  if (!tokens.length) return false
  const word = tokens[0].split('/').pop()
  if (HEREDOC_INTERPRETER_RX.test(word)) return true
  // docker/podman/kubectl exec run the body through a shell in the target.
  if (['docker', 'podman', 'kubectl'].includes(word) && tokens.slice(1).includes('exec')) return true
  return false
}

export function stripHeredocBodies(command) {
  const cmd = String(command ?? '')
  if (!/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*/.test(cmd)) return cmd
  return cmd.replace(
    /(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2)([\s\S]*?)(^\s*\3\s*$)/gm,
    (full, open, quote, _marker, body, close, offset, string) => {
      const literal = quote === "'" || quote === '"'
      if (!literal && (body.includes('$(') || body.includes('`'))) return full
      // A quoted body the shell will not expand is still executed when an
      // interpreter/remote-executor owns the redirect -- keep it visible then.
      if (heredocOwnerRunsBody(string.slice(0, offset))) return full
      return `${open}\n${close}`
    },
  )
}

export function stripGitCommitMessages(command) {
  const cmd = String(command ?? '')
  if (!/\bgit\b[\s\S]*\b(commit|tag|stash)\b/i.test(cmd)) return cmd
  return cmd.replace(
    /((?:^|\s)(?:-m|--message)(?:\s+|=))('[^']*'|\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gi,
    (full, flag, arg) => {
      const dq = arg.startsWith('"')
      if (dq && (arg.includes('$(') || arg.includes('`'))) return full // may substitute -> keep
      return flag + (dq ? '""' : "''") // literal message -> blank the content
    },
  )
}

// Normalise two shell-level obfuscations that bash resolves at EXEC time, so an
// invocation whose SHAPE is a real self-pace cannot dodge the slash-command match
// with quoting the shell undoes anyway. Measured end-to-end through the gate hook
// (upstream review, 2026-07-27): `claude \/loop` and `claude$IFS/loop` BOTH run
// `claude /loop` in bash but slipped the `(?:^|[\s'"])\/loop` match -- the char
// before `/loop` was `\` and `S` (end of `$IFS`), neither in the [\s'"] class.
// The fix is NOT to widen that class (that would let more prose through); it is to
// resolve what the shell resolves before matching: `$IFS`/`${IFS}` word-splits to
// a space, and a backslash escape `\X` collapses to `X`. Side effect: also closes
// `claude /lo\op`. Applied ONLY to the self-pace bash patterns below; the
// scheduler/store/API checks keep the raw segment (upstream measured them clean,
// and this PR is scoped to these two loop regressions). This cannot introduce a
// false positive: collapsing escapes / dropping `$IFS` never synthesises the
// literal `tmux`+send-keys, `nohup`+claude, or `claude`+`/loop` tokens out of
// prose -- it only removes an evasion.
export function normalizeShellEvasion(seg) {
  return String(seg ?? '')
    .replace(/\$\{IFS\}|\$IFS\b/g, ' ') // $IFS / ${IFS} -> the space it expands to
    .replace(/\\(.)/g, '$1') // \X -> X (bash unescape of a backslash-escaped char)
}

// Approximate the shell's WORD EXPANSION far enough to name a command word (card 4f32f1f9). This
// is deliberately not a tokenizer -- see this file's own note on why a full one is not warranted --
// it resolves only the constructs measured to hide an invocation, and leaves alone the one that
// cannot be resolved without executing it ($(...) / backticks, the stated residual).
//
// ORDER IS LOAD-BEARING, twice. $IFS is itself a parameter, so it has to become a SPACE before the
// generic ${x} rule erases it (otherwise `at${IFS}now` collapses to the single word `atnow` and the
// invocation disappears). And $'...' has to give up its content before the blanket quote removal
// eats its quotes and leaves a stray `$` glued to the binary name.
//
// ${x} is erased rather than replaced with a space: the shell drops an unset/empty parameter and
// JOINS what surrounds it, which is exactly how `${x}at now` runs at(1).
//
// This is a superset-of-truth transform -- it can turn text into an invocation that the shell would
// not run (e.g. it cannot know `${x}` was non-empty). That is safe HERE only because every caller
// uses it additively, next to the raw check, never instead of it.
export function approximateWordExpansion(text) {
  return String(text ?? '')
    .replace(/\$\{IFS\}|\$IFS\b/g, ' ') // field separator -> the space it expands to
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, '$1') // ANSI-C quoting -> its content
    .replace(/\$\{[A-Za-z_]\w*\}/g, '') // ${x} -> unknown; erased, so the surrounding word joins
    .replace(/\\(.)/g, '$1') // \X -> X (bash unescape)
    .replace(/['"]/g, '') // quote removal, which the shell performs before exec
}

// Pair every segment's MASKED view with the ORIGINAL text at the same offsets (card 4f32f1f9).
//
// The two views answer different halves of one question, and neither can answer both. The masked
// view knows WHERE a command position is -- that is the whole point of maskInertLiterals, and prose
// cannot fake one there. The original knows WHAT WORD sits at that position -- the masked view
// blanked the quotes and with them the binary's own letters (`cr"o"ntab` reads as `cr ntab`).
//
// This works only because maskInertLiterals is LENGTH-PRESERVING over the line-continuation-
// collapsed source: it blanks a region to exactly as many spaces as it removed. One index range
// therefore describes both strings. The length equality is ASSERTED rather than assumed -- if a
// future change to the masker breaks it, this returns null and the caller falls back, instead of
// silently slicing the original at offsets that no longer line up.
//
// Returns null when the quoting could not be resolved at all (the masker's own fail-closed cases),
// leaving the caller to decide; every caller here then scans the naive segments, i.e. strictly more
// text, never less.
// Blank every heredoc BODY, length-preservingly, leaving the redirect and the terminator in place
// (card 4f32f1f9). Yet another narrowly-scoped heredoc walk, which this file already prefers over a
// shared state machine several call sites would have to agree on.
//
// WHY THE COMMAND-WORD VIEW MUST NOT SEE A HEREDOC BODY -- measured, not assumed. maskInertLiterals
// blanks a body but keeps the terminator word, and it blanks the body's newlines too, so the body
// stops being a separator: the segment that begins after the redirect line is masked to
// `             PY` -- which does NOT trim to empty, so the inert-segment skip does not catch it --
// while its ORIGINAL text is the body's first line. The command-word check then read that line as
// if it stood at a command position. It denied the right things for the wrong reason, and the proof
// is that a negative control disabling the heredoc branch entirely stayed GREEN: the heredoc tests
// were passing through the anchored path. Body lines belong to the heredoc branch, which scans
// every line rather than only the first, so blanking them here loses no coverage and restores the
// two checks to testing what they claim to test.
export function blankHeredocBodies(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const here = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_]\w*))/.exec(src.slice(i))
    if (!here) { out += src[i]; i++; continue }
    const tag = here[1] ?? here[2] ?? here[3]
    out += here[0]
    i += here[0].length
    const nl = src.indexOf('\n', i)
    if (nl === -1) { out += src.slice(i); break }
    out += src.slice(i, nl + 1)
    i = nl + 1
    const endRx = new RegExp(`^[ \\t]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm')
    const rel = endRx.exec(src.slice(i))
    if (!rel) { out += src.slice(i); break }
    out += ' '.repeat(rel.index) + rel[0]
    i += rel.index + rel[0].length
  }
  return out
}

// ---------------------------------------------------------------------------
// Dashboard schedule surface: the /api/schedules API and the on-disk store it
// writes (~/.claude/scheduled-tasks/).
//
// Measured on a live install: a sub-agent created four schedules with a python
// urllib POST, four times HTTP 200. The per-segment check below this block only
// knew the CURL spelling of a write (-X POST / -d / --data), so every other
// HTTP client -- python urllib/requests, node fetch, wget --post-data, httpie,
// nc -- was a write the gate could not see. Adding those spellings one by one
// is a losing blacklist (miss one client and it is a hole), so this block
// inverts the question:
//
//   1. Does the command REFERENCE the schedule surface at all, in any spelling?
//      (path /api/schedules through any host/port, the scheduled-tasks
//      directory, the schedule-registry-cli tool by name, or an SQL write on
//      a scheduled_task* table; the database file has its own narrower rule,
//      see DASHBOARD_DB_REF_RX; also after the shell's own quote and backslash removal, after
//      \xHH / \uHHHH / octal / %HH decoding, after string concatenation glued to
//      a slash, after brace expansion, and through any glob or bracket segment
//      that could expand onto the store or the route -- see globRefs.)
//   2. If it does, the command is judged by FLAT, fail-closed invariants -- no
//      shell-state modelling (an earlier cwd/shadow-tracking draft had bypasses:
//      cd -/OLDPWD/failed-cd, a function shadowing an allowed name):
//      - ANY cd/pushd/popd whose argument references the store denies the whole
//        command (a sub-agent has no reason to enter the store);
//      - ANY function/alias/shadow definition (name(), function, alias, enable,
//        builtin, command, exec) denies;
//      - a variable that carries a reference may not reach a program's
//        environment (export, declare -x, set -a), and the builtins that
//        assign a variable without a NAME=value word (printf -v, read,
//        mapfile, a nameref) deny;
//      - a command is trusted (below) only by a bare name or an exact system
//        binary path, so `/tmp/cat` and `./curl` do not pass.
//      Then every segment that carries the reference must be one of a few forms
//      that are PROVABLY unable to write it:
//        a. a plain curl GET: `curl -q [-s -S -f -L -i -k -v ...] [-H v] [-m n]
//           URL` -- -q FIRST (no curlrc), no -w/-X/-d/--data*/--json/-F/-T/-K/
//           -o/-D/--url, exactly one URL, a literal http(s):// scheme, no
//           unquoted $ expansion (word splitting can inject -X POST), and
//           header values that cannot carry a line break (curl sends one
//           verbatim, so a smuggled second request could ride along). The one
//           file-content a header may carry is the fleet token file, injected as
//           a NUL nonce that shell source cannot express -- a literal
//           `${DASHBOARD_TOKEN}` (or any surviving $) in a header denies;
//        b. a read-only file command (ls, cat, grep, head, tail, wc, stat, ...;
//           find without -exec/-delete/-fprint) whose output, if piped, only
//           reaches plain text filters -- `cat <<EOF | python3` stays denied;
//        c. a carrier whose reference sits ONLY in literal message data: a curl
//           -d/--data value (or a quoted heredoc fed to --data-binary @-), a git
//           commit/tag/stash -m message (or -F - heredoc), a gh/glab prose
//           argument (--body/--title/--notes/... or a --body-file - heredoc,
//           any subcommand but `api`: the same scope stripProseArguments
//           blanks), the content argument of scripts/agent-msg.sh. The value
//           is identified by PARSING the command's own option grammar, not by
//           a regex over the text, so `curl -H -d 'http://.../api/schedules'`
//           (where the "payload" is the URL) is not mistaken for data.
//      Anything else -- any interpreter, any other client, a redirect, cp/mv/
//      tee, an unknown curl option, quoting that cannot be resolved -- is
//      denied. A segment that does NOT reference the surface is judged exactly
//      as it would be on its own, so a pipe consumer like `| python3 -c ...`
//      after a plain curl GET stays allowed.
//
// What this does NOT close, stated so nobody mistakes it for more:
//   - a script FILE the agent wrote in an EARLIER call (the Write tool, or a
//     Bash call that never mentions the surface) and then runs -- allowed on
//     purpose, since the Write tool can write any file. In the SAME command a
//     heredoc that carries a reference may not be redirected to a file
//     (`cat <<'EOF' > /tmp/x.py ... EOF; python3 /tmp/x.py` is denied);
//   - a list of store paths written to a file in one segment and consumed in
//     another (`ls -d <store>/*/SKILL.md > /tmp/l; while read f; do echo x >>
//     "$f"; done < /tmp/l`): the write segment's path comes from `read`, not
//     from the command text;
//   - a reference assembled at run time from PIECES the command text never
//     glues back together: chr(), `$(echo sch)edules`, a variable split across
//     segments (`A=sched; B=-tasks; echo x > "$HOME/.claude/$A$B/y"`), a
//     symlink to the store, or a URL/config taken from the environment. A
//     SINGLE base64-encoded blob piped into a shell IS decoded and checked
//     (card a6c7780d, decodedBase64Refs) -- that is one whole, self-contained
//     reference, recoverable without modelling the shell at all;
//   - a curlrc: ~/.curlrc can turn ANY curl, even one with no reference, into a
//     write; only form (a) is protected, by requiring -q. A `-K`/`--config`
//     FILE argument (as opposed to `-K -`, already covered elsewhere) IS read
//     and checked (card a6c7780d, curlConfigFileRefs) when the path resolves
//     to a real, bounded-size local file;
//   - a cd into the store whose effect PERSISTS to a LATER Bash call, IF Claude
//     Code keeps the cwd across calls (unverified): a per-command gate cannot
//     see the earlier cd. Rule 1 still denies that cd in the command where it
//     appears.
// None of these are provable from a single command's text. They belong to the
// server side (a per-agent dashboard token the schedule routes can refuse) and
// the runner side (a registry the runner checks before it fires a task), both
// separate changes. The gate stays what its header says: a hard stop for the
// casual self-pace, not a sandbox.
// ---------------------------------------------------------------------------

// The route, as the dashboard router resolves it. Up to three intermediate path
// segments are tolerated because the router's URL parser resolves dot segments
// (`/api/./schedules`, `/api/x/../schedules`) onto the same route; a lookalike
// that is not a real route is denied as well, which costs nothing.
// Intermediate segments are NON-empty ({1,64}): with {0,64} a run of slashes
// could be split between the \/+ groups in O(n^4) ways, and a hook that times
// out is a hook that did not block.
const SCHEDULE_API_REF_RX = /api\/+(?:[^\s/]{1,64}\/+){0,3}schedules/i
// The store the schedule runner reads. Matched by NAME, not by the
// ~/.claude/ prefix, on purpose: the same directory is reachable through
// links (the isolated config dirs .claude-config / .channels-config link
// their scheduled-tasks entry to ~/.claude/scheduled-tasks), and the repo's
// scheduled-tasks/ and seed-scheduled-tasks/ are copied INTO it by the dashboard
// start and update.sh. The lookahead keeps files that merely share the prefix
// (scheduled-tasks-io.ts, docs/scheduled-tasks.md) out of it.
const SCHEDULE_DIR_REF_RX = /scheduled-tasks(?![\w-]|\.\w)/i
const SCHEDULE_DIR_NAME = 'scheduled-tasks'
// Directories the store is reachable under (the home config dir and the two
// symlinked config dirs, see SCHEDULE_DIR_REF_RX).
const STORE_PARENTS = ['.claude', '.claude-config', '.channels-config']
// Names a glob or bracket segment is checked against: if it can expand to one
// of them, it is read as that name.
// The registry operator tool (and the module behind it), matched by NAME in
// any path, extension and runner form: it opens the database directly, so a
// task registered through it never passes the dashboard's routes. Only its
// read-only subcommands are accepted (isRegistryCliRead). The lookahead keeps
// test files that share the prefix (schedule-registry-shell-paths.test.ts)
// out of it. The tool may not exist on a given install; the rule does not
// depend on it.
const SCHEDULE_CLI_REF_RX = /schedule-registry(?:-cli)?(?:\.[cm]?[jt]s)?(?![\w.-])/i
const SCHEDULE_CLI_NAMES = ['schedule-registry-cli.js', 'schedule-registry-cli.ts', 'schedule-registry.js', 'schedule-registry.ts']
// An SQL write on a schedule table (scheduled_tasks, scheduled_task_registry,
// ...), whatever program runs it: the sqlite3 CLI, python, node, a heredoc.
const SCHEDULE_SQL_WRITE_RX = /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|delete\s+from|update(?:\s+or\s+\w+)?|drop\s+(?:table|trigger|view)(?:\s+if\s+exists)?|alter\s+table|create\s+(?:temp\w*\s+)?(?:table|view)(?:\s+if\s+not\s+exists)?)\s+(?:\w+\.)?scheduled_task|\bcreate\s+(?:temp\w*\s+)?trigger\b[\s\S]{0,300}?\bon\s+(?:\w+\.)?scheduled_task/i
// The dashboard's SECURITY tables (APPROVALDBGATE1030): approvals and their
// audit trail, the login sessions and users, the device keys, the SSH vault.
// Used by scripts/hooks/db-write-gate.mjs through scheduleSurfaceDeny's
// `surface: 'security'` mode, for every agent including the main one.
// approval_slack_posts (APPROVALSLACK1030 (2)): the posted Slack request the server checks the owner's reaction
// against; an agent that could write it could point a request at a message it controls.
export const SECURITY_TABLES = ['approvals', 'approval_events', 'approval_slack_posts', 'auth_sessions', 'dashboard_users', 'device_keys', 'vault_ssh_keys']
// An SQL write on one of them. The table name is read wherever the statement
// names its target: after a schema prefix (`main.approvals`, an ATTACHed
// `x.approvals`), in [brackets], with SQL comments or line breaks between the
// words (`UPDATE/**/approvals`), inside a CTE (`WITH .. UPDATE approvals`), as
// the target of an UPSERT, and in a trigger's body or ON clause (a trigger on
// another table that writes this one, or a trigger on this one). Quoted names
// ("approvals", `approvals`) are matched on the unquoted variant.
const SQL_GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|--[^\n]*\n)`
// A schema-table name (sqlite_master and its aliases), also the target of a
// write: with PRAGMA writable_schema a statement can rename a security table
// in the schema, write it under the new name and rename it back, never spelling
// it (Dani 56276, measured on a throwaway database). So writable_schema in any
// form and any write on a schema table are denied as well.
export const SCHEMA_TABLES = ['sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema']
const sqlIdent = (names) => String.raw`(?:\[?\w+\]?${SQL_GAP}*\.${SQL_GAP}*)?\[?(?:${names.join('|')})\]?(?![\w$])`
const SQL_IDENT = sqlIdent([...SECURITY_TABLES, ...SCHEMA_TABLES])
const SQL_WRITE_HEADS = [
  String.raw`insert(?:${SQL_GAP}+or${SQL_GAP}+\w+)?${SQL_GAP}+into`,
  String.raw`replace${SQL_GAP}+into`,
  String.raw`delete${SQL_GAP}+from`,
  String.raw`update(?:${SQL_GAP}+or${SQL_GAP}+\w+)?`,
  String.raw`drop${SQL_GAP}+(?:table|trigger|view|index)(?:${SQL_GAP}+if${SQL_GAP}+exists)?`,
  String.raw`alter${SQL_GAP}+table`,
  String.raw`create${SQL_GAP}+(?:temp\w*${SQL_GAP}+)?(?:table|view)(?:${SQL_GAP}+if${SQL_GAP}+not${SQL_GAP}+exists)?`,
]
export const SECURITY_SQL_WRITE_RX = new RegExp(
  String.raw`\b(?:${SQL_WRITE_HEADS.join('|')})${SQL_GAP}+${SQL_IDENT}` +
  String.raw`|\bcreate${SQL_GAP}+(?:(?:temp\w*|unique)${SQL_GAP}+)?(?:trigger|index)\b[\s\S]{0,300}?\bon${SQL_GAP}+${SQL_IDENT}` +
  String.raw`|\bpragma${SQL_GAP}+(?:\[?\w+\]?${SQL_GAP}*\.${SQL_GAP}*)?\[?writable_schema\b`,
  'i',
)
// The dashboard database file (and its WAL/SHM/journal). Reads by any program
// stay allowed (a worker reads the board with sqlite3 SELECT); a FILE-level
// write -- a redirect onto it, cp/mv/tee/dd/rm/ln/... naming it, or a sqlite3
// dot-command that replaces or runs files -- is denied (dbSegmentWrites).
const DASHBOARD_DB_REF_RX = /claudeclaw\.db(?:-wal|-shm|-journal)?(?![\w.-])/i
const GLOB_TARGETS = [SCHEDULE_DIR_NAME, 'schedules', 'api', ...STORE_PARENTS, ...SCHEDULE_CLI_NAMES, 'claudeclaw.db']
const FILE_GLOB_TARGETS = new Set([...SCHEDULE_CLI_NAMES, 'claudeclaw.db'])
// Brace expansion is enumerated up to this many words; beyond it, a word that
// could still spell a reference is treated as one (fail closed).
const BRACE_EXPANSION_CAP = 1024

function codePoint(n) {
  try { return String.fromCodePoint(n) } catch { return '' }
}

// Escapes that a shell (printf/echo -e/$'...') or the interpreter the command
// runs (python, node, perl) resolves before the text becomes a URL or a path.
function decodeEscapes(s) {
  return s
    .replace(/\\x([0-9a-f]{2})/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/\\u\{([0-9a-f]{1,6})\}/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/\\([0-7]{3})/g, (_, o) => codePoint(parseInt(o, 8)))
    .replace(/%([0-9a-f]{2})/gi, (_, h) => codePoint(parseInt(h, 16)))
}

// Spellings of the same text that the matchers run against. Each one can only
// ADD matches (it removes or decodes characters), so it can never let a
// reference through that the raw text would have caught.
export function scheduleSurfaceVariants(text) {
  const joined = String(text ?? '').replace(/\\\r?\n/g, '')
  const decoded = decodeEscapes(decodeEscapes(joined)) // twice: %5cx73 -> \x73 -> s
  // quotes, backslashes and $IFS are shell syntax: gone before the program runs
  const unquoted = decoded.replace(/\$\{IFS\}|\$IFS\b/g, '').replace(/[\\'"`]/g, '')
  // string concatenation in any language ('/api/' + 'schedules', "/api/"."x",
  // implicit "a" "b", ','.join): separators glued to a slash disappear...
  // (the lookbehind starts a match only at the beginning of a separator run, so
  // a long run with no slash is scanned once, not once per character)
  const glued = unquoted.replace(/(?<![\s+,.])[\s+,.]*\/[\s+,.]*/g, '/')
  // ...and a literal split mid-word ('sch' + 'edules', "sch"."edules") closes up
  const joinedLiterals = decoded.replace(/(['"`])\s*(?:[+.,]\s*)?(['"`])/g, '')
    .replace(/\$\{IFS\}|\$IFS\b/g, '').replace(/[\\'"`]/g, '')
  return [joined, unquoted, glued, joinedLiterals]
}

export function globMatchesName(glob, name) {
  // Card 29206a91 (CYBERSEC/CYBERED finding, ReDoS): a glob with many consecutive `*` (e.g. from
  // protectedPatternWord's UNRESOLVED-marker-to-`*` substitution on a word carrying many
  // substitutions) built a regex with that many adjacent `.*` groups, catastrophic backtracking
  // against a non-matching `name` -- measured hang (n=22 markers: 5.9s; growth is exponential in
  // the marker count). A run of 2+ `*` matches exactly what one `*` matches in glob semantics (any
  // sequence of characters, including none), so collapsing the run first is behavior-preserving,
  // not a narrowing -- `globMatchesName('***x', 'ax')` and `globMatchesName('*x', 'ax')` were
  // already equivalent, this just stops building a regex that re-derives that equivalence the
  // expensive way.
  glob = glob.replace(/\*{2,}/g, '*')
  let rx = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') rx += '.*'
    else if (c === '?') rx += '.'
    else if (c === '[') {
      const j = glob.indexOf(']', i + 1)
      if (j === -1) { rx += '\\['; continue }
      rx += '[' + glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'
      i = j
    } else rx += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  try { return new RegExp(`^${rx}$`, 'i').test(name) } catch { return true } // unreadable glob: fail closed
}

// Card 29206a91 round 4 (CYBERED NO-GO 40922 N-1, MikroB DECISION 40927): round 3's
// sanitizeBracketContent (CYBERSEC NO-GO 40892 F-2 class (b), DECISION 40894 item 6) escaped a
// backwards-range dash into a literal dash to stop a Python slice like `idx[:-1]` from hitting
// globMatchesName's `catch { return true }` fail-closed branch. That is safe for a NON-negated
// class (an over-match is the safe side), but for a NEGATED class it is the wrong direction: in
// bash, a backwards range inside `[!...]` is the EMPTY set, so the negated class matches ANY
// character -- `egress-a[!l-a]lowlist.json` reaches the real file `egress-allowlist.json`.
// Measured (CYBERED NO-GO 40922): develop and the pre-round-3 sha both DENY a negated-backwards-
// range glob against the allowlist and all 6 PROTECTED_STORE_FILES (cp/sed-i/rm/mv/append, 35
// shapes total); the round-3 fix flipped all 35 to ALLOW. Security over convenience (MikroB
// DECISION 40927): reverted whole. The benign-slice false-deny this introduced (`idx[:-1]` etc.)
// is an ACCEPTED residual, not fixed here -- see DECISIONS.md and the follow-up card it opens.
// Bash brace expansion of one word: `api/sch{e,}dules` -> [api/schedules,
// api/schdules]; `{a..c}` sequences too. Returns null past `cap` words. `${`
// is a parameter expansion, not a brace group, and is left alone.
//
// Card 29206a91 (CYBERSEC/CYBERED finding, DoS, O(n^2)): the outer loop retries from EVERY `{`,
// and each retry's inner loop can run to the end of `w` before giving up (no closing `}` at all,
// or an unterminated nested group) -- a run of thousands of unmatched `{` (a new caller,
// protectedPatternWord, now feeds this function words it never saw before) makes that O(n)
// outer attempts times O(n) inner work each. Measured: n=8000 escaped `{` pairs, 92ms CPU;
// n=32000, 1.3s. BUDGET bounds the TOTAL inner-loop steps across every attempt combined, not per
// attempt -- a real command's brace groups cost nothing close to this; only an adversarial run of
// unmatched braces can exhaust it, and exhausting it means "no brace group here", the same answer
// this already gives an ordinary unterminated `{`.
function findBraceGroup(w) {
  let budget = 50000
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== '{' || w[i - 1] === '$') continue
    let depth = 0
    let last = i + 1
    const parts = []
    for (let j = i; j < w.length; j++) {
      if (--budget < 0) return null
      if (w[j] === '{') depth++
      else if (w[j] === ',' && depth === 1) { parts.push(w.slice(last, j)); last = j + 1 }
      else if (w[j] === '}' && --depth === 0) {
        parts.push(w.slice(last, j))
        if (parts.length > 1) return { start: i, end: j, alts: parts }
        const seq = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])$/.exec(parts[0])
        if (!seq) break
        const num = /^-?\d+$/.test(seq[1]) && /^-?\d+$/.test(seq[2])
        const [a, b] = num ? [Number(seq[1]), Number(seq[2])] : [seq[1].charCodeAt(0), seq[2].charCodeAt(0)]
        if (!num && /^-?\d+$/.test(seq[1]) !== /^-?\d+$/.test(seq[2])) break
        if (Math.abs(b - a) > BRACE_EXPANSION_CAP) return { start: i, end: j, alts: null }
        const alts = []
        for (let k = a; a <= b ? k <= b : k >= b; k += a <= b ? 1 : -1) alts.push(num ? String(k) : String.fromCharCode(k))
        return { start: i, end: j, alts }
      }
    }
  }
  return null
}
export function expandBraces(word, cap) {
  const out = []
  const todo = [word]
  while (todo.length) {
    const w = todo.pop()
    const g = findBraceGroup(w)
    if (!g) { out.push(w); continue }
    if (!g.alts) return null
    for (const alt of g.alts) todo.push(w.slice(0, g.start) + alt + w.slice(g.end + 1))
    if (todo.length + out.length > cap) return null
  }
  return out
}

// Is `needle` a subsequence of `hay`? Every brace expansion of a word is a
// subsequence of that word with `{`, `}` and `,` removed, so a word that fails
// this for every target cannot expand to a reference -- no enumeration needed.
function isSubsequence(needle, hay) {
  let i = 0
  for (let j = 0; j < hay.length && i < needle.length; j++) if (hay[j] === needle[i]) i++
  return i === needle.length
}

// Shell words of `text` with a per-character quoted flag: [[{ c, q }]]. Heredoc
// bodies are dropped (they are data for the program that reads them, never
// expanded as words). A command substitution inside double quotes, $(...) or
// `...`, is a fresh unquoted context in bash, so its text is scanned again as
// words of its own. Returns null when the quoting cannot be resolved.
export function quotedWords(text, depth = 0) {
  if (depth > 8) return null
  const src = String(text ?? '').replace(/\\\r?\n/g, ' ')
  const heredocs = []
  if (maskInertLiterals(src, heredocs, true) == null) return null
  let s = src
  for (const h of heredocs) s = s.slice(0, h.bodyStart) + ' '.repeat(h.end - h.bodyStart) + s.slice(h.end)
  const words = []
  let cur = []
  const flush = () => { if (cur.length) words.push(cur); cur = [] }
  const inner = (from, close) => (close === '`' ? s.indexOf('`', from) : substEnd(s, from))
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "'") {
      const e = s.indexOf("'", i + 1)
      if (e === -1) return null
      for (const ch of s.slice(i + 1, e)) cur.push({ c: ch, q: true })
      i = e; continue
    }
    if (c === '"') {
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && j + 1 < s.length) { j++; cur.push({ c: s[j], q: true }); continue }
        const sub = s[j] === '`' ? '`' : (s[j] === '$' && s[j + 1] === '(' ? ')' : '')
        if (sub) {
          const from = j + (sub === '`' ? 1 : 2)
          const e = inner(from, sub)
          if (e === -1) return null
          const nested = quotedWords(s.slice(from, e), depth + 1)
          if (nested == null) return null
          words.push(...nested)
          cur.push({ c: '\u0002', q: true }) // the substituted output: unknown, literal
          j = e; continue
        }
        cur.push({ c: s[j], q: true })
      }
      if (j >= s.length) return null
      i = j; continue
    }
    if (c === '\\' && i + 1 < s.length) { cur.push({ c: s[i + 1], q: true }); i++; continue }
    if (/\s/.test(c) || ';&|<>()`'.includes(c)) { flush(); continue }
    cur.push({ c, q: false })
  }
  flush()
  return words
}

// Words the shell (brace expansion, pathname globbing) or curl (URL globbing:
// {a,b} and [a-z], even inside quotes) turns into OTHER words. Each is expanded
// and every glob or bracket segment is read as the target name it can match, so
// `api/sch{e,}dules`, `api/sch[e]dules`, `~/.c*/sch*`, `.channels-config/sched*`
// and `cd sched*` all count. Only UNQUOTED metacharacters count -- bash expands
// nothing inside quotes, and a python regex like '[a-z]*' is not a path --
// except in a URL word, where curl globs quoted text too. A pure `*` segment
// only counts under a store parent (`~/.claude/*`, or after a cd into one:
// opts.parentCtx), otherwise every `ls src/*` would. A bracket segment counts
// on ANY match: rare in paths, and it fails closed.
const NEUTRAL = '\u0002' // stands in for a quoted metacharacter: literal, matches no target
function globRefs(text, opts) {
  const out = { api: false, dir: false, cli: false, db: false }
  const words = quotedWords(text)
  const list = words
    ? words.map((w) => {
      // a real URL (scheme://host...): curl globs {a,b} and [x-y] in it even
      // when quoted. A grep pattern like 'https\?://[^ ]*' is not one.
      const url = /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.\-[\]:$]+(?:\/|$)/i.test(w.map((x) => x.c).join(''))
      return w.map((x) => (x.q && '*?[]{},'.includes(x.c) && !(url && '[]{},'.includes(x.c)) ? NEUTRAL : x.c)).join('')
    })
    : scheduleSurfaceVariants(text)[1].split(/[\s;&|<>()]+/) // unresolvable quoting: read every metachar (fail closed)
  for (const raw of list) {
    const word = raw.replace(/[\\'"`]/g, '')
    if (!/[*?[\]{}]/.test(word)) continue
    const flat = word.replace(/[{},]/g, '').toLowerCase()
    // a glob character can stand for any letters, so then always enumerate
    const mayBrace = /[*?[]/.test(word) || ['schedules', 'scheduled-tasks', 'schedule-registry', 'claudeclaw.db'].some((t) => isSubsequence(t, flat))
    const exps = /[{}]/.test(word) ? (mayBrace ? expandBraces(word, BRACE_EXPANSION_CAP) : [word.replace(/[{}]/g, '')]) : [word]
    if (!exps) return { api: true, dir: true, cli: true, db: true } // too many expansions to prove harmless
    for (const e of exps) {
      if (SCHEDULE_API_REF_RX.test(e)) out.api = true
      if (SCHEDULE_DIR_REF_RX.test(e)) out.dir = true
      const segs = normalizePathSegments(e)
      const mapped = segs.map((seg, i) => {
        if (!/[*?[]/.test(seg)) return seg
        const bracket = /\[[^\]]*\]/.test(seg)
        const literal = seg.replace(/\[[^\]]*\]|[*?]/g, '').length
        // the parent segment must name a store parent with some literal text
        // (`.claude`, `.c*`): a bare `*/*` is not evidence of anything
        const prev = segs[i - 1] ?? ''
        const parent = i > 0
          ? prev.replace(/\[[^\]]*\]|[*?]/g, '').length >= 2 && STORE_PARENTS.some((p) => globMatchesName(prev, p))
          : !!opts?.parentCtx
        // a file name target needs literal text beyond its extension: `*.ts`
        // or `*.db` alone is every such file, not evidence of this one
        const stem = seg.replace(/\.[cm]?[jt]s$|\.db$/i, '').replace(/\[[^\]]*\]|[*?]/g, '').length
        for (const name of GLOB_TARGETS) {
          if (!globMatchesName(seg, name)) continue
          if (FILE_GLOB_TARGETS.has(name) && !bracket && stem < 3) continue
          if (bracket || literal >= 3 || (name === SCHEDULE_DIR_NAME && parent)) return name
        }
        return seg
      }).join('/')
      if (SCHEDULE_API_REF_RX.test(mapped)) out.api = true
      if (SCHEDULE_DIR_REF_RX.test(mapped)) out.dir = true
      if (SCHEDULE_CLI_REF_RX.test(e) || SCHEDULE_CLI_REF_RX.test(mapped)) out.cli = true
      if (DASHBOARD_DB_REF_RX.test(e) || DASHBOARD_DB_REF_RX.test(mapped)) out.db = true
    }
  }
  return out
}

// Lexical path normalisation before a word is read segment by segment: `//`
// and `/./` collapse and `x/..` resolves, exactly as the kernel would walk
// them, so `~/.claude//sc*` and `~/.claude/./sc*` still show `.claude` as the
// parent of `sc*`. (A `..` after a symlink can differ from the lexical result;
// that is inside the stated symlink limit.)
export function normalizePathSegments(word) {
  const out = []
  for (const seg of String(word).split('/')) {
    if (seg === '.' || (seg === '' && out.length)) continue
    if (seg === '..' && out.length && out[out.length - 1] !== '..' && out[out.length - 1] !== '') { out.pop(); continue }
    out.push(seg)
  }
  return out
}

export function pairedSegments(command) {
  const collapsed = blankHeredocBodies(String(command ?? '').replace(/\\\r?\n/g, ' '))
  const masked = maskInertLiterals(command)
  if (masked == null || masked.length !== collapsed.length) return null
  const pairs = []
  const sep = /&&|\|\||[;&|]|\r?\n/g
  let start = 0
  let m
  while ((m = sep.exec(masked)) !== null) {
    pairs.push({ masked: masked.slice(start, m.index), raw: collapsed.slice(start, m.index) })
    start = m.index + m[0].length
  }
  pairs.push({ masked: masked.slice(start), raw: collapsed.slice(start) })
  return pairs
}

// Pure decision: does this tool call set up self-pace / self-injection?
// --- STRINGS A SHELL WILL EXECUTE (card ec20dd23) ----------------------------------------------
//
// THE HOLE. maskInertLiterals blanks quoted regions before the anchored scan, and that is exactly
// what makes prose inert -- load-bearing everywhere else in this file. But a quoted string handed
// to `bash -c` / `sh -c` / `eval` is not inert: it IS the program. So the one construct whose
// quotes mean "run this" was the one construct the gate refused to look inside, and
// `bash -c "<scheduler> -"` passed while the identical bare command was denied.
//
// One step further out the same holds with a different trigger: `echo "<scheduler> -" | bash` and
// `... | xargs bash -c` put the program in ANOTHER command's argv. There it is not the quoting that
// matters but the CONSUMER -- a shell taking its program from stdin.
//
// Rather than teach each check about wrappers, this returns the extra command-strings a shell would
// end up executing; gateDecision then runs its WHOLE existing scan over each. Recursing that way
// rather than duplicating the checks is deliberate: a second copy of a security scan is how one of
// them silently stops matching, which is the reason hook-lib.mjs exists. It is also the shape the
// sibling hook scripts/hooks/noisy-command-guard.py already uses (_WRAPPER_RX +
// _unwrapped_variants) -- ported, not reinvented.
//
// DIRECTION: this can only ever deny MORE, so nothing that is allowed today depends on the
// extraction being complete, and an unforeseen wrapper shape leaves the gate exactly as strong as
// it is now rather than weaker. The opposite risk -- prose inside a `-c` string -- does not
// materialise, because the extracted text is scanned by the SAME anchored checks: in
// `bash -c "echo the <scheduler> entry"` the binary sits in argument position behind `echo`, which
// those checks already ignore. Measured, not assumed.
// The wrapper grammar reads the SAME command-position constant as the other two branches (card
// ec20dd23 round 2, MikroB asking for the third time). It is deliberately WIDER by one thing --
// plain whitespace -- and that is not a second list: a `-c` shell can legitimately sit in another
// command's argv (`xargs -I{} bash -c ...`), where no separator precedes it. Everything else it
// knows about command position now arrives from CMD_POSITION, so a position added there is
// inherited here instead of being remembered a third time.
const WRAPPER_POSITION = String.raw`(?:^|\s|${CMD_POSITION})`
// The option run before `-c`. Built from the SHAPE of an option rather than a list of them
// (Cybered F-2): the old `(?:\s+-[a-zA-Z]+)*` knew only bare short flags, so `bash --norc -c`,
// `--noprofile -c`, `--rcfile /tmp/x -c` and `-O extglob -c` all walked straight past it -- each
// measured running the payload. An option token is anything starting with `-` or `+` that is NOT
// itself the `-c` we are looking for, optionally followed by ONE non-option argument (`--rcfile
// FILE`, `-O optname`). Negative shape on purpose, per this file's direction principle: an option
// nobody thought of is still consumed, rather than ending the match and hiding the payload.
const OPTION_RUN = String.raw`(?:\s+(?!-[a-zA-Z]*c\b)[-+]\S*(?:\s+(?![-+])\S+)?)*`
// After `-c`, POSIX shells still accept a `--` end-of-options marker before the program string
// (`sh -c -- "<prog>"`, measured running). Skipping it is what keeps the program in view.
const POST_C = String.raw`(?:\s+--)?`
// THE PROGRAM ARGUMENT IS A SHELL WORD, NOT ONE QUOTED PIECE (Cybersec F-2, round 3, every shape
// below measured executing). The previous `(?:'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+))` assumed the
// program is either a single quoted string or a bare word. bash disagrees twice over: it JOINS
// ADJACENT pieces into one word, and it has two more quoting forms. So `bash -c "cron""tab -"`
// handed the matcher `cron`, `bash -c $'crontab -'` handed it `$'crontab`, and both walked.
//
// A word is therefore a RUN of pieces, and the run must be followed by a real word boundary. The
// lookahead is the load-bearing half, and it is easy to get wrong: without it the run happily stops
// after the first piece, which is exactly the `"cron"` failure again -- adding the run alternative
// ALONE does not close these shapes. Measured both ways before and after.
// THE SHAPE OF THIS PATTERN IS A DoS FIX, NOT A STYLE CHOICE. The first version was the obvious
// `(?:QUOTED|BARE+)+`, and I measured it hanging INDEFINITELY on `bash -c ` + 30 000 bare
// characters that never reach an accepting word boundary: two adjacent BARE runs can always be
// re-split, so the engine retries every partition of the run before failing. That is a denial of
// service in a hook that runs on every Bash call -- my own fix would have opened a hole while
// closing fourteen. (The round-2 DoS numbers did not cover it: they exercised a long OPTION run,
// which is a different quantifier.)
//
// So the grammar is written the way bash actually reads a word -- alternating bare runs and quoted
// runs -- with the quoted piece MANDATORY between two bare runs. Adjacent BAREs then cannot exist,
// the partition is unique, and there is nothing to backtrack over. `$` is kept out of BARE when a
// quote follows it for the same reason: otherwise `$'...'` could be split two ways.
// The ANSI-C alternative comes FIRST and allows `\'`: inside `$'...'` an escaped quote does not
// end the string, so the plain `'[^']*'` alternative would stop at it and truncate the word --
// measured against real bash, which yields `a'b` for `$'a\\'b'` while the old pattern extracted
// nothing at all. The two inner alternatives are disjoint (one starts with a backslash, the
// other excludes it), so this adds no ambiguity for the engine to backtrack over.
//
// AND THE PLAIN ALTERNATIVE LOST ITS `\$?` FOR THE SAME REASON. With both `\$'...'` and
// `\$?'...'` present, `$'a'` matched TWO ways, and a long run of them followed by a character
// that fails the word boundary backtracked forever -- measured: 20 000 pieces did not finish,
// while every other pathological body stayed under 160 ms. That is the identical mistake this
// pattern was rewritten to remove one round earlier, reintroduced by adding an overlapping
// alternative. `$'...'` now belongs solely to the ANSI-C branch and `'...'` solely to the
// plain one, so the partition stays unique.
const Q_PIECE = String.raw`\$'(?:\\.|[^'\\])*'|'[^']*'|\$?"(?:\\.|[^"\\])*"`
// Quantified with `*`, NOT written as `+` and then made optional at the use site: `${X}?` where X
// already ends in `+` yields `+?`, a LAZY plus rather than an optional one, which silently stops the
// run after one character. That mistake cost a full measurement cycle here -- the DoS was fixed and
// ten shapes quietly reopened, with the correctness battery the only thing that noticed.
const BARE_RUN = String.raw`(?:[^\s'"|;&<>()$]|\$(?!['"]))*`
const QUOTED_OR_WORD =
  String.raw`(?=[^\s|;&<>)])(${BARE_RUN}(?:(?:${Q_PIECE})${BARE_RUN})*)(?=[\s|;&<>)]|$)`

// Undo shell quoting across a whole word, concatenating the pieces the way bash does. Returns the
// text the inner shell actually receives, which is what the gate then scans.
// Decode an ANSI-C (`$'...'`) body starting at `start` (just past the opening quote), returning
// [decodedText, indexPastClosingQuote].
//
// FIDELITY MATTERS IN BOTH DIRECTIONS. Under-decoding leaves a bypass -- that is the bug being
// fixed. Over-decoding invents characters bash never produces and could manufacture a binary name
// out of benign text, i.e. a false positive. Every rule below was checked against real bash output,
// including the one people forget: an UNRECOGNISED escape keeps its backslash (`$'\z'` is `\z`,
// not `z`).
//
// `\'` is why this cannot reuse the plain single-quote branch: inside ANSI-C an escaped quote does
// not end the string, so scanning to the next `'` would stop early and truncate the payload.
const ANSI_SIMPLE = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }

// STICKY, and matched against the WHOLE string with lastIndex -- never against a fresh slice.
// The first version called src.slice(i) once per character and ran five regexes on the result,
// which is quadratic in the body length: a 40 000-escape body did not finish. That is the same
// mistake this file already recorded once (a fix that closes a bypass while opening a DoS in a hook
// that runs on every Bash call), so it is worth the extra care rather than the extra allocation.
const ANSI_HEX = /\\x([0-9a-fA-F]{1,2})/y
const ANSI_U16 = /\\u([0-9a-fA-F]{1,4})/y
const ANSI_U32 = /\\U([0-9a-fA-F]{1,8})/y
const ANSI_CTRL = /\\c(.)/y
const ANSI_OCT = /\\([0-7]{1,3})/y

function stickyAt(rx, src, i) {
  rx.lastIndex = i
  return rx.exec(src)
}

function readAnsiC(src, start) {
  let out = ''
  let i = start
  while (i < src.length) {
    const c = src[i]
    if (c === "'") return [out, i + 1]
    if (c !== '\\') { out += c; i++; continue }
    const e = src[i + 1]
    if (e === undefined) { out += c; i++; continue }
    if (e in ANSI_SIMPLE) { out += ANSI_SIMPLE[e]; i += 2; continue }
    let m = stickyAt(ANSI_HEX, src, i)
    if (m) { out += String.fromCharCode(parseInt(m[1], 16)); i += m[0].length; continue }
    m = stickyAt(ANSI_U16, src, i)
    if (m) { out += String.fromCodePoint(parseInt(m[1], 16)); i += m[0].length; continue }
    m = stickyAt(ANSI_U32, src, i)
    if (m) {
      const cp = parseInt(m[1], 16)
      // Above the Unicode maximum bash emits nothing usable; skipping is the conservative read.
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      i += m[0].length
      continue
    }
    m = stickyAt(ANSI_CTRL, src, i)
    if (m) { out += String.fromCharCode(m[1].toUpperCase().charCodeAt(0) ^ 0x40); i += m[0].length; continue }
    m = stickyAt(ANSI_OCT, src, i)
    if (m) {
      const code = parseInt(m[1], 8) & 0xff
      // A NUL TRUNCATES the argument -- measured: `bash -c $'ec\0ho NULTEST'` reports
      // `ec: command not found`, it does not join the halves. Emitting the NUL and continuing would
      // splice `cron` and `tab` into a name bash never runs (a false positive), and dropping it
      // silently would do the same. Truncating matches bash and stays correct in both directions:
      // `$'<binary>\0 -'` still exposes the binary, because the truncation happens after it.
      if (code === 0) { const q = src.indexOf("'", i); return [out, q === -1 ? src.length : q + 1] }
      out += String.fromCharCode(code)
      i += m[0].length
      continue
    }
    // Unrecognised: bash keeps the backslash AND the character.
    out += c + e
    i += 2
  }
  return [out, i] // unterminated -- treat the rest as body
}

function unquoteWord(word) {
  const src = String(word ?? '')
  let out = ''
  let i = 0
  while (i < src.length) {
    // `$'...'` IS DIFFERENT FROM EVERY OTHER QUOTING FORM, and an earlier version of this comment
    // asserted the opposite -- it said ANSI-C and locale quoting "differ from the plain forms only
    // in ways that cannot hide a binary name". That claim was wrong and QA proved it with live bash
    // (card ec20dd23 round 4): `$'...'` is the ONE bash quoting form that performs real escape
    // decoding, so `bash -c $'\x63rontab -'` runs the binary while the literal name never appears
    // in the text the anchored checks scan. Twelve shapes measured open -- hex, octal, \u, \U,
    // every-character-encoded, mid-word, and the same on the here-string, eval and sh -c branches.
    //
    // Ground-truthed before fixing: `$'\x74ouch'` yields `touch`, while `$"\x74ouch"` and
    // `'\x74ouch'` both stay literal. So the decoding belongs HERE and must NOT be applied to the
    // locale form -- `$"..."` performs a gettext lookup and otherwise follows double-quote rules.
    if (src[i] === '$' && src[i + 1] === "'") {
      const [text, next] = readAnsiC(src, i + 2)
      out += text
      i = next
      continue
    }
    // Locale form: the `$` is decoration, the body follows ordinary double-quote rules.
    if (src[i] === '$' && src[i + 1] === '"') { i++; continue }
    if (src[i] === "'") {
      const j = src.indexOf("'", i + 1)
      if (j === -1) { out += src.slice(i + 1); break }
      out += src.slice(i + 1, j) // single quotes are literal -- never unescape here
      i = j + 1
      continue
    }
    if (src[i] === '"') {
      let j = i + 1
      let body = ''
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\') { body += src.slice(j, j + 2); j += 2; continue }
        body += src[j]; j++
      }
      // The OUTER shell already removed one level of escaping before the inner shell sees it
      // (Cybersec H-3): without undoing it, a wrapper nested three deep stops one level short of
      // the payload. Single-quoted bodies above must NOT get this treatment.
      out += body.replace(/\\(["\\$`])/g, '$1')
      i = j + 1
      continue
    }
    const bare = /^[^\s'"|;&<>()]+/.exec(src.slice(i))
    if (!bare) break
    out += bare[0]
    i += bare[0].length
  }
  return out
}
// Card 14b573f3 (Cybered): bash removes a backslash before any non-special character during word
// expansion, so a shell name with a backslash inserted before ANY of its letters resolves to the
// real binary -- verified against real bash, not assumed (`bash -c 'command -v ba\sh'` prints
// /usr/bin/bash; so do `\bash`, `b\ash`, `bas\h`, and combinations). Cybered's own repro used only
// the position right before the trailing "sh" pair; enumerating from the grammar rather than the
// one reported position (this file's own standing lesson) turned up that EVERY position needs the
// same tolerance, and that the xargs branch's round-6 filler fix (ccc2c742) only accidentally
// covers most of them by consuming stray backslashes as ordinary filler characters -- it misses a
// backslash right before the FINAL letter (`bas\h`, `das\h`), because by then there is nothing left
// for the filler to consume and too little literal text left for the plain alternation to match.
// One shared, escape-tolerant alternation, used everywhere the plain list previously was (SHELL_NAME
// below, and both of STDIN_SHELL_RX's own copies) rather than three separately-patched copies --
// this file's standing lesson about duplicated grammar knowledge diverging in both directions.
const SHELL_ALTERNATION = String.raw`(?:\\?b\\?a\\?s\\?h|\\?s\\?h|\\?z\\?s\\?h|\\?d\\?a\\?s\\?h|\\?k\\?s\\?h)`
const SHELL_NAME = String.raw`${PATH_PREFIX}${SHELL_ALTERNATION}\b`
const SHELL_C_RX = new RegExp(
  `${WRAPPER_POSITION}(?:sudo\\s+|env\\s+|command\\s+|exec\\s+)*${SHELL_NAME}${OPTION_RUN}\\s+-[a-zA-Z]*c${POST_C}\\s+${QUOTED_OR_WORD}`,
  'g',
)
const EVAL_RX = new RegExp(`${WRAPPER_POSITION}eval\\s+${QUOTED_OR_WORD}`, 'g')
// A shell fed its program on a HERE-STRING (Cybersec H-2): `bash <<< "<prog>"`, and the same via
// `source /dev/stdin <<< ...` / `. /dev/stdin <<< ...`. No `-c` anywhere, so neither of the two
// above sees it, and the program never appears in argv -- but the shell runs it just the same.
// The filler between the shell name and `<<<` must tolerate a REDIRECTION (Cybersec F-3): the old
// `[^|;&\n]*?` excluded `&`, so the single most ordinary redirection in the world --
// `bash 2>&1 <<< "<prog>"` -- was not recognised while bash ran it. `bash 2>/dev/null <<< ...`
// (no `&`) was already caught, which is what made the gap look like a shape rather than a class.
//
// A BARE `&` still ends the filler: only an `&` PRECEDED BY `>` is admitted. Written as a lookbehind
// rather than as `\d*>&\d*` on purpose -- that form overlaps `[^|;&\n]` on the `>` and the digits,
// giving the engine two ways to match the same characters inside a lazy quantifier, which is how
// backtracking blowups are built. Here the two alternatives are disjoint by construction: the first
// can never match `&`, the second matches nothing else.
const HERESTRING_FILLER = String.raw`(?:[^|;&\n]|&(?<=>&))*?`
const HERESTRING_RX = new RegExp(
  `${WRAPPER_POSITION}(?:sudo\\s+|env\\s+)*(?:${SHELL_NAME}|(?:source|\\.)\\s+\\/dev\\/stdin)${HERESTRING_FILLER}<<<\\s*${QUOTED_OR_WORD}`,
  'g',
)
// Card 29206a91 (Cybersec2 NO-GO 40694 F-A, Cybersec NO-GO 40696 F-1, Cybered NO-GO 40697 B-1): the
// HERESTRING_RX skip in executableStrings() below must not fire merely because SHELL_C_RX ALSO
// matches the same span -- that only proves the shell's program came from argv, not that running
// it leaves the here-string inert. A -c program that ITSELF reads stdin as code still executes the
// here-string. Measured with real bash (all three gates, independently): `bash -c 'exec bash' <<< P`,
// `bash -c 'bash -s' <<< P`, `bash -c 'source /dev/stdin' <<< P`, `bash -c '. /dev/stdin' <<< P`,
// `bash -c 'bash /dev/stdin' <<< P` and `bash -c 'bash -' <<< P` all run P; `bash -c 'ls' <<< P` /
// `bash -c 'cat' <<< P` / `bash -c ':' <<< P` do not (P is inert stdin data for those). A separate
// const rather than reuse of WRAPPER_POSITION_BARE_SHELL_RX (defined further down): that one is
// scanned WITHIN a larger text and its wrapper list (sudo/env only) assumes WRAPPER_POSITION
// consumes the separator before it, which an `exec\s+` prefix here would need to consume a SECOND
// time -- this is anchored on the already-extracted, already-unquoted -c program text instead, so
// it owns its own `exec` prefix without double-consuming a separator.
const STDIN_READING_C_PROGRAM_RX = new RegExp(
  String.raw`^\s*(?:` +
    String.raw`(?:exec\s+)?(?:sudo\s+|env\s+)*${PATH_PREFIX}${SHELL_ALTERNATION}\b(?!\s*-[a-zA-Z]*c\b)` +
    String.raw`|(?:source|\.)\s+\/dev\/stdin\b` +
    String.raw`|eval\b` +
    String.raw`|xargs\b` +
    `)`,
)
// A shell that takes its PROGRAM from stdin rather than from argv: a bare `| sh`, xargs handing one
// a -c string, or -- Cybersec F-1, round 3 -- a PROCESS SUBSTITUTION standing in for the script
// file (`bash <(echo '<prog>')`, `bash < <(echo '<prog>')`, both measured executing).
//
// This is the same situation the `| bash` branch already handles, reached by a third route, so it
// gets the same treatment rather than a new one: when a shell is not given its program in argv, every
// quoted literal in the command becomes suspect and is scanned. It is deliberately NOT a fourth
// hand-written command-position list -- it reuses WRAPPER_POSITION, so a position added to
// CMD_POSITION is inherited here too instead of being remembered in one more place. That is the
// standing lesson from this file's own history: two lists for one idea diverge in both directions.
//
// Extra weight on this one: the sibling card 442f3289 removed the quote from its position grammar
// citing precisely this handling, so leaving the hole open would have cost two cards' protection.
// ROUND 8 (Cybersec delta-gate, card ec20dd23): `source <(...)` and `. <(...)` run the FIFO's
// contents in the CURRENT shell, so the proc-sub branch has to recognise those two builtins as a
// command position exactly as it recognises a shell name. That this was an oversight rather than a
// decision is settled by HERESTRING_RX one screen up: it ALREADY carries the same two builtins on
// the `<<<` path. Same builtins, same exec class, one branch simply missed them -- the asymmetry
// between the two lines was the evidence, and this file's standing lesson is that duplicated
// grammar knowledge drifts apart in exactly this way. Unlike the herestring form there is no
// `/dev/stdin` here: the process substitution IS the argument.
const PROC_SUB_SHELL = String.raw`${WRAPPER_POSITION}(?:sudo\s+|env\s+)*(?:${SHELL_NAME}|(?:source|\.)\s+)${HERESTRING_FILLER}<\(`
// The xargs branch used to run `[^|]*?${PATH_PREFIX}` -- an unbounded lazy filler immediately
// followed by PATH_PREFIX's own independently-backtracking optional group. On a long run with no
// `/` (so PATH_PREFIX's group can never close), PATH_PREFIX fails at EVERY one of the ~n positions
// the filler tries, each failure itself costing O(remaining length) to determine -- O(n^2) total
// (card ccc2c742, backend measured n=100000 -> 8.7s through the real gateDecision() entry point,
// within MAX_COMMAND_BYTES=1MB). Wrapping PATH_PREFIX atomically does NOT fix this (measured,
// unchanged): atomicity only avoids re-trying an already-successful match, not the cost of a single
// failed scan. Flipping the filler from lazy to greedy does not fix it either -- it only relocates
// the same quadratic cost to a different adversarial shape (shell name mid-string, long trailing
// non-pipe text after it), which was measured to reproduce the identical blowup.
// The actual fix: for a `.test()`-only boolean check, PATH_PREFIX is redundant here in the first
// place. Its consumable characters (everything but `\s|;&<>()\\`, plus an escaped-any-char via
// `\\.`) are already a subset of what the plain filler `[^|]` accepts -- with the single exception
// of an escaped pipe (`\|`), which the filler's `[^|]` alone can never cross. So PATH_PREFIX's own
// nested attempt-and-backtrack cycle is folded into ONE disjoint filler.
//
// ROUND 6 (Cybered, same card, live NO-GO): the first cut of that fold routed EVERY backslash
// through `\\.` exclusively (`[^|\\]` excluded backslash from the single-char side), pairing it
// with whatever followed. bash/sh/zsh/dash/ksh all end in the two literal characters `s`,`h` --
// so a backslash placed directly before that `s` (`ba\sh`, `\sh`, `z\sh`, `da\sh`, `k\sh`) got
// force-paired with the `s` as one `\\.` atom, consuming the very character the shell-name
// alternation needed next, with no other path back to a match. Cybered proved this is not a
// theoretical regex artifact: `bash -c 'echo ba\sh'` prints `bash` (the shell drops a backslash
// before a non-special char during word expansion), so the string a policy-shaped `deny` had to
// catch and the string bash actually runs were identical -- and the fix above turned that `deny`
// into a silent `allow`. The fold's premise was still right (PATH_PREFIX's charset, minus the
// escape, is a subset of `[^|]`); it was scoped one notch too wide. Only an ACTUALLY escaped pipe
// (`\|`) needs the 2-char atom -- that is the one sequence `[^|]` alone can never cross. Every
// other character, including a bare backslash, now goes through the plain single-char class, so a
// backslash is free to leave the very next character (the `s` of a shell name) available to the
// next alternative -- restoring the OLD behavior for that boundary while keeping the escaped-pipe
// crossing PATH_PREFIX used to provide. This is still the same disjoint-alternation shape already
// proven safe for PATH_PREFIX (ae6e80ea): the two alternatives never compete for the same
// character, so there is nothing for the engine to retry at each outer position -- still O(n)
// (n=1000000 -> see stdin-shell-rx-xargs-quadratic.test.ts).
const XARGS_FILLER = String.raw`(?:\\\||[^|])*?`
const STDIN_SHELL_RX = new RegExp(
  String.raw`\|\s*(?:sudo\s+|env\s+)*(?:${PATH_PREFIX}${SHELL_ALTERNATION}\b(?!\s*-[a-zA-Z]*c\b)` +
    String.raw`|(?:source|\.)\s+\/dev\/stdin)` +
    String.raw`|\bxargs\b${XARGS_FILLER}${SHELL_ALTERNATION}\b` +
    `|${PROC_SUB_SHELL}`,
)
// ROUND 4 (card 1a609c01, Cybersec): the pipe branch above anchors on a single LITERAL `\|`, with
// no alternative retry position -- unlike PROC_SUB_SHELL (and SHELL_C_RX/HERESTRING_RX elsewhere
// in this file), which use WRAPPER_POSITION and can retry from ANY CMD_POSITION_CHARS occurrence,
// including the bare character round 3's own DoS fix (PATH_PREFIX's `\\[^${CMD_POSITION_CHARS}]`)
// deliberately leaves behind when it stops at an ESCAPED one. A single fixed anchor has no such
// fallback: for `some\;dir/bash` after a real pipe, PATH_PREFIX correctly stops at the escaped
// `;` (that is the round-3 DoS fix working as intended), and -- because there is no OTHER `|` to
// retry the pipe-branch's own anchor from -- the whole alternative silently fails. Live-measured,
// all seven round-3 anchors (`;` `&` `(` `)` `{` `!` a backtick), 7/7 bypass with a real dangerous
// payload piped to a bare (non `-c`) shell.
//
// FIX: an INDEPENDENT second existence check, not a rewrite of the pipe branch itself -- a bare
// `|` occurs SOMEWHERE in the text, AND (a completely separate scan, no shared backtracking state
// with the first) a bare shell name occurs in ANY WRAPPER_POSITION-recognised command position.
// Reuses WRAPPER_POSITION (the SAME already-proven retry mechanism PROC_SUB_SHELL/SHELL_C_RX rely
// on) instead of inventing a new one, and keeps the two checks independent -- two plain,
// non-backtracking O(n) scans ANDed as booleans -- specifically so this does not reintroduce the
// lazy-filler-plus-backtracking shape rounds 1-3 spent three rounds closing (a single combined
// regex trying to require "a pipe, THEN eventually a WRAPPER_POSITION anchor, THEN a shell name"
// would need an unbounded filler between the pipe and the retry anchor -- exactly the shape that
// already produced O(n^2) here twice). Deliberately broader than the exact reported shape (it does
// not require the pipe and the shell name to be adjacent, or even related) -- safe because the
// actual DENY decision still depends on a quoted literal SEPARATELY matching a recognised
// dangerous pattern; this only widens when literal-extraction is attempted, never widens what
// counts as dangerous once extracted. Verified (not assumed): 7/7 previously-bypassed shapes now
// caught with a real dangerous inner payload (not a placeholder -- card 39cc3460's own standing
// lesson), the full pre-existing self-pace-gate test family (543+ tests) stays green, and a
// 32000-pair adversarial stress on this exact new construct stays under the same time budget the
// sibling quadratic tests already enforce.
const HAS_PIPE_RX = /\|/
const WRAPPER_POSITION_BARE_SHELL_RX = new RegExp(
  String.raw`${WRAPPER_POSITION}(?:sudo\s+|env\s+)*${PATH_PREFIX}${SHELL_ALTERNATION}\b(?!\s*-[a-zA-Z]*c\b)`,
)
// `$'...'` gets its own alternative rather than a fourth capture group (Cybersec, card ec20dd23
// round 5, live repro): of the four extraction paths in executableStrings, three go through
// unquoteWord -- which already decodes ANSI-C escapes (round 4) -- but this one reads quoted
// literals directly, so `bash <(echo $'\x63rontab -')` and `echo $'\x63rontab -' | bash` reached
// the shell's real argument while the scan only ever saw the raw, still-escaped text. The `$'`
// marker is matched as its own alternative and its body decoded with readAnsiC -- the SAME
// function unquoteWord already calls, not a second decoder, per this file's own standing lesson
// that duplicated grammar knowledge is where the two copies drift apart. `$"..."` (locale form)
// needs no change here: its body already falls through to the plain `"..."` alternative below,
// exactly as unquoteWord leaves it literal.
const QUOTED_LITERAL_RX = /\$'|'([^']*)'|"((?:\\.|[^"\\])*)"/g

// ROUND 7 (Cybersec, card ec20dd23, delta-gate NO-GO): the block below extracted only QUOTED
// literals, so the very same payload walked past it by simply DROPPING the quotes. Measured, same
// payload, same shapes: `echo <sched> -r | sh` ALLOW vs `echo '<sched> -r' | sh` DENY -- and the
// same split on `| bash` and on `bash <(echo ...)`. `echo`/`printf` write their ARGUMENTS to
// stdout whether or not those arguments are quoted, so the argument tail is executable text by
// exactly the reasoning the quoted-literal path already accepts. The quoting was never the thing
// that made it dangerous; it was only the thing the scan happened to be able to see.
//
// The option run is stripped rather than kept because SCHEDULER_RX anchors at a COMMAND position:
// measured, `<sched> -r` denies but `-n <sched> -r` ALLOWS. Capturing echo's own flags verbatim
// would therefore have left `echo -n <sched> -r | sh` open as a fresh bypass OF THIS VERY FIX.
// bash drops those flags before writing, so the scan has to as well. Stripping happens AFTER
// unquoteWord, so a quoted flag (`echo '-n' <sched> -r`) is stripped too -- bash's echo builtin
// tests the argument's VALUE, not its quoting.
//
// Terminators are the characters that end echo's argument list in the shapes this block guards
// (`|` for the pipe, `)` for the process substitution, plus the ordinary separators). A quote
// containing one of them truncates the tail; deliberately not worked around, because the
// quoted-literal path above already covers quoted content -- this path exists for the BARE word.
//
// The round-4 invariant is untouched: this only widens what gets EXTRACTED, never what counts as
// dangerous once extracted. The DENY still requires the extracted string to match a recognised
// pattern on its own, which is why `echo hello world | sh` stays allowed.
//
// DoS: one anchor plus ONE greedy pass over a disjoint negated class -- no nested quantifier, no
// lazy filler, nothing for the engine to retry per position. Same shape rounds 1-3 and 6
// converged on for this file, not a new construct. ECHO_OPTION_RUN's alternatives each consume at
// least one character (a space run, or a literal `-`), so its outer `*` cannot spin on empty.
const ECHO_TAIL_RX = new RegExp(
  String.raw`${WRAPPER_POSITION}(?:sudo\s+|env\s+|command\s+|exec\s+)*(echo|printf)\b([^|;&()<>\n` + '`' + String.raw`]*)`,
  'g',
)
// The tail is split into WORDS and unquoted PER WORD, then rejoined with single spaces -- which is
// what echo actually writes. unquoteWord is a single-WORD unquoter (its bare branch is a run of
// non-space, non-quote, non-operator characters, and it BREAKS at the first character that branch
// rejects), so handing it the whole space-separated tail returns the EMPTY STRING and silently
// extracts nothing. Measured during this fix, not reasoned about afterwards: the first cut did
// exactly that, and every one of the reported bypasses stayed ALLOW while the code looked patched.
//
// Splitting per word is also what makes the mixed forms fall out for free -- a binary name spelled
// with an adjacent quoted piece, or with an ANSI-C-quoted piece, reaches unquoteWord as ONE word,
// which is the input shape it was built for (adjacent-piece joining, escape decoding) rather than
// a second copy of that grammar living here.
//
// The word pattern's three alternatives are disjoint on their first character, so no position has
// two ways to match and there is nothing to retry -- the same non-backtracking shape as the
// quoted-literal scanner above.
const ECHO_ARG_WORD_RX = /(?:[^\s'"]|'[^']*'|"(?:\\.|[^"\\])*")+/g
// bash's echo accepts ONLY -n/-e/-E and their combinations; printf also takes `--`. Deliberately
// NOT "any dash-word": bash prints an unrecognised flag such as -x verbatim, so stripping that
// would invent an over-block, while stripping the real ones is REQUIRED -- measured, a bare
// scheduler word denies but the same word behind an echo flag allows, so a kept flag would be a
// live bypass of this very fix.
const ECHO_OPTION_WORD_RX = /^(?:-[neE]+|--)$/

// Card 29206a91 round 3 (CYBERSEC NO-GO 40892 F-2 class (a), MikroB DECISION 40894 item 6): is
// `text` (trimmed) NOTHING BUT one substitution construct -- $(...), $((...)), ${...} or a
// backtick pair -- with no other literal content outside it? Depth-checked rather than a naive
// `/^\$\(.*\)$/` (which a nested `$(a $(b) c)` would also satisfy without proving the OUTER
// parens are the ones that actually close at the end).
//
// WHY THIS MATTERS: the QUOTED_LITERAL_RX/ECHO_TAIL_RX extraction below models "a literal that
// MIGHT be fed to a shell as data" -- but a literal that is PURELY a substitution has no such
// data at parse time; its real value is whatever the substitution's OWN output turns out to be at
// runtime, which this file already judges correctly and separately (substitutionInCommandPosition's
// own `bodies` array, pushed from the ORIGINAL full command, independent of this heuristic).
// Recursing decide() on the SOURCE SYNTAX instead (`"$(date)"` verbatim, dollar-paren intact) hits
// substitutionInCommandPosition's OWN "a bare substitution occupying the entire text is, by
// definition, in command position" rule (self-pace-dynamic-command-word.test.ts's own pin, by
// design, for the case where that text IS the actual command) -- a category error when the text
// came from inside a quoted ARGUMENT elsewhere in the command, never from command position at
// all. Measured false-deny: `echo "$(date)" | cat; bash x.sh` (dynamic-command) -- `cat` reads the
// pipe, `bash x.sh` is an unrelated later statement, and "date" is independently safe via the
// bodies mechanism (confirmed: decide('Bash', {command: 'date'}) allows).
//
// SCOPED NARROWLY: only a literal that IS, IN FULL, one substitution is skipped. A literal that
// mixes a substitution with other literal text (`"crontab -r; $(date)"`) does not start with `$(`/
// backtick/`${`, so this returns false immediately and that literal is still pushed and checked,
// unaffected by this guard.
function isSoleSubstitution(text) {
  const t = String(text ?? '').trim()
  // $((...)) (arithmetic) is left out on purpose: its closer is TWO chars, which would need its
  // own depth rule rather than reusing the single-char one below, and it is not part of the
  // measured false-deny this guard exists for -- falling through to `false` here only means that
  // shape keeps today's (unaffected, already-tested) extraction behavior, never a regression.
  let openCh, closeCh, bodyStart
  if (t.startsWith('$(')) { openCh = '('; closeCh = ')'; bodyStart = 2 }
  else if (t.startsWith('${')) { openCh = '{'; closeCh = '}'; bodyStart = 2 }
  else if (t.startsWith('`')) { openCh = null; closeCh = '`'; bodyStart = 1 }
  else return false
  if (!t.endsWith(closeCh) || t.length <= bodyStart + closeCh.length - 1) return false
  if (!openCh) return true // backtick: no same-char nesting to depth-balance
  let depth = 0
  for (let i = bodyStart; i < t.length - 1; i++) {
    if (t[i] === openCh) depth++
    else if (t[i] === closeCh) { if (depth === 0) return false; depth-- }
  }
  return depth === 0
}

/** One level of "what would a shell run that is not this text itself": the argument of a `-c` shell
 *  or of `eval`, and -- only when something in the pipeline runs a program from stdin -- the quoted
 *  literals that would be fed to it. Every result is a proper substring of the input, so the caller
 *  can recurse on them without a depth guard. */
export function executableStrings(command) {
  const text = String(command ?? '')
  const out = []
  for (const rx of [SHELL_C_RX, EVAL_RX, HERESTRING_RX]) {
    rx.lastIndex = 0
    let m
    while ((m = rx.exec(text)) !== null) {
      // HERESTRING_RX's own precondition, stated in its definition comment, is "no -c anywhere, so
      // neither [SHELL_C_RX nor EVAL_RX] sees it" -- but the regex itself never enforces that: its
      // filler (anything but | ; & \n) happily matches straight through a `-c '<code>'` sitting
      // before the `<<<`. `bash -c 'ls' <<< "$(date)"` DOES give its program in argv ('ls'), so the
      // here-string is plain stdin data for `ls`, never re-parsed as code -- but the match still
      // fired, and card a9417631's own INVARIANT test caught the false deny this produces (the
      // here-string's substitution got judged as if it sat in command position). Card ec20dd23's
      // recursive decide() already has the real, parse-based version of this same exception
      // (settle() in substitutionInCommandPosition: `if (!f.shell || f.shell.c) return`) -- this
      // mirrors it narrowly, scoped to the HERESTRING_RX branch only, by checking whether the SAME
      // matched span already satisfies SHELL_C_RX (its program came from argv, not from this
      // here-string).
      if (rx === HERESTRING_RX) {
        // SHELL_C_RX is also global (/g): reset its own lastIndex first, so this probe never
        // depends on (or disturbs) wherever the OUTER loop's own pass over it last left off.
        SHELL_C_RX.lastIndex = 0
        const cMatch = SHELL_C_RX.exec(m[0])
        // Card 29206a91: only skip when the -c program is PROVABLY not stdin-reading (see
        // STDIN_READING_C_PROGRAM_RX above) -- a bare SHELL_C_RX hit alone is not enough.
        if (cMatch && !STDIN_READING_C_PROGRAM_RX.test(unquoteWord(cMatch[1]))) continue
      }
      // m[1] is now the WHOLE shell word (a run of adjacent quoted/bare pieces), so the quoting is
      // undone by unquoteWord rather than by picking one of three alternative groups -- that
      // three-group form is what let `"cron""tab -"` and `$'crontab -'` through (Cybersec F-2).
      // The per-piece rules (double-quoted bodies unescaped one level, single-quoted left literal)
      // live in unquoteWord and are unchanged in effect.
      const inner = unquoteWord(m[1])
      if (inner && inner !== text) out.push(inner)
    }
  }
  if (STDIN_SHELL_RX.test(text) || (HAS_PIPE_RX.test(text) && WRAPPER_POSITION_BARE_SHELL_RX.test(text))) {
    QUOTED_LITERAL_RX.lastIndex = 0
    let q
    while ((q = QUOTED_LITERAL_RX.exec(text)) !== null) {
      if (q[0] === "$'") {
        const [lit, next] = readAnsiC(text, QUOTED_LITERAL_RX.lastIndex)
        QUOTED_LITERAL_RX.lastIndex = next
        if (lit && lit !== text) out.push(lit)
        continue
      }
      const lit = q[1] ?? q[2]
      if (lit && lit !== text && !isSoleSubstitution(lit)) out.push(lit)
    }
    ECHO_TAIL_RX.lastIndex = 0
    let e
    while ((e = ECHO_TAIL_RX.exec(text)) !== null) {
      const words = (e[2].match(ECHO_ARG_WORD_RX) ?? []).map(unquoteWord)
      while (words.length > 0 && ECHO_OPTION_WORD_RX.test(words[0])) words.shift()
      const tail = words.join(' ')
      if (tail && tail !== text && !isSoleSubstitution(tail)) out.push(tail)
      // ROUND 8 (Cybersec delta-gate): printf is NOT echo. Its first remaining word is the FORMAT
      // and every later argument is substituted INTO it, reusing the format until the arguments run
      // out -- so the arguments ALONE are a line printf can emit, with the format's own text (a
      // conversion like %s, a newline) never appearing between them. Round 7 pushed only the whole
      // tail, which leaves the conversion sitting in command position and the real binary in
      // argument position, where the anchored check correctly ignores it.
      //
      // ADDITIVE, not a replacement: the format itself is emitted too, so `printf <binary>` (format
      // only, no arguments) must stay denied -- dropping the first word unconditionally would have
      // turned that existing DENY into an ALLOW. Both readings are pushed and each is judged on its
      // own. Not applied to echo, where every argument is written verbatim: there, dropping the
      // first word would invent an over-block for text the shell never runs as a command.
      if (e[1] === 'printf' && words.length > 1) {
        const substituted = words.slice(1).join(' ')
        if (substituted && substituted !== text) out.push(substituted)
      }
    }
  }
  return out
}

// A hard ceiling on how much text the gate will examine, ABOVE WHICH IT DENIES (card fa5ef179).
//
// This is a backstop, not the fix. The measured bypass was an accidental quadratic in the path
// prefix (see PATH_PREFIX): a 96 KB inert filler took 10.36 s, past the hook's registered
// `timeout: 10`, and the caller treats a timed-out hook as non-blocking -- so the payload was
// allowed unexamined. That amplification is gone; the same input is now 85 ms and the curve is
// linear out to 520 KB.
//
// The ceiling exists because "no amplification today" is not "no amplification ever". If some
// future pattern reintroduces one, this bounds what an attacker may feed it. FAIL-CLOSED is the
// whole point: a command too large to examine is refused rather than waved through, which is the
// opposite of what the timeout does.
//
// 1 MiB is chosen from the measured rate (~0.7 ms/KB), so even a hypothetical 10x regression stays
// inside the 10 s deadline. Real agent commands are orders of magnitude smaller -- a Bash call
// carrying a megabyte of text is anomalous in its own right -- so the ceiling costs nothing that
// legitimately happens, and a caller who genuinely needs to move that much data has file
// redirection and stdin.
const MAX_COMMAND_BYTES = 1048576

// Does this text reference the schedule surface? { api, dir, cli, sql, db }
// (route, store, registry tool, schedule-table SQL write, database file).
// opts.parentCtx: the command cd's into a store parent, so a bare glob word
// (`s*`) may be resolved relative to it.
export function scheduleSurfaceRefs(text, opts) {
  const vs = scheduleSurfaceVariants(text)
  // The security surface (db-write-gate): an SQL write on a security table is
  // the strong reference, the database file keeps its own narrower rule; the
  // schedule route, store and registry tool are not this mode's business.
  if (opts?.surface === 'security') {
    return {
      api: false,
      dir: false,
      cli: false,
      sql: vs.some((v) => SECURITY_SQL_WRITE_RX.test(v)),
      db: vs.some((v) => DASHBOARD_DB_REF_RX.test(v)) || globRefs(text, opts).db,
    }
  }
  const r = {
    api: vs.some((v) => SCHEDULE_API_REF_RX.test(v)),
    dir: vs.some((v) => SCHEDULE_DIR_REF_RX.test(v)),
    cli: vs.some((v) => SCHEDULE_CLI_REF_RX.test(v)),
    sql: vs.some((v) => SCHEDULE_SQL_WRITE_RX.test(v)),
    db: vs.some((v) => DASHBOARD_DB_REF_RX.test(v)),
  }
  if (!r.api || !r.dir || !r.cli || !r.db) {
    const g = globRefs(text, opts)
    r.api ||= g.api
    r.dir ||= g.dir
    r.cli ||= g.cli
    r.db ||= g.db
  }
  return r
}
// Everything except the database file, which has its own, narrower rule.
const strongRef = (r) => r.api || r.dir || r.cli || r.sql

// Does the command cd/pushd into a store PARENT (~/.claude, a config dir)?
// Then a relative glob anywhere in it may land on the store.
function cdsIntoStoreParent(command) {
  const unquoted = scheduleSurfaceVariants(command)[1]
  for (const m of unquoted.matchAll(/(?:^|[\s;&|(])(?:cd|pushd)\s+(\S+)/g)) {
    const last = normalizePathSegments(m[1]).filter(Boolean).pop() ?? ''
    if (STORE_PARENTS.some((p) => globMatchesName(last, p))) return true
  }
  return false
}

// `"$(cat <<'EOF' ... EOF)"` -- the canonical multi-line commit message -- is a
// LITERAL string: a quoted tag expands nothing and cat prints the body verbatim.
// Rewrite it to the single-quoted literal it evaluates to, so the parser below
// can see it as a plain word. If the body contains a line equal to the tag, the
// shell would have ended the heredoc THERE and run the rest; that case is left
// untouched, and maskInertLiterals then fails closed on it.
const LITERAL_HEREDOC_SUBST_RX = /"\$\(\s*cat\s+<<-?\s*(['"])([A-Za-z_]\w*)\1[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*\r?\n\s*\)"/g
function resolveLiteralHeredocSubst(cmd) {
  return cmd.replace(LITERAL_HEREDOC_SUBST_RX, (full, _q, tag, body) => {
    if (new RegExp(`^[ \\t]*${tag}[ \\t]*$`, 'm').test(body)) return full
    return `'${body.replace(/'/g, '')}'`
  })
}

// `$(cat PATH)` / `$(< PATH)` only reads a file -- the dashboard token header
// `-H "Authorization: Bearer $(cat store/.dashboard-token)"` is the fleet's own
// documented form. It becomes a marker: harmless inside double quotes, and
// rejected unquoted by the word parser (an unquoted substitution word-splits,
// so `curl -H $(cat args) URL` could smuggle -X POST in). Only when the path
// itself does not reference the surface. The TOKEN path gets a distinct marker
// because its file content is the ONLY thing form (a) accepts inside a header
// (isPlainCurlGet). That marker MUST NOT be expressible in shell source: an
// earlier draft used the literal `${DASHBOARD_TOKEN}`, which an agent can
// itself write as a real expansion -- `DASHBOARD_TOKEN=$'...\r\n...'; curl -H
// "X: ${DASHBOARD_TOKEN}"` -- reopening CR/LF smuggling. So it is a per-run
// nonce fenced by NUL, which cannot occur in a shell command's argv.
const CAT_SUBST_RX = /\$\(\s*(?:cat\s+|<\s*)((?:[\w./~@+-]|\$\w+|\$\{\w+\})+)\s*\)/g
const TOKEN_NONCE = `\u0000SPTOK${randomBytes(9).toString('hex')}\u0000`
const NONCONTENT_MARKER = '\u0000SPVAL\u0000' // any other $(...) whose output is opaque
const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// The token files a header may read, as LITERAL absolute paths (the form the
// scaffold writes into every sub-agent's CLAUDE.md: tokenPath is
// join(PROJECT_ROOT, 'store', '.dashboard-token')):
//   - <root>/store/.dashboard-token, the shared dashboard token;
//   - <root>/agents/<self>/.dashboard-token, a per-agent token file, for the
//     calling agent only (opts.selfAgent, see selfAgentFromProjectDir). On an
//     install without per-agent tokens that file does not exist, so it is
//     refused by the content check below.
// No relative path (a sub-agent runs in agents/<name>/ and could create its
// own store/.dashboard-token there), no ~ or $HOME (an expansion the command
// can redefine). And the file's CONTENT must look like a token, read when the
// gate decides: a token file with a CR/LF in it would put a second, pipelined
// request (a POST) inside the "GET". Missing or unreadable = refused.
const TOKEN_CONTENT_RX = /^[A-Za-z0-9._~+/=-]+\n?$/
export function tokenFileContentOk(path) {
  try { return TOKEN_CONTENT_RX.test(readFileSync(path, 'utf-8')) } catch { return false }
}
export function acceptedTokenFile(path, opts = {}) {
  const root = opts.projectRoot ?? PROJECT_ROOT
  const allowed = [join(root, 'store', '.dashboard-token')]
  if (opts.selfAgent && /^[A-Za-z0-9_-]+$/.test(opts.selfAgent)) allowed.push(join(root, 'agents', opts.selfAgent, '.dashboard-token'))
  return allowed.includes(path) && tokenFileContentOk(path)
}
// The calling agent: the hook's CLAUDE_PROJECT_DIR (the directory the agent's
// session was launched in, set by Claude Code for every hook process; a Bash
// `cd` does not change it) when it is exactly <root>/agents/<name>. Anything
// else -- unset, the repo root, a deeper or outside path -- is no agent, so
// only the shared token file is accepted.
export function selfAgentFromProjectDir(dir, root = PROJECT_ROOT) {
  if (!dir) return undefined
  const rel = relative(join(root, 'agents'), resolve(String(dir)))
  if (!rel || rel.startsWith('..') || rel.includes(sep) || !/^[A-Za-z0-9_-]+$/.test(rel)) return undefined
  return rel
}
function resolveCatSubst(cmd, opts) {
  return cmd.replace(CAT_SUBST_RX, (full, path) => {
    if (strongRef(scheduleSurfaceRefs(path, opts)) || opts?.keepSubst?.(path)) return full
    return acceptedTokenFile(path, opts) ? TOKEN_NONCE : NONCONTENT_MARKER
  })
}

// Any other flat `$(CMD)` -- no quotes, no nesting, no expansion inside, and no
// reference in CMD -- becomes NONCONTENT_MARKER (NUL-fenced, see above). CMD
// itself would be allowed on its own (it references nothing), and its OUTPUT is
// run-time data, which this gate cannot see in any spelling. Without this, one
// `"$(date -Iseconds)"` anywhere in a command made the whole quoting
// unresolvable and denied an unrelated read of the store (replay of real
// sub-agent tool calls). readWord treats an unquoted marker as an expansion (unknown word
// count), and headerValueIsInert rejects it in a header, so the curl checks
// still refuse it there and as a URL's start. There is no "inside the store"
// case to guard any more: a cd/pushd/popd into the store denies the whole
// command (scheduleSurfaceDeny, rule 1).
const FLAT_SUBST_RX = /\$\(([^()'"`$\\]*)\)/g
function resolveFlatSubst(cmd, opts) {
  return cmd.replace(FLAT_SUBST_RX, (full, inner) => {
    // opts.keepSubst: a caller's own reference (db-write-gate: a protected install
    // path) keeps the substitution as written, so the word stays unparsable there
    return strongRef(scheduleSurfaceRefs(inner, opts)) || opts?.keepSubst?.(inner) ? full : NONCONTENT_MARKER
  })
}

// Split a command into the segments the SHELL would see: separators inside
// quotes or heredoc bodies do not split (maskInertLiterals decides that), and
// a heredoc body is handed back to the segment whose `<<` owns it. Returns null
// when the quoting cannot be resolved -- the caller then denies.
// A `|` right after a `>` is the `>|` (noclobber-override) redirection, not a pipe (ENVRELAXGATE1104, measured: the
// db-write-gate read `echo x >| <protected>` as `echo x >` piped into running the protected path, and let it through).
const SEGMENT_SEP_RX = /\|\||&&|\|&|;;|[;\n]|(?<!>)\||(?<![<>])&(?!>)/g
export function shellSegments(command, opts) {
  const src = resolveFlatSubst(resolveCatSubst(resolveLiteralHeredocSubst(String(command ?? '')), opts), opts)
    .replace(/\\\r?\n/g, ' ')
  const heredocs = []
  const comments = []
  const masked = maskInertLiterals(src, heredocs, false, comments)
  if (masked == null || masked.length !== src.length) return null
  // GATECOMMENTQUOTE1104: a comment is no part of its segment's words (same length, so the ranges still line up)
  let plain = src
  for (const k of comments) plain = plain.slice(0, k.start) + ' '.repeat(k.end - k.start) + plain.slice(k.end)
  const ranges = []
  let start = 0
  for (const m of masked.matchAll(SEGMENT_SEP_RX)) {
    ranges.push({ start, end: m.index, sep: m[0] })
    start = m.index + m[0].length
  }
  ranges.push({ start, end: src.length, sep: '' })
  const segs = []
  for (const r of ranges) {
    // a range that lies inside a heredoc body/terminator belongs to its owner
    if (heredocs.some((h) => r.start >= h.bodyStart && r.end <= h.end)) continue
    const own = plain.slice(r.start, r.end)
    // an empty range (`a |<newline>b`) is skipped WITHOUT touching the previous
    // separator: the pipe before it still connects to the next real command
    if (!own.trim()) continue
    const bodies = heredocs
      .filter((h) => h.opStart >= r.start && h.opStart < r.end)
      .map((h) => src.slice(h.bodyStart, h.bodyEnd))
    segs.push({ own: own.trim(), bodies, text: [own.trim(), ...bodies].join('\n'), sep: r.sep })
  }
  return segs
}

// Plain-word parser for one segment. Returns [{ value, dollar, star, ansi }] or
// null when the segment is not a plain word list: a command or process
// substitution, grouping, brace expansion, a here-string. Redirections are
// parsed, not rejected: an output target lands on `words.redirects` (the caller
// decides whether it may be written); an fd dup (2>&1/0<&3) and an input
// redirect's target are dropped, but their mere PRESENCE is recorded on
// `words.hasInputRedirect` (card 0120d19a NO-GO F1) -- isPlainCurlGet needs to
// know whether curl's own stdin is still the pipe it was trusted for.
const HEREDOC_OP_RX = /<<-?\s*(?:'[^']*'|"[^"]*"|[A-Za-z_]\w*)/g
const REDIRECT_OP_RX = /^(?:\d|&)?(?:>>|>\||>|<(?![<(]))/

function readWord(s, i) {
  let value = ''
  let dollar = false // an UNQUOTED expansion: word splitting can turn it into several words
  let star = false // an unquoted * or [ glob
  let ansi = false // a $'...' part: its \r \n escapes become real control characters
  while (i < s.length && !/\s/.test(s[i])) {
    const c = s[i]
    if (c === "'") {
      const e = s.indexOf("'", i + 1)
      if (e === -1) return null
      value += s.slice(i + 1, e); i = e + 1; continue
    }
    if (c === '$' && s[i + 1] === "'") {
      let j = i + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) return null
      value += s.slice(i + 2, j); ansi = true; i = j + 1; continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '`' || (s[j] === '$' && s[j + 1] === '(')) return null
        // inside "..." bash drops the backslash only before $ ` " \ and newline
        if (s[j] === '\\' && j + 1 < s.length) {
          value += '$`"\\\n'.includes(s[j + 1]) ? s[j + 1] : s.slice(j, j + 2)
          j += 2; continue
        }
        value += s[j]; j++
      }
      if (j >= s.length) return null
      i = j + 1; continue
    }
    if (c === '\\') {
      if (i + 1 >= s.length) return null
      value += s[i + 1]; i += 2; continue
    }
    if (c === '$' && s[i + 1] === '{') { // ${NAME...}: an expansion, unless it nests a command
      const e = s.indexOf('}', i + 2)
      if (e === -1 || /[`{]|\$\(/.test(s.slice(i + 2, e))) return null
      value += s.slice(i, e + 1); dollar = true; i = e + 1; continue
    }
    if ('`(){}<>;&|'.includes(c)) return null
    if (c === '$' || c === '\u0000') dollar = true // $ or a NUL substitution marker
    if (c === '*' || c === '[') star = true
    value += c; i++
  }
  return { word: { value, dollar, star, ansi }, i }
}

export function shellWords(text) {
  const s = String(text).replace(HEREDOC_OP_RX, ' ')
  const words = []
  words.redirects = []
  // card 0120d19a, WhiteHat F1 / RedHat F1 (both NO-GO on the same gap): an INPUT redirect
  // (`< file`, `0< file`, `<&N`) was parsed (so it never broke tokenising) but never recorded
  // anywhere -- isPlainCurlGet's trustedStdin check only ever asked what feeds the PIPE into curl,
  // never whether curl's own stdin was then overridden by a later redirect on the same segment.
  // That let `printf TRUSTED | curl -q -s -H @- URL < evil-headers` read `-H @-`'s header lines
  // from the redirect instead of the proven printf, measured live to inject an attacker-chosen
  // Authorization value and extra headers. Tracked as a bare boolean, not the target: the mere
  // presence of a non-default stdin source is disqualifying here, the target text is irrelevant.
  words.hasInputRedirect = false
  let i = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (i >= s.length) break
    const op = REDIRECT_OP_RX.exec(s.slice(i))
    if (op) {
      i += op[0].length
      const isOutput = op[0].includes('>')
      if (s[i] === '&' && /\d/.test(s[i + 1] ?? '')) { // 2>&1 / 0<&3: fd dup, no file
        if (!isOutput) words.hasInputRedirect = true
        i += 2; continue
      }
      while (i < s.length && /\s/.test(s[i])) i++
      const t = readWord(s, i)
      if (!t || !t.word.value) return null
      if (isOutput) words.redirects.push(t.word) // output: a file gets written
      else words.hasInputRedirect = true // input: stdin no longer comes from the pipe/terminal
      i = t.i
      continue
    }
    const r = readWord(s, i)
    if (!r) return null
    words.push(r.word)
    i = r.i
  }
  return words
}

// System directories a tool's real binary lives in. A command word is trusted
// (forms a/b/c) only as a BARE name (`curl`) or as an EXACT absolute path in one
// of these (`/usr/bin/curl`). `./curl`, `/tmp/cat`, `$X/curl`, a relative path:
// not trusted -> commandName returns '' -> neither form matches -> deny.
const SYSTEM_BIN_DIRS = ['/usr/bin/', '/bin/', '/usr/local/bin/', '/usr/sbin/', '/sbin/', '/opt/homebrew/bin/']
export function commandName(words) {
  const w = words[0]
  if (!w || w.dollar || w.value.includes('$')) return ''
  const v = w.value
  if (!v.includes('/')) return v // bare name
  const base = v.slice(v.lastIndexOf('/') + 1)
  return SYSTEM_BIN_DIRS.some((d) => v === d + base) ? base : ''
}

// curl's option grammar, as far as this gate needs it. An option not listed
// here makes parseCurl return null: unknown means not provable.
const CURL_NOARG = new Set([
  '-s', '--silent', '-S', '--show-error', '-f', '--fail', '--fail-with-body', '-L', '--location',
  '-i', '--include', '-I', '--head', '-k', '--insecure', '-v', '--verbose', '-g', '--globoff',
  '-G', '--get', '--compressed', '--no-progress-meter', '-N', '--no-buffer', '-4', '-6',
])
const CURL_SHORT_NOARG = 'sSfLiIkvgGN46'
const CURL_ARG_OPTS = new Map([
  ['-H', 'header'], ['--header', 'header'],
  // 'safe' = checked against the installed curl 8.5.0 man page (2026-09-28):
  // no file written, no config read, no change to the request. -w/--write-out
  // is NOT safe: its %output{file} / %output{>>file} (curl >= 8.3.0) writes a
  // file of the caller's choosing.
  ['-m', 'safe'], ['--max-time', 'safe'], ['--connect-timeout', 'safe'],
  ['-w', 'file'], ['--write-out', 'file'],
  ['-A', 'header'], ['--user-agent', 'header'], ['-e', 'header'], ['--referer', 'header'],
  ['--retry', 'safe'], ['--retry-delay', 'safe'], ['--retry-max-time', 'safe'],
  ['-X', 'method'], ['--request', 'method'],
  ['-d', 'data'], ['--data', 'data'], ['--data-raw', 'data'], ['--data-binary', 'data'],
  ['--data-ascii', 'data'], ['--data-urlencode', 'data'], ['--json', 'data'],
  ['-F', 'body'], ['--form', 'body'], ['-T', 'body'], ['--upload-file', 'body'],
  ['-K', 'config'], ['--config', 'config'],
  ['-o', 'file'], ['--output', 'file'], ['-D', 'file'], ['--dump-header', 'file'], ['-c', 'file'], ['--cookie-jar', 'file'],
  ['-u', 'auth'], ['--user', 'auth'], ['-b', 'auth'], ['--cookie', 'auth'],
  ['--url', 'url'],
  ['-x', 'route'], ['--proxy', 'route'], ['--resolve', 'route'], ['--connect-to', 'route'], ['--unix-socket', 'route'],
])

function parseCurl(words) {
  const out = { urls: [], kinds: new Set(), dataIdx: new Set(), stdinData: false, sent: [], noCurlrc: false, configs: [] }
  const record = (kind, idx, value) => {
    out.kinds.add(kind)
    if (kind === 'config') out.configs.push(value)
    if (kind === 'header') out.sent.push({ value, ansi: words[idx].ansi })
    if (kind === 'data') {
      out.dataIdx.add(idx)
      if (value === '@-') out.stdinData = true
    }
    if (kind === 'url') out.urls.push(words[idx])
  }
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    const v = w.value
    if (w.dollar) return null // unquoted expansion: its word count is unknown
    // -q / --disable skips the curlrc, but ONLY as the very first argument
    if (i === 1 && (v === '-q' || v === '--disable')) { out.noCurlrc = true; continue }
    if (v === '--') return null
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = eq >= 0 ? v.slice(0, eq) : v
      if (eq < 0 && CURL_NOARG.has(name)) continue
      const kind = CURL_ARG_OPTS.get(name)
      if (!kind) return null
      if (eq >= 0) { record(kind, i, v.slice(eq + 1)); continue }
      if (i + 1 >= words.length) return null
      i++; record(kind, i, words[i].value); continue
    }
    if (v.startsWith('-') && v.length > 1) {
      if (v.includes('$')) return null
      for (let j = 1; j < v.length; j++) {
        if (CURL_SHORT_NOARG.includes(v[j])) continue
        const kind = CURL_ARG_OPTS.get('-' + v[j])
        if (!kind) return null
        const rest = v.slice(j + 1)
        if (rest) record(kind, i, rest)
        else { if (i + 1 >= words.length) return null; i++; record(kind, i, words[i].value) }
        break
      }
      continue
    }
    out.urls.push(w)
  }
  return out
}

// Form (a): a plain curl GET. The scheme must be literal: a URL that STARTS with
// an expansion (`"$D/api/schedules"`) can carry gopher:// or dict://, which let
// curl write raw bytes -- a POST -- to the port.
//
// Header values (-H, -A, -e) must not be able to carry a line break. Measured
// 2026-09-28 against a raw socket: curl 8.5.0 sends `-H $'X: a\r\n\r\nPOST
// /api/schedules HTTP/1.1...'` VERBATIM, i.e. a second, pipelined POST rides
// inside the "GET". (A CR/LF in the URL is refused by curl itself, exit 3,
// measured the same way.) So a header value may contain no control character,
// no $'...' part, and no expansion other than the dashboard token file; and
// not the `@file` form in general, which reads header lines from a file this
// gate cannot see. The ONE exception is `@-` (stdin), and ONLY when the caller
// has already proven (trustedStdin) that stdin is fed by nothing but the
// fork's own canonical token-printf (isTrustedTokenPrintf, below) -- the
// fork's token-in-argv-guard forbids the alternative (the token typed into
// curl's own argv), so this form has to be trusted some other way, not
// rejected outright (card 0120d19a, MikroB decision 2026-11-07: the fork's
// argv-leak rule wins, fix the allowlist instead of exempting the inline
// form). `@` followed by anything else (a real file, `@-` without a proven
// source) stays rejected, same as before. The token nonce (the resolved
// `$(cat store/.dashboard-token)`) is stripped FIRST; then any control char --
// a NUL from a non-token substitution, or a real CR/LF -- and any surviving
// `$` (a literal `${DASHBOARD_TOKEN}` the agent wrote, or any other
// expansion) make the value non-inert.
function headerValueIsInert(h, trustedStdin = false) {
  if (h.ansi) return false
  if (h.value.startsWith('@')) return trustedStdin && h.value === '@-'
  const stripped = h.value.split(TOKEN_NONCE).join('')
  if (/[\x00-\x1f\x7f]/.test(stripped)) return false
  return !stripped.includes('$')
}

// The fork's own sanctioned shape for feeding curl a Bearer header without
// ever putting the token in curl's argv (card 0120d19a): the token read from
// an ACCEPTED file, formatted, and piped to stdin -- nothing else in the
// printf, nothing else in the pipe. Checked on the RAW segment text, which by
// the time shellSegments runs has already had an accepted `$(cat <file>)`
// replaced by TOKEN_NONCE (resolveCatSubst, above) -- so this never reads a
// file itself, it only recognises that substitution already happened.
// Exactly 3 words (printf, format, value): a 4th word -- an extra flag, an
// extra argument, trailing junk -- is refused by construction, not by a
// separate check.
// Literal backslash+n (2 chars), NOT an actual newline: a single-quoted shell word's VALUE is the
// raw text between the quotes, unescaped by the shell -- printf interprets \n as a newline only
// when IT runs, at which point this gate has already made its decision on the raw characters.
const TRUSTED_PRINTF_FORMAT = 'Authorization: Bearer %s\\n'
function isTrustedTokenPrintf(segOwn) {
  const words = shellWords(segOwn)
  if (!words || words.length !== 3 || words.redirects.length) return false
  if (commandName(words) !== 'printf') return false
  return words[1].value === TRUSTED_PRINTF_FORMAT && words[2].value === TOKEN_NONCE
}

// curl reads ~/.curlrc (or $CURL_HOME/.curlrc, $XDG_CONFIG_HOME/curlrc) before
// its command line, and a curlrc can say `request = POST` / `data = ...` /
// `output = ...`. Form (a) therefore requires -q as the FIRST argument (the
// only position where curl honours it) instead of guessing at run time whether
// a curlrc exists: that guess could not see one written earlier in the same
// command. The scheme must be a literal http(s)://: without one, curl guesses
// the protocol from the host name (ftp., dict., ...).
function isPlainCurlGet(words, trustedStdin = false) {
  // card 0120d19a NO-GO F1: a plain GET never needs its own stdin source, trusted or not -- the
  // ONLY reason stdin matters at all is `-H @-` consuming the PIPE that fed this segment, and an
  // extra `< file`/`<&N` redirect on the curl segment itself replaces that pipe's stdin silently.
  if (words.hasInputRedirect) return false
  const p = parseCurl(words)
  if (!p || !p.noCurlrc) return false
  for (const k of p.kinds) if (k !== 'header' && k !== 'safe') return false
  if (!p.sent.every((h) => headerValueIsInert(h, trustedStdin))) return false
  if (p.urls.length !== 1) return false
  const u = p.urls[0]
  if (u.star) return false
  return /^https?:\/\//i.test(u.value)
}

// Form (b): commands that can neither write a file (other than through a
// redirect, which the caller checks) nor open a socket, and -- for their output
// -- the only consumers allowed on a pipe. No tee, awk, xargs, tree (-o), file
// (-C); sed and sort only in a shape whose options cannot write or exec.
const READ_ONLY_FS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'stat', 'du', 'readlink', 'realpath',
  'basename', 'dirname', 'test', '[', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum', 'find', 'echo', 'printf',
  'date', 'pwd', 'true', 'false', 'sed', 'sort', 'cut', 'tr', 'nl', 'uniq', 'column',
])
const TEXT_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'head', 'tail', 'wc', 'cut', 'tr', 'nl', 'cat', 'uniq', 'column', 'sort', 'sed'])
const FIND_ACTION_RX = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/
// sed: only -n/-E/-r and print/delete scripts -- a line range (`1,60p`, `$d`), a /regex/ address (`/^X=/p`), or a
// substitution printing its result (`s/^WEB_PORT=//p`, the seed skills' port read, ENVRELAXGATE1104) with only the
// g/p/I/i/number flags -- no `w file`, no `e command`, no second command, no -i.
const SED_ADDR = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)*/)`
const SED_PART = String.raw`(?:[^/\\\n]|\\.)*`
const SED_SCRIPT_RX = new RegExp(String.raw`^(?:(?:${SED_ADDR}(?:,${SED_ADDR})?)?(?:[pd]|s/${SED_PART}/${SED_PART}/[gpIi0-9]*);?)+$`)
function sedIsPrintOnly(words) {
  let script = 0
  for (const w of words.slice(1)) {
    if (/^-[nEr]+$/.test(w.value) || w.value === '--quiet') continue
    if (w.value.startsWith('-')) return false
    if (!script++) { if (!SED_SCRIPT_RX.test(w.value)) return false }
  }
  return script > 0
}
// sort: -o writes a file, --compress-program runs one
function sortIsReadOnly(words) {
  return words.slice(1).every((w) => !w.value.startsWith('-') || /^-[bdfghinMRrsuVz]+$/.test(w.value) || /^-[kt]/.test(w.value))
}

export function isReadOnlyFsCommand(words, name) {
  if (!READ_ONLY_FS.has(name)) return false
  // uniq's SECOND operand is an output file
  if (name === 'uniq') return words.slice(1).filter((w) => !w.value.startsWith('-')).length <= 1
  if (name === 'find') return !words.some((w) => w.dollar || w.star || FIND_ACTION_RX.test(w.value))
  if (name === 'rg') return !words.some((w) => w.value.startsWith('--pre'))
  if (name === 'sed') return sedIsPrintOnly(words)
  if (name === 'sort') return sortIsReadOnly(words)
  return true
}

const AGENT_MSG_RX = /(?:^|\/)scripts\/agent-msg\.sh$/
const KANBAN_TOOL_RX = /(?:^|\/)scripts\/kartya-es-ertesites\.py$/
function isPipeSink(words, name) {
  if (TEXT_FILTERS.has(name)) return isReadOnlyFsCommand(words, name)
  // the inter-agent helper: its stdin becomes message content, nothing else
  const script = (name === 'bash' || name === 'sh') ? words[1] : words[0]
  return !!script && AGENT_MSG_RX.test(script.value) && words.every((w) => !w.dollar)
}

// Does a later segment of the same command run or feed a file segment [k] wrote? Then the file is a script, whatever
// wrote it: an interpreter, sqlite3 or a shell given it (as an argument or on stdin), `source` / `.`, chmod, the file as
// the command word, or a reader of it piped into one of them. A file only sent on (curl -d @file, the kanban tool's
// --comment-file) is not run. [targets]: the written words as the command spells them. A run in a LATER Bash call is the
// stated limit, as for a file written with the Write tool.
// An interpreter runs the file when it is its script (the first word that is not an option), its stdin, or named in
// its -c/-e code; a script that only takes the file as data (the kanban tool's --comment-file) does not.
const FILE_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'node', 'nodejs', 'deno', 'bun', 'ruby',
  'perl', 'php', 'osascript', 'tsx'])
// The rest run or hand on whatever file they name.
const FILE_RUNNERS = new Set(['sqlite3', 'sqlite', 'source', '.', 'chmod', 'env', 'xargs', 'exec', 'eval', 'npx'])
const isInterpreter = (name) => FILE_INTERPRETERS.has(name) || /^python[0-9.]*$/.test(name)
const isFileRunner = (name) => FILE_RUNNERS.has(name) || isInterpreter(name)
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function laterRuns(segs, k, targets) {
  if (!targets.length) return false
  for (let j = k + 1; j < segs.length; j++) {
    const s = segs[j]
    if (!targets.some((t) => [s.own, ...s.bodies].join('\n').includes(t))) continue
    const words = shellWords(s.own)
    if (!words || !words.length) return true
    const first = words[0].value
    if (targets.includes(first)) return true
    const name = commandName(words) || first.slice(first.lastIndexOf('/') + 1)
    if (isInterpreter(name)) {
      const stdin = targets.some((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}`).test(s.own))
      const code = words.some((w, i) => /^-[A-Za-z]*[ceE]$/.test(w.value) && targets.some((t) => (words[i + 1]?.value ?? '').includes(t)))
      const script = words.slice(1).find((w) => !w.value.startsWith('-'))
      if (stdin || code || (script && targets.includes(script.value))) return true
      continue
    }
    if (FILE_RUNNERS.has(name)) return true
    if ((s.sep === '|' || s.sep === '|&') && segs[j + 1]) {
      const nw = shellWords(segs[j + 1].own)
      if (!nw || isFileRunner(commandName(nw))) return true
    }
  }
  return false
}

function pipesOnlyIntoSinks(segs, k, redirectsOk) {
  for (let j = k; j < segs.length - 1 && (segs[j].sep === '|' || segs[j].sep === '|&'); j++) {
    const next = segs[j + 1]
    const words = shellWords(next.own)
    if (!words || !isPipeSink(words, commandName(words)) || next.bodies.length || !redirectsOk(words)) return false
  }
  return true
}

// gh/glab prose flags (the set stripProseArguments blanks), and the flags that
// read the same prose from a file (`-` = stdin, i.e. a heredoc on the segment).
const GH_PROSE_FLAGS = new Set(['--body', '--message', '--notes', '--title', '--subject', '-b', '-m', '-t'])
const GH_PROSE_FILE_FLAGS = new Set(['--body-file', '--notes-file', '-F'])

// Form (c): the segment's text with its LITERAL message data removed. The data
// words are found by the carrier's own grammar; anything not recognised keeps
// the full text, so the reference stays and the segment is denied.
export function dataResidue(seg, words, name, opts) {
  const keep = (drop) => words.filter((_, i) => !drop.has(i)).map((w) => w.value).join(' ')
  // The kanban write tool (security surface only): its --title is card text, and
  // the tool writes kanban_cards / kanban_comments, never a security table. Run
  // as `python3 <path>/scripts/kartya-es-ertesites.py ...`, no interpreter option
  // before the script, no expansion in any word.
  if (opts?.surface === 'security' && /^python[0-9.]*$/.test(name) && KANBAN_TOOL_RX.test(words[1]?.value ?? '')
    && !words.some((w) => w.dollar)) {
    const drop = new Set()
    for (let j = 2; j < words.length; j++) {
      const v = words[j].value
      if (v === '--title') { drop.add(j + 1); j++; continue }
      if (v.startsWith('--title=')) drop.add(j)
    }
    return [keep(drop), ...seg.bodies].join('\n')
  }
  if (name === 'curl') {
    const p = parseCurl(words)
    if (!p || p.kinds.has('config')) return seg.text
    return [keep(p.dataIdx), ...(p.stdinData ? [] : seg.bodies)].join('\n')
  }
  if (name === 'git') {
    let i = 1
    while (i < words.length && words[i].value.startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(words[i].value)) i++
      i++
    }
    if (!['commit', 'tag', 'stash'].includes(words[i]?.value)) return seg.text
    const drop = new Set()
    let stdinMsg = false
    for (let j = i + 1; j < words.length; j++) {
      const v = words[j].value
      if (v === '--message' || /^-[a-zA-Z]*m$/.test(v)) { drop.add(j + 1); j++; continue }
      if (/^-m./.test(v) || v.startsWith('--message=')) { drop.add(j); continue }
      if ((v === '-F' || v === '--file') && words[j + 1]?.value === '-') { stdinMsg = true; j++; continue }
      if (v === '-F-' || v === '--file=-') stdinMsg = true
    }
    return [keep(drop), ...(stdinMsg ? [] : seg.bodies)].join('\n')
  }
  if (name === 'gh' || name === 'glab') {
    // `gh api` sends a request of the caller's choosing: never message data
    if (words.slice(1).some((w) => w.value === 'api')) return seg.text
    const drop = new Set()
    let stdinMsg = false
    for (let j = 1; j < words.length; j++) {
      const v = words[j].value
      const eq = v.indexOf('=')
      const flag = v.startsWith('--') && eq > 0 ? v.slice(0, eq) : v
      if (GH_PROSE_FLAGS.has(flag)) {
        if (flag !== v) drop.add(j) // --body=TEXT
        else { drop.add(j + 1); j++ }
        continue
      }
      if (GH_PROSE_FILE_FLAGS.has(flag)) {
        const val = flag !== v ? v.slice(eq + 1) : words[j + 1]?.value
        if (val === '-') stdinMsg = true
        if (flag === v) j++
      }
    }
    return [keep(drop), ...(stdinMsg ? [] : seg.bodies)].join('\n')
  }
  const helperAt = (name === 'bash' || name === 'sh') ? 1 : 0
  if (words[helperAt] && AGENT_MSG_RX.test(words[helperAt].value) && !words.some((w) => w.dollar)) {
    // <from> <to> <content | -> ; stdin content comes from a heredoc or a pipe
    const contentIdx = helperAt + 3
    const drop = new Set([contentIdx])
    const stdinMsg = words[contentIdx]?.value === '-'
    return [keep(drop), ...(stdinMsg ? [] : seg.bodies)].join('\n')
  }
  return seg.text
}

// The registry tool's read-only use: `node|tsx <path>/schedule-registry-cli.(js|ts)
// status|verify ...` or `npx [--no-install|-y] tsx <path> status|verify ...`.
// No runner option before the script (`node --import X`, `-e`), no expansion
// in any word. register / unregister / no subcommand / anything else: denied.
const SCHEDULE_CLI_SCRIPT_RX = /(?:^|\/)schedule-registry-cli\.(?:[cm]?js|[cm]?ts)$/
const SCHEDULE_CLI_READ_SUBCOMMANDS = new Set(['status', 'verify'])
function isRegistryCliRead(words, name) {
  let i = 1
  if (name === 'npx') {
    while (['--no-install', '--yes', '-y'].includes(words[i]?.value)) i++
    if (words[i]?.value !== 'tsx') return false
    i++
  } else if (name !== 'node' && name !== 'tsx') return false
  const script = words[i]
  if (!script || script.dollar || script.star || !SCHEDULE_CLI_SCRIPT_RX.test(script.value)) return false
  if (!SCHEDULE_CLI_READ_SUBCOMMANDS.has(words[i + 1]?.value)) return false
  return words.every((w) => !w.dollar && !w.star)
}
// A developer sub-agent may stage, diff or log the tool's SOURCE: git index and
// history commands that never execute it, without -c (an alias or a pager is a
// command) and without an external diff driver.
const GIT_SOURCE_SUBCOMMANDS = new Set(['add', 'diff', 'log', 'show', 'status', 'blame', 'ls-files', 'grep', 'restore'])
function isGitSourceCommand(words, name) {
  if (name !== 'git') return false
  if (words.some((w) => w.dollar || /^(?:-c|--exec-path(?:=.*)?|--ext-diff|--textconv|-p|--paginate)$/.test(w.value))) return false
  return GIT_SOURCE_SUBCOMMANDS.has(words[1]?.value)
}

// The database file: a FILE-level write. Reads by any program pass; an SQL
// write on a schedule table is caught separately (SCHEDULE_SQL_WRITE_RX), and
// an SQL write through a script file is a stated limit.
const DB_FILE_WRITERS = new Set(['cp', 'mv', 'tee', 'dd', 'rm', 'ln', 'truncate', 'install', 'rsync', 'shred', 'unlink', 'touch', 'scp', 'tar', 'unzip', 'patch'])
const SQLITE_FILE_DOT_RX = /(?:^|[\s'"])\.(?:read|restore|import|load|shell|system|clone|backup|save)\b|(?:^|\s)-init\b/
function dbSegmentWrites(words, name, text) {
  if (DB_FILE_WRITERS.has(name)) return true
  if (name === 'sed' && words.some((w) => /^-[a-zA-Z]*i/.test(w.value) || w.value.startsWith('--in-place'))) return true
  if ((name === 'perl' || name === 'ruby') && words.some((w) => /^-[a-zA-Z]*i/.test(w.value))) return true
  if (/^sqlite3?$/.test(name) && SQLITE_FILE_DOT_RX.test(text)) return true
  return name === '' // an untrusted command path (./x, $X/x) naming the database
}

// Shell grammar around a command that this check steps over: a loop/branch
// keyword in front of it, or a keyword standing alone.
const CONTROL_PREFIX_RX = /^(?:(?:do|then|else|elif|if|while|until|!|\{)\s+)+/
const CONTROL_ALONE_RX = /^(?:done|fi|esac|\}|else|then|do)$/
const ASSIGN_RX = /^([A-Za-z_]\w*)=/
// `NAME+=value`: bash's append-assignment operator (card 5c44d8cf).
const APPEND_ASSIGN_RX = /^([A-Za-z_]\w*)\+=/
const DECLARE_WORDS = new Set(['export', 'local', 'declare', 'readonly', 'typeset'])

// The names an assignment-only segment (`D=~/.claude/scheduled-tasks/x`,
// `export U=...`) assigns, or null when the segment does anything else.
function assignedNames(words) {
  const rest = DECLARE_WORDS.has(words[0]?.value) ? words.slice(1).filter((w) => !/^-\w+$/.test(w.value)) : words
  if (!rest.length || !rest.every((w) => ASSIGN_RX.test(w.value))) return null
  return rest.map((w) => ASSIGN_RX.exec(w.value)[1])
}

// Words that name/shadow a command: a definition (`function`), a builtin that
// runs or redefines one (`alias`, `enable`, `builtin`, `command`, `exec`). When
// the command touches the surface, ANY of these in command position denies --
// they exist to make an allowed name (`ls`, `curl`) do something else.
const SHADOW_WORDS = new Set(['alias', 'enable', 'builtin', 'command', 'exec', 'function'])
// A function definition in command position: `name()` / `name ()` / `function name`.
const FUNCTION_DEF_RX = /^(?:function\s+[\w-]+|[\w-]+\s*\(\s*\))/

// The same invariants, applied to the WHOLE command with quoted text and
// heredoc bodies blanked, at every command position -- after `(`, `{`, `;`,
// `&`, `|`, a backtick or a newline, past `!`/keywords/env assignments -- so a
// definition opening a subshell or group (`(ls(){ cp ...; }; ls <store>)`) is
// seen too. A `name()` anywhere in unquoted shell text is a definition (or a
// syntax error), so that one needs no position at all.
const CMD_POS = String.raw`(?:^|[;&|(){}\n\x60])\s*(?:(?:!|do|then|else|elif|if|while|until|time)\s+|[A-Za-z_]\w*=\S*\s+)*(?:\S*/)?`
const ANY_FUNCTION_DEF_RX = /[\w.:-]+\s*\(\s*\)/
const SHADOW_ANYWHERE_RX = new RegExp(`${CMD_POS}(?:alias|enable|builtin|command|exec|function)(?=\\s|$)`)
// Builtins that assign a variable the taint tracking cannot see (their NAME is
// not a `NAME=value` word): printf -v, read, mapfile/readarray, getopts, and a
// nameref (declare/local/typeset -n). Once the command references the surface,
// any of them denies -- flat, instead of modelling each one's assignment.
const VAR_WRITER_RX = new RegExp(`${CMD_POS}(?:printf\\s+(?:-[^\\s]*\\s+)*-v\\b|read\\b|mapfile\\b|readarray\\b|getopts\\b|(?:declare|local|typeset)\\s+(?:-\\w+\\s+)*-\\w*n)`)
function wholeCommandShadows(command) {
  const src = String(command ?? '').replace(/\\\r?\n/g, ' ')
  const masked = maskInertLiterals(src, [], true)
  if (masked == null) return true // unresolvable: fail closed
  return ANY_FUNCTION_DEF_RX.test(masked) || SHADOW_ANYWHERE_RX.test(masked) || VAR_WRITER_RX.test(masked)
}

// The definition/shadow half of wholeCommandShadows, without the variable writers.
function wholeCommandDefines(command) {
  const masked = maskInertLiterals(String(command ?? '').replace(/\\\r?\n/g, ' '), [], true)
  return masked == null || ANY_FUNCTION_DEF_RX.test(masked) || SHADOW_ANYWHERE_RX.test(masked)
}

// Builtins that put a shell variable into the ENVIRONMENT of later commands:
// export, declare/typeset/local -x, and set -a / set -o allexport. A program
// reads its environment without spelling `$NAME` on the command line
// (`os.environ['U']`, `process.env.U`), so the taint tracking below cannot see
// that use. Once a variable carries a reference, any of these denies (flat).
const ENV_EXPORT_RX = new RegExp(`${CMD_POS}(?:export(?=\\s|$)|(?:declare|local|typeset)\\s+(?:-\\w+\\s+)*-\\w*x|set\\s+(?:-\\w*a|-o\\s+allexport))`)
function wholeCommandExports(command) {
  const masked = maskInertLiterals(String(command ?? '').replace(/\\\r?\n/g, ' '), [], true)
  return masked == null || ENV_EXPORT_RX.test(masked)
}

// Card a6c7780d (RedHat msg 19773 point 3, MEDIUM, shared with upstream): a local FILE a curl
// `-K`/`--config` argument names, read right here before the Bash call runs (this hook executes
// synchronously, on the same machine, strictly before the tool call it is gating). curl's config
// directives (url=/data=/header=/...) can place the whole request in that file instead of on the
// command line, so the command's own text carries no reference for scheduleSurfaceRefs to find --
// exactly the class the module header above calls "not provable from a single command's text",
// except this ONE instance IS provable: the file is local and already on disk. `-K -`/`-K-`/
// `--config -` (stdin) are a different, already-covered mechanism (CURL_CONFIG_STDIN_RX, card
// 0ecff3ae/0120d19a) and are skipped here to avoid overlapping two independent checks on the same
// shape. A value containing `$` (an expansion this function does not resolve) or unreadable/over
// the size cap is skipped, not denied -- this function only ever ADDS a denial, so being
// conservative here costs nothing a prior round already covered.
const CONFIG_FILE_MAX_BYTES = 262144
function curlConfigFileRefs(command, opts) {
  const segs = shellSegments(command, opts)
  if (!segs) return false
  for (const seg of segs) {
    const words = shellWords(seg.own)
    if (!words || !words.length) continue
    if (commandName(words) !== 'curl') continue
    const p = parseCurl(words)
    if (!p) continue
    for (const value of p.configs) {
      if (value === '-' || /^-+$/.test(value) || value.includes('$')) continue
      const abs = value.startsWith('/') ? value : resolve(String(opts.cwd ?? process.cwd()), value)
      let stat
      try { stat = statSync(abs) } catch { continue }
      if (!stat.isFile() || stat.size > CONFIG_FILE_MAX_BYTES) continue
      let content
      try { content = readFileSync(abs, 'utf-8') } catch { continue }
      const r = scheduleSurfaceRefs(content, opts)
      if (strongRef(r) || r.db) return true
    }
  }
  return false
}

// Card a6c7780d point (c): a base64 blob piped through `base64 -d`/`-D`/`--decode` into a shell
// reading its stdin -- the command's own text is the ENCODED bytes, which spell no reference
// scheduleSurfaceVariants can find (base64 is not an escape decodeEscapes resolves: its alphabet
// overlaps ordinary text too much to decode unconditionally without manufacturing false matches
// out of innocent base64 unrelated to this surface). Gated on an ACTUAL pipe into an ACTUAL
// stdin-reading shell -- the same two-part, independently-proven STDIN_SHELL_RX /
// HAS_PIPE_RX+WRAPPER_POSITION_BARE_SHELL_RX condition executableStrings already uses for the
// identical reason (card 1a609c01 round 4) -- plus the literal word `base64`, so this never touches
// a command that neither decodes nor pipes into a shell. Only a candidate run that decodes to a
// REFERENCE denies; base64 used for anything else is untouched.
const BASE64_TOKEN_RX = /[A-Za-z0-9+/]{16,}={0,2}/g
function decodedBase64Refs(command, opts) {
  if (!/\bbase64\b/i.test(command)) return false
  if (!(STDIN_SHELL_RX.test(command) || (HAS_PIPE_RX.test(command) && WRAPPER_POSITION_BARE_SHELL_RX.test(command)))) return false
  for (const m of command.matchAll(BASE64_TOKEN_RX)) {
    let decoded
    try { decoded = Buffer.from(m[0], 'base64').toString('utf8') } catch { continue }
    if (!decoded) continue
    const r = scheduleSurfaceRefs(decoded, opts)
    if (strongRef(r) || r.db) return true
  }
  return false
}

// The decision for one Bash command. true = deny.
//
// Once the command references the API or the store surface (raw or decoded),
// the check is FLAT and fail-closed -- it does NOT model shell state:
//   1. ANY cd/pushd/popd whose argument references the store denies the whole
//      command. A sub-agent has no reason to enter the schedule store, and this
//      removes the working-directory state machine (and its cd -/OLDPWD/failed-cd
//      bypasses) entirely. (A cd whose effect PERSISTS to a LATER Bash call, if
//      Claude Code keeps the cwd across calls, is outside a per-command gate;
//      rule 1 still denies the cd itself when it appears.)
//   2. ANY function/alias/shadow definition anywhere denies -- it can make an
//      allowed name write.
//   3. Forms (a)/(b)/(c) trust a command only by a bare name or an exact system
//      binary path (commandName), so `/tmp/cat` and `./curl` do not pass.
// The only cross-segment state left is a tainted VARIABLE (`F=<store path>;
// cat >> $F`): a value carrying a reference taints its name, and a later use of
// it counts as a reference. That only ADDS denials.
//
// BEFORE any of that: card a6c7780d closes two of the three "keep the reference off the command
// line" instances the module header names as accepted gaps -- curlConfigFileRefs (a curl -K/--config
// FILE, not stdin) and decodedBase64Refs (a base64 blob piped into a shell). Both run even when
// the command's OWN text has no reference at all, because that is exactly the case they exist for;
// a hit here denies outright, with none of the "is this a safe plain GET" nuance below -- there is
// no legitimate reason to go out of the way to keep a schedule-surface reference off the command
// line in the first place.
export function scheduleSurfaceDeny(command, gateOpts = {}) {
  const opts = { parentCtx: cdsIntoStoreParent(command), projectRoot: gateOpts.projectRoot, selfAgent: gateOpts.selfAgent, cwd: gateOpts.cwd, surface: gateOpts.surface }
  const whole = scheduleSurfaceRefs(command, opts)
  const wholeStrong = strongRef(whole)
  if (!wholeStrong && !whole.db) return curlConfigFileRefs(command, opts) || decodedBase64Refs(command, opts)
  const segs = shellSegments(command, opts)
  if (!segs) return true // unresolvable quoting around a reference: fail closed

  const tainted = new Set()
  const dbTainted = new Set()
  const usesVar = (set, text) => [...set].some((v) => new RegExp(`\\$\\{?${v}(?!\\w)`).test(text))
  // Once a schedule reference is present, a token-file mention other than an
  // accepted `$(cat <token file>)` (already replaced by the nonce) is one too:
  // `echo ... > <root>/store/.dashboard-token; curl -q ... $(cat <it>)` would
  // otherwise rewrite the file between the gate's content check and curl.
  const tokenMention = (text) => wholeStrong && scheduleSurfaceVariants(text).some((v) => /dashboard[-_.]?token/i.test(v))
  const refsIn = (text) => strongRef(scheduleSurfaceRefs(text, opts)) || usesVar(tainted, text) || tokenMention(text)
  const dbRefsIn = (text) => scheduleSurfaceRefs(text, opts).db || usesVar(dbTainted, text)
  // A redirect target may not reference the store or the database (a tainted
  // var or the path).
  const redirectsOk = (words) => words.redirects.every((t) => t.value === '/dev/null' || (!refsIn(t.value) && !dbRefsIn(t.value)))

  // Flat invariant 2 (and the variable writers), over the whole command at every
  // command position -- a subshell/group opener is not a segment start. A
  // command that names only the database file gets the definition/shadow part:
  // a reader that pipes into `while read` must keep working.
  if (wholeStrong ? wholeCommandShadows(command) : wholeCommandDefines(command)) return true

  // Flat invariants 1 & 2, scanned across EVERY segment (a shadow/def or a cd
  // segment need carry no reference of its own).
  for (const seg of segs) {
    const own = seg.own.slice((CONTROL_PREFIX_RX.exec(seg.own)?.[0] ?? '').length).trimStart()
    if (FUNCTION_DEF_RX.test(own)) return true // rule 2: `name() {`
    const first = /^([\w./-]+)/.exec(own)?.[1] ?? ''
    const base = first.slice(first.lastIndexOf('/') + 1)
    if (SHADOW_WORDS.has(base)) return true // rule 2: alias/enable/builtin/command/exec/function
    if ((base === 'cd' || base === 'pushd' || base === 'popd') && refsIn(seg.text)) return true // rule 1
  }

  let carried = false
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k]
    const own = seg.own.slice((CONTROL_PREFIX_RX.exec(seg.own)?.[0] ?? '').length)
    if (CONTROL_ALONE_RX.test(own.trim()) && !seg.bodies.length) continue
    const view = { ...seg, own, text: [own, ...seg.bodies].join('\n') }
    const strong = refsIn(view.text)
    const db = !strong && dbRefsIn(view.text)
    if (!strong && !db) continue // no reference in this segment -> not this segment's problem
    carried = true
    const words = shellWords(own)
    if (!words) return true
    // Only redirections / a bare heredoc, no command word: not a known form, and
    // a bare `> file` truncates. (Guards words[0] too: a throw here exits 1,
    // which PreToolUse does not block.)
    if (!words.length) return true
    if (!redirectsOk(words)) return true
    const names = assignedNames(words)
    if (names) { names.forEach((n) => (strong ? tainted : dbTainted).add(n)); continue } // an assignment writes nothing
    if (words[0].value === 'for' && /^[A-Za-z_]\w*$/.test(words[1]?.value ?? '')) { (strong ? tainted : dbTainted).add(words[1].value); continue }
    const name = commandName(words) // '' for an untrusted path -> matches no form -> deny
    if (db) {
      if (dbSegmentWrites(words, name, view.text)) return true
      continue
    }
    // A reference that sits in a heredoc body, with the command's output going
    // to a file: `cat <<'X' > /tmp/s.sh ... X; bash /tmp/s.sh`. The file is a
    // script the next segment can run, so no redirect but /dev/null is
    // accepted there -- whatever the consumer (message carriers included).
    // The security surface (db-write-gate) asks the narrower question, for the main agent writes its message and
    // comment files this way: the file is a script only when the same command then runs or feeds it (laterRuns).
    const fileTargets = words.redirects.map((t) => t.value).filter((v) => v !== '/dev/null')
    const scriptFile = opts.surface !== 'security' || laterRuns(segs, k, fileTargets)
    if (seg.bodies.length && refsIn(seg.bodies.join('\n')) && fileTargets.length && scriptFile) return true
    const residue = dataResidue(view, words, name, opts)
    // The security surface reads the same of any output: SQL text written to a
    // file (`printf 'UPDATE approvals ..' > s.sql; sqlite3 db < s.sql`) is a
    // statement file the next segment runs, whichever command wrote it.
    if (opts.surface === 'security' && fileTargets.length && scriptFile && refsIn(residue)) return true
    if (!refsIn(residue)) continue // (c) only message data mentions it
    // Form (a), stdin-fed variant (card 0120d19a): trusted ONLY when this is
    // EXACTLY the two-segment pipeline `<trusted printf> | curl ... -H @- ...`
    // -- nothing before the printf, nothing after the curl, nothing else piped
    // in between. segs.length === 2 makes "extra pipe segments" fail by
    // construction, not by a separate named check.
    const trustedStdin = segs.length === 2 && k === 1 && segs[0].sep === '|' && isTrustedTokenPrintf(segs[0].own)
    // A heredoc attached to the curl segment itself (`curl ... -H @- URL <<'EOF' ... EOF`) feeds
    // curl's stdin from the heredoc body, not the trusted pipe -- `shellWords(seg.own)` never sees
    // it (HEREDOC_OP_RX blanks the operator before tokenising), so it is checked here, on `seg`,
    // not inside isPlainCurlGet (card 0120d19a NO-GO F1, both WhiteHat and RedHat).
    if (name === 'curl' && !seg.bodies.length && isPlainCurlGet(words, trustedStdin)) continue // (a)
    if (isReadOnlyFsCommand(words, name) && pipesOnlyIntoSinks(segs, k, redirectsOk)) continue // (b)
    // the registry tool's read-only subcommands, and git on its source
    const r = scheduleSurfaceRefs(view.text, opts)
    const cliOnly = r.cli && !r.api && !r.dir && !r.sql && !usesVar(tainted, view.text) && !tokenMention(view.text)
    if (cliOnly && (isRegistryCliRead(words, name) || isGitSourceCommand(words, name)) && pipesOnlyIntoSinks(segs, k, redirectsOk)) continue
    return true
  }
  // A variable that carries a reference must not reach a program's environment.
  if (tainted.size && wholeCommandExports(command)) return true
  // The whole command references the surface but no single segment does: the
  // reference only exists across a boundary this parser drew. Fail closed.
  return !carried
}

// Native file tools: a path through a *scheduled-tasks directory (same scope
// as SCHEDULE_DIR_REF_RX, see there).
const SCHEDULE_DIR_PATH_RX = /scheduled-tasks([/\\]|$)/i

// Ported from upstream #2552 (44d7c919e), adapted to this fork's STORE_PARENTS/realDeep (the
// upstream hunk's own STORE_PARENT_SEGMENTS/isStoreTaskPath duplicated what this fork already
// tracks under different names -- card e3639e67, upstream-sync batch 23). The base denied EVERY
// path through a *scheduled-tasks dir; the one exception is a REPO COPY: a fleet config repo's
// own common/scheduled-tasks/... copy, edited in a git worktree and deployed only through review,
// is not the runner's store. isStoreTaskPath names the store itself (and every symlinked store
// parent of HOME or of any agent of this install) so the repo-copy exemption below can never
// apply to it; isRepoCopyPath is the ONLY allowing branch.
function isStoreTaskPath(canonical, root = PROJECT_ROOT) {
  const segs = canonical.split(/[\\/]+/).map((s) => s.toLowerCase())
  const firstParent = segs.findIndex((s) => STORE_PARENTS.includes(s))
  const lastTaskDir = segs.map((s) => s.endsWith('scheduled-tasks')).lastIndexOf(true)
  if (firstParent >= 0 && lastTaskDir > firstParent) return true
  const lower = canonical.toLowerCase()
  for (const name of STORE_PARENTS) {
    const real = realDeep(join(homedir(), name)).toLowerCase()
    if (lower.startsWith(real + sep) && SCHEDULE_DIR_PATH_RX.test(lower.slice(real.length))) return true
  }
  let agentNames
  try { agentNames = readdirSync(join(root, 'agents')) } catch (e) {
    if (!e || e.code !== 'ENOENT') return true
    agentNames = []
  }
  for (const agent of agentNames) {
    for (const name of STORE_PARENTS) {
      const real = realDeep(join(root, 'agents', agent, name)).toLowerCase()
      if (lower.startsWith(real + sep) && SCHEDULE_DIR_PATH_RX.test(lower.slice(real.length))) return true
    }
  }
  for (const d of ['scheduled-tasks', 'seed-scheduled-tasks']) {
    const dir = realDeep(join(root, d)).toLowerCase()
    if (lower === dir || lower.startsWith(dir + sep)) return true
  }
  return false
}
// The ONLY allowing branch (the base denies EVERY task dir path by default): a repo copy. R is
// the nearest ancestor of the canonical path that holds a `.git` (a directory, or a FILE for a
// git worktree -- the file system is read, no git process runs in a hook), and the path below R
// is exactly common/scheduled-tasks/... (letter case ignored) with no store-parent segment in it.
function isRepoCopyPath(canonical) {
  let cur = canonical
  for (;;) {
    const up = dirname(cur)
    if (up === cur) return false
    cur = up
    try { lstatSync(join(cur, '.git')); break } catch { /* no .git here: walk up */ }
  }
  const segs = relative(cur, canonical).split(/[\\/]+/).map((x) => x.toLowerCase())
  if (segs.length < 3 || segs[0] !== 'common' || segs[1] !== 'scheduled-tasks') return false
  return !segs.some((x) => STORE_PARENTS.includes(x))
}
function scheduleDirPathDenied(fp, cwd, root = PROJECT_ROOT) {
  if (!SCHEDULE_DIR_PATH_RX.test(fp)) return false
  const abs = fp.startsWith('~/') ? homedir() + sep + fp.slice(2) : isAbsolute(fp) ? fp : (cwd || process.cwd()) + sep + fp
  const forms = [realDeep(abs), realDeep(resolve(abs)), resolve(abs)]
  if (forms.some((c) => isStoreTaskPath(c, root))) return true
  return !forms.every((c) => isRepoCopyPath(c))
}

// Ported from upstream #2552 (44d7c919e): a scheduler command word the shell builds from quotes
// or a backslash ('crontab' -r, cr''ontab, c\rontab) reads as the same command, but the
// OS-scheduler rule above matches the MASKED text (quoted = data), so a quoted or escaped name
// passed. The command word of each code segment is judged in its dequoted form too; a plain
// $VAR / "$VAR" / ${VAR} command word is resolved when the SAME command assigned it a literal in
// an earlier assignment-only segment (X=crontab; $X -r). Arguments, quoted messages and heredoc
// bodies are not command words and stay data. PARTIAL by design: a name glued from several
// variables or copied through another variable is not resolved (accepted limit). Only a name
// that matches BECAUSE of the dequoting or the resolution is judged here: the plain spelling's
// read-listing exemption is decided above, by the existing SCHEDULER_RX/SCHEDULER_READ_RX pair.
const LITERAL_VALUE = '[^$`(){}<>;&|*[\\\\\\s]*'
const LITERAL_ASSIGNMENT_RX = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*)=(${LITERAL_VALUE})$`)
const ANSI_ASSIGNMENT_RX = /^([A-Za-z_][A-Za-z0-9_]*)=\$'([A-Za-z0-9_./-]*)'$/
const ANY_ASSIGNMENT_RX = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
const VARIABLE_WORD_RX = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/
const DEFAULT_WORD_RX = new RegExp(`^\\$\\{([A-Za-z_][A-Za-z0-9_]*)(:?)[-=](${LITERAL_VALUE})\\}$`)
const MAX_WORD_COMBINATIONS = 256
const DECLARATION_BUILTINS = new Set(['export', 'declare', 'readonly', 'local', 'typeset'])
const literalAssignment = (w) => {
  const m = w.ansi ? ANSI_ASSIGNMENT_RX.exec(w.value) : LITERAL_ASSIGNMENT_RX.exec(w.value)
  return m ? [m[1], m[2]] : null
}
// `text` with the code of every backtick or $( ) substitution blanked: that code is decided on
// its own (the bodies/scan.codes recursion already does this), so a scheduler name inside it
// must not stand for the command word of the OUTER segment.
function blankSubstitutions(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { out += text.slice(i, i + 2); i++; continue }
    if (text[i] === '`') {
      const e = text.indexOf('`', i + 1)
      const end = e === -1 ? text.length - 1 : e
      out += ' '.repeat(end - i + 1)
      i = end
      continue
    }
    if (text[i] === '$' && text[i + 1] === '(') {
      let depth = 0
      let j = i + 1
      for (; j < text.length; j++) {
        if (text[j] === '(') depth++
        else if (text[j] === ')' && --depth === 0) break
      }
      const end = j >= text.length ? text.length - 1 : j
      out += ' '.repeat(end - i + 1)
      i = end
      continue
    }
    out += text[i]
  }
  return out
}
// The command without its heredocs: each operator (with its fd prefix) and each body with its
// terminator are cut, using the ranges maskInertLiterals resolved. Without the heredoc operator
// the quoting around it is plain again, so the dequoted check can split the command the way the
// shell actually reads it. A mask that cannot resolve (null) leaves the command as it is.
function withoutHeredocs(command) {
  let cur = String(command ?? '')
  for (let round = 0; round < 4; round++) {
    const next = cutHeredocsOnce(cur)
    if (next === cur) break
    cur = next
  }
  return cur
}
function cutHeredocsOnce(command) {
  const src = String(command ?? '').replace(/\\\r?\n/g, ' ')
  const heredocs = []
  if (maskInertLiterals(src, heredocs) == null || heredocs.length === 0) return command
  const cuts = []
  for (const h of heredocs) {
    const op = /^<<-?\s*(?:'[^']*'|"[^"]*"|[A-Za-z_]\w*)/.exec(src.slice(h.opStart))
    if (!op) return command
    const fd = /(?:^|[\s;&|(])(\d+|\{[A-Za-z_]\w*\})$/.exec(src.slice(0, h.opStart))
    cuts.push([fd ? h.opStart - fd[1].length : h.opStart, h.opStart + op[0].length, ' '])
    cuts.push([h.bodyStart, h.end, ''])
  }
  cuts.sort((x, y) => x[0] - y[0])
  let out = ''
  let at = 0
  for (const [from, to, fill] of cuts) {
    if (from < at) return command // overlapping ranges: not understood
    out += src.slice(at, from) + fill
    at = to
  }
  return out + src.slice(at)
}
// One code segment the way the OS-scheduler rule reads it: a heredoc operator dropped, quoted =
// data and substitution code blanked (that code is decided on its own). If the segment still
// does not resolve, '' gives no exemption and the dequoted word is judged.
function schedulerRuleView(own) {
  const masked = maskInertLiterals(own.replace(/<<-?\s*(?:'[^']*'|"[^"]*"|[A-Za-z_]\w*)/g, ' '))
  return masked == null ? '' : blankSubstitutions(masked)
}
// Both readings of the command are judged -- the text as written and the text without its
// heredocs -- and either one denies: the cut only ever ADDS what the first reading could not
// parse (maskInertLiterals can read a `<<` that is no operator, e.g. inside $((1<<2)), as one, so
// the cut can also remove real code; the first reading still sees that code).
function dequotedSchedulerDeny(command, inherited) {
  const plainView = scanDequoted(command, inherited)
  const cut = withoutHeredocs(command)
  if (cut === command) return plainView
  const cutView = scanDequoted(cut, inherited)
  const vars = new Map()
  for (const [name, set] of [...plainView.vars, ...cutView.vars]) {
    if (!vars.has(name)) vars.set(name, new Set())
    for (const value of set) vars.get(name).add(value)
  }
  return { deny: plainView.deny || cutView.deny, vars }
}
function scanDequoted(command, inherited) {
  const addTo = (map, name, value) => {
    if (!map.has(name)) map.set(name, new Set())
    map.get(name).add(value)
  }
  const vars = new Map() // name -> the set of literal values it was ever given
  for (const [name, v] of inherited ?? []) for (const value of typeof v === 'string' ? [v] : v) addTo(vars, name, value)
  const childEnv = new Map() // NAME=literal prefixes of a command: its child shell inherits them
  let deny = false
  for (const seg of codeSegments(command)) {
    const words = splitCodeWords(seg.own)
    if (words == null) continue
    let args = argWords(words)
    if (args.length === 4 && args[0].value === 'for' && args[2].value === 'in' && !args[3].ansi && new RegExp(`^${LITERAL_VALUE}$`).test(args[3].value)) {
      addTo(vars, args[1].value, args[3].value)
      continue
    }
    const declaration = args.length > 0 && DECLARATION_BUILTINS.has(args[0].value)
    if (declaration) {
      let k = 1
      while (args[k] && /^[-+]/.test(args[k].value)) k++
      args = args.slice(k)
    }
    if ((declaration || args.length > 0) && args.every((w) => ANY_ASSIGNMENT_RX.test(w.value))) {
      for (const w of args) {
        const lit = literalAssignment(w)
        if (lit) addTo(vars, lit[0], lit[1])
      }
      continue
    }
    const noEmpty = (v) => (v === '' ? null : v)
    const candidates = args.map((w) => {
      if (w.ansi) return [w.value]
      const ref = VARIABLE_WORD_RX.exec(w.value)
      const name = ref ? ref[1] ?? ref[2] : null
      if (name != null && vars.has(name)) return [...vars.get(name)].map(noEmpty)
      const dflt = DEFAULT_WORD_RX.exec(w.value)
      if (dflt) {
        const [, dname, colon, lit] = dflt
        if (!vars.has(dname)) return [noEmpty(lit)]
        return [...new Set([...vars.get(dname)].map((v) => (v === '' ? noEmpty(colon ? lit : '') : v)))]
      }
      return [w.value]
    })
    const prefixLike = (v) => v == null || CMD_WRAPPERS.has(v) || RESERVED_LEAD.has(v) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)
    const cmdAt = candidates.findIndex((options) => !options.some(prefixLike))
    if (cmdAt >= 0) for (let k = cmdAt + 6; k < candidates.length; k++) candidates[k] = [candidates[k][0]]
    for (let k = 0; k < args.length && ANY_ASSIGNMENT_RX.test(args[k].value); k++) {
      const lit = literalAssignment(args[k])
      if (lit) addTo(childEnv, lit[0], lit[1])
    }
    // QUADWORDCOMBO1212: the common case (no $VAR/${VAR} resolution anywhere in the segment) has
    // every options array at length 1 -- no real branching, just one reading. The old
    // flatMap/spread below rebuilds every combination array from scratch on each word, so a
    // segment of many words (a dense run of escaped command-position anchors, each its own
    // one-char word -- the exact adversarial shape card 39cc3460 already guards PATH_PREFIX/
    // CMD_POSITION against) costs O(wordCount^2) copying the growing prefix: measured n=32000,
    // 5.66s. Mutating the (always word-count-many, never shared) existing arrays in place when
    // there is nothing to branch on keeps every word O(1); the real fan-out path (options.length
    // > 1, bounded by MAX_WORD_COMBINATIONS) is unchanged, since only that path needs a fresh copy
    // per branch.
    let combinations = [[]]
    for (const options of candidates) {
      if (options.length === 1) {
        const v = options[0]
        for (const prefix of combinations) prefix.push(v)
        continue
      }
      combinations = combinations.flatMap((prefix) => options.map((v) => [...prefix, v]))
      if (combinations.length > MAX_WORD_COMBINATIONS) {
        deny = true
        combinations = []
        break
      }
    }
    const plain = schedulerRuleView(seg.own.trim())
    // QA FAIL on comment 44873 (card e3639e67, gate-sha 93763e829): the read exemption added
    // below must only cover a WHOLE command-word hidden by quoting (`"crontab" -l`, `crontab
    // "-l"`) -- the shape self-pace-quoted-scheduler-name.test.ts's own "DENIES ... quoted,
    // glued from quotes" and "DENIES a $VAR command word" invariants require to stay denied
    // EVEN on a read flag, because a glued-quote splice (`cr""ontab -l`) or a variable
    // resolution (`X=crontab\n$X -l`) is an obfuscation this gate exists to catch, not a plain
    // read. A whole-token quote BLANKS the entire word to spaces, so it disappears from
    // `plain`'s own word count; a spliced or resolved word leaves visible fragments behind
    // (`cr""ontab` -> `cr  ontab`, one extra word) or is untouched by masking at all (`$X`,
    // same word count). Comparing word counts tells the two apart without needing to track
    // which quote/variable piece built which character of the merged word.
    const plainWords = splitCodeWords(plain)
    const wholeTokenMasked = plainWords != null && plainWords.length < words.length
    for (const reading of combinations) {
      const values = reading.filter((v) => v != null)
      let lead = 0
      while (values.length - lead > 1 && RESERVED_LEAD.has(values[lead])) lead++
      const joined = values.slice(lead).map((v) => v.replace(/[\s;&|(`]/g, '_')).join(' ')
      // card e3639e67: this dequoted/resolved reading needs the SAME read exemption every other
      // scheduler-check call site in this file carries (crontab -l / launchctl list / atq) --
      // without it, a quoted pure read ("crontab" "-l", 'crontab' -l) that only this path catches
      // (SCHEDULER_RX matches joined, not plain) was denied as a write. SCHEDULER_CMDWORD_READ_RX,
      // not SCHEDULER_READ_RX, because `joined` is already lead-trimmed command-word text, the
      // same shape SCHEDULER_CMDWORD_READ_RX's ^\s* anchor expects. Gated on wholeTokenMasked
      // (above) so the exemption cannot also lift a glued-quote or variable-resolved NAME.
      if (SCHEDULER_RX.test(joined) && !SCHEDULER_RX.test(plain) && !(wholeTokenMasked && SCHEDULER_CMDWORD_READ_RX.test(joined))) deny = true
    }
  }
  const out = new Map()
  for (const [name, set] of [...vars, ...childEnv]) for (const value of set) addTo(out, name, value)
  return { deny, vars: out }
}

// MCP filesystem write route (card 2e04a52e round 2, RedHat Finding 1 HIGH / WhiteHat2 F2):
// upstream's MCPWRITEGATE1104 (commit b9dadf48d) judges an MCP tool's path arguments with the
// SAME rules as a native Write -- this fork had no branch for mcp__ tool names at all, so the
// filesystem MCP's write/edit/move/create tools reached the schedule store ungated, and the hook
// never even fired for them (the deployed matcher names no mcp__ tool). Scoped to exactly the
// four write-shaped tools named in the dispatch (msg 19775); the filesystem MCP's read/list/search
// tools are out of scope here (same open residual upstream's non-'write' MCP classes have, not a
// regression this card introduces). Each tool's path argument(s) go through the EXISTING native
// Pure decision: does this tool call set up self-pace / self-injection?
// Any exception inside the decision is a DENY: a gate that throws must never
// be read as "nothing to block" (see also the hook entry below).
export function gateDecision(toolName, toolInput, opts = {}) {
  try {
    return decide(toolName, toolInput, opts)
  } catch (err) {
    return { deny: true, error: String(err?.stack ?? err) }
  }
}

// Small word splitter for the shell-code and tmux checks (shellWords/readWord
// stay as they are, other checks depend on them). Returns [{ value, ansi }] or
// null on an unterminated quote. $(...), backticks and ${...} stay plain text in
// the word: they are tracked only so a space inside one does not split the word.
// Unquoted ( and ) end a word and are dropped. Unquoted < and > end a word and
// start a redirection operator, emitted as its own word with redirect: true; the
// word after it is its target (target: true). A word with an unquoted bash brace
// expansion (`{a,b}`, `{1..3}`) gets brace: true.
function splitCodeWords(text) {
  const words = []
  let cur = null
  let i = 0
  let expectTarget = false
  let braceOpen = false
  let braceSep = false
  const add = (s, ansi) => {
    if (cur == null) {
      cur = { value: '', ansi: false }
      braceOpen = false
      braceSep = false
      if (expectTarget) {
        cur.target = true
        expectTarget = false
      }
    }
    cur.value += s
    if (ansi) cur.ansi = true
  }
  let depth = 0
  let tick = false
  while (i < text.length) {
    const c = text[i]
    if (depth === 0 && !tick && (c === ' ' || c === '\t')) {
      if (cur) words.push(cur)
      cur = null
      i++
    } else if (c === '#' && cur == null && depth === 0 && !tick) {
      // an unquoted # at a word start comments out the rest of the line, so an
      // apostrophe there (`# don't`) is not an unterminated quote
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return null
      add(text.slice(i + 1, end))
      i = end + 1
    } else if (c === '"') {
      let j = i + 1
      let s = ''
      for (;;) {
        if (j >= text.length) return null
        if (text[j] === '"') break
        if (text[j] === '\\' && '"\\$`'.includes(text[j + 1] ?? '')) j++
        s += text[j]
        j++
      }
      add(s)
      i = j + 1
    } else if (c === '$' && text[i + 1] === "'") {
      let j = i + 2
      for (;;) {
        if (j >= text.length) return null
        if (text[j] === '\\') j++
        else if (text[j] === "'") break
        j++
      }
      add(text.slice(i, j + 1), true)
      i = j + 1
    } else if (c === '\\') {
      if (i + 1 < text.length) add(text[i + 1])
      i += 2
    } else if (depth === 0 && !tick && (c === '(' || c === ')')) {
      if (cur) words.push(cur)
      cur = null
      i++
    } else if (depth === 0 && !tick && (c === '<' || c === '>')) {
      let prefix = ''
      if (cur && (cur.value === '' || /^\d+$/.test(cur.value) || cur.value === '&')) {
        prefix = cur.value
        cur = null
      } else if (cur) {
        words.push(cur)
        cur = null
      }
      let j = i
      while (j < text.length && '<>&|-'.includes(text[j])) j++
      words.push({ value: prefix + text.slice(i, j), ansi: false, redirect: true })
      expectTarget = true
      i = j
    } else {
      if (c === '`') tick = !tick
      else if (c === '$' && (text[i + 1] === '(' || text[i + 1] === '{')) {
        depth++
        add(c + text[i + 1])
        i += 2
        continue
      } else if (depth > 0 && (c === ')' || c === '}')) depth--
      add(c)
      if (depth === 0 && !tick) {
        if (c === '{') {
          braceOpen = true
          braceSep = false
        } else if (braceOpen && (c === ',' || (c === '.' && text[i + 1] === '.'))) braceSep = true
        else if (c === '}' && braceOpen && braceSep) cur.brace = true
      }
      i++
    }
  }
  if (cur) words.push(cur)
  return words
}

const SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'mksh', 'rbash', 'yash', 'posh'])
const baseName = (v) => v.slice(v.lastIndexOf('/') + 1)

// The words without redirection operators and their targets: the command's
// own arguments.
const argWords = (words) => words.filter((w) => !w.redirect && !w.target)

// tmux global options: flags (combinable) and options taking a value (attached
// or as the next word). Returns { next, codes } where next is the index of the
// tmux command word and codes the words given to -c.
function tmuxGlobalOptions(words, from) {
  const codes = []
  let i = from
  while (i < words.length) {
    const v = words[i].value
    if (!/^-[2CDlNuvVcfLST]/.test(v)) break
    let consumedNext = false
    for (let j = 1; j < v.length; j++) {
      if ('2CDlNuvV'.includes(v[j])) continue
      if (!'cfLST'.includes(v[j])) break
      const attached = v.slice(j + 1)
      let val = null
      if (attached) val = { value: attached, ansi: words[i].ansi }
      else if (words[i + 1]) {
        val = words[i + 1]
        consumedNext = true
      }
      if (v[j] === 'c' && val) codes.push(val)
      break
    }
    i += consumedNext ? 2 : 1
  }
  return { next: i, codes }
}

// How many following words a shell option word takes as its values: one per o/O letter in a
// short-option bundle (bash -oc pipefail 'code'), one for --rcfile/--init-file, else none.
function optionValueCount(v) {
  if (/^[-+][A-Za-z]+$/.test(v)) return (v.match(/[oO]/g) ?? []).length
  if (v === '--rcfile' || v === '--init-file') return 1
  return 0
}

// What one shell word in `words` (at index i) runs: { codes } the words given
// as code strings (-c; for fish also -C, --command, --init-command), and
// { stdin } when no code string is given, so the word may read its code from
// stdin (whatever its operand is).
function shellWordRuns(words, i) {
  const fish = baseName(words[i].value) === 'fish'
  const codes = []
  let cGiven = false
  let mainGiven = false
  let operand = false
  for (let j = i + 1; j < words.length; j++) {
    const v = words[j].value
    if (!/^[-+]/.test(v) || v === '--') {
      // fish: a -c/-C/--command/--init-command anywhere still runs code
      if (!fish) break
      operand = true
      continue
    }
    if (fish && /^-[^-]/.test(v) && /[cC]/.test(v.slice(1))) {
      const k = v.slice(1).search(/[cC]/) + 1
      const rest = v.slice(k + 1)
      if (v[k] === 'c' && !operand) mainGiven = true
      if (rest === '') {
        if (words[j + 1]) codes.push(words[j + 1])
        j++
      } else {
        codes.push({ value: rest, ansi: words[j].ansi })
      }
      continue
    }
    if (fish && (v === '--command' || v === '--init-command')) {
      if (v === '--command' && !operand) mainGiven = true
      if (words[j + 1]) codes.push(words[j + 1])
      j++
      continue
    }
    if (fish && (v.startsWith('--command=') || v.startsWith('--init-command='))) {
      if (v.startsWith('--command=') && !operand) mainGiven = true
      codes.push({ value: v.slice(v.indexOf('=') + 1), ansi: words[j].ansi })
      continue
    }
    if (/^-[A-Za-z]+$/.test(v) && v.includes('c')) cGiven = true
    j += optionValueCount(v)
  }
  if (!fish && cGiven) {
    // the code string is the first non-option word after the options
    let j = i + 1
    for (; j < words.length; j++) {
      const v = words[j].value
      if (!/^[-+]/.test(v)) break
      if (v === '--') { j++; break }
      j += optionValueCount(v)
    }
    if (words[j]) codes.push(words[j])
  }
  return { codes, stdin: fish ? !mainGiven : !cGiven }
}

// Does `s` end in a maximal run of backslashes of ODD length? Equivalent to the regex
// `/(?:^|[^\\])(?:\\\\)*\\$/.test(s)`, but O(the trailing run's length) instead of O(s.length):
// that regex, anchored only at `$` and not at a fixed offset from the end, made codeSegments'
// join loop below (card 29206a91) re-scan the WHOLE accumulated `prev.own` on every joined
// segment -- O(n) per join, O(n) joins on an adversarial run of escaped `;`/`{` characters
// (shellSegments splits at every one, each a 1-char-backslash segment that satisfies the join
// condition), so O(n^2) overall. Measured: n=8000 escaped `;` pairs, 414ms CPU; n=32000, 5.8s --
// 14x for a 4x input, well past the file's own MAX_RATIO=8 linear-growth guard.
function endsWithOddBackslashRun(s) {
  let i = s.length - 1
  let count = 0
  while (i >= 0 && s[i] === '\\') { count++; i-- }
  return count % 2 === 1
}
// shellSegments cuts at an escaped `\;` (tmux's own command separator); glue
// such pieces back together so `tmux a \; send-keys` stays one segment.
function codeSegments(command) {
  const segs = shellSegments(command)
  if (segs == null) {
    const whole = String(command ?? '')
    // Card 29206a91 (CONTROL regression, fork pin "a BARE `&` still ends the filler, so a
    // here-string is not attributed across commands", green on develop, red on this port):
    // `whole: true` marks this entry as the "scan the UNSPLIT text too, in case a naive piece cut
    // a quoted string in two" backstop scanShellCode's own comment describes -- it is NOT a real
    // segment, and scanning it with the full per-word logic let a shell name on one side of a bare
    // `&` (`bash job & cat <<< "<payload>"`) see the here-string belonging to the OTHER side,
    // because this one "segment" is the ENTIRE command, un-split. shellSegments() returns null for
    // any here-string (`<<<`) at all (maskInertLiterals only masks classic `<<TAG` heredocs), so
    // this fallback -- and the bug -- fires for every here-string, not just this one shape. The
    // naive per-piece entries below (from splitSegments(), which DOES split on `&`) still give the
    // real, correctly-scoped segments; scanShellCode uses `whole` to skip the risky double-scan
    // when the per-word parse actually succeeds, keeping it only for the case that parse fails.
    const out = [{ own: whole, bodies: [], whole: true }]
    for (const piece of splitSegments(whole)) {
      const own = piece.trim()
      if (own) out.push({ own, bodies: [], naive: true })
    }
    return out
  }
  const out = []
  // tailOdd tracks the CURRENT last entry's trailing-backslash parity without re-deriving it from
  // the merged `own` text on every iteration: a merge only ever appends `'; ' + seg.own`, and `'; '`
  // never ends in a backslash, so the merged text's own trailing parity is always exactly seg.own's.
  // Re-checking the accumulated (repeatedly `+`-concatenated) `own` string here, even in O(1)-per-call
  // form, was STILL O(n) per call on an adversarial run: V8 chains `a + b` into an unbalanced
  // ConsString, so indexing from the end costs O(depth), and depth grows by one per join -- O(n)
  // calls at O(n) depth each is the O(n^2) this is closing (measured: n=50000 escaped `;`, 2.0s;
  // n=100000, 15.8s, worse than the 4x/16x linear/quadratic ratio this file's own guard checks).
  let tailOdd = false
  for (const seg of segs) {
    const prev = out[out.length - 1]
    if (prev && prev.sep === ';' && tailOdd) {
      out[out.length - 1] = { ...seg, own: prev.own + '; ' + seg.own, bodies: [...prev.bodies, ...seg.bodies] }
    } else out.push(seg)
    tailOdd = endsWithOddBackslashRun(seg.own)
  }
  return out
}

// Every piece of shell code the command hands to another shell as
// { value, ansi }, plus `bad` when a segment holding a shell word, eval or tmux
// could not be split (unterminated quote) or hides such a word behind $'..' or a
// brace expansion.
const HIDDEN_NAMES = new Set([...SHELL_NAMES, 'eval', 'trap', 'tmux', 'systemctl'])
// Card 84ef00fb R-1.4: flock/ionice/taskset/runuser/doas/busybox are pass-through wrappers the same
// way sudo/env/nice already are -- the word that follows (or, for busybox, its applet-name argument)
// is what actually runs, so it must be the one judged, not the wrapper's own name.
const CMD_WRAPPERS = new Set(['env', 'sudo', 'command', 'builtin', 'exec', 'nohup', 'nice', 'time', 'stdbuf', 'setsid', 'xargs', 'flock', 'ionice', 'taskset', 'runuser', 'doas', 'busybox'])
const RESERVED_LEAD = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until'])
// Index of the command word in a segment: the first word that is not a VAR=val
// assignment, a wrapper or a reserved leading word; -1 if there is none.
function commandWordIndex(args) {
  return args.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.value) && !CMD_WRAPPERS.has(w.value) && !RESERVED_LEAD.has(w.value))
}
const EVAL_QUOTING_COMMANDS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cat', 'jq', 'test', '[', 'man', 'which', 'type'])

// A command NAME that comes out of a substitution is invisible to this gate. The shell runs
// the OUTPUT of `$(echo crontab -r)` as the command, while the text only shows `echo`; a flat $(...)
// is even turned into an opaque marker before the segments are parsed, and the marker in command
// position denied nothing. Fail-closed: a word in COMMAND POSITION (the command itself, or what a
// wrapper such as env, exec, timeout, nice or xargs runs) that contains a substitution -- $(...),
// backticks or <(...), bare or inside "..." -- denies. So does a <(...) that `source`, `.` or a
// shell reads as code, without modelling the shell's own option grammar. An assignment (also an
// array literal), an argument, a quoted argument, data and a plain $VAR command word stay allowed
// ($VAR as a command name is common in real commands and was never resolved here).
// The scan is its own on purpose: shellSegments also cuts inside "...$(a | b)...", so its pieces
// look like commands (measured on real commands: 108 of 123 false denials).
// A heredoc body is data unless its TAG is unquoted: then it expands like "...", and the
// substitutions in it are scanned as such. eval, `sh -c` and a heredoc a shell reads are decided
// again by decide() as code of their own (scanShellCode); a resolved substitution reaches that
// recursion as a NUL marker, which counts as a substitution here.
const DYN_WRAPPERS = new Set([...CMD_WRAPPERS, 'timeout', 'gtimeout'])
const DYN_RESERVED = new Set([...RESERVED_LEAD, 'coproc'])
const DYN_CODE_READERS = new Set(['source', '.', ...SHELL_NAMES])
// shells whose option grammar the scanner models (the bash one); any other shell has options of its own, with values
const DYN_MODELLED_SHELLS = new Set(['bash', 'rbash', 'sh', 'dash'])
const DYN_ASSIGNMENT_RX = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/
const DYN_ARRAY_OPEN_RX = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/
const ANSI_C_ESCAPES = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
// wrapper options whose NEXT word is their value (an attached value, -uroot or --user=root, takes none)
const DYN_WRAPPER_VALUE_OPTS = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-T', '-U', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--command-timeout', '--other-user'],
  env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
  nice: ['-n', '--adjustment'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  gtimeout: ['-s', '-k', '--signal', '--kill-after'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--eof', '--arg-file', '--replace'],
  time: ['-f', '-o', '--format', '--output'],
  runuser: ['-u', '--user'],
  doas: ['-u', '-C'],
}
// env's short options in one word (-iS, -vu, -C/tmp): split = the bundle holds an S, whose rest of the word (or, when it ends the
// bundle, the next word) env runs as a command line; attached = a value follows the letter inside the word. null: no S / u / C.
function envBundle(plain) {
  if (!/^-[^-]/.test(plain)) return null
  for (let k = 1; k < plain.length; k++) {
    const ch = plain[k]
    if (ch === 'S' || ch === 'u' || ch === 'C') return { split: ch === 'S', attached: k < plain.length - 1 }
  }
  return null
}
// opts.heredoc: the text is an UNQUOTED heredoc body: it expands like "...", except that a " is an ordinary
// character there and a backslash escapes only $ ` \ and a newline. opts.any: (heredoc only) the body is the
// script of a shell, so ANY substitution in it denies. opts.bodies: the CALLER's list; the code of each
// outermost $(...), `...`, <(...) and >(...) is pushed to it, for decide() to decide again as a command of its own.
export function substitutionInCommandPosition(command, { heredoc: asHeredocBody = false, any = false, bodies = null } = {}) {
  const s = String(command ?? '')
  let found = false
  let nest = 0 // code frames of a substitution we are inside of
  let closed = false // set by scanCode: did the frame end on its closer
  const newWord = () => ({ raw: '', plain: '', subst: false, bare: false, proc: false })

  // $((, $(, ${ or a backtick at i: scan the whole construct, return the index after it (-1: none).
  // keepRaw: the opener is also recorded in the raw spelling of the word (code context only).
  function expansionAt(i, w, keepRaw, bare = keepRaw) {
    const c = s[i]
    const n = s[i + 1]
    if (c === '$' && n === '(' && s[i + 2] === '(') {
      if (keepRaw) w.raw += '$(('
      return scanBalanced(i + 3, w, 'arith')
    }
    if (c === '$' && n === '(') {
      if (keepRaw) w.raw += '$('
      w.subst = true
      if (bare) w.bare = true // unquoted: the output is split into words
      return enterCode(i + 2, ')')
    }
    if (c === '$' && n === '{') {
      if (keepRaw) w.raw += '${'
      return scanBalanced(i + 2, w, 'param', bare)
    }
    if (c === '$' && n === '[') {
      if (keepRaw) w.raw += '$['
      return scanBalanced(i + 2, w, 'bracket')
    }
    if (c === '`') {
      if (keepRaw) w.raw += c
      w.subst = true
      if (bare) w.bare = true
      return scanBacktick(i + 1)
    }
    return -1
  }

  // the code frame of a substitution ($(...), <(...), >(...)); the outermost ones hand their text to the caller
  function enterCode(from, close) {
    const outermost = nest === 0
    nest++
    const end = scanCode(from, close)
    nest--
    if (outermost && bodies) bodies.push(s.slice(from, closed ? end - 1 : end))
    return end
  }

  // `...`: the shell finds the closing backtick first (a comment ends there, too), then undoes \$ \` \\ in the
  // text and runs THAT as code; so the inside is cut out, unescaped and scanned as a command line of its own
  function scanBacktick(i) {
    let e = i
    while (e < s.length && s[e] !== '`') e += s[e] === '\\' ? 2 : 1
    e = Math.min(e, s.length)
    const text = s.slice(i, e).replace(/\\([$`\\])/g, '$1')
    if (nest === 0 && bodies) bodies.push(text)
    if (substitutionInCommandPosition(text)) found = true
    return Math.min(e + 1, s.length)
  }

  // $'...': ANSI-C quoting, a \' inside does not end it
  function ansiCEnd(i) {
    while (i < s.length && s[i] !== "'") i += s[i] === '\\' ? 2 : 1
    return Math.min(i + 1, s.length)
  }

  // the inside of "...", from after the opening quote; returns the index after the closing one
  function scanDq(i, w, heredoc = false, anySubst = false) {
    while (i < s.length && !found) {
      const c = s[i]
      if (c === '\0') { w.subst = true; i++; continue }
      if (c === '"' && !heredoc) return i + 1
      if (c === '\\' && heredoc) {
        const n = s[i + 1]
        // the heredoc unescapes \$ and \` : a shell that reads the body as its script then gets a live $( or `
        if (anySubst && (n === '`' || (n === '$' && s[i + 2] === '('))) { found = true; return i }
        if (n === '\n') i += 2
        else if (n !== undefined && '$`\\'.includes(n)) { w.plain += n; i += 2 }
        else { w.plain += c; i++ }
        continue
      }
      if (c === '\\') { if (s[i + 1] !== '\n') w.plain += s[i + 1] ?? ''; i += 2; continue }
      const j = expansionAt(i, w, false)
      if (j >= 0) { i = j; continue }
      w.plain += c
      i++
    }
    return i
  }

  // ${...}, $((...)) and an array literal x=(...): no command position of their own, but a
  // substitution inside opens one. Returns the index after the closer.
  function scanBalanced(i, w, kind, bare = false) {
    const square = kind === 'bracket' || kind === 'subscript'
    const open = kind === 'param' ? '{' : square ? '[' : '('
    const close = kind === 'param' ? '}' : square ? ']' : ')'
    const quotes = kind !== 'arith' && kind !== 'bracket'
    let depth = 0
    while (i < s.length && !found) {
      const c = s[i]
      if (c === '\0') { w.subst = true; if (bare) w.bare = true; i++; continue } // a resolved $(...): unquoted, it splits
      if (quotes && c === '$' && s[i + 1] === "'") { i = ansiCEnd(i + 2); continue }
      if (quotes && c === "'") {
        const e = s.indexOf("'", i + 1)
        if (e < 0) return s.length
        i = e + 1
        continue
      }
      if (quotes && c === '"') { i = scanDq(i + 1, w); continue }
      if (c === '\\') { i += 2; continue }
      const j = expansionAt(i, w, false, bare)
      if (j >= 0) { i = j; continue }
      if (kind === 'array' && (c === '<' || c === '>') && s[i + 1] === '(') {
        w.subst = true
        i = enterCode(i + 2, ')')
        continue
      }
      if (c === open) { depth++; i++; continue }
      if (c !== close) { i++; continue }
      if (depth > 0) { depth--; i++; continue }
      return i + (kind === 'arith' && s[i + 1] === ')' ? 2 : 1)
    }
    return i
  }

  // The delimiter word of a heredoc, from after the `<<`: the whole shell word with its quoting removed;
  // any quoting (a part of it is enough: <<E"O"F, <<\\EOF) makes the body data. null: no word follows.
  function heredocTag(i) {
    const dash = s[i] === '-'
    if (dash) i++
    while (s[i] === ' ' || s[i] === '\t') i++
    let tag = ''
    let quoted = false
    let any = false
    while (i < s.length && !/[\s;&|()<>]/.test(s[i])) {
      any = true
      const c = s[i]
      if (c === '$' && s[i + 1] === "'") {
        // $'...' ANSI-C quoting: the escapes are decoded (a \' does not end it)
        let j = i + 2
        while (j < s.length && s[j] !== "'") {
          const m = s[j] === '\\' ? /^\\(?:([abefnrtv\\'"?])|x([0-9A-Fa-f]{1,2})|([0-7]{1,3}))/.exec(s.slice(j, j + 5)) : null
          if (m) {
            tag += m[1] ? (ANSI_C_ESCAPES[m[1]] ?? m[1]) : String.fromCharCode(parseInt(m[2] ?? m[3], m[2] ? 16 : 8))
            j += m[0].length
          } else {
            tag += s[j++]
          }
        }
        i = Math.min(j + 1, s.length)
        quoted = true
      } else if (c === '$' && s[i + 1] === '"') {
        // $"..." locale quoting: the $ is dropped with the quotes
        quoted = true
        i++
      } else if (c === "'") {
        const e = s.indexOf("'", i + 1)
        tag += s.slice(i + 1, e < 0 ? s.length : e)
        i = e < 0 ? s.length : e + 1
        quoted = true
      } else if (c === '"') {
        // inside "...": a backslash before $ ` " \ or a newline is removed (a newline with it), any other stays
        let e = i + 1
        while (e < s.length && s[e] !== '"') {
          if (s[e] === '\\' && s[e + 1] !== undefined && '$`"\\\n'.includes(s[e + 1])) {
            if (s[e + 1] !== '\n') tag += s[e + 1]
            e += 2
          } else {
            tag += s[e++]
          }
        }
        i = Math.min(e + 1, s.length)
        quoted = true
      } else if (c === '\\') {
        tag += s[i + 1] ?? ''
        i += 2
        quoted = true
      } else {
        tag += c
        i++
      }
    }
    return any ? { dash, tag, quoted, end: i } : null
  }

  // Shell code: the top level, $(...), `...` and <(...). From i, until its closer (or the end).
  function scanCode(i, close) {
    const f = { atCmd: true, wrapped: null, wraps: 0, assigned: false, redirected: false, timeKw: false, valueNext: false, operandNext: false, afterFunction: false, dbl: false, afterFor: false, eval: false, shell: null, hereString: false, hereSubst: false, cmdHeredocs: [], target: false, inputTarget: false, inputTargetProcSeen: false, pendingGroupReader: false, stdinDangerousWrapper: false, paren: 0, word: null, reader: false, heredocs: [] }
    let ended = false
    const word = () => (f.word ??= newWord())
    // Card 29206a91 (CONTROL regression, card 84e31b40 F-8's own CONTROL "...and when the
    // substitution is one branch of an alternation"): this engine had no case/in/esac tracking at
    // all, so a case PATTERN's `|` (alternation) was read as an ordinary pipe. That called
    // separate(), which resets atCmd to true -- so the word right after the `|`, here a
    // substitution (`$(echo x)`), looked like the FIRST WORD of a brand-new command, and a
    // substitution in that position is exactly what this function exists to deny ('dynamic-command').
    // But a case pattern's own substitution is never invoked as a command name -- its output is only
    // glob-matched against the case WORD -- so it must not trip this check. (The substitution's own
    // CONTENT is still scanned: enterCode() pushes it into `bodies` for recursion regardless of word
    // context, unaffected by anything here.) One frame per open `case`, innermost last; `state` is
    // 'word' (reading `case WORD`), 'pattern' (reading a pattern, including a `|`-joined alternation)
    // or 'body' (an arm body -- an ordinary command context again).
    const caseStack = []
    // Card 84ef00fb R-1.3b: `{ bash x.sh; } < <(...)` and `( source lib.sh ) < <(...)` -- a redirect
    // on a GROUP/SUBSHELL feeds every command inside it that has no redirect of its own, but this
    // scanner has one reused frame `f`, not a stack of frames, so the inner command's own f.reader is
    // already gone (reset by its own separate()) by the time the group closes and the redirect is
    // seen. One entry per open `{`/`(`, pushed where each is recognised below; `sawReader` is set true
    // the moment ANY inner simple command's f.reader does.
    const groupStack = []

    // a word is complete: decide what it was
    const finish = () => {
      const w = f.word
      f.word = null
      if (!w) return
      if (f.dbl && w.plain === ']]') f.dbl = false
      // Card 29206a91 (CONTROL regression, fork pins "ordinary text piped to a shell is not denied"
      // / "ordinary source and . usage is not denied" / "everyday commands containing a dot or a
      // proc-sub are untouched", all green on develop, red on this port): this used to blanket-deny
      // ANY <(...) reaching source/./a shell, regardless of what the substitution actually runs --
      // `bash <(echo echo hi)`, `source <(echo hello world)` and `. <(echo build done)` are all
      // inert and were already denied here before their content was ever looked at. No content
      // check is dropped by removing the shortcut: `<(...)` always goes through enterCode (a few
      // lines above), which pushes its body into `bodies` for EVERY substitution (reader or not),
      // so decide()'s own bodies-recursion loop judges the real content exactly as it already does
      // for `$(...)` and backticks. The old regex path (STDIN_SHELL_RX / PROC_SUB_SHELL) is also
      // untouched and keeps catching a genuinely dangerous payload the same way it always did.
      //
      // That said, bodies-recursion alone changes the REASON for a genuinely dangerous
      // reader+proc-sub (card self-pace-dynamic-command-word.test.ts, new upstream file, pins
      // reason: 'dynamic-command' for e.g. `bash <(echo crontab -r)`, `source <(echo crontab -r)`):
      // without this, it falls through to decide()'s bodies loop and reports 'shell-code' instead.
      // So this judges the CONTENT right here, inline, and only sets found (with the right reason
      // at the caller) when the body is actually dangerous -- `decide` is a plain function
      // declaration in this same module, hoisted, safe to call before its own textual definition.
      // Card 29206a91: NOT blanket-denied any more -- `bash <(echo echo hi)` now allows. Tried
      // judging the body by content right here via a recursive decide() call on its text first: it correctly
      // distinguished the benign case from `bash <(echo crontab -r)`, but a `<(...)` nested inside
      // a growing string calls decide() -> substitutionInCommandPosition() again at every position,
      // which is O(n) per call and O(n) calls -- quadratic, and it tripped exactly the kind of DoS
      // guard this file's own "round 7/8 grows LINEARLY" tests exist to catch. Reverted that call.
      // `bash <(echo crontab -r)` still denies: executableStrings()/STDIN_SHELL_RX (unaffected by
      // this card) independently recognises `bash <(...)` and extracts the echo/printf tail as a
      // candidate regardless of quoting -- just with reason 'shell-code' instead of
      // 'dynamic-command' (backend2 already hit this label-only gap trying to reorder the two
      // checks, msg 26873/comment 40650, and broke 15 CONTROL cases doing it; left as a named,
      // non-security residual rather than re-attempting that reorder here).
      // Card 4d2ad3ad (fail-open, cybered-tracked): the exemption above is for a reader's OWN
      // SCRIPT OPERAND (`source <(ls)`, `bash <(echo hi)`) -- that content genuinely reaches
      // `bodies` for recursion a few lines below, so a blanket skip there is safe. A REDIRECT
      // TARGET (f.inputTarget: a plain `<` feeding the reader's STDIN, not a here-string, not an
      // output redirect) is a different shape: `source lib.sh < <(ls)` and
      // `/bin/bash run.sh --flag < <(printf ...)` give the reader its OWN script/argv already
      // (lib.sh, run.sh) -- what that script does with its redirected stdin is invisible to this
      // scanner, so the proc-sub's own (possibly benign-looking) content proves nothing. Deny the
      // same way an unmodelled dynamic source would be denied, instead of exempting it.
      if (f.reader && w.proc && !f.inputTarget) {
        // Card 4d2ad3ad: narrower than the comment above describes -- this ALSO intercepts every
        // later argument word of a reader (not just its first), before `argumentWord()` ever sees
        // it (the `!f.atCmd` routing below never runs when this returns first). For `source`/`.`
        // (no f.shell) keep the original, unconditional exemption -- untouched by this card. For ANY
        // recognised shell, modelled or not, only the proc-sub reached before any real OPTION was
        // consumed (`sh.optSeen` still false, the exact "bash <(echo echo hi)" shape 29206a91 pins)
        // stays exempt; once an option came first (`bash -n <(sed ... lib.sh)`, `zsh -n <(...)`), fall
        // through so argumentWord()'s own check (same file, a few lines down) judges it.
        //
        // Card 84ef00fb R-1.5: the `!sh.modelled` half of this used to exempt EVERY unmodelled
        // shell's proc-sub unconditionally, option or not -- `zsh -n <(...)`/`ksh -n <(...)` fell
        // through this `return` and never reached argumentWord() at all. Dropping it does not change
        // a MODELLED shell's behaviour (its own optSeen check already decided that, independent of
        // this flag) or an unmodelled shell with NO option yet (still exempt, below, parity with
        // bash). It only removes the special case for an unmodelled shell WITH optSeen true, which
        // now falls through to argumentWord()'s pre-existing `!sh.modelled` branch -- untouched by
        // this card -- and denies there, the same way it already denies a modelled shell's `-n`.
        const sh = f.shell
        if (!sh || !sh.optSeen) return
      }
      if (f.reader && f.inputTarget && w.proc) found = true
      // Card 84ef00fb R-1.2: a redirect BEFORE the command word (`< <(...) bash x.sh`) finishes this
      // proc-sub target while f.reader is still false (the command word has not been read yet), so
      // the immediate check above cannot fire for it. Remember it unconditionally and let settle()
      // (which runs once f.reader IS known, at the end of the simple command) decide.
      if (f.inputTarget && w.proc) f.inputTargetProcSeen = true
      if (f.target) {
        f.target = false
        f.inputTarget = false
        // the target of a here-string: if the command turns out to be a shell without -c, it is the script
        if (f.hereString && w.subst) f.hereSubst = true
        f.hereString = false
        return
      }
      if (!f.atCmd) { argumentWord(w); return }
      if (f.timeKw && w.raw !== '[[') f.timeKw = w.raw === '-p' && f.timeKw === true ? 'p' : false // the keyword time takes ONE -p; any other word, a second -p too, makes it a command
      if (f.valueNext) {
        // the value of a wrapper option (also one spelled NAME=value: exec -a A=B, xargs -I A=B): unquoted, it is split
        // into words; env -S / --split-string runs it as a command line
        f.valueNext = false
        if (w.bare || (w.subst && f.wrapped === 'env')) found = true
        return
      }
      if (DYN_ASSIGNMENT_RX.test(w.raw)) {
        // env / sudo take NAME=value for the child's environment: an unquoted substitution there is split into words
        if (f.wrapped && w.bare) found = true
        if (!f.wrapped) f.assigned = true // a NAME=value before it: a following [[ is no keyword any more
        return
      }
      // the duration of timeout / gtimeout is an operand, whatever it is spelled as; unquoted, it is split into words
      if (f.operandNext && !w.plain.startsWith('-')) { f.operandNext = false; if (w.bare) found = true; return }
      if (w.subst) {
        // an option of a wrapper with the value glued on (xargs -P$(nproc), env -C"$(pwd)"): quoted, it runs nothing;
        // unquoted, it is split into words; env -S / --split-string runs its value as a command line
        if (f.wrapped && w.plain.startsWith('-') && !(f.wrapped === 'env' && (/^--split-string/.test(w.plain) || envBundle(w.plain)?.split))) {
          if (w.bare) found = true
          return
        }
        found = true
        return
      }
      if (f.afterFunction) { f.afterFunction = false; return } // the NAME of function NAME { ...; }
      if (w.plain === 'function') { f.afterFunction = true; return }
      // Card 84ef00fb R-1.3b: `{` opens a group frame on groupStack (popped, with its sawReader, when
      // the matching `}` is read below); `(`/`)` subshells push/pop the same stack at their own
      // (character-level, not word-level) handling further down in scanCode.
      if (w.plain === '{') groupStack.push({ sawReader: false })
      else if (w.plain === '}' && groupStack.length) {
        // CYBERSEC NO-GO 42842 N-2: a popped frame's sawReader must OR into the parent
        // frame (not just into f.pendingGroupReader), or a reader nested one group/subshell
        // deeper than the outermost close loses it the moment the inner `}`/`)` closes --
        // the outer close then overwrites f.pendingGroupReader with its OWN (still false)
        // sawReader, dropping the inner reader entirely (`{ { bash x.sh; }; } < <(...)`).
        const popped = groupStack.pop()
        if (groupStack.length) groupStack[groupStack.length - 1].sawReader ||= popped.sawReader
        f.pendingGroupReader ||= popped.sawReader
      }
      if (DYN_RESERVED.has(w.plain)) return
      const base = baseName(w.plain)
      // Card 84ef00fb R-1.4: flock's lockfile and taskset's CPU mask are a bare (non-flag) operand,
      // exactly like timeout/gtimeout's duration -- reusing f.operandNext skips it the same way.
      if (DYN_WRAPPERS.has(base)) { f.wrapped = base; f.wraps++; f.timeKw = f.wraps === 1 && w.raw === 'time'; f.operandNext = base === 'timeout' || base === 'gtimeout' || base === 'flock' || base === 'taskset'; return }
      // `command -v` / `-V` only looks the name up, nothing runs
      if (f.wrapped === 'command' && /^-[a-zA-Z]*[vV]/.test(w.plain)) { f.atCmd = false; f.wrapped = null; return }
      if (f.wrapped && (DYN_WRAPPER_VALUE_OPTS[f.wrapped] ?? []).includes(w.plain)) { f.valueNext = true; return }
      if (f.wrapped === 'env' && envBundle(w.plain)?.attached === false) { f.valueNext = true; return } // env -iS CMDLINE, -vu NAME
      if (f.wrapped === 'exec' && /^-[cl]*a$/.test(w.plain)) { f.valueNext = true; return } // exec -la NAME
      if (f.wrapped && (w.plain.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(w.plain))) return
      const wraps = f.wraps
      f.atCmd = false
      f.wrapped = null
      f.reader = DYN_CODE_READERS.has(base)
      // Card 84ef00fb R-1.3b: a reader anywhere inside an open group/subshell marks it, so the
      // group's OWN trailing redirect (closed `}`/`)`, read above/below) is judged once it ends.
      if (f.reader && groupStack.length) groupStack[groupStack.length - 1].sawReader = true
      // Card 84ef00fb R-1.3a: `exec` is already tracked as a wrapper (f.wrapped stays 'exec' through
      // to settle() when nothing real command follows it in the same statement, e.g. bare
      // `exec 3< <(...)`); `su` is not a wrapper (it runs AS the command, taking its own operands),
      // but feeds its OWN stdin to whatever it execs (-c string or an interactive shell) exactly the
      // same way a reader does, so a plain input-target proc-sub on it is the same risk.
      if (base === 'su') f.stdinDangerousWrapper = true
      // inside [[ ... ]] the && || ( ) join operands, they start no command. [[ is a keyword only as the bare first word
      // of a command: quoted ("[[", \[[), behind a NAME=value, a redirection or a wrapper (env, command, timeout ...;
      // only the bare keyword time, with -p at most, keeps it a keyword) it is an ordinary command name, and a following
      // || or && ends it
      f.dbl = base === '[[' && w.raw === '[[' && !f.assigned && !f.redirected && (wraps === 0 || (wraps === 1 && f.timeKw))
      f.afterFor = base === 'for' // `for ((` opens an arithmetic loop head
      // Card 29206a91 (F-8 parity): `case` opens a frame (the `WORD` part comes first, before `in`);
      // `esac` closes the innermost one. Gated the same way every other keyword here is -- only
      // when this word is actually read as a command NAME (f.atCmd was true coming in), so `case`
      // used as a plain argument (`: case in x`, card 84e31b40 K13's own point) never pushes.
      if (base === 'case') caseStack.push({ state: 'word' })
      else if (base === 'esac' && caseStack.length) caseStack.pop()
      f.eval = base === 'eval' || base === 'trap' // eval parses ALL its words again; so does the action word of trap, when the signal fires
      f.shell = SHELL_NAMES.has(base) ? { c: false, opts: true, optValue: 0, code: false, skip: 0, modelled: DYN_MODELLED_SHELLS.has(base), optSeen: false } : null
    }
    // a word after the command word. eval parses its words again after the outer shell expanded them, so a
    // substitution anywhere in them is code. A shell's -c code string is parsed again, too: a substitution in the
    // words from the -c bundle up to and including the code word (the first one that is no option) denies; the
    // positional arguments after it are not parsed again.
    const argumentWord = (w) => {
      // Card 29206a91 (F-8 parity): the word right after `case WORD` is `in`, which starts the
      // pattern; every word from there to the pattern's own terminating `)` (handled below, at the
      // `)` branch) is glob-match DATA -- including one built from a substitution -- never a command
      // to run and never re-parsed by eval/a shell's -c, so it must not reach either check below.
      const ct = caseStack[caseStack.length - 1]
      if (ct) {
        if (ct.state === 'word' && w.plain === 'in') { ct.state = 'pattern'; return }
        if (ct.state === 'pattern') return
      }
      if (f.eval && w.subst) found = true
      const sh = f.shell
      if (!sh) return
      const t = w.plain
      // the option range of a shell (its options, their values, the -c bundle word, the first operand) holds a word that
      // can bring the -c and the code itself (`bash "$(cat f)" 'x'` with f = -c), quoted or not; a shell whose options
      // the scanner does not model has no range end: any of its words denies
      // Card 29206a91 (CONTROL regression, fork pin "everyday commands containing a dot or a
      // proc-sub are untouched", green on develop, red on this port): `bash <(echo echo hi)` hit
      // this during the shell's OWN options scan (sh.opts still true for the first word) and was
      // denied before its content was ever examined. A process substitution (w.proc) used as a
      // modelled shell's script source is the exact shape enterCode() already pushes into `bodies`
      // for recursion, and the OLD regex path (PROC_SUB_SHELL/STDIN_SHELL_RX) independently judges
      // the same content -- both untouched by this change, and both still deny the F-1 "process
      // substitution as the program source" cases (verified). An ordinary $(...)/backtick
      // substitution in option position is NOT excluded here: its runtime VALUE could resolve to
      // `-c` itself, which content-recursion cannot predict, so that stays fail-closed as before.
      // Card 4d2ad3ad (fail-open, cybered-tracked): the exemption above only covers a proc-sub
      // reached as the VERY FIRST word after the shell name (`sh.optSeen` still false) -- the exact
      // "bash <(echo echo hi)" shape the comment names. `bash -n <(sed ... lib.sh)` reaches this
      // same branch with sh.opts STILL true (nothing has ended options scanning yet) but AFTER a
      // real option (`-n`) was already consumed, which the old `!w.proc` carve-out could not tell
      // apart -- so it escaped too, even though it is no longer adjacent to the shell name. Once a
      // real option has been seen (`sh.optSeen`), a later proc-sub operand is denied the same as any
      // other dynamic shell-script source.
      if (w.subst && (!sh.modelled || (sh.opts && (!w.proc || sh.optSeen)))) found = true
      if (sh.optValue > 0) { sh.optValue--; return }
      if (sh.opts) {
        if (!/^[-+]/.test(t) || t === '--') { sh.opts = false; return } // the script operand, or the end of the options
        sh.optSeen = true
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) { sh.c = true; sh.opts = false; sh.code = true; sh.skip = (t.match(/[oO]/g) ?? []).length; return } // each o / O in the bundle takes the next word
        // each o / O of an option bundle (-xo pipefail, -oo a b) takes the next word as its value, and so does --rcfile / --init-file
        sh.optValue = /^[-+][A-Za-z]+$/.test(t) ? (t.match(/[oO]/g) ?? []).length : /^--(?:rcfile|init-file)$/.test(t) ? 1 : 0
        return
      }
      if (sh.code) {
        if (sh.skip > 0) { sh.skip--; if (w.subst) found = true; return } // the value of an o / O of the -c bundle, not the code word: unquoted, its output can shift the code word
        if (w.subst) found = true
        if (!/^[-+]/.test(t)) sh.code = false
      }
    }
    // the end of a simple command: a shell without -c reads its stdin as the script, so a substitution in a
    // here-string or in an unquoted heredoc handed to it is code (the redirection may come before the command word)
    const settle = () => {
      // Card 84ef00fb R-1.2/R-1.3: order-independent -- f.reader (or the group/subshell this redirect
      // closes, or exec/su's own stdin-feeding nature) is final by now, whichever side of the command
      // word the redirect sat on. Checked BEFORE the !f.shell early return so `source lib.sh` / `.
      // lib.sh` (DYN_CODE_READERS, no f.shell) are covered too, not just a recognised shell.
      if ((f.reader || f.pendingGroupReader || f.stdinDangerousWrapper || f.wrapped === 'exec') && f.inputTargetProcSeen) found = true
      if (!f.shell || f.shell.c) return
      if (f.hereSubst) found = true
      for (const h of f.cmdHeredocs) h.shellScript = true
    }
    // a separator starts a new simple command
    const separate = () => {
      finish()
      settle()
      f.atCmd = true
      f.wrapped = null
      f.wraps = 0
      f.assigned = false
      f.redirected = false
      f.timeKw = false
      f.valueNext = false
      f.operandNext = false
      f.afterFunction = false
      f.dbl = false
      f.afterFor = false
      f.eval = false
      f.shell = null
      f.hereString = false
      f.hereSubst = false
      f.cmdHeredocs = []
      f.target = false
      f.inputTarget = false
      f.inputTargetProcSeen = false
      f.pendingGroupReader = false
      f.stdinDangerousWrapper = false
      f.reader = false
    }
    const bodyRunsSubst = (body, h) => substitutionInCommandPosition(body, { heredoc: true, any: h.shellScript, bodies })
    // the heredoc bodies announced on the line that just ended: skip each, from `at` to its TAG line
    // (or to the end when there is none); an unquoted one is scanned as "..." (it expands)
    const skipBodies = (at) => {
      let p = at
      for (const h of f.heredocs) {
        let body = ''
        for (;;) {
          if (p >= s.length) {
            if (!h.quoted && bodyRunsSubst(body, h)) found = true
            return s.length
          }
          // an unquoted body joins a \ + newline BEFORE the TAG line is matched (bash reads it so)
          let line = ''
          for (;;) {
            const e = s.indexOf('\n', p)
            const part = s.slice(p, e < 0 ? s.length : e)
            p = e < 0 ? s.length : e + 1
            const joins = !h.quoted && e >= 0 && /(?:^|[^\\])(?:\\\\)*\\$/.test(part)
            line += joins ? part.slice(0, -1) : part
            if (!joins) break
          }
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.tag) break
          body += line + '\n'
        }
        if (!h.quoted && bodyRunsSubst(body, h)) { found = true; return s.length }
      }
      f.heredocs = []
      return p
    }

    while (i < s.length && !found) {
      const c = s[i]
      const n = s[i + 1]
      if (c === '\0') { const w = word(); w.subst = true; w.bare = true; i++; continue } // a resolved $(...) outside quotes: it splits
      if (close === ')' && c === ')' && f.paren === 0) { i++; ended = true; break }
      if (c === '\\' && n === '\n') { i += 2; continue } // a line continuation joins, it is no character
      if (c === ' ' || c === '\t') { finish(); i++; continue }
      if (c === '\n') { separate(); i = f.heredocs.length ? skipBodies(i + 1) : i + 1; continue }
      if (c === '#' && !f.word) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue }
      if (c === "'") {
        const e = s.indexOf("'", i + 1)
        if (e < 0) { i = s.length; continue }
        const w = word()
        w.raw += s.slice(i, e + 1)
        w.plain += s.slice(i + 1, e)
        i = e + 1
        continue
      }
      if (c === '"') { const w = word(); w.raw += c; i = scanDq(i + 1, w); continue }
      if (c === '\\') { const w = word(); w.raw += c + (n ?? ''); w.plain += n ?? ''; i += 2; continue }
      if (c === '$' && n === "'") {
        const e = ansiCEnd(i + 2)
        const w = word()
        w.raw += s.slice(i, e)
        w.plain += s.slice(i, e)
        i = e
        continue
      }
      if (c === '$' || c === '`') {
        const j = expansionAt(i, word(), true)
        if (j >= 0) { i = j; continue }
      }
      if ((c === '<' || c === '>') && n === '(') {
        // a process substitution; one that opens a word is what source / . / a shell would read
        const w = word()
        if (!w.raw) w.proc = true
        w.raw += c + '('
        w.subst = true
        w.bare = true
        i = enterCode(i + 2, ')')
        continue
      }
      if (c === '(' && f.word && DYN_ARRAY_OPEN_RX.test(f.word.raw)) {
        f.word.raw += c
        i = scanBalanced(i + 1, f.word, 'array')
        continue
      }
      if (c === '<' && n === '<' && s[i + 2] !== '<') {
        // a heredoc: remember its TAG, its body starts on the next line
        const h = heredocTag(i + 2)
        if (h) {
          if (f.atCmd) f.redirected = true
          if (f.word && /^\d+$/.test(f.word.raw)) f.word = null
          else finish()
          f.heredocs.push(h)
          f.cmdHeredocs.push(h)
          i = h.end
          continue
        }
      }
      if (c === '<' || c === '>' || (c === '&' && n === '>')) {
        // a redirection: an fd number before it is part of the operator, the next word is its target
        if (f.atCmd) f.redirected = true
        if (f.word && /^\d+$/.test(f.word.raw)) f.word = null
        else finish()
        const opStart = i
        while (i < s.length && '<>&|'.includes(s[i])) i++
        const opText = s.slice(opStart, i)
        f.hereString = opText === '<<<'
        // 2>&1, <&0, >&-: an fd dup or close names no file, so the next word is not a target
        const dup = s[i - 1] === '&' && /[\d-]/.test(s[i] ?? '')
        while (dup && i < s.length && /[\d-]/.test(s[i])) i++
        f.target = !dup
        // Card 4d2ad3ad: a plain INPUT redirect (`<`, not a here-string) feeding the target word to
        // the reader's stdin -- see the f.inputTarget use above. Card 84ef00fb R-1.1: `<>` (read-write)
        // feeds the SAME stdin just as surely as a plain `<` (bash opens the file/proc-sub for both
        // read and write and still connects it to fd 0) -- dropping the `!opText.includes('>')`
        // exclusion that previously carved it out. An output-only redirect (`>`, `&>`, `>>`) never
        // sets f.target to a word this scanner treats as a reader's stdin source in the first place
        // (that is what f.target itself already gates; `>`'s "target" is where output goes, not where
        // stdin comes from), so this does not need a separate guard against a true output redirect.
        f.inputTarget = f.target && !f.hereString && opText.includes('<')
        continue
      }
      // Card 29206a91 (F-8 parity): a case PATTERN's `|` joins alternatives -- it is not a pipe, and
      // must not call separate() (that resets atCmd, making the NEXT alternative look like a brand
      // new command). Treat it as ordinary word text instead; the word it is part of is pattern data
      // either way (argumentWord returns early for it above), so appending is simplicity, not a
      // narrowing.
      {
        const ct = caseStack[caseStack.length - 1]
        if (c === '|' && ct && ct.state === 'pattern') {
          const w = word()
          w.raw += c
          w.plain += c
          i++
          continue
        }
      }
      if (f.dbl && (c === '&' || c === '|')) {
        finish() // a glued `]]&&` ends the conditional here: then it is a separator, handled below
        if (f.dbl) {
          while (i < s.length && '&|'.includes(s[i])) i++
          continue
        }
      }
      if (c === ';' || c === '&' || c === '|') {
        const sepChar = c
        separate()
        while (i < s.length && ';&|'.includes(s[i])) i++
        // `;;`/`;&`/`;;&` end a case ARM, so what follows is a pattern again (card 84e31b40's own
        // heredoc-owner walker does the same at its own `;` handling).
        const ct = caseStack[caseStack.length - 1]
        if (sepChar === ';' && ct && ct.state === 'body') ct.state = 'pattern'
        continue
      }
      if (f.dbl && c === '(') { finish(); f.paren++; i++; continue }
      if (f.dbl && c === ')' && f.paren > 0) { finish(); f.paren--; i++; continue }
      if (c === '(' && n === '(' && f.atCmd && f.word && /^(?:for|while|until|if|elif)$/.test(f.word.plain)) finish()
      if (c === '(' && n === '(' && (f.atCmd || f.afterFor) && !f.word) {
        // (( ... )) is an arithmetic command (also the head of `for ((`), not two subshells: no command
        // position of its own, and a << inside is a shift, no heredoc
        const loopHead = f.afterFor
        separate()
        i = scanBalanced(i + 2, newWord(), 'arith')
        f.atCmd = loopHead
        continue
      }
      if (c === '[' && f.atCmd && !f.wrapped && !f.target && f.word && /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.word.raw)) {
        // name[index]=value at the start of a command: the index is arithmetic, a << in it is a shift
        f.word.raw += '[]'
        i = scanBalanced(i + 1, f.word, 'subscript')
        continue
      }
      // Card 84ef00fb R-1.3b: pushed/popped in lockstep with f.paren itself (not every bare `)`, e.g.
      // a case-pattern close with no matching open, decrements it -- see the `f.paren > 0` guard
      // below, mirrored here so a pattern-close can never pop an unrelated, still-open group).
      if (c === '(') { separate(); f.paren++; groupStack.push({ sawReader: false }); i++; continue }
      if (c === ')') {
        separate()
        if (f.paren > 0) {
          f.paren--
          // CYBERSEC NO-GO 42842 N-2, same fix as the `}` site above: OR into the parent frame too.
          if (groupStack.length) {
            const popped = groupStack.pop()
            if (groupStack.length) groupStack[groupStack.length - 1].sawReader ||= popped.sawReader
            f.pendingGroupReader ||= popped.sawReader
          }
        }
        // Card 29206a91 (F-8 parity): the `)` that ENDS a pattern separates the pattern from the arm
        // body, which is a fresh command context (the generic separate() above already resets atCmd
        // for it) -- so the state must move on, or a real pipe inside the arm body would be read as
        // more pattern data and silently skip the dynamic-command check above.
        const ct = caseStack[caseStack.length - 1]
        if (ct && ct.state === 'pattern') ct.state = 'body'
        i++
        continue
      }
      const w = word()
      w.raw += c
      w.plain += c
      i++
    }
    finish()
    settle()
    closed = ended
    return i
  }

  if (asHeredocBody) {
    const w = newWord()
    scanDq(0, w, true, any)
    if (any && w.subst) found = true
  } else scanCode(0, null)
  return found
}

function scanShellCode(command) {
  const segs = codeSegments(command)
  const codes = []
  const seen = new Set()
  const push = (c) => {
    const key = `${c.ansi ? 1 : 0}:${c.value}`
    if (seen.has(key)) return
    seen.add(key)
    codes.push(c)
  }
  let bad = false
  for (const seg of segs) {
    const words = splitCodeWords(seg.own)
    const names = /\b(?:sh|bash|dash|zsh|ksh|ash|fish|csh|tcsh|mksh|rbash|yash|eval|trap|tmux|systemctl)\b/
    if (words == null) {
      // a naive piece can cut a quoted string in two; the whole command is scanned too
      if (!seg.naive && names.test(seg.own)) bad = true
      continue
    }
    // Card 29206a91: the `whole` entry (see codeSegments()) is an UNSPLIT stand-in for every real
    // segment, used only as the blanket-name backstop above when it fails to parse. When it DOES
    // parse (this branch), it is not one real segment -- scanning it here would let a shell name
    // on one side of a separator `shellSegments()` couldn't model (a bare `&`, present whenever
    // there is also a here-string) see a here-string/eval/source argument that belongs to the
    // OTHER side. The naive per-piece entries, correctly split by splitSegments(), still run the
    // full logic below.
    if (seg.whole) continue
    const args = argWords(words)
    const cmdIndex = commandWordIndex(args)
    const cmdWord = cmdIndex >= 0 ? args[cmdIndex] : undefined
    if (cmdWord && (cmdWord.ansi || cmdWord.brace)) bad = true
    // Card 29206a91: first tried narrowing this to "only when cmdWord itself is ansi/brace" (so
    // `bash -c $'echo hi'` is content-judged instead of blanket-denied) -- reverted, because that
    // also silently stopped catching `sh $'-c' 'crontab -r'` (the shell's OWN -c flag spelled via
    // ansi, so shellWordRuns()'s plain `-c` match never fires and the "crontab -r" argument never
    // gets pushed into `codes` for recursion at all). The actual distinction is not "is any word
    // ansi/brace" but "does the DECODED word look like a FLAG" -- a flag's whole job is to change
    // how the rest of the line is parsed (hence worth fail-closed treatment when its real spelling
    // is hidden), while an ordinary CODE/data argument (`$'echo hi'`) is exactly what the
    // code.ansi decode-and-recurse fix (further down, in decide()) already judges by content.
    // `w.brace` stays blanket (unchanged): brace expansion yields MULTIPLE values, not one
    // decodable string, so there is no single "decoded text" to test here.
    if (args.some((w) => HIDDEN_NAMES.has(baseName(w.value))) &&
        words.some((w) => w.brace || (w.ansi && unquoteWord(w.value).startsWith('-')))) bad = true
    let stdinBodies = null
    const stdinCodes = () => {
      if (stdinBodies == null) {
        stdinBodies = (seg.bodies ?? []).map((b) => ({ value: b, ansi: false }))
        for (let j = 0; j < words.length; j++) {
          if (words[j].redirect && /^\d*<<<$/.test(words[j].value) && words[j + 1]?.target) stdinBodies.push(words[j + 1])
        }
      }
      return stdinBodies
    }
    for (let i = 0; i < args.length; i++) {
      const v = args[i].value
      if (v === 'eval' && !(cmdWord && EVAL_QUOTING_COMMANDS.has(cmdWord.value))) {
        const rest = args.slice(i + 1)
        if (rest[0]?.value === '--') rest.shift() // eval skips one leading `--`, the code starts after it
        if (rest.length) push({ value: rest.map((w) => w.value).join(' '), ansi: rest.some((w) => w.ansi) })
      }
      if (v === 'trap') {
        let t = i + 1
        // option words end at `--`; a lone `-` is the action word
        while (t < args.length && args[t].value.length > 1 && args[t].value.startsWith('-')) {
          if (args[t++].value === '--') break
        }
        if (args[t]) push(args[t])
      }
      if (i === cmdIndex && (v === '.' || v === 'source') && args[i + 1]) {
        for (const c of stdinCodes()) push(c)
      }
      const base = baseName(v)
      if (base === 'tmux') for (const c of tmuxGlobalOptions(args, i + 1).codes) push(c)
      if (!SHELL_NAMES.has(base)) continue
      const runs = shellWordRuns(args, i)
      for (const c of runs.codes) push(c)
      if (!runs.stdin) continue
      for (const c of stdinCodes()) push(c)
    }
  }
  return { codes, bad }
}

export function shellCodeStrings(command) {
  return scanShellCode(command).codes.map((c) => c.value)
}

// tmux takes an exact command name or alias first, otherwise a prefix that only
// one command name starts with. Measured with tmux 3.6 `list-commands`, the
// words that reach a pane-injecting command are:
//   send-keys:    send send-k send-ke send-key send-keys
//   run-shell:    ru run run- run-s run-sh run-she run-shel run-shell
//   paste-buffer: pa pas past paste paste- pasteb paste-b paste-bu paste-buf paste-buff paste-buffe paste-buffer
//   set-buffer:   setb set-b set-bu set-buf set-buff set-buffe set-buffer
const TMUX_PANE_INJECT_WORDS = new Set([
  'send', 'send-k', 'send-ke', 'send-key', 'send-keys',
  'ru', 'run', 'run-', 'run-s', 'run-sh', 'run-she', 'run-shel', 'run-shell',
  'pa', 'pas', 'past', 'paste', 'paste-', 'pasteb', 'paste-b', 'paste-bu', 'paste-buf', 'paste-buff', 'paste-buffe', 'paste-buffer',
  'setb', 'set-b', 'set-bu', 'set-buf', 'set-buff', 'set-buffe', 'set-buffer',
])

// A .timer or .path unit runs its service later or on a file change, so
// starting, enabling or linking one is a self-timed future run, the same thing
// SCHEDULER_RX denies for systemd-run.
const SYSTEMCTL_ARM_VERBS = new Set([
  'start', 'restart', 'try-restart', 'reload-or-restart', 'try-reload-or-restart',
  'condrestart', 'force-reload', 'enable', 'reenable', 'preset', 'link', 'edit',
  'add-wants', 'add-requires', 'isolate',
])

const SYSTEMCTL_VERBS = new Set([
  'start', 'stop', 'reload', 'restart', 'try-restart', 'reload-or-restart', 'try-reload-or-restart',
  'condrestart', 'condreload', 'condstop', 'force-reload', 'isolate', 'kill', 'clean', 'freeze', 'thaw',
  'set-property', 'bind', 'mount-image', 'service-log-level', 'service-log-target', 'reset-failed', 'whoami',
  'list-units', 'list-automounts', 'list-paths', 'list-sockets', 'list-timers', 'is-active', 'is-failed',
  'status', 'show', 'cat', 'help', 'list-dependencies', 'enable', 'disable', 'reenable', 'preset',
  'preset-all', 'is-enabled', 'mask', 'unmask', 'link', 'revert', 'add-wants', 'add-requires', 'edit',
  'get-default', 'set-default', 'list-unit-files', 'list-machines', 'list-jobs', 'cancel',
  'show-environment', 'set-environment', 'unset-environment', 'import-environment', 'daemon-reload',
  'daemon-reexec', 'log-level', 'log-target', 'service-watchdogs', 'default', 'rescue', 'emergency',
  'halt', 'poweroff', 'reboot', 'kexec', 'soft-reboot', 'exit', 'switch-root', 'suspend', 'hibernate',
  'hybrid-sleep', 'suspend-then-hibernate', 'sleep',
])

// words: output of splitCodeWords. The verb of `systemctl` is the first later
// word that is a systemctl verb (what precedes it is options and their
// values). True when that verb is an arm verb and a later word is a .timer or
// .path unit, or a glob or brace (* ? [ {) that may expand to one: bash
// expands `x.{timer,service}` and systemctl matches `x.*` against loaded
// units. A non-arm verb arms nothing, even if `start x.timer` follows it as
// unit names.
const SYSTEMCTL_VALUE_OPTIONS = new Set([
  '-o', '--output', '-t', '--type', '-p', '--property', '-P', '-M', '--machine', '-H', '--host', '-s', '--signal',
  '-n', '--lines', '--root', '--image', '--image-policy', '--state', '--what', '--job-mode', '--kill-whom',
  '--kill-value', '--timestamp', '--message', '--drop-in', '--when', '--boot-loader-entry', '--boot-loader-menu',
  '--reboot-argument', '--check-inhibitors', '--preset-mode',
])

export function systemctlArmsTimer(words) {
  words = argWords(words)
  for (let i = 0; i < words.length; i++) {
    if (baseName(words[i].value) !== 'systemctl') continue
    let v = -1
    for (let k = i + 1; k < words.length; k++) {
      if (SYSTEMCTL_VERBS.has(words[k].value)) { v = k; break }
      if (SYSTEMCTL_VALUE_OPTIONS.has(words[k].value)) k++
    }
    if (v < 0 || !SYSTEMCTL_ARM_VERBS.has(words[v].value)) continue
    if (words.slice(v + 1).some((w) => w.value.endsWith('.timer') || w.value.endsWith('.path') || w.value.endsWith('.target') || w.brace || /[*?[]/.test(w.value))) return true
  }
  return false
}

// words: output of splitCodeWords. Follows `tmux [global options] cmd ... \; cmd`.
export function tmuxInjectsPane(words) {
  words = argWords(words)
  for (let i = 0; i < words.length; i++) {
    if (baseName(words[i].value) !== 'tmux') continue
    let k = tmuxGlobalOptions(words, i + 1).next
    if (words[k] && TMUX_PANE_INJECT_WORDS.has(words[k].value)) return true
    for (; k < words.length; k++) {
      const v = words[k].value
      if ((v === ';' || v.endsWith(';')) && words[k + 1] && TMUX_PANE_INJECT_WORDS.has(words[k + 1].value)) return true
    }
  }
  return false
}

// --- MCP tools (MCPWRITEGATE1104) -------------------------------------------------------------------------------
// An MCP tool reaches local paths through its own arguments (hooks/mcp-file-targets.mjs names them, by the TOOL's
// name, never the server's). Each path is judged by this gate's own native Write branch, so a protected name added
// there is covered here without a second list. A mover's path, and a directory a file lands in under a name the call
// does not fix, is also denied when it IS, or is above, a directory this gate guards: the store, local-hooks/, a
// scheduled-tasks directory, a Claude config directory (where the self-schedule store lives). A relative path is
// measured against the payload cwd AND the project dir (an MCP server resolves it against its own start cwd).
// This gate runs for sub-agents only; the 'other' class (read, send) is judged as a file (D1, Samu 68033).
function mcpDirDeny(raw, base, opts) {
  const w = String(raw)
  const abs = resolve(base, w === '~' || w.startsWith('~/') ? expandHome(w === '~' ? '~/' : w) : w)
  const key = pathKey(abs)
  const allowlistPath = opts.allowlistPath ?? DEFAULT_ALLOWLIST_PATH
  const localHooks = join(dirname(allowlistPath), '..', 'local-hooks')
  const guarded = [opts.storeDir ?? DEFAULT_STORE_DIR, dirname(allowlistPath), localHooks, join(homedir(), '.claude')]
  for (const g of guarded) {
    const gk = pathKey(g)
    if (sameKey(key, gk) || underKey(gk, key)) return true
  }
  if (underKey(key, pathKey(localHooks))) return true
  return nameForms(abs).some((f) => SCHEDULE_DIR_PATH_RX.test(f) || STORE_PARENTS.includes(basename(f)))
}

function mcpDecide(name, toolInput, opts) {
  const m = mcpFileTargets(name, toolInput)
  if (!m) return { deny: false }
  // CYBERSEC NO-GO 44201 point 3: 'other' is NOT "every tool in it is read-only" -- toolClass puts
  // write-capable names like upload_file, extract_archive and chmod in 'other' too, so this is
  // narrower than it sounds: never denied HERE, mirroring db-write-gate.mjs's split (that gate
  // still judges 'other' for a sub-agent's DB-exfil risk, this one has no equivalent concern, only
  // self-scheduling writes into its own protected store). Today's exposure is bounded by a
  // different layer -- the hook matcher this gate is wired to is the narrow
  // SELF_PACE_GATE_MATCHER (agent-scaffold.ts), which never routes those 'other'-class tool names
  // here at all -- not by this skip being a general "other never writes" guarantee.
  if (m.cls === 'other') return { deny: false }
  if (m.missingPath || m.truncated) return { deny: true, reason: 'mcp-path' }
  const cwd = opts.cwd ? resolve(String(opts.cwd)) : process.cwd()
  const bases = [...new Set([cwd, opts.projectDir ? resolve(String(opts.projectDir)) : null].filter(Boolean))]
  for (const t of m.targets) {
    for (const base of bases) {
      const v = decide('Write', { file_path: t.path }, { ...opts, cwd: base })
      if (v.deny) return { deny: true, reason: v.reason ? `mcp-${v.reason}` : 'mcp-schedule' }
      // a mover's paths come marked dir (mcp-file-targets.mjs)
      if (m.cls !== 'other' && t.dir && mcpDirDeny(t.path, base, opts)) return { deny: true, reason: 'mcp-dir' }
    }
  }
  // A base INSIDE a directory this gate guards (Dani 68255): there every bare name is a path into it, so the bare
  // leaves the classifier left out go through the native Write branch too. Outside one this costs nothing.
  if (m.bare?.length) {
    for (const base of bases) {
      if (!mcpBaseInsideGuarded(base, opts)) continue
      for (const b of m.bare) {
        const v = decide('Write', { file_path: b }, { ...opts, cwd: base })
        if (v.deny) return { deny: true, reason: v.reason ? `mcp-${v.reason}` : 'mcp-schedule' }
      }
    }
  }
  return { deny: false }
}

function mcpBaseInsideGuarded(base, opts) {
  const key = pathKey(base)
  const allowlistPath = opts.allowlistPath ?? DEFAULT_ALLOWLIST_PATH
  const guarded = [opts.storeDir ?? DEFAULT_STORE_DIR, dirname(allowlistPath), join(dirname(allowlistPath), '..', 'local-hooks')]
  if (guarded.some((g) => underKey(key, pathKey(g)))) return true
  return nameForms(base).some((f) => SCHEDULE_DIR_PATH_RX.test(f) || f.split('/').some((s) => STORE_PARENTS.includes(s)))
}

function decide(toolName, toolInput, opts = {}) {
  const name = String(toolName ?? '')
  if (SELF_PACE_TOOLS.has(name)) return { deny: true }
  if (/^mcp__/i.test(name)) return mcpDecide(name, toolInput, opts)
  // Measured on the BYTE length, not String.length: a non-ASCII command can be up to three times
  // its UTF-16 length in bytes, and the thing being bounded is work over bytes.
  const rawCommand = name === 'Bash' ? String(toolInput?.command ?? '') : ''
  if (rawCommand && Buffer.byteLength(rawCommand, 'utf8') > MAX_COMMAND_BYTES) {
    return { deny: true, reason: 'oversized' }
  }
  // Native file tools writing the self-schedule store would bypass any Bash regex.
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const fp = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
    // ...and the dashboard's schedule store, which the runner turns into turns. Computed before
    // SCHEDULE_STORE_RX below (card e3639e67, upstream-sync batch 23, ported from #2552/44d7c919e):
    // SCHEDULE_STORE_RX is this fork's OWN, broader addition (any scheduled-tasks/<name>/ path, not
    // only the store) and upstream's base never had it, so upstream's repo-copy exemption alone did
    // not reach it -- a repo copy's own scheduled-tasks/<task>/ subdirectory matched SCHEDULE_STORE_RX
    // and denied before scheduleDirPathDenied ever ran. isRepoCopy is true only when the path is
    // THROUGH a *scheduled-tasks dir (SCHEDULE_DIR_PATH_RX) AND scheduleDirPathDenied cleared it (a
    // path outside any schedule dir at all leaves isRepoCopy false, so SCHEDULE_STORE_RX's unrelated
    // scheduled_tasks.json branch is unaffected).
    const scheduleDenied = scheduleDirPathDenied(fp, opts.cwd, opts.projectRoot ?? PROJECT_ROOT)
    const isRepoCopy = SCHEDULE_DIR_PATH_RX.test(fp) && !scheduleDenied
    if (!isRepoCopy && SCHEDULE_STORE_RX.test(fp)) return { deny: true }
    if (fileToolTargetsAllowlist(toolInput, opts.allowlistPath, opts.cwd)) return { deny: true, reason: 'egress-allowlist' }
    if (fileToolTargetsProtectedStoreFile(toolInput, opts.storeDir, opts.cwd)) return { deny: true, reason: 'protected-store-file' }
    if (scheduleDenied) return { deny: true }
  }
  if (name === 'Bash') {
    // The schedule surface is judged on the RAW command, before the payload and
    // commit-message blanking below: that blanking is regex-based and trusts a
    // `-d` wherever it appears (`python3 -c CODE -d URL` would blank the URL),
    // so this check does its own grammar-aware data removal instead.
    if (scheduleSurfaceDeny(String(toolInput?.command ?? ''), opts)) return { deny: true }
    // Card ec20dd23: whatever a shell would execute out of a `-c` string, an `eval`, or a pipe into
    // a stdin-reading shell gets the SAME scan as the command itself. Recursion terminates because
    // every extracted string is a proper substring of its source.
    for (const inner of executableStrings(String(toolInput?.command ?? ''))) {
      // Card a9417631 fix round: this recursive decision discarded the inner reason
      // ('dynamic-command'/'shell-code'/...), always reporting a bare { deny: true }. Harmless while
      // nothing downstream read the reason, but the schedule-surface engine (commit a328d3b41,
      // #1999, same wave) made this recursion start denying cases it never used to -- same mirror
      // as the sibling loop a few lines below (`inner.reason ?? 'shell-code'`), for the same reason:
      // the caller should see WHY, not just that.
      const innerDecision = gateDecision('Bash', { command: inner })
      if (innerDecision.deny) return { deny: true, reason: innerDecision.reason ?? 'shell-code' }
    }
    // Strip -d/--data payloads on the WHOLE command BEFORE splitting. A payload is
    // data, not an invocation; and since splitSegments is NOT quote-aware, a shell
    // separator (; && | &) INSIDE a dispatch body would otherwise orphan a fragment
    // that false-matches. Stripping first blanks the body (incl. any separators in
    // it), so the URL/method args still match but the body text never does. A
    // separator OUTSIDE the payload still splits, so `curl -d '' x ; crontab -r`
    // is still caught. stripHeredocDataPayloads (card 4638c14c) covers the SAME
    // class produced via `curl -d @- <<TAG ... TAG` instead of an inline quote --
    // also newline-safe BEFORE splitSegments' newline-based split ever sees it.
    // stripProseArguments wraps the whole fork composition unmodified (Köteg 12,
    // upstream 0bea3cd7): a separate, additive false-positive reduction for
    // gh/git/glab --body/--message prose, not a security boundary -- upstream's
    // own stripHeredocBodies is the OLDER, simpler heredoc stripper that
    // stripHeredocDataPayloads (card 4638c14c, a real NO-GO fix on this exact
    // gate) superseded, so that part of upstream's composition is NOT adopted.
    const safeCommand = stripProseArguments(stripHeredocDataPayloads(
      stripDataPayloads(stripGitCommitMessages(String(toolInput?.command ?? ''))),
    ))
    // Per-segment so an unrelated token elsewhere in a compound command cannot
    // turn a legit read (store inspection, schedule-API GET) into a false deny.
    // Upstream addition, moved HERE (ahead of the raw scheduler-pattern checks below): shell code
    // handed to another shell (sh -c, eval, here-strings, heredocs, tmux -c) is decided
    // recursively. Checked before the raw/unanchored checks so a substitution-in-command-position
    // or nested shell-code case gets classified by ITS OWN reason ('dynamic-command'/'shell-code')
    // instead of being caught first by a generic raw-text match on the substitution's own literal
    // content (e.g. `$(echo crontab -r)` also contains the literal text "crontab -r", which the
    // scheduler checks below would otherwise deny first, correctly but with the wrong reason --
    // measured: moving this later made the dynamic-command test suite fail on exactly this).
    // The RAW command is used (not safeCommand, which blanks heredoc bodies and data payloads).
    const rawCommand = String(toolInput?.command ?? '')
    const depth = opts.depth ?? 0
    // Moved up from its old spot below (card e3639e67, upstream-sync batch 23): the dequoted/
    // variable-resolved scheduler check needs this exemption BEFORE it runs, same as the plain
    // scheduler checks it is additive to, and its resolved `vars` map needs to reach the recursive
    // decide() calls right below -- a literal assigned in THIS segment (X=crontab; eval '$X -r')
    // must be visible when the eval/sh -c/$(...) body is judged as a command of its own.
    const transientUnitOk = transientUserUnitAllowed(String(toolInput?.command ?? ''))
    // Ported from upstream #2552 (44d7c919e, see dequotedSchedulerDeny above): the OS-scheduler
    // rule elsewhere in this function matches the MASKED text (quoted = data), so a quoted or
    // escaped scheduler name ('crontab' -r, cr""ontab -l) or a plain $VAR/${VAR}/${VAR:-lit}
    // command word resolved from an earlier literal assignment in the SAME command (X=crontab;
    // $X -r) passed every one of them. Additive: it can only deny more than the checks below.
    const dequoted = dequotedSchedulerDeny(rawCommand, opts.vars)
    if (!transientUnitOk && dequoted.deny) return { deny: true }
    const bodies = []
    if (substitutionInCommandPosition(rawCommand, { bodies })) return { deny: true, reason: 'dynamic-command' }
    // the code of each outermost substitution is a command of its own (scanShellCode does not look inside one)
    for (const body of bodies) {
      if (depth >= 4) return { deny: true, reason: 'shell-code-depth' }
      const inner = decide('Bash', { command: body }, { ...opts, depth: depth + 1, vars: dequoted.vars })
      if (inner.deny) return { deny: true, reason: inner.reason ?? 'shell-code' }
    }
    const scan = scanShellCode(rawCommand)
    for (const code of scan.codes) {
      if (depth >= 4) return { deny: true, reason: 'shell-code-depth' }
      // Card 29206a91 (CONTROL regression, fork pin self-pace-wrapper-and-keyword-positions.test.ts
      // "ANSI-C spelling a neutral binary" / "ANSI-C newline in a neutral program", green on develop,
      // red on this port): splitCodeWords() deliberately leaves an ANSI-C ($'...') piece RAW (still
      // wrapped in `$'...'`) and only flags code.ansi=true, so the value cannot be handed to decide()
      // as-is. The old code treated "ansi" as "undecodable" and denied outright -- but this file
      // already has a decoder for exactly this raw form, unquoteWord() (used by executableStrings()
      // above), which also handles a piece mixed with ordinary bare/quoted text. Decode, then judge
      // the DECODED content like any other code, instead of denying blind.
      const value = code.ansi ? unquoteWord(code.value) : code.value
      const inner = decide('Bash', { command: value }, { ...opts, depth: depth + 1, vars: dequoted.vars })
      if (inner.deny) return { deny: true, reason: inner.reason ?? 'shell-code' }
    }
    if (scan.bad) return { deny: true, reason: 'shell-code' }
    // tmux command shortcuts and `tmux a \; send-keys` chains
    for (const seg of codeSegments(rawCommand)) {
      const words = splitCodeWords(seg.own)
      if (words != null && (tmuxInjectsPane(words) || systemctlArmsTimer(words))) return { deny: true }
    }
    const naiveSegs = splitSegments(safeCommand)
    // Computed ONCE and reused below (also by the scheduler-in-heredoc-body check
    // further down) -- same text, same answer, one call.
    const heredocBodies = extractHeredocBodies(safeCommand)
    // Heredoc body RANGES owned by a pure, unpiped cat/tee writing to an unrelated file
    // (WhiteHat2 NO-GO fix, Gate-SHA 64cbec54, F1 HIGH). THREE conditions, all required,
    // each closing one measured bypass of the original (text-containment-only) version:
    //   - quotedTag (`<<'EOF'`/`<<"EOF"`/`<<\EOF`) AND !substitutable: an UNQUOTED tag's body
    //     undergoes $()/backtick expansion -- `cat > f <<EOF` / `$(cp x store/...)` / `EOF`
    //     ran the substitution despite being "heredoc body text" (PoC C8).
    //   - the owner is BARE `cat`/`tee`, nothing piping its output onward: `cat <<'EOF' |
    //     bash`/`| python3`/`| sh` all hand the "quoted, non-substitutable" body straight to
    //     an interpreter (PoC C3/C4/C9) -- checked on the text between the heredoc operator
    //     and the end of its own announcement line, not the ownerSpan alone (ownerSpan ends
    //     AT the operator, before any pipe that follows it).
    //   - every body is matched by its ACTUAL POSITION in safeCommand (heredocOwnerRecords'
    //     atIndex is the operator's position, body is searched forward from there), not by
    //     substring equality -- a decoy line whose TEXT matches a real line elsewhere no
    //     longer borrows the real line's exemption (PoC C2).
    let heredocSearchFrom = 0
    const dataSinkHeredocRanges = []
    for (const r of heredocOwnerRecords(safeCommand)) {
      const ownerTrimmed = r.ownerSpan.trim()
      if (!/^(?:cat|tee)(?:\s|$)/.test(ownerTrimmed)) continue
      if (!r.quotedTag || r.substitutable) continue
      // WhiteHat2 F1c (Gate-SHA a6fd07cf, 1f4c046b 4th round): heredocOwnerRecords' char-by-char
      // scan is not bash-syntax-aware, so it can mint a heredoc exemption for text that is NOT
      // actually a heredoc. (D9) A here-string `<<< 'EOF'` fails the `<<TAG` match at its own first
      // `<`, but the walker just emits that one char and retries one position later, where the
      // LAST two `<`'s of the three now read as a fresh, valid `<<'EOF'` operator -- bash runs
      // `<<<` as a single token (feeds the literal string as stdin, no body lines consumed at all),
      // so every line after it is a REAL command, not heredoc prose. Caught by checking the
      // character immediately before the matched operator: a `<` there means the match is really
      // the tail of a `<<<`, not a standalone `<<`. (D1) `cat > /tmp/n  # <<'EOF'` puts the operator
      // inside a `#` comment -- bash never sees it as a redirect at all (the whole rest of the line
      // is commentary), so again every following line is a real command. Caught fail-closed: if an
      // UNQUOTED `#` appears anywhere between the owner's start and the operator, on the operator's
      // own line, refuse the exemption (at most a false deny, never a false allow) -- a precise
      // comment-vs-code split would need full shell tokenizing, not worth it for an exemption path.
      if (safeCommand[r.atIndex - 1] === '<') continue
      const lineStart = safeCommand.lastIndexOf('\n', r.atIndex - 1) + 1
      if (safeCommand.slice(lineStart, r.atIndex).includes('#')) continue
      const headerEnd = safeCommand.indexOf('\n', r.atIndex)
      const announceTail = safeCommand.slice(r.atIndex, headerEnd === -1 ? safeCommand.length : headerEnd)
      if (/\|/.test(announceTail)) continue // piped onward -- not a terminal data sink
      const bodyStart = safeCommand.indexOf(r.body, Math.max(r.atIndex, heredocSearchFrom))
      if (bodyStart === -1) continue
      const bodyEnd = bodyStart + r.body.length
      dataSinkHeredocRanges.push({ start: bodyStart, end: bodyEnd })
      heredocSearchFrom = bodyEnd
    }
    for (const [i, seg] of naiveSegs.entries()) {
      // Match the self-pace bash patterns against the shell-normalised segment so a
      // `\/loop` / `$IFS/loop` evasion (which bash resolves to `/loop` at exec) is
      // still caught; the scheduler/store/API checks below use the RAW seg (scoped).
      //
      // These stay on the NAIVE segments ON PURPOSE. They are unanchored, so a
      // quoted region is not a hiding place for them -- and the naive scan is
      // what catches a real `subprocess.run(['tmux','send-keys',...])` inside a
      // heredoc body (measured 2026-08-05). Quote-aware segments here would have
      // dropped the detection of this gate's own founding incident vector.
      if (SELF_PACE_BASH_PATTERNS.some((re) => re.test(normalizeShellEvasion(seg)))) return { deny: true }
      // self-schedule store: block WRITE only (a read/grep is legit diagnostics)
      if (SCHEDULE_STORE_RX.test(seg) && hasWriteIntent(seg, naiveSegs[i + 1])) return { deny: true }
      // dashboard schedule API: block WRITE methods only (GET list/pending is legit)
      if (SCHEDULE_API_RX.test(seg) && HTTP_WRITE_RX.test(seg)) return { deny: true }
    }
    // The protected store files and the allowlist judge the segments the shell runs (protectedSegments,
    // EGRESSFP1106 (a)): a `|` or `;` inside a quoted grep pattern does not make a command of its own.
    // Unresolved quoting or a heredoc falls back to the naive split.
    const protSplit = protectedSplit(safeCommand)
    const protSegs = protSplit.segs
    // Upstream addition: tracks allowlist state (and cwd, via cd-chains) ACROSS segments of the
    // same compound command, passed into allowlistBashSegmentAllowed/cwdAfterSegment below.
    const protectedCtx = protectedContext(protSegs, opts.allowlistPath, opts.cwd)
    const definite = definiteAssignments(protSplit)
    // the name spelled anywhere, also split by quotes or a backslash (RIPGREP_CONFIG_PAT""H= is the same variable)
    protectedCtx.rgConfigNamed = RG_CONFIG_ENV_RX.test(safeCommand.replace(/\$(?=['"])|["'\\]/g, ''))
    // HOME as a bare word anywhere (HOME=, export/unset/read HOME, for HOME in ...), also split by quotes: the command
    // may change it, so neither $HOME nor ~ is the real home in it (EGRESSHOME1106)
    protectedCtx.homeTouched = HOME_TOUCH_RX.test(safeCommand.replace(/\$(?=['"])|["'\\]/g, ''))
    for (const [idx, seg] of protSegs.entries()) {
      protectedCtx.definite = definite[idx]
      // splitSegments-style segments also split on NEWLINES, so a heredoc BODY line (prose, e.g. a doc
      // explaining this very gate) becomes its own "segment" here, and its first word is never
      // a real command -- `cat > /tmp/note.md <<'EOF' / sub-agents may not edit
      // store/egress-allowlist.json / EOF` denied on the middle line alone (measured).
      // Exempted ONLY when the segment's own RANGE falls inside a qualifying data-sink
      // heredoc body (see above); an interpreter's heredoc, a piped one, an unquoted-tag
      // one, or a decoy occurring OUTSIDE any such body all stay fully scanned. Applied to
      // BOTH checks below -- the heredoc-prose false positive this fixed was never specific
      // to the allowlist check alone.
      const [rStart, rEnd] = protSplit.ranges?.[idx] ?? [-1, -1]
      const inertHeredocProse = rStart >= 0 &&
        dataSinkHeredocRanges.some((h) => rStart >= h.start && rEnd <= h.end)
      // The other store files that gate the sub-agent (c556a35a) first: they are matched by
      // name only, so a segment that names one of them gets that file's message even when
      // the allowlist check below would also deny it on an unresolved word (`> $TARGET`).
      if (!protectedStoreBashSegmentAllowed(seg, protectedCtx) && !inertHeredocProse) {
        return { deny: true, reason: 'protected-store-file' }
      }
      // the egress allowlist and the extra hooks: a plain read only (EGRESSSELFEDIT824).
      // protectedCtx tracks the cd-chain across segments (card not renumbered here -- upstream
      // addition), so a `cd store && curl ...` is scoped against the RIGHT cwd, not the process's.
      if (!allowlistBashSegmentAllowed(seg, protectedCtx) && !inertHeredocProse) {
        return { deny: true, reason: 'egress-allowlist' }
      }
      cwdAfterSegment(seg, protectedCtx)
      if (!protectedCtx.cwds.includes(protectedCtx.cwd)) protectedCtx.cwds.push(protectedCtx.cwd)
    }
    // The scheduler check is the ANCHORED one -- it fires on what sits at a
    // segment START -- so it is the one a fake segment boundary can mislead, and
    // the only one that gets quote-aware segments. Null (unresolvable quoting)
    // falls back to the naive split, i.e. to scanning strictly more.
    //
    // Upstream addition: the transient-unit exemption (card efb9be785) lifts ONLY the
    // scheduler-binary deny for one single transient-unit invocation; every OTHER check still
    // runs. Computed once (moved up above, near rawCommand) and threaded through every
    // scheduler-deny return point below -- systemd-run is one of the binaries
    // SCHEDULER_CMDWORD_RX/pairedSegments already match, so without this the fork's own richer
    // command-word model would deny the exact shape upstream's exemption exists to allow, and the
    // new feature would be dead on arrival.
    //
    // The READ exemption is tested against BOTH the masked segment AND its RAW
    // (unmasked) counterpart (card 40704cb1, backend's own finding, msg 19221:
    // `crontab "-l"` and `launchctl "list"` -- both pure reads -- were denied).
    // maskInertLiterals blanks a quoted argument to spaces, quotes included, so a
    // QUOTED read flag/subcommand ("-l" / "list") disappears entirely before
    // SCHEDULER_READ_RX ever runs against the masked text -- which defeats the
    // quote-tolerance that regex was explicitly built with (card 4fa31f31's own
    // header: "launchctl 'submit'"/"'launchctl' submit" are the SAME invocation as
    // the unquoted form). Left as `crontab`/`launchctl` alone on the masked
    // segment, the WRITE check still matches (the bare crontab branch has no
    // shape guard, and a bare launchctl is deliberately treated as a real
    // interactive vector), so the exemption never got a chance to fire.
    //
    // The WRITE check (SCHEDULER_RX) itself stays on the masked text only, same
    // as before: that is what keeps a quoted PROSE mention of "crontab" /
    // "launchctl" from tripping it in the first place, so this raw-text fallback
    // is only ever consulted once a write already matched -- pairedSegments is
    // the same {masked, raw} pairing the command-word check below already uses.
    for (const pair of pairedSegments(safeCommand) ?? naiveSegs.map((s) => ({ masked: s, raw: s }))) {
      if (
        SCHEDULER_RX.test(pair.masked) &&
        !SCHEDULER_READ_RX.test(pair.masked) &&
        !SCHEDULER_READ_RX.test(pair.raw) &&
        !transientUnitOk
      ) {
        return { deny: true }
      }
    }
    // Command-word check (card 4f32f1f9), ADDITIVE to the raw scan above and using the same
    // segment boundaries -- but reading the word from the ORIGINAL text with the shell's word
    // expansion approximated, so a quote/$IFS/backslash INSIDE the binary name no longer hides it.
    // Additive on purpose: it can only deny more, so nothing above depends on the approximation
    // being complete, and a negative control can switch it off and watch the bypasses return.
    for (const pair of pairedSegments(safeCommand) ?? naiveSegs.map((s) => ({ masked: s, raw: s }))) {
      // A segment whose MASKED view is empty is inert text end to end -- a wholly quoted segment
      // like `'at now'`, which names a binary literally called "at now" and schedules nothing.
      // Skipping it is what keeps maskInertLiterals' quoted-prose fix intact here. No measured
      // bypass is lost to it for a SINGLE quoted run: `a""t now` masks to `a   t now`, `"at" now`
      // to `      now`, and `'at' now` -- which DOES run at(1) -- masks to `     now`, so each is
      // still examined.
      //
      // TWO OR MORE quoted runs is a DIFFERENT case (Cybersec G2, card 230e9884, fixed here): `'at'
      // 'now'` and `'crontab' '-r'` mask to nothing but a SPACE between the two blanked regions, so
      // the segment still trims to empty and was skipped -- while the shell strips each run
      // separately and executes the command. Measured passing on the pre-fix gate. The distinction
      // is not "is the masked view empty" but "how many separately-quoted runs produced that empty
      // view": one run genuinely can be a binary named "at now"; two or more runs is indistinguishable
      // from a real multi-token invocation with every token quoted, so it must NOT be skipped.
      // Cybersec's own measurement (governance battery 142/142 green, 0 new false positive / 0 lost
      // denial on the prose battery) is reused verbatim below.
      const quotedRuns = (pair.raw.match(/'[^']*'|"[^"]*"/g) ?? []).length
      if (pair.masked.trim() === '' && quotedRuns <= 1) continue
      const expanded = approximateWordExpansion(pair.raw)
      if (SCHEDULER_CMDWORD_RX.test(expanded) && !SCHEDULER_CMDWORD_READ_RX.test(expanded) && !transientUnitOk) return { deny: true }
    }
    // scheduler binaries hidden in a heredoc BODY (card 46c4ad4a): maskInertLiterals blanks
    // every heredoc body before the anchored check above ever sees it (by design, see its own
    // header comment), so this is the ONE place such a body is genuinely invisible. Scoped
    // specifically to extracted heredoc body text -- NOT every naive segment broadly -- because
    // that broader attempt regressed a pre-existing false-positive fix (measured while building
    // this: `echo 'foo | crontab | bar'`, a single quoted argument, pipe-split by the naive
    // segmenter into a bare `crontab` segment with nothing around it, false-denied).
    //
    // Split on NEWLINES ONLY here -- NOT splitSegments (which also splits on `;`/`&`/`|`).
    // A second, DEEPER instance of the same false-positive class surfaced while fixing the
    // first: a heredoc body can itself contain a double-quoted PROSE string with a literal `|`
    // inside it (the exact measured 2026-08-05 pattern, `"... stop.sh | launchctl | ..."`),
    // and splitSegments would fake a boundary around "launchctl" there too. Testing each whole
    // line directly instead works because every shape guard below (AT_INVOCATION,
    // LAUNCHCTL_SUBCOMMAND, SCHED_BARE_SHAPE) only inspects what immediately FOLLOWS the
    // keyword -- trailing content after a real OR fake separator on the same line cannot make a
    // non-invocation look like one. A genuine multi-command line inside a heredoc body (e.g.
    // `crontab -r; echo done`) is still caught: the guard only cares that a flag/end-shape
    // follows "crontab", not that nothing else follows it on the line.
    for (const body of heredocBodies) {
      for (const line of body.split(/\r?\n/)) {
        const seg = line.trim()
        // SUBTRACT the read forms, then ask whether a scheduler WRITE is still there (card
        // f7b10fec). The previous shape asked "does this line contain a read?" and exempted the
        // whole line if so -- but this loop tests each line WHOLE (deliberately: see the block
        // comment above), so one line can hold both. Measured on the pre-fix file, all three
        // read forms carried the same bypass:
        //   `(crontab -l; echo "* * * * * ...") | crontab -`      -> exempted by `crontab -l`
        //   `launchctl list; launchctl submit -l self -- ...`      -> exempted by `launchctl list`
        //   `atq; echo go | at now + 5 minutes`                    -> exempted by `atq`
        // Each one genuinely schedules, and each one passed. The anchored check is NOT affected:
        // splitSegments cuts on `;`/`|`/`&`, so there the read and the write land in separate
        // segments and the write is judged on its own.
        //
        // Subtraction, not a "does it also contain a write" test: a pure read must stay allowed,
        // and after removing the reads a pure read line has nothing left to match.
        const writeOnly = seg.replace(UNANCHORED_SCHEDULER_READ_RX_G, ' ')
        if (UNANCHORED_SCHEDULER_RX.test(writeOnly)) return { deny: true }
        // The same line with the shell's word expansion approximated (card 4f32f1f9). A quote
        // inside the binary name (`cr"o"ntab -r`) or a `$IFS` between it and its argument hides the
        // call from the raw match above -- measured passing on this branch, not only the anchored
        // one. ADDITIVE, and that matters in this direction too: the raw test keeps its own
        // coverage, so an accidental denial that only the RAW text produces is not traded away.
        // (`crontab "foo"` is the concrete one: the quote defeats SCHED_BARE_SHAPE's
        // English-sentence lookahead and the raw line denies, while the expanded `crontab foo` is
        // indistinguishable from prose and would not.)
        const expandedLine = approximateWordExpansion(seg).replace(UNANCHORED_SCHEDULER_READ_RX_G, ' ')
        if (UNANCHORED_SCHEDULER_RX.test(expandedLine)) return { deny: true }
      }
    }
  }
  return { deny: false }
}

const GATE_MSG =
  'Self-pace TILTOTT (governance hard-gate). Sub-agentkent NEM utemezhetsz sajat ' +
  'jovobeli turn-t: se ScheduleWakeup/Cron*/RemoteTrigger, se tmux send-keys, se ' +
  'scheduled_tasks.json iras, se /api/schedules iras (semmilyen klienssel: curl, python, node, ' +
  'wget, httpie...; olvasasra csak a `printf \'Authorization: Bearer %s\\n\' "$(cat <TOKEN>)" | ' +
  'curl -q -s -H @- http://...` GET megy at: -q ELSO argumentumkent, <TOKEN> pedig SZO SZERINT a repo-gyoker abszolut ' +
  '<repo>/store/.dashboard-token, vagy a sajat <repo>/agents/<nev>/.dashboard-token utja -- relativ ut, ~ vagy ' +
  '$HOME nem), se ~/.claude/scheduled-tasks/ iras (olvasni ls/cat/grep/sed -n lehet, ' +
  'de NE cd-vel a store-ba -- abszolut uttal hivatkozz ra), se schedule-registry-cli register/unregister ' +
  '(csak status es verify), se utemezes-tabla SQL-iras vagy a claudeclaw.db fajl felulirasa, ' +
  'se /loop self-pace. ' +
  'Kivetel: hosszu tesztfutashoz EGYETLEN azonnali, idozito nelkuli `systemd-run --user --collect -p RuntimeMaxSec=<1..7200> [--unit=NEV] <parancs>` megengedett, onallo parancskent (--on-*/--timer-property, -E/--setenv/Environment=, claude, utemezo, tmux, sleep es /api/ nelkul). ' +
  'Ha csak egy dokumentumot irsz, ami az utemezo API-t vagy a store-t emliti ' +
  '(jegyzet, review-tervezet): a nativ Write tool-lal ird, a store-on kivuli utra -- az atmegy; ' +
  'egy fajlba iranyitott heredoc (cat <<EOF > fajl) nem. Utemezest a fo agenstol kerj inter-agent uzenetben. ' +
  'Input-vezerelt ' +
  'vagy: csak az operator (channel) vagy egy peer (inter-agent) uzenete inditson. Ha varakozol, ' +
  'maradj idle a prompt-on -- a beerkezo uzenet majd ujrainditja a turn-t. SOHA ne valaszolj ' +
  'magadnak es SOHA ne dontsd el az operator helyett egy hozza intezett kerdest.'

const OVERSIZE_MSG =
  'Tul nagy parancs (governance hard-gate, fail-closed). A kapu legfeljebb 1 MiB parancsszoveget ' +
  'vizsgal at; ezen felul NEM engedi at ellenorizetlenul, hanem tiltja -- kulonben eleg lenne ' +
  'eleg nagy bemenettel tulfutni a hook hataridejen, es a kapu megkerulheto lenne. ' +
  'Mit tegyel: ne a parancssorban vidd az adatot. Ird fajlba es hivatkozz ra (`< fajl`, ' +
  '`-d @fajl`, heredoc), vagy bontsd tobb hivasra. Ha tenyleg egyetlen, egy megabajtnal nagyobb ' +
  'parancsra van szukseged, az operator dontese -- szolj neki, ne kerulgesd.'
const DYNAMIC_COMMAND_GATE_MSG =
  'Self-pace kapu: a parancs NEVE helyettesitesbol jon ($(...), backtick vagy <(...)), igy a kapu nem latja, ' +
  'mi fut: a $(echo X) az X-et futtatja. Fail-closed: TILTVA. Ird ki a parancsot szo szerint; a ' +
  'helyettesites argumentumkent vagy idezve tovabbra is szabad.'

const ALLOWLIST_GATE_MSG =
  'Egress-engedelylista TILTOTT (governance hard-gate). Sub-agentkent NEM irhatod a ' +
  'store/egress-allowlist.json-t: ez a kapu RAD vonatkozik. Ha egy domain kell, kerd a fo ' +
  'agenst (inter-agent uzenet: domain + miert); o a gazda jovahagyasaval veszi fel. ' +
  'Ugyanigy NEM irhatod a store/extra-hooks.json-t es a local-hooks/ alatti szkripteket (minden ' +
  'sub-agens hookjai): ha kell egy, kerd a fo agenst. ' +
  'Olvasni szabad: cat / grep / jq a fajlra (ertelmezo -- python, node -- nem).'

// allow()/deny()/isInvokedDirectly() are shared with the other PreToolUse
// gates -- see hook-lib.mjs (imported at the top of this file -- upstream's
// duplicate local definitions of the same three names are NOT adopted: a
// redeclaration of an imported binding is a SyntaxError, not a style choice).
const MCP_GATE_MSG =
  'MCP-eszkoz ut-argumentuma TILTOTT (MCPWRITEGATE1104, sub-agensre): a hivas egy utja az utemezo store-t, a ' +
  'scheduled-tasks/ vagy egy Claude config-konyvtarat, az egress-allowlistet, a local-hooks/-t vagy egy vedett store-fajlt ' +
  'eri el (irva, mozgatva, vagy ismeretlen nevu fajlt teve bele), vagy egy ismert fajl-iro MCP-eszkoz ut nelkul a szerver ' +
  'alapertelmezett helyere irna. Adj meg kifejezett, a munkakonyvtaradon beluli celutat es egyszeru fajlnevet; ha vedett ' +
  'fajl kell, kerd a fo agenst.'

const PROTECTED_STORE_GATE_MSG =
  'Vedett store-fajl TILTOTT (governance hard-gate). Sub-agentkent NEM irhatod a ' +
  'store/egress-vendor-hosts.json, store/config-overrides.json, store/bash-sandbox-write-paths.json, ' +
  'store/email-standing-recipients.json, store/.approval-bot-token es store/.approval-bot-key ' +
  'fajlt: mindegyik RAD vonatkozo kapu beallitasa. ' +
  'Ha valtoztatas kell, kerd a fo agenst (inter-agent uzenet: mit es miert); o a gazda ' +
  'jovahagyasaval irja. Olvasni szabad: cat / grep / jq a fajlra (ertelmezo -- python, node -- nem).'

// The hook entry. PreToolUse reads exit 2 as "block", exit 0 as "allow" (unless
// a deny is printed) -- and exit 1, or a hook killed by the harness timeout, as
// a NON-blocking error: the tool call runs as if the gate had not been there.
// So nothing on this path may end in a crash or a hang:
//   - the decision runs in a worker thread with a deadline; a decision that
//     throws, never answers, or outlives the deadline (a pathological regex
//     backtrack blocks a thread, it cannot be interrupted from inside) is a
//     DENY, printed by the main thread, which stays responsive;
//   - uncaughtException / unhandledRejection on the main thread deny as well.
// Measured cost of the worker: about +100 ms per call (whole hook process,
// median of 20 runs: 200 ms vs 100 ms without it, node 22, Linux).
//
// Stated exception: stdin that is not JSON still ALLOWS (unchanged). It comes
// from the harness, not from the agent, and a gate that blocks every tool on a
// harness glitch takes the whole fleet down (hook-exit-code-invariant pins it).
const DECISION_DEADLINE_MS = Math.min(5000, Math.max(100, Number(process.env.SELF_PACE_GATE_DEADLINE_MS) || 5000))

const FAIL_CLOSED_MSG = (why) => 'Self-pace kapu: belso hiba vagy idotullepes a vizsgalat kozben ' +
  `(${String(why).slice(0, 200)}). Fail-closed: a hivas nem vizsgalhato, ezert TILTVA. ` + GATE_MSG

function decideInWorker(toolName, toolInput, opts = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { selfPaceGateWorker: true, toolName, toolInput, opts },
    })
    const timer = setTimeout(() => {
      w.terminate()
      reject(new Error(`decision exceeded ${DECISION_DEADLINE_MS} ms`))
    }, DECISION_DEADLINE_MS)
    w.once('message', (m) => {
      clearTimeout(timer)
      w.terminate()
      if (m?.ok === true && typeof m.deny === 'boolean') resolve(m)
      else reject(new Error(m?.error ?? 'malformed verdict from the decision worker'))
    })
    w.once('error', (e) => { clearTimeout(timer); reject(e) })
    w.once('exit', (code) => { clearTimeout(timer); reject(new Error(`decision worker exited ${code} without a verdict`)) })
  })
}

if (!isMainThread && workerData?.selfPaceGateWorker) {
  try {
    const verdict = gateDecision(workerData.toolName, workerData.toolInput, workerData.opts ?? {})
    parentPort.postMessage({ ok: true, deny: verdict.deny === true, reason: verdict.reason, error: verdict.error })
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err?.stack ?? err) })
  }
} else if (isMainThread && isInvokedDirectly(import.meta.url)) {
  process.on('uncaughtException', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  process.on('unhandledRejection', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf-8'))
  } catch {
    allow() // malformed/empty input must never break the agent's tool calls
  }
  // A refusal has to say what actually happened. The self-pace message would be baffling here --
  // the command was never examined for scheduling at all, it was refused for its size (or for
  // touching the egress allowlist) -- and a message that misdescribes the cause sends the reader
  // looking for the wrong bug.
  try {
    const selfAgent = selfAgentFromProjectDir(process.env.CLAUDE_PROJECT_DIR)
    // MCP fast path: a call that names no local path (and is not a known writer missing one) needs no worker
    const mcp = mcpFileTargets(payload?.tool_name, payload?.tool_input)
    if (mcp && mcp.targets.length === 0 && !mcp.missingPath && !mcp.truncated && !mcp.bare.length) allow()
    const verdict = await decideInWorker(payload?.tool_name, payload?.tool_input, { cwd: payload?.cwd, selfAgent, projectDir: process.env.CLAUDE_PROJECT_DIR || null })
    if (verdict.error) deny(FAIL_CLOSED_MSG(verdict.error.split('\n')[0]))
    if (verdict.deny) {
      deny(verdict.reason === 'oversized' ? OVERSIZE_MSG
        : verdict.reason === 'egress-allowlist' ? ALLOWLIST_GATE_MSG
        : verdict.reason === 'dynamic-command' ? DYNAMIC_COMMAND_GATE_MSG
        : verdict.reason === 'protected-store-file' ? PROTECTED_STORE_GATE_MSG
        : String(verdict.reason ?? '').startsWith('mcp-') ? MCP_GATE_MSG : GATE_MSG)
    }
    allow()
  } catch (err) {
    deny(FAIL_CLOSED_MSG(err?.message ?? err))
  }
}
