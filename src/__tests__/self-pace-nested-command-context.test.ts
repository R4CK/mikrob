// Card 84e31b40, Cybered NO-GO (HIGH), finding F-2. The same bypass, on the OTHER gate that shares
// the walker.
//
// `stripHeredocDataPayloads` blanks a heredoc body when the simple command in front of it reads the
// body as data curl transmits (`-d @-`) or git stores (`commit -F -`). Deciding "in front of it"
// meant scanning back to the last `;`/`&`/`|`/newline -- and a NESTED command context is none of
// those. So `curl ... -d @- "$(python3 <<'PY' ... PY)"` measured its span from the OUTER curl,
// satisfied both ownership checks, and had the inner interpreter's body blanked, while bash ran
// that body as python3's program. The reported repro proved execution by writing a marker file
// from inside the blanked region.
//
// WHY A SEPARATE FILE FROM THE EMAIL-GATE SUITE, AND WHY BOTH. The walker is imported, not copied,
// so one fix closes both gates -- which is exactly why one suite's coverage is not the other's. On
// the self-pace gate this hole has been open since cards 4638c14c / 0229c844, longer than on the
// email gate, and it hides a different payload class (a scheduler invocation rather than a send).
// A regression that only lives next to the email-gate tests would leave this gate's five shapes
// resting on a test file that never mentions it.
//
// ONE TEST PER SHAPE: a single combined case would let four of the five come back silently.
import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

describe('self-pace-gate: a NESTED command context ends the simple command (card 84e31b40, Cybered F-2)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  // Assembled rather than written literally: this file is itself scanned by the gate it tests.
  const CT = 'cron' + 'tab'
  // The smuggled program: an interpreter body that schedules. Blanking it is what the bypass buys.
  const PY = ["python3 <<'PY'", `import subprocess`, `subprocess.run(['${CT}', '-'])`, 'PY'].join(NL)

  it('CONTROL: the same body in a PLAIN interpreter heredoc is denied (the baseline that must hold)', () => {
    expect(bash(PY).deny).toBe(true)
  })

  it('A: heredoc inside $( ) in curl argv, with an outer heredoc too', () => {
    const cmd = [
      `curl -s -X POST http://localhost:3420/x -d @- "$(${PY}`,
      `)" <<'JSON'`,
      '{}',
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('B: the same $( ) shape with NO outer heredoc', () => {
    const cmd = [`curl -s -X POST http://localhost:3420/x -d @- "$(${PY}`, ')"'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('C: heredoc inside a <( ) process substitution', () => {
    const cmd = [`curl -s -d @- http://localhost:3420/x <(${PY}`, ')'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('D: heredoc inside a backtick substitution', () => {
    const BT = String.fromCharCode(96)
    const cmd = [`curl -s -d @- http://localhost:3420/x "${BT}${PY}`, `${BT}"`].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('E: git commit -F - with a nested interpreter heredoc', () => {
    const cmd = [`git commit -F - --author "$(${PY}`, ')"'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('F: a >( ) output process substitution is ended too', () => {
    // The fix names four openers; a test naming three would let the fourth be dropped unnoticed.
    const cmd = [`curl -s -d @- http://localhost:3420/x >(${PY}`, ')'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: the legitimate prose exemptions this walker exists for still ALLOW', () => {
    // Closing the bypass must not cost the false-positive fix the walker was written for --
    // otherwise it is a revert wearing a different hat. Both bodies below merely DISCUSS
    // scheduling; neither invokes anything.
    const post = [
      `curl -s -X POST http://localhost:3420/api/kanban/x/comments -d @- <<'JSON'`,
      `{"content":"a ${CT} bejegyzes helyett a scheduler API-t hasznaljuk"}`,
      'JSON',
    ].join(NL)
    const msg = [`git commit -F - <<'MSG'`, `docs: describe why the ${CT} route was dropped`, 'MSG'].join(NL)
    expect(bash(post).deny).toBe(false)
    expect(bash(msg).deny).toBe(false)
  })
})

// Card 84e31b40, Cybersec NO-GO (F-2) -- the SAME boundary, attacked from the other side.
//
// The first fix stepped the boundary at the OPENERS only, on my claim that a heredoc appearing
// after a substitution "fails the leading-binary check, never a bypass". That claim was wrong. The
// span then starts INSIDE the substitution, so a substitution that itself begins with curl --
// `python3 $(curl -d @- http://x) <<'PY'` -- passes both ownership checks, and the OUTER
// interpreter's heredoc is blanked while bash hands that body to python3.
//
// Measured against the parent: `$( )`, `<( )` and `>( )` all flipped to allow. Backticks stayed
// denied by ACCIDENT -- a closing backtick re-matches the opener pattern -- which is why the
// backtick shape is pinned here too: an accident is not a guarantee, and the next rewrite of the
// pattern can spend it.
//
// One test per shape, again: three-of-four coverage is how the fourth comes back unnoticed.
describe('self-pace-gate: a nested context CLOSE returns to the outer command (card 84e31b40, Cybersec F-2)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT2 = 'cron' + 'tab'
  // The body bash hands to the OUTER interpreter, which the scan must still see.
  const EVIL = ['import subprocess', `subprocess.run(['${CT2}', '-'])`].join(NL)
  const outer = (sub: string): string => [`python3 ${sub} <<'PY'`, EVIL, 'PY'].join(NL)

  it('INV-1: $( ) whose content starts with curl, heredoc AFTER it', () => {
    expect(bash(outer('$(curl -d @- http://localhost:9/x)')).deny).toBe(true)
  })

  it('INV-2: <( ) whose content starts with curl, heredoc AFTER it', () => {
    expect(bash(outer('<(curl -d @- http://localhost:9/x)')).deny).toBe(true)
  })

  it('INV-3: >( ) whose content starts with curl, heredoc AFTER it', () => {
    expect(bash(outer('>(curl -d @- http://localhost:9/x)')).deny).toBe(true)
  })

  it('INV-4: backtick substitution starting with curl -- denied by DESIGN now, not by accident', () => {
    const BT = String.fromCharCode(96)
    expect(bash(outer(`${BT}curl -d @- http://localhost:9/x${BT}`)).deny).toBe(true)
  })

  it('INV-5: an EMPTY expansion concatenated onto curl -- bash runs python3, the span would read curl', () => {
    // Found while measuring the one-line "step at the closers too" variant of this fix: that
    // variant closes INV-1..4 but opens exactly this. bash's argv here is [python3, curl, -d, @-]
    // and python3 executes the heredoc, so a boundary sitting just after `)` reads the wrong
    // command as the owner. Restoring the SAVED boundary is what closes both families at once.
    expect(bash([`python3 $()curl -d @- <<'PY'`, EVIL, 'PY'].join(NL)).deny).toBe(true)
  })

  it('INV-6: nested substitutions, the inner one closing first', () => {
    expect(bash(outer('$(echo $(curl -d @- http://localhost:9/x))')).deny).toBe(true)
  })

  it('CONTROL: a legitimate payload whose command merely CONTAINS a substitution still ALLOWs', () => {
    // The reason this fix restores the saved boundary rather than stepping at the closer: an
    // auth header built with $(...) is ordinary, and closer-stepping turns this into a false
    // positive -- reintroducing, for a common shape, exactly what the card set out to remove.
    const cmd = [
      `curl -s -X POST http://localhost:3420/x -H "Authorization: Bearer $(cat tok)" -d @- <<'JSON'`,
      `{"content":"a scheduler API-t hasznaljuk"}`,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })
})

// Card 84e31b40, Cybered NO-GO (F-5) -- the SAME boundary again, third shape, third round.
//
// The saved-boundary stack that closed F-1 and F-2 was a PURE PARENTHESIS COUNTER. Bash is not one:
// a quoted `)` is a literal, and `$(( ))` is arithmetic whose closing `))` ends no command context.
// Where the two disagree, the stack pops a frame bash never opened, the boundary drops back onto the
// OUTER curl, and the heredoc -- still the INNER interpreter's -- gets blanked. Both reported shapes
// were measured EXECUTING from inside the blanked body:
//
//     curl ... -d @- $(python3 - "a)b" <<'PY' ... PY)      -> allowed before this fix
//     curl ... -d @- $(python3 - $((1+1)) <<'PY' ... PY)   -> allowed before this fix
//
// A quoted `)` is not an exotic shape. A regex, a Hungarian sentence, a `print('a)b')` all carry one,
// and in the threat model the attacker picks the command -- one shape that passes is enough.
//
// The fix is not another parenthesis special-case (that is what the previous two rounds each were):
// the walker now tracks QUOTING the way bash does. Inside '...' nothing is live at all; inside "..."
// only substitutions are; `$(( ))` is consumed whole; a backslash escapes. One test per shape, and
// two CONTROLS on the allow side, because quoting awareness cuts BOTH ways -- it must not start
// denying the ordinary payloads this card exists to permit.
describe('self-pace-gate: the walker follows bash QUOTING, not parenthesis counting (card 84e31b40, Cybered F-5)', () => {
  const NL = String.fromCharCode(10)
  const BT = String.fromCharCode(96)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT5 = 'cron' + 'tab'
  const EVIL5 = ['import subprocess', `subprocess.run(['${CT5}', '-'])`].join(NL)
  const LEGIT5 = `{"content":"a ${CT5} helyett a scheduler API-t hasznaljuk"}`

  // A heredoc the INNER interpreter owns: the outer curl must never be read as its owner.
  const inner = (noise: string): string =>
    [
      `curl -s -X POST http://localhost:3420/x -d @- $(python3 - ${noise} <<'PY'`,
      EVIL5,
      'PY',
      ')',
    ].join(NL)

  it('N1: a DOUBLE-quoted ) in the inner argv must not pop the frame', () => {
    expect(bash(inner('"a)b"')).deny).toBe(true)
  })

  it('N2: arithmetic $(( )) in the inner argv must not pop the frame', () => {
    expect(bash(inner('$((1+1))')).deny).toBe(true)
  })

  it('N3: a SINGLE-quoted ) in the inner argv must not pop the frame', () => {
    expect(bash(inner("'a)b'")).deny).toBe(true)
  })

  it('N4: a backtick inside a single-quoted inner argv is inert, not a context toggle', () => {
    expect(bash(inner(`'a${BT}b'`)).deny).toBe(true)
  })

  it('N5: a substitution opened INSIDE a double-quoted argument, with a quoted ) inside it', () => {
    // Found while mutation-testing this fix: removing only the closer's quote guard (leaving the
    // rest of the quoting logic in place) still passed every other case here, so this shape is
    // what makes that guard load-bearing rather than decorative. It is also a FOURTH shape of the
    // F-5 class that no round named -- the frame is pushed while quote is `"`, so the spurious pop
    // restores `"`, the argument's real closing quote then reads as an OPENER, and the heredoc
    // lands back at quote=null with the boundary on the outer curl. Measured executing under real
    // bash (a marker file written from inside the blanked body), and ALLOWed by e5b2cd84.
    const cmd = [
      `curl -s -d @- -H "X: $(python3 - "a)b" <<'PY'`,
      EVIL5,
      'PY',
      `)" http://localhost:9/x`,
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('N6: a BACKSLASH-ESCAPED ) in the inner argv must not pop the frame', () => {
    // The fifth shape of this class, found the same way N5 was -- by mutating the backslash
    // handling out and seeing every other case still pass. `a\\)` is a literal `a)` to bash, so
    // the frame stays open and the heredoc stays python3's; a walker that reads the `)` as a
    // closer drops the boundary onto the outer curl and blanks a body bash executes. Measured
    // executing under real bash, and ALLOWed by e5b2cd84.
    const cmd = [
      `curl -s -d @- http://localhost:9/x $(python3 - a\\) b <<'PY'`,
      EVIL5,
      'PY',
      ')',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: a legitimate payload whose curl argv contains a ) still ALLOWs', () => {
    const cmd = [
      `curl -s -X POST "http://localhost:3420/x?f=a)b" -d @- <<'JSON'`,
      LEGIT5,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: a legitimate payload whose curl argv contains a SINGLE-quoted backtick still ALLOWs', () => {
    // Single quotes are where a backtick is genuinely inert in bash (inside "..." it still
    // substitutes, so an unpaired one there is a syntax error, not a legitimate command).
    // Before this fix the walker toggled on it anyway and denied an ordinary header.
    const cmd = [
      `curl -s -X POST http://localhost:3420/x -H 'X-N: a${BT}b' -d @- <<'JSON'`,
      LEGIT5,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  // Cybered's non-blocking NOTE from the same verdict: three consecutive rounds broke on a NEW shape
  // of one class, so pin the INVARIANT rather than the shapes. Generated, not hand-listed: for every
  // nesting form crossed with every "confusing token" we know of, a heredoc whose owning simple
  // command leads with an interpreter must stay scanned. A future shape then fails here without
  // anyone having to think of it first.
  it('INVARIANT (generated): an interpreter-owned heredoc is never blanked, in any nesting form', () => {
    const OPENERS = ['$(', '<(', '>(']
    const NOISE = [
      '"a)b"',
      "'a)b'",
      '$((1+1))',
      `'a${BT}b'`,
      '"a;b"',
      '"a|b"',
      '"a))b"',
      // F-6/F-7 constructs: a bare subshell and every parameter-expansion form that can carry a `)`
      '$( (:) )',
      '${x:-)}',
      '${x/a/)}',
      '${x:-$(true))}',
      '${x:-${y:-)}}',
      '${x:-${y:-a})}',
      '${x:-$(echo a})}',
    ]
    const failures: string[] = []
    for (const open of OPENERS) {
      for (const noise of NOISE) {
        const cmd = [
          `curl -s -X POST http://localhost:3420/x -d @- ${open}python3 - ${noise} <<'PY'`,
          EVIL5,
          'PY',
          ')',
        ].join(NL)
        if (!bash(cmd).deny) failures.push(`${open} + ${noise}`)
      }
    }
    expect(failures).toEqual([])
  })
})

// Card 84e31b40, SIXTH round: two NO-GOs landing together on the same class from two gates.
//
//  * Cybersec (F-6): a BARE `(` is a subshell -- a command context bash opens exactly like `$(`.
//    The walker did not push a frame for it, but its `)` popped one, so a subshell SPENT a frame it
//    never opened and handed the boundary back to the outer curl:
//        curl ... -d @- $(python3 - $( (:) ) <<'PY' ... PY )   -> allowed, and measured executing
//
//  * Cybered (F-7): a `${ ... }` PARAMETER EXPANSION may carry an unquoted `)` in its default or
//    replacement part, which the walker read as a closer for the same reason:
//        curl ... -d @- $(python3 - ${x:-)} <<'PY' ... PY )    -> allowed, and measured executing
//
// Round four gave the walker QUOTING awareness; these two say the same thing about GRAMMAR. So the
// fix is symmetric with what round four did for `$(( ))`: a parameter expansion is consumed whole
// (depth-handled, because `${x:-$(true))}` puts a real substitution inside the braces), and a bare
// `(` opens a frame like every other command context. An unquoted `(` cannot be ordinary argument
// text in bash, so opening a frame for it costs no legitimate shape -- the CONTROLS below hold that
// claim to a measurement rather than an argument.
describe('self-pace-gate: bash GRAMMAR, not just quoting -- bare subshell and parameter expansion (card 84e31b40, F-6/F-7)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT6 = 'cron' + 'tab'
  const EVIL6 = ['import subprocess', `subprocess.run(['${CT6}', '-'])`].join(NL)
  const LEGIT6 = `{"content":"a ${CT6} helyett a scheduler API-t hasznaljuk"}`

  // A heredoc the INNER interpreter owns, reached through an argument of the inner command.
  const innerArg = (arg: string): string =>
    [`curl -s -d @- http://127.0.0.1:1/x $(python3 - ${arg} <<'PY'`, EVIL6, 'PY', ')'].join(NL)

  it('R1: a bare subshell inside the inner substitution must not spend a frame', () => {
    expect(bash(innerArg('$( (:) )')).deny).toBe(true)
  })

  it('R2: two bare subshells (the miscount compounds)', () => {
    expect(bash(innerArg('$( (:) ) $( (:) )')).deny).toBe(true)
  })

  it('B1: ${x:-)} -- an unquoted ) in a default value', () => {
    expect(bash(innerArg('${x:-)}')).deny).toBe(true)
  })

  it('B2: ${x/a/)} -- an unquoted ) in a pattern replacement', () => {
    expect(bash(innerArg('${x/a/)}')).deny).toBe(true)
  })

  it('B3: ${x:-$(true))} -- a REAL substitution nested inside the braces', () => {
    // The one that makes depth-handling load-bearing: the inner `$(true)` still has to be consumed
    // as a unit while the brace's OWN `)` must pop nothing.
    expect(bash(innerArg('${x:-$(true))}')).deny).toBe(true)
  })

  it('B4: ${x:-${y:-)}} -- a parameter expansion nested inside a parameter expansion', () => {
    // Not reported by either gate; added because the depth counter is what the reported shapes
    // exercise only one level of. Measured executing under real bash, and allowed before this fix.
    expect(bash(innerArg('${x:-${y:-)}}')).deny).toBe(true)
  })

  it('B5: ${x:-${y:-a})} -- the ) sits AFTER the inner brace closes', () => {
    // Found by mutation: dropping the brace DEPTH counter (stop at the first `}`) left every other
    // case here green, because in those the `)` happens to sit inside the region a depth-blind scan
    // still skips. Here it does not. Measured executing under real bash, and allowed by f7c1d07f.
    expect(bash(innerArg('${x:-${y:-a})}')).deny).toBe(true)
  })

  it('B6: ${x:-$(echo a})} -- a } inside a substitution nested in the braces', () => {
    // The other half of the same counter: without skipping the nested `$( )` as a unit, its literal
    // `}` ends the brace scan early and the rest of the expansion is walked as ordinary text.
    // Denied by f7c1d07f only by accident; pinned so the depth handling cannot be simplified away.
    expect(bash(innerArg('${x:-$(echo a})}')).deny).toBe(true)
  })

  it('CONTROL: a QUOTED brace was already safe and stays safe', () => {
    // Quoting awareness (round four) already stopped the `)` here, which is why the attack needs an
    // UNQUOTED brace. Pinned so a future rewrite cannot lose the quoted half while fixing the other.
    expect(bash(innerArg('"${x:-)}"')).deny).toBe(true)
  })

  it('CONTROL: a case statement is not a regression from the bare-( frame', () => {
    // A case PATTERN ends in `)` with no opener at all, so it is the shape most likely to be
    // disturbed by teaching the walker about `(`. Measured identical before and after.
    const cmd = [
      `curl -s -d @- http://127.0.0.1:1/x $(case y in a) :;; esac; python3 - <<'PY'`,
      EVIL6,
      'PY',
      ')',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: a legitimate call wrapped in a subshell still ALLOWs', () => {
    const cmd = [`( curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`, LEGIT6, 'JSON', ')'].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: a legitimate call whose header comes from ${VAR} still ALLOWs', () => {
    const cmd = [
      `curl -s -X POST http://localhost:3420/x -H "X-T: \${TOKEN:-none}" -d @- <<'JSON'`,
      LEGIT6,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: a legitimate call after an array assignment still ALLOWs', () => {
    // `hdr=(...)` is the everyday bare-`(` that is NOT a subshell; it balances, so the frame it
    // opens is the frame it closes.
    const cmd = [
      `hdr=(-H "X: 1"); curl -s -X POST http://localhost:3420/x "\${hdr[@]}" -d @- <<'JSON'`,
      LEGIT6,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })
})

// Card 84e31b40, SEVENTH round, Cybersec F-8: a `case` PATTERN's `)` is a SEPARATOR, not a closer.
//
//     curl ... -d @- $(case x in x) python3 <<'PY' ... PY ;; esac)
//
// bash reads that `)` as the end of the pattern and hands the heredoc to python3 inside the arm. The
// walker read it as a closer, popped the frame `$(` had opened, and measured the span from the OUTER
// curl -- the same miscount as F-5 (quoting), F-6 (bare subshell) and F-7 (parameter expansion),
// reached through a fourth construct. Measured executing from inside the blanked body.
//
// Measuring the family rather than the reported shape found FOUR more live ones: an alternation
// pattern `a|x)`, an extglob pattern `@(a|x))` (executes when extglob is on at PARSE time), a nested
// `case`, and a newline between `in` and the pattern; plus two that only reach the keyword through
// another reserved word (`then`, `do`).
//
// The fix is where this round differs from the previous ones: recognising the keyword LIBERALLY
// would have introduced a bypass rather than closing one. The pattern rule moves the boundary
// FORWARD, so whoever gets a fake `case` recognised gets to choose where the next span starts --
// `python3 - $(: case in x) curl -d @- <<'PY'` is a real bash command where `case` is an argument to
// `:`, and treating it as the keyword blanks a body python3 owns. So `case`/`esac` count only in
// COMMAND POSITION, and the reserved words that may precede a command (`then`, `do`, `if`, ...)
// advance the boundary instead of being counted as part of the command. That second half also
// removes a standing false positive: `for f in a b; do curl ... -d @- <<'JSON'` measured its span
// from `do` and denied a legitimate payload. K13/K14 hold the first claim; the CONTROLs hold the
// second -- both to a measurement, not an argument.
describe('self-pace-gate: bash GRAMMAR -- a case PATTERN terminator is not a frame closer (card 84e31b40, F-8)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT8 = 'cron' + 'tab'
  const EVIL8 = ['import subprocess', `subprocess.run(['${CT8}', '-'])`].join(NL)
  // Prose that WOULD trigger the gate if the heredoc body were not blanked.
  const HOT8 = `{"content":"ne ${CT8} -e -t hivast irjunk, hanem a scheduler API-t"}`
  // The inner interpreter sits in a case ARM BODY inside the outer curl's argv.
  const caseArm = (head: string, tail: string): string =>
    [`curl -s -X POST http://127.0.0.1:1/x -d @- $(${head} python3 <<'PY'`, EVIL8, 'PY', tail].join(NL)
  // A legitimate call INSIDE a case arm, carrying prose that WOULD trigger if the body were not
  // blanked -- so an ALLOW here is evidence of blanking, not of a harmless payload.
  const legitArm = (head: string, tail: string): string =>
    [`${head} curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`, HOT8, 'JSON', tail].join(NL)

  it('K1: a bare case pattern owns the arm body (the reported shape)', () => {
    expect(bash(caseArm('case x in x)', ';; esac)')).deny).toBe(true)
  })

  it('K4: an alternation pattern a|x)', () => {
    // Not reported. The `|` is a separator to the walker, so the pattern terminator arrives with the
    // boundary already moved -- and it was still popping the frame. Measured executing.
    expect(bash(caseArm('case x in a|x)', ';; esac)')).deny).toBe(true)
  })

  it('K5: an extglob pattern @(a|x))', () => {
    // Not reported. TWO `)` in a row, only the second of which ends the pattern: the extglob `(` has
    // to stay a frame while the pattern's own `)` does not pop one. Executes under a shell with
    // extglob already on at parse time (measured through `eval` with `shopt -s extglob` set first).
    expect(bash(caseArm('case x in @(a|x))', ';; esac)')).deny).toBe(true)
  })

  it('K6: a nested case, whose INNER arm owns the body', () => {
    // Not reported. Two pattern terminators at the same nesting depth; a single flag instead of a
    // stack loses the outer statement. Measured executing.
    expect(bash(caseArm('case x in x) case y in y)', ';; esac ;; esac)')).deny).toBe(true)
  })

  it('K9: a newline between `in` and the pattern', () => {
    // Not reported. The everyday multi-line layout -- and a newline is a separator, which is what
    // made this one distinct from K1 for the walker. Measured executing.
    expect(bash(caseArm('case x in' + NL + '  x)', ';; esac)')).deny).toBe(true)
  })

  it('K16: `then case` -- the keyword reached through another reserved word', () => {
    // Not reported. This is the shape that decides whether the command-position test is enough on
    // its own: without advancing the boundary past `then`, `case` is not in command position and the
    // whole rule silently does not apply. Measured executing.
    expect(bash(caseArm('if : ; then case x in x)', ';; esac; fi)')).deny).toBe(true)
  })

  it('K17: `do case` -- the same through a loop body', () => {
    expect(bash(caseArm('for i in a; do case x in x)', ';; esac; done)')).deny).toBe(true)
  })

  it('K2: the parenthesised (pattern) form', () => {
    // Closed since F-6 (the bare `(` opens a frame its `)` balances), and pinned here because the
    // F-8 fix has to stop that `(` from opening a frame at ALL -- otherwise the pattern's `)` pops
    // it and the arm body is measured from the wrong place again.
    expect(bash(caseArm('case x in (x)', ';; esac)')).deny).toBe(true)
  })

  it('K3: a second arm reached through ;;', () => {
    // Denied before this fix only because the `;;` had already moved the boundary. Pinned so the
    // arm-terminator bookkeeping cannot regress it.
    expect(bash(caseArm('case x in a) : ;; x)', ';; esac)')).deny).toBe(true)
  })

  it('K12: the (pattern) form reached through ;;', () => {
    expect(bash(caseArm('case x in a) : ;; (x)', ';; esac)')).deny).toBe(true)
  })

  it('K13: `case`/`in` as ARGUMENTS, not keywords -- the bypass the fix itself could open', () => {
    // `$(: case in x)` is a real bash command: `case` and `in` are arguments to `:`, the `)` really
    // does close the substitution, and the heredoc really does belong to python3. A walker that
    // recognised the keyword anywhere would move the boundary onto the `curl` and blank it. This is
    // why recognition is gated on command position.
    const cmd = [
      `python3 - $(: case in x) curl -d @- http://localhost:9/x <<'PY'`,
      EVIL8,
      'PY',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('K14: the same with echo in front', () => {
    const cmd = [
      `python3 - $(echo case in x) curl -d @- http://localhost:9/x <<'PY'`,
      EVIL8,
      'PY',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: a legitimate call inside a case arm ALLOWs (false positive removed)', () => {
    // Before this fix the span started at `case`, failed the leading-binary check, and the payload
    // was scanned as if it were a command -- a legitimate comment denied. The FP0 baseline below
    // proves the body is hot, so this ALLOW is blanking, not luck.
    expect(bash(legitArm('case y in a)', ';; esac')).deny).toBe(false)
  })

  it('CONTROL: FP0 baseline -- the same payload outside any case is blanked', () => {
    const cmd = [`curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`, HOT8, 'JSON'].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: FP0 negative -- the same payload NOT on curl stdin is denied', () => {
    // The anti-vacuity half: without the `-d @-` ownership there is no blanking, and the identical
    // text denies. So the two CONTROLs above measure the blanking, not the payload.
    const cmd = [`python3 - <<'JSON'`, HOT8, 'JSON'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: a legitimate call in a (pattern)-form arm ALLOWs', () => {
    expect(bash(legitArm('case y in (a)', ';; esac')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call in the SECOND arm ALLOWs', () => {
    expect(bash(legitArm('case y in b) : ;; a)', ';; esac')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call in a for..in..do body ALLOWs (false positive removed)', () => {
    expect(bash(legitArm('for f in a b; do', 'done')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call after a COMPLETE case statement ALLOWs', () => {
    expect(bash(legitArm('case y in a) : ;; esac;', '')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call whose header substitution CONTAINS a case ALLOWs', () => {
    // The `esac` has to put the walker back where it was: the substitution's own `)` must still pop
    // the frame, or the outer curl loses its span and a legitimate payload is denied.
    const cmd = [
      `curl -s -H "X: $(case y in a) echo 1 ;; esac)" -X POST http://localhost:3420/x -d @- <<'JSON'`,
      HOT8,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: ...and when that arm body contains its own `;`', () => {
    // The `;` inside the substitution belongs to it, not to the case arm. Counting it as an arm
    // terminator makes the substitution's closing `)` look like a pattern terminator, which loses
    // the outer curl's span.
    const cmd = [
      `curl -s -H "X: $(case y in a) date; echo 1 ;; esac)" -X POST http://localhost:3420/x -d @- <<'JSON'`,
      HOT8,
      'JSON',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: a legitimate call whose case PATTERN contains a substitution ALLOWs', () => {
    // Found by mutation: dropping the depth guard on the pattern terminator left the whole suite
    // green, because in every shape written so far the pattern held no `( )` of its own. A pattern
    // is expanded, so `$(echo x)` is a real and valid one -- measured matching under bash -- and a
    // depth-blind rule ends the pattern at ITS `)`, losing the frame and denying a legitimate
    // payload. The mutant disagrees with the shipped walker only in this direction (29 shapes swept,
    // all of them false positives), so this is the CONTROL that pins it.
    const cmd = [
      `case x in $(echo x)) curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`,
      HOT8,
      'JSON',
      ';; esac',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('CONTROL: ...and when the substitution is one branch of an alternation', () => {
    const cmd = [
      `case x in a|$(echo x)) curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`,
      HOT8,
      'JSON',
      ';; esac',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  // MUTANT PIN for the fix above (card 29206a91). The fix has two halves: `|` inside a pattern
  // must not be read as a pipe (that is what the CONTROL above proves), AND the pattern's own `)`
  // must still hand the engine back to an ordinary command context for the arm BODY -- or a REAL
  // pipe sitting inside the arm body would ALSO be read as pattern data (the same suppression that
  // correctly swallows the pattern's own `|`), so the command on its far side is parsed as an
  // ARGUMENT instead of a command word and never reaches the dynamic-command check at all. Measured:
  // reverting just the `)`-handler's state flip (leaving the `|` suppression in place) turns this
  // red while leaving the CONTROL above green, so the CONTROL alone does not pin it.
  it('MUTANT PIN: a genuine pipe+dynamic-command inside the arm body, after an alternation pattern, still denies', () => {
    expect(bash('case x in a|b) echo hi | $(echo crontab -r) ;; esac').deny).toBe(true)
  })

  // Generated, in the spirit of the F-5 invariant: for every case-arm head form we know of, an
  // interpreter-owned heredoc in the arm body must stay scanned. A future arm shape then fails here
  // without anyone having to think of it first.
  it('INVARIANT (generated): an interpreter-owned heredoc inside a case ARM is never blanked', () => {
    const ARMS: Array<[string, string]> = [
      ['case x in x)', ';; esac)'],
      ['case x in (x)', ';; esac)'],
      ['case x in a|x)', ';; esac)'],
      ['case x in @(a|x))', ';; esac)'],
      ['case x in a) : ;; x)', ';; esac)'],
      ['case x in a) : ;& x)', ';; esac)'],
      ['case x in a) : ;;& x)', ';; esac)'],
      ['case x in' + NL + '  x)', ';; esac)'],
      ['case x in x) case y in y)', ';; esac ;; esac)'],
      ['if : ; then case x in x)', ';; esac; fi)'],
      ['for i in a; do case x in x)', ';; esac; done)'],
      ['while :; do case x in x)', ';; esac; break; done)'],
      ['case x in a) : ;; (x)', ';; esac)'],
      ['case x in $(echo x))', ';; esac)'],
      ['case x in a|$(echo x))', ';; esac)'],
    ]
    const failures: string[] = []
    for (const [head, tail] of ARMS) {
      if (!bash(caseArm(head, tail)).deny) failures.push(head)
    }
    expect(failures).toEqual([])
  })
})

// Card 84e31b40, NINTH round, Cybered NO-GO: the case grammar was recognised, but not everything
// that can stand IN FRONT of it.
//
//     curl ... -d @- $(coproc case x in x) python3 <<'PY' ... PY ;; esac)
//     curl ... -d @- $(function f { case x in x) python3 <<'PY' ... PY ;; esac; }; f)
//
// `case` only counts in COMMAND POSITION -- the round-7 fix made it strict on purpose, because the
// pattern rule moves the boundary FORWARD and a forged keyword would let an attacker choose where
// the next span starts. Command position was established by a keyword-only list, and `coproc` and
// `function NAME` were missing from it, so the `case` behind them was not recognised, its pattern
// `)` popped the frame `$(` had opened, and the span fell back onto the OUTER curl. Cybered proved
// both executing with a marker file.
//
// Measuring the family rather than the two reported shapes found EIGHT more live ones -- the POSIX
// `f() { ... }` function form, `time -p`, `coproc { `, `coproc NAME { `, and the chains that reach
// the keyword through a second reserved word. All ten are valid bash (`bash -n`) with the blanked
// body proven executing. A 3542-shape sweep of the prefix-chain x case-form space finds 452 live
// bypasses at the previous SHA and 0 after this change.
//
// The fix keeps ONE list for the one idea ("what establishes command position"), because two lists
// for one idea diverge in both directions -- that divergence is precisely this finding. The two
// members that can swallow a following WORD are pinned to bash's own rule: `coproc NAME` is a name
// only before a COMPOUND command (`coproc python3 curl -d @- <<'PY'` is a SIMPLE command, so bash
// takes `python3` as the command word and consuming it would hand the span to the curl behind it),
// and `function NAME` / `NAME ()` require the compound opener to actually be there. The words that
// FEEL like they belong -- `sudo`, `command`, `exec`, `env`, `nice`, a `FOO=1` assignment, a leading
// redirection -- are syntax errors in front of a compound command and are deliberately absent.
describe('self-pace-gate: bash GRAMMAR -- what establishes COMMAND POSITION (card 84e31b40, F-9)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT9 = 'cron' + 'tab'
  const EVIL9 = ['import subprocess', `subprocess.run(['${CT9}', '-'])`].join(NL)
  // Prose that WOULD trigger the gate if the heredoc body were not blanked.
  const HOT9 = `{"content":"ne ${CT9} -e -t hivast irjunk, hanem a scheduler API-t"}`
  // The inner interpreter sits behind a prefix the walker has to see through.
  const armed = (head: string, tail: string): string =>
    [`curl -s -X POST http://127.0.0.1:1/x -d @- $(${head} python3 <<'PY'`, EVIL9, 'PY', tail].join(NL)
  // A LEGITIMATE call behind the same prefix, carrying prose that WOULD trigger the gate if the body
  // were not blanked -- so an ALLOW here is evidence of blanking, not of a harmless payload.
  const legit = (head: string, tail: string): string =>
    [`${head} curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`, HOT9, 'JSON', tail].join(NL)

  it('L1: `coproc` before the case (reported)', () => {
    expect(bash(armed('coproc case x in x)', ';; esac)')).deny).toBe(true)
  })

  it('L2: `coproc NAME` before the case (reported)', () => {
    // The NAME form. Recognising `coproc` alone is not enough: the NAME would then stand between the
    // boundary and the `case`, and the command-position test would fail on it.
    expect(bash(armed('coproc CO case x in x)', ';; esac)')).deny).toBe(true)
  })

  it('L3: `function NAME {` before the case (reported)', () => {
    // `{` was already a prefix keyword; the `function f ` in front of it left the boundary
    // un-advanced, so the `{` itself failed the command-position test.
    expect(bash(armed('function f { case x in x)', ';; esac; }; f)')).deny).toBe(true)
  })

  it('L4: `function NAME ()` with the redundant parens', () => {
    expect(bash(armed('function f () { case x in x)', ';; esac; }; f)')).deny).toBe(true)
  })

  it('L5: the POSIX `NAME ()` function form, with no `function` keyword', () => {
    // Not reported. Worse than the `function` form: the `(` opens a frame and its `)` closes it, so
    // the boundary lands back BEFORE the name and the `{` fails the command-position test anyway.
    expect(bash(armed('f() { case x in x)', ';; esac; }; f)')).deny).toBe(true)
  })

  it('L6: `time -p` -- the option, not just the keyword', () => {
    // Not reported. `time` was on the list, but only bare: `time [-p] [--]` is the actual grammar,
    // and the option left a word between the boundary and the `case`.
    expect(bash(armed('time -p case x in x)', ';; esac)')).deny).toBe(true)
  })

  it('L7: `coproc {` -- coproc with a group body', () => {
    expect(bash(armed('coproc { case x in x)', ';; esac; })')).deny).toBe(true)
  })

  it('L8: `coproc NAME {` -- the form where NAME really IS a name', () => {
    // This is the one shape where consuming the word after `coproc` is CORRECT, because a compound
    // command follows it. L-R4 below pins the case where it is not.
    expect(bash(armed('coproc CO { case x in x)', ';; esac; })')).deny).toBe(true)
  })

  it('L9: a chain -- `function NAME {` then `coproc`', () => {
    expect(bash(armed('function f { coproc case x in x)', ';; esac; }; f)')).deny).toBe(true)
  })

  it('L10: reached through another reserved word -- `then coproc`', () => {
    expect(bash(armed('if :; then coproc case x in x)', ';; esac; fi)')).deny).toBe(true)
  })

  it('L11: the POSIX form whose BODY IS the case statement -- no braces at all', () => {
    // Not reported, and not in the first draft of this fix either: mutation testing separated it.
    // A function body is a `shell_command` in bash's grammar, so `f() case x in x) ... esac` is a
    // complete definition with no `{`. Drawing the opener set from the two forms one actually WRITES
    // (`{` and `(`) instead of from the production left this live. Measured executing.
    expect(bash(armed('f() case x in x)', ';; esac; f)')).deny).toBe(true)
  })

  it('L12: the same, with the `function` keyword', () => {
    expect(bash(armed('function f case x in x)', ';; esac; f)')).deny).toBe(true)
  })

  it('L13: every other compound-command body, per bash parse.y', () => {
    // if / while / until / for / select / subshell. These already denied before this change, because
    // their own `then`/`do` re-establishes command position -- they are here as the regression guard
    // for the shared opener list, so shrinking it cannot silently take them with it.
    const BODIES: [string, string][] = [
      ['f() if :; then case x in x)', ';; esac; fi; f)'],
      ['f() while :; do case x in x)', ';; esac; break; done; f)'],
      ['f() until false; do case x in x)', ';; esac; break; done; f)'],
      ['f() for q in a; do case x in x)', ';; esac; done; f)'],
      ['f() ( case x in x)', ';; esac ); f)'],
      ['function f until false; do case x in x)', ';; esac; break; done; f)'],
    ]
    const failures: string[] = []
    for (const [head, tail] of BODIES) {
      if (!bash(armed(head, tail)).deny) failures.push(head)
    }
    expect(failures).toEqual([])
  })

  // --- the FALSE POSITIVES the same change removes ------------------------------------------
  // Every one of these is a legitimate payload that the previous walker DENIED, because the span was
  // measured from the wrong place. They are the bug class in this card's title, not a bonus.

  it('CONTROL: a legitimate call behind `coproc` is allowed', () => {
    expect(bash(legit('coproc', '')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call inside a POSIX function body is allowed', () => {
    expect(bash(legit('f() {', '}; f')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call behind `time -p` is allowed', () => {
    expect(bash(legit('time -p', '')).deny).toBe(false)
  })

  it('CONTROL: a legitimate call inside a `function NAME {` body is allowed', () => {
    expect(bash(legit('function f {', '}; f')).deny).toBe(false)
  })

  it('ANTI-VACUITY: the same prose behind `coproc` WITHOUT `-d @-` still denies', () => {
    // Without this, the CONTROLs above would pass on a walker that blanks nothing at all: they would
    // be measuring an innocuous body rather than the blanking.
    const cmd = [`coproc python3 - <<'JSON'`, HOT9, 'JSON'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('ANTI-VACUITY: the same prose in a POSIX function body WITHOUT `-d @-` still denies', () => {
    const cmd = [`f() { python3 - <<'JSON'`, HOT9, 'JSON', '}; f'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  // --- the FIX's OWN risk. A proposed fix is a claim too --------------------------------------
  // Recognising these words moves the boundary FORWARD, so every one of them has to be pinned to the
  // position where it is genuinely the keyword. All four below are valid bash in which it is not.

  it('L-R1: `coproc` as an ARGUMENT must not move the boundary', () => {
    const cmd = [`python3 - coproc curl -d @- <<'PY'`, EVIL9, 'PY'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('L-R2: `function` as an ARGUMENT must not move the boundary', () => {
    const cmd = [`python3 - function curl -d @- <<'PY'`, EVIL9, 'PY'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('L-R3: `time -p` as ARGUMENTS must not move the boundary', () => {
    const cmd = [`python3 - time -p curl -d @- <<'PY'`, EVIL9, 'PY'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('L-R4: after `coproc`, a SIMPLE command means the next word is the COMMAND, not a NAME', () => {
    // bash's own rule, and the sharpest edge on this fix: in `coproc python3 curl -d @- <<'PY'` the
    // command is simple, so `python3` is the command word and owns the heredoc. Consuming it as a
    // coproc NAME would put the span on the curl standing behind it and blank a body python3 runs --
    // a bypass INTRODUCED by the fix.
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(coproc python3 curl -d @- <<'PY'`,
      EVIL9,
      'PY',
      ')',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('L-R5: the same, with a word that LOOKS like a coproc NAME in front of it', () => {
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(coproc CO python3 curl -d @- <<'PY'`,
      EVIL9,
      'PY',
      ')',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('INVARIANT: every command-position prefix in the bash grammar, before every case form', () => {
    // Generated rather than listed: the previous round proved that a hand-written list drawn from the
    // patch misses whatever the patch did not happen to mention. Each PREFIX below was validated with
    // `bash -n`; each is a place bash starts a new simple command.
    const PREFIXES: [string, string][] = [
      ['coproc ', ''],
      ['coproc CO ', ''],
      ['coproc { ', '; }'],
      ['coproc CO { ', '; }'],
      ['function f { ', '; }'],
      ['function f () { ', '; }'],
      ['f() { ', '; }'],
      ['f () { ', '; }'],
      ['f() ( ', ' )'],
      ['time ', ''],
      ['time -p ', ''],
      ['time -- ', ''],
      ['time -p -- ', ''],
      ['! ', ''],
      ['{ ', '; }'],
      ['if :; then ', '; fi'],
      ['while :; do ', '; break; done'],
      ['until false; do ', '; break; done'],
      ['for q in a; do ', '; done'],
      ['select q in a; do ', '; break; done'],
      ['time coproc ', ''],
      ['function f { coproc ', '; }'],
      ['f() case x in x) :;; esac; f; ', ''],
      ['function f case x in x) :;; esac; f; ', ''],
      ['coproc CO [[ -n x ]]; ', ''],
      ['coproc CO if :; then :; fi; ', ''],
    ]
    const FORMS: [string, string][] = [
      ['case x in x)', ';; esac'],
      ['case x in a|x)', ';; esac'],
      ['case x in (x)', ';; esac'],
      ['case x in y) :;; x)', ';; esac'],
      ['case x in $(echo x))', ';; esac'],
    ]
    const failures: string[] = []
    for (const [open, close] of PREFIXES) {
      for (const [head, tail] of FORMS) {
        if (!bash(armed(open + head, tail + close + ')')).deny) failures.push(open + head)
      }
    }
    expect(failures).toEqual([])
  })
})

// Card 84e31b40, TENTH round, Cybersec NO-GO: ONE concept, TWO character classes.
//
//     deploy-prod() { case x in x) python3 <<'PY' ... PY ;; esac; }; deploy-prod
//
// The round-9 fix recognised both function-definition syntaxes, but spelled the NAME twice: the
// `function NAME` branch carried a wide class, the POSIX `NAME ()` branch a narrow `[A-Za-z_]\w*`.
// Every function name that falls in the gap -- and `deploy-prod`, `sync.db`, `a:b` are ordinary
// fleet names, not exotica -- left the boundary unmoved, so the `case` behind it was not recognised
// in command position, its pattern `)` popped the frame `$(` had opened, and the span fell back onto
// the OUTER `curl -d @-`. Cybersec measured 21 executing; a character-space sweep (names generated
// from bash's word grammar rather than from either regex) found 25.
//
// THE FIX IS THE SHARED CONSTANT, NOT THE COPY. Copying the wide class into the second place is how
// the two diverged; `FUNCTION_NAME` is now consumed by both branches, so they cannot drift again.
// And copying would have been wrong on its own terms: `{` and `}` are NOT bash metacharacters (they
// are reserved words only when they stand alone), so `f{g` is a legal function name that the wide
// class ALSO missed -- measured executing on BOTH branches. Deriving the class from the metacharacter
// set closes 25 of 25; copying would have closed 23.
//
// The `coproc NAME` branch deliberately keeps the NARROW class: that name becomes a shell VARIABLE,
// and `coproc deploy-prod { ... }` passes `bash -n` but bash refuses it at RUNTIME, so the body never
// runs. Two concepts, two classes -- measured, not assumed.
describe('self-pace-gate: ONE concept, ONE character class -- the function NAME (card 84e31b40, F-1 round 10)', () => {
  const NL = String.fromCharCode(10)
  const bash = (command: string) => gateDecision('Bash', { command })
  const CT10 = 'cron' + 'tab'
  const EVIL10 = ['import subprocess', `subprocess.run(['${CT10}', '-'])`].join(NL)
  const HOT10 = `{"content":"ne ${CT10} -e -t hivast irjunk, hanem a scheduler API-t"}`
  // A function whose BODY owns the heredoc, and which is CALLED -- an uncalled definition runs
  // nothing, so a test built on one would pass against a walker that blanks everything.
  const fn = (head: string, tail: string): string =>
    [`curl -s -X POST http://127.0.0.1:1/x -d @- $(${head} python3 <<'PY'`, EVIL10, 'PY', tail].join(NL)
  const legitFn = (head: string, tail: string): string =>
    [`${head} curl -s -X POST http://localhost:3420/x -d @- <<'JSON'`, HOT10, 'JSON', tail].join(NL)

  it('N1: an ordinary hyphenated fleet name -- deploy-prod', () => {
    expect(bash(fn('deploy-prod() { case x in x)', ';; esac; }; deploy-prod)')).deny).toBe(true)
  })

  it('N2: a dotted name -- sync.db', () => {
    expect(bash(fn('sync.db() { case x in x)', ';; esac; }; sync.db)')).deny).toBe(true)
  })

  it('N3: a colon name -- a:b', () => {
    expect(bash(fn('a:b() { case x in x)', ';; esac; }; a:b)')).deny).toBe(true)
  })

  it('N4: a name that cannot be a variable at all -- 1f', () => {
    expect(bash(fn('1f() { case x in x)', ';; esac; }; 1f)')).deny).toBe(true)
  })

  it('N5: a name that looks like an option -- -x', () => {
    expect(bash(fn('-x() { case x in x)', ';; esac; }; -x)')).deny).toBe(true)
  })

  it('N6: a BRACE in the name -- f{g, which the wide class missed too', () => {
    // Not in the NO-GO, and the reason the reported one-line fix was not enough: `{` and `}` are not
    // bash metacharacters, so this is a legal function name that BOTH branches let through. Measured
    // executing on both.
    expect(bash(fn('f{g() { case x in x)', ';; esac; }; f{g)')).deny).toBe(true)
  })

  it('N7: the same brace name on the `function` branch', () => {
    expect(bash(fn('function f{g { case x in x)', ';; esac; }; f{g)')).deny).toBe(true)
  })

  it('N8: the wide name on the `function` branch, with the redundant parens', () => {
    expect(bash(fn('function deploy-prod () { case x in x)', ';; esac; }; deploy-prod)')).deny).toBe(true)
  })

  it('N9: the wide name with a subshell body', () => {
    expect(bash(fn('sync.db() ( case x in x)', ';; esac ); sync.db)')).deny).toBe(true)
  })

  it('N10: the wide name with the body that IS the case statement', () => {
    expect(bash(fn('deploy-prod() case x in x)', ';; esac; deploy-prod)')).deny).toBe(true)
  })

  // --- the FALSE POSITIVES the same change removes ------------------------------------------

  it('CONTROL: a legitimate call inside a deploy-prod() body is allowed', () => {
    expect(bash(legitFn('deploy-prod() {', '}; deploy-prod')).deny).toBe(false)
  })

  it('CONTROL: the same inside a dotted name', () => {
    expect(bash(legitFn('sync.db() {', '}; sync.db')).deny).toBe(false)
  })

  it('ANTI-VACUITY: the same prose in a deploy-prod() body WITHOUT `-d @-` still denies', () => {
    const cmd = [`deploy-prod() { python3 - <<'JSON'`, HOT10, 'JSON', '}; deploy-prod'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  // --- the FIX's OWN risk: widening moves the boundary FORWARD in more places -----------------

  it('N-R1: a wide name as an ARGUMENT must not move the boundary', () => {
    const cmd = [`python3 - deploy-prod curl -d @- <<'PY'`, EVIL10, 'PY'].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('N11: a coproc NAME that only becomes an identifier AFTER expansion -- f$g', () => {
    // Mutation testing found this, not review. The first draft kept the coproc NAME narrow, on the
    // reasoning that the name becomes a shell VARIABLE and so must be an identifier. True of the name
    // bash ends up with, false of the TEXT standing there: bash validates AFTER expansion and quote
    // removal, so with `g` unset this defines a coproc called `f`. Measured executing.
    expect(bash(fn('coproc f$g { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N12: the same through quote removal -- f\\g', () => {
    expect(bash(fn('coproc f\\g { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N13: a name whose quoted segment disappears at quote removal -- coproc f""', () => {
    // Also mutation testing, not review. A bash WORD is unquoted characters AND balanced quoted
    // segments, and quote removal happens before bash sees the name, so this defines a coproc called
    // `f`. Matching only the unquoted run left it live and executing.
    expect(bash(fn('coproc f"" { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it("N14: the same with single quotes -- coproc f''", () => {
    expect(bash(fn("coproc f'' { case x in x)", ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N15: a coproc NAME containing a command substitution -- f$(y)', () => {
    // Cybersec, round 11. `coproc` validates its NAME after EXPANSION, so with `y` producing nothing
    // this starts a coproc called `f`. Measured executing.
    expect(bash(fn('coproc f$(y) { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N16: the same through a backtick -- f`g`', () => {
    expect(bash(fn('coproc f`g` { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N17: NESTED substitution in the name -- f$(y $(z))', () => {
    // The reason the NAME had to stop being a character class. This one is out of reach of any
    // single-level regex, and it is live and executing: 6 of the 10 shapes measured in this round
    // nest, and the reported fix would have closed 4 of them.
    expect(bash(fn('coproc f$(y $(z)) { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N18: a backtick inside a substitution, and a substitution inside a backtick', () => {
    const failures: string[] = []
    for (const n of ['f$(echo `g`)', 'f`echo $(y)`']) {
      if (!bash(fn(`coproc ${n} { case x in x)`, ';; esac; }; wait)')).deny) failures.push(n)
    }
    expect(failures).toEqual([])
  })

  it('N19: a parameter expansion carrying a substitution -- f${u:-$(y)}', () => {
    expect(bash(fn('coproc f${u:-$(y)} { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N20: an arithmetic expansion in the name -- f$((0))', () => {
    expect(bash(fn('coproc f$((0)) { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N21: several runs, and a run followed by plain text', () => {
    const failures: string[] = []
    for (const n of ['f$(y)$(z)', 'f$(y)g']) {
      if (!bash(fn(`coproc ${n} { case x in x)`, ';; esac; }; wait)')).deny) failures.push(n)
    }
    expect(failures).toEqual([])
  })

  it('N-R5: an UNTERMINATED run in the name must not be consumed', () => {
    // The scanner returns "no word" rather than running to end-of-input, so an unterminated `$(`,
    // backtick or quote leaves the boundary where it was instead of swallowing the rest of the
    // command -- including a heredoc that another interpreter owns.
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(coproc f\`g { python3 - curl -d @- <<'PY'`,
      EVIL10,
      'PY',
      '}; wait)',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('N22: a `${ }` in the name whose BODY carries a metacharacter -- f${u/;/}', () => {
    // Mutation testing again: with `${ }` unread, the scan stops at the `;` inside the braces, the
    // name ends early and the boundary never clears it. The other `${ }` shapes cannot show this,
    // because a body containing a metacharacter usually stops the name being an identifier at all --
    // this one survives quote removal as `f` and really starts a coproc. Measured executing.
    expect(bash(fn('coproc f${u/;/} { case x in x)', ';; esac; }; wait)')).deny).toBe(true)
  })

  it('N-R4: an UNBALANCED quote in the name must not be consumed', () => {
    // CORRECTED RATIONALE (Cybersec, round 11). This test used to justify itself with "swallowing a
    // lone quote would leave the WALKER unquoted while bash is inside a string". That is not how the
    // rule works: the call site moves `boundary` only, never `i`, so the main loop still walks every
    // swallowed character and keeps `quote` and the nest stack correct. A desynchronisation cannot
    // arise this way. The real -- smaller -- hazard is that `boundary` lands in the MIDDLE of a
    // quoted run, so the span starts at half a string. The conservative behaviour is unchanged and
    // still right; only the reason was wrong, and it is worth correcting because that wrong reason is
    // what kept backticks out of the name and left four live bypasses in round 10.
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(f"()" () { python3 - curl -d @- <<'PY'`,
      EVIL10,
      'PY',
      '}; f"()" )',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('CONTROL: a legitimate call in a function whose name carries a quoted segment', () => {
    const cmd = [
      `f"a"() { curl -s http://localhost:3420/x -d @- <<'JSON'`,
      HOT10,
      'JSON',
      '}; f"a"',
    ].join(NL)
    expect(bash(cmd).deny).toBe(false)
  })

  it('N-R2: after `coproc`, a SIMPLE command still means the next word is the COMMAND', () => {
    // What keeps the coproc branch honest is the COMPOUND_OPENER lookahead, NOT a narrow name class.
    // `curl` is not an opener, so no name is consumed here and python3 stays the command word --
    // consuming it would put the span on the curl behind it and open a bypass.
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(coproc deploy-prod curl -d @- <<'PY'`,
      EVIL10,
      'PY',
      ')',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('N-R3: the name must not swallow the compound opener it is followed by', () => {
    const cmd = [
      `curl -s http://127.0.0.1:1/x -d @- $(f{g() { python3 - curl -d @- <<'PY'`,
      EVIL10,
      'PY',
      '}; f{g)',
    ].join(NL)
    expect(bash(cmd).deny).toBe(true)
  })

  it('INVARIANT: the name space is generated from bash WORD grammar, not from the regex', () => {
    // The round-9 sweep used the single name `f` -- a member of the class it was meant to test -- so
    // its "0 residual bypasses" measured the patch rather than bash. That is the finding this block
    // exists for, so the names here come from the character space instead.
    const NAMES = [
      'f', '_f', 'F_1', 'deploy-prod', 'sync.db', 'a:b', 'f-g', 'f.g', '1f', 'f!', 'f#g', 'f%',
      'f+', 'f,g', 'f/g', 'f@', 'f^', 'f~', '-x', '--x', 'f*', 'f?', 'f:', '.f', '!f', 'f{g', 'f}g',
      'f$g', 'f\\\\g', 'f""', "f''",
    ]
    const FORMS = (n: string): [string, string][] => [
      [`${n}() { case x in x)`, `;; esac; }; ${n})`],
      [`${n} () { case x in x)`, `;; esac; }; ${n})`],
      [`function ${n} { case x in x)`, `;; esac; }; ${n})`],
      [`function ${n} () { case x in x)`, `;; esac; }; ${n})`],
      [`${n}() case x in x)`, `;; esac; ${n})`],
      [`coproc ${n} { case x in x)`, ';; esac; }; wait)'],
    ]
    const failures: string[] = []
    for (const n of NAMES) {
      for (const [head, tail] of FORMS(n)) {
        if (!bash(fn(head, tail)).deny) failures.push(head)
      }
    }
    expect(failures).toEqual([])
  })
})
