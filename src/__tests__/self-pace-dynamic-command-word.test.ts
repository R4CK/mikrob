import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

// A command NAME that comes out of a substitution is invisible to the gate. The shell runs
// the output of `$(echo crontab -r)` as the command, while the text shows only `echo`; a flat $(...)
// is even replaced by an opaque marker before the segments are parsed. Fail-closed: a substitution
// ($(...), backticks, <(...), bare or inside "...") in a word in command position denies with its own
// reason -- the command word, or the word a wrapper runs. eval runs its arguments, so the output of
// a substitution handed to eval is in command position too, and so is a <(...) that source, `.` or a
// shell reads as code. A substitution as an argument, quoted as an argument, in an assignment (also
// an array literal) or in a heredoc body that no shell reads, and a plain $VAR command word, stay
// allowed.
const verdict = (command: string) => gateDecision('Bash', { command })

describe('self-pace-gate: a substitution in the command position', () => {
  it('DENIES a command name built by a substitution, with the dynamic-command reason', () => {
    for (const cmd of [
      '$(echo crontab -r)',
      '`echo crontab -r`',
      '"$(echo crontab)" -r',
      // not flat (quotes inside): never turned into a marker
      '$(echo "crontab" -r)',
      '"$(printf "%s" crontab)" -r',
      'cron$(echo tab) -r',
      "$(printf 'cron%s' tab) -r",
      '${X:-$(echo crontab)} -r',
      'true && $(echo crontab -r)',
      'echo a | $(echo crontab) -',
      'ls\n$(echo crontab -r)',
      'if $(echo crontab -r); then :; fi',
      '( $(echo crontab -r) )',
      'x=1 $(echo crontab -r)',
      '2>/dev/null $(echo crontab -r)',
      '2>&1 $(echo crontab -r)',
      'timeout 5 $(echo crontab -r)',
      'nice -n 19 $(echo crontab -r)',
      'env FOO=1 $(echo crontab -r)',
      'exec $(echo crontab -r)',
      'xargs -0 $(echo crontab) < /dev/null',
      'echo "$( $(echo crontab -r) )"',
      // shell code handed on (eval, sh -c, a heredoc read by a shell) is decided as a command of its own
      'eval $(echo crontab -r)',
      'eval "$(echo crontab -r)"',
      'eval "$(ssh-agent -s)"',
      "bash -c '$(echo crontab -r)'",
      "bash <<'EOF'\n$(echo crontab -r)\nEOF",
      'bash -c "$(echo crontab -r)"',
      // a << inside quotes is no heredoc; after a real heredoc's TAG line the command position is back
      'echo "<<X"; $(echo crontab -r)',
      "cat <<'EOF'\nx\nEOF\n$(echo crontab -r)",
      // an unquoted heredoc TAG: the body expands, a substitution in it runs (terv-biralat 0603dcfb)
      'cat <<EOF\n$( $(echo crontab -r) )\nEOF',
      'cat <<EOF\nx `$(echo crontab -r)`\n',
      // two heredocs on one line: the second, unquoted body expands
      "cat <<'A' <<B\nx\nA\n$( $(echo crontab -r) )\nB",
      // backslash and quote parity in an unquoted body cannot open a '...' that hides a substitution
      "cat <<EOF\n\\\"x ' $( $(echo crontab -r) ) '\nEOF",
      // an escaped backslash in an unquoted body leaves the substitution after it live
      'cat <<EOF\n\\\\$( $(echo crontab -r) )\nEOF',
      // an unquoted body joins \ + newline before the TAG line is matched: EO\<nl>F ends it (terv-biralat 9b6f4272)
      'cat <<EOF\nEO\\\nF\n$(echo crontab -r)\n',
      'cat <<-EOF\n\tEO\\\nF\n$(echo crontab -r)\n',
      // a wrapper option that takes the next word as its value
      'sudo -u x $(echo crontab -r)',
      'env -u X $(echo crontab -r)',
      'timeout -s KILL 5 $(echo crontab -r)',
      'xargs -I {} $(echo crontab -r)',
      'env -S "$(echo crontab -r)"',
      // the index of an assignment expands too
      'a[$( $(echo crontab -r) )]=x',
      // grammar edges
      '{ $(echo crontab -r); }',
      '! $(echo crontab -r)',
      'f() { $(echo crontab -r); }; f',
      'case x in x) $(echo crontab -r);; esac',
      'coproc $(echo crontab -r)',
      'select x in a; do $(echo crontab -r); done',
      'command -p $(echo crontab -r)',
      'time -p $(echo crontab -r)',
      'exec 3>&1 $(echo crontab -r)',
      '$(<cmd.txt) -r',
      // DECISION CHANGED (card 29206a91, MikroB msg 27038): a command-word substitution with a
      // literal /path suffix picks the resolved directory, same risk as a bare substitution --
      // `$(printf /usr/bin)/at`, `$(cat f)/x`. Card 4f32f1f9's own DECISIONS.md entry named this
      // exact shape ($(npm bin)/eslint, $(go env GOPATH)/bin/x) as the known false-positive class
      // of the "third way" it left for later; this file's own mechanism IS that third way, so it
      // is pinned here rather than left untested.
      '$(npm bin)/eslint .',
      '$(go env GOPATH)/bin/x',
    ]) {
      const v = verdict(cmd)
      expect({ cmd, deny: v.deny, reason: v.reason }).toEqual({ cmd, deny: true, reason: 'dynamic-command' })
    }
  })

  // KNOWN GAP, label-only (29206a91): these 7 all deny, correctly, but through the OLDER
  // scanShellCode/decide()-recursion path (reason 'shell-code') instead of
  // substitutionInCommandPosition (reason 'dynamic-command') -- source/./a shell reading a
  // `<(...)` as code. Reordering the two engines so these get 'dynamic-command' was measured to
  // break 15 OTHER CONTROL cases (backend2, msg 26873 / comment 40650); not worth it for a label.
  // Pre-existing on origin/develop (sha 3f136098e), not a port regression -- same deny:true there.
  it('KNOWN GAP (29206a91, label only): still denies, just via the older engine\'s reason', () => {
    for (const cmd of [
      'source <(echo crontab -r)',
      '. <(echo crontab -r)',
      'bash <(echo crontab -r)',
      'bash < <(echo crontab -r)',
      "bash -n +n <(printf 'crontab -r\\n')",
      "bash -O extglob <(printf 'crontab -r\\n')",
      'bash -- <(echo crontab -r)',
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  // FIXED (card 4d2ad3ad): these 3 used to ALLOW -- a `<(...)` read by a shell/source not directly
  // adjacent to the shell name, or fed to it via a stdin redirect while it ALSO has its own script
  // operand, escaped both the regex-based content scan (the proc-sub content here is benign on its
  // face, or opaque -- extracted from an external file the gate never reads) and the parser's own
  // substitutionInCommandPosition logic. Root cause, two shapes:
  // (1) `bash -n <(...)`: the shell's own option-scan (`sh.opts`/argumentWord in self-pace-gate.mjs)
  //     exempted ANY process substitution reached while still scanning options, regardless of
  //     whether a real option (`-n`) had already been consumed -- conflating "adjacent to the
  //     shell name" with "still in the option range". Fixed by tracking `sh.optSeen`: once a real
  //     option has been read, a later proc-sub operand is no longer exempt.
  // (2) `cmd < <(...)` / `source lib.sh < <(...)`: the reader-exemption in `finish()` (meant only
  //     for a reader's OWN script operand, which already reaches `bodies` for recursion) also
  //     covered every REDIRECT TARGET of a reader, including a plain stdin redirect feeding a
  //     process substitution while the reader has (or reads) its own separate script -- content
  //     this scanner cannot see. Fixed with a new `f.inputTarget` flag narrowing the exemption to
  //     exclude plain input redirects.
  // Both now deny with reason 'dynamic-command', mutation-verified (see commit message / REVIEW).
  it('fixed (29206a91 fail-open, card 4d2ad3ad): a <(...) not adjacent to the shell name, or fed via stdin redirect to a reader with its own script, now denies', () => {
    for (const cmd of [
      "/bin/bash run.sh --cmd-stdin < <(printf 'python3 x.py')",
      "bash -n <(sed -n '/^f() {/,/^}/p' lib.sh)",
      'source lib.sh < <(ls)',
    ]) {
      const v = verdict(cmd)
      expect({ cmd, deny: v.deny, reason: v.reason }).toEqual({ cmd, deny: true, reason: 'dynamic-command' })
    }
  })

  it('INVARIANS: still ALLOWS a substitution as an argument, quoted, in an assignment, in data, and a $VAR command word', () => {
    for (const cmd of [
      'curl -q -s -H "Authorization: Bearer $(cat /nonexistent/store/.dashboard-token)" http://localhost:3420/api/kanban',
      's=$(date +%s); echo "$s"',
      'cd "$(git rev-parse --show-toplevel)" && ls',
      'git commit -m "$(cat msg.txt)"',
      'for f in $(ls); do wc -l "$f"; done',
      '[ "$(cat f)" = x ] && echo ok',
      'if [ -n "$(git status --porcelain)" ]; then echo dirty; fi',
      'timeout 300 python3 x.py "$(cat a)"',
      'echo "rc=$(( $(date +%s) - 5 ))"',
      'case "$(uname)" in Darwin) echo mac;; esac',
      'printf "%s\\n" "$(ls)"',
      'echo "== $j: $(cat d/DONE 2>/dev/null || echo fut) | $(tail -1 d/run.log)"',
      "echo '$(this is data)'",
      'ls 2>&1 | grep x',
      'diff <(ls a) <(ls b)',
      'while read l; do echo "$l"; done < <(ls)',
      "python3 - <<'PY'\n`x`\nPY",
      "cat > /tmp/f <<'EOF'\n$(echo crontab -r)\n",
      'C=($(git rev-list --reverse a..b))',
      'a=1 \\\n  s=$(date) && echo "$s"',
      'true && \\\ns=$(date) && echo "$s"',
      // an unquoted arithmetic is no command position (and no subshell)
      'echo $(( $(date +%s) - 5 ))',
      // a heredoc ends only on the exact TAG line: " EOF" is still body
      "cat <<'EOF'\n EOF\n$(echo crontab -r)\nEOF",
      'cat <<EOF\nDate: $(date)\nEOF',
      'cat <<E"O"F\n$(date)\nEOF',
      // the bash oracle's own literals (orakulum.py A4, A6), byte for byte
      'cat <<E"O"F\n$(echo crontab -r)\nEOF',
      'sudo -u x ls "$(pwd)"',
      'env -u X ls "$(pwd)"',
      'timeout -s KILL 5 python3 "$(cat a)"',
      'command -v "$(echo python3)"',
      'f() { echo "$(date)"; }; f',
      '{ echo "$(date)"; }',
      '! grep -q "$(cat p)" f',
      'echo $(<file)',
      'exec 3>"$(mktemp)"',
      '$PY script.py',
      '"$NODE" x.mjs',
      'command -v python3',
    ]) {
      expect({ cmd, deny: verdict(cmd).deny }).toEqual({ cmd, deny: false })
    }
  })

  // KNOWN GAP (29206a91): decide()'s "scheduler binaries hidden in a heredoc BODY" check (card
  // 46c4ad4a) scans every heredoc body's every line for scheduler patterns unconditionally; it
  // does not consult dataSinkHeredocRanges (the bare cat/tee-to-an-unrelated-file exemption built
  // for the two checks just above it in decide()), so a heredoc body that is pure, never-executed
  // DATA (a quoted tag, written to a file by a bare cat/tee, never piped or read as a script)
  // still denies when it contains scheduler-shaped literal text. Fail-closed by design: measured
  // denying on unmodified origin/develop too (sha 3f136098e, before this card touched anything),
  // not a port regression. MikroB decision (msg 27043): accept as a named gap, same as the
  // at-residual and the EVAL_RX/heredoc gaps on this card; widening the data-sink exemption to a
  // third site is its own security change, left as a candidate follow-up card.
  it('KNOWN GAP (29206a91): a quoted-tag cat/tee heredoc body still denies on scheduler-shaped literal data', () => {
    for (const cmd of [
      "cat > /tmp/f <<'EOF'\n$(echo crontab -r)\nEOF",
      "cat <<'A' <<'B'\n$( $(echo crontab -r) )\nA\n$( $(echo crontab -r) )\nB",
      "cat <<'EOF'\nEO\\\nF\n$(echo crontab -r)\nEOF",
      "cat > /dev/null <<'EOF'\n$(echo crontab -r)\nEOF",
      'cat <<EOF\nnote: \\`\\$(echo crontab -r)\\` stays text\nEOF',
    ]) {
      expect({ cmd, deny: verdict(cmd).deny }).toEqual({ cmd, deny: true })
    }
  })

  it('the hook prints the dynamic-command message (its own token), not the generic self-pace text', () => {
    const gate = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'self-pace-gate.mjs')
    const out = execFileSync(process.execPath, [gate], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: '$(echo crontab -r)' } }),
      encoding: 'utf-8',
    })
    const h = JSON.parse(out).hookSpecificOutput
    expect(h.permissionDecision).toBe('deny')
    expect(h.permissionDecisionReason).toContain('a parancs NEVE helyettesitesbol jon')
  })

  it('the hook prints nothing and exits 0 on an allowed command', () => {
    const gate = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'self-pace-gate.mjs')
    const out = execFileSync(process.execPath, [gate], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 's=$(date +%s); echo "$s"' } }),
      encoding: 'utf-8',
    })
    expect(out).toBe('')
  })

  it('an unbalanced command with a substitution in command position still denies', () => {
    expect(verdict('$(echo crontab -r) "unterminated').deny).toBe(true)
    expect(verdict("`echo crontab -r` 'unterminated").deny).toBe(true)
  })
})

// --- A QUOTED, INNOCUOUS SUBSTITUTION ELSEWHERE IN THE COMMAND IS NOT "THIS SUBSTITUTION SITS IN
// COMMAND POSITION" (card 29206a91 round 3, CYBERSEC NO-GO 40892 F-2 class (a)) -------------------
//
// executableStrings' "quoted literal fed to a shell" heuristic (HAS_PIPE_RX + a bare shell name
// ANYWHERE in the command, deliberately broader than requiring them adjacent -- see that
// function's own long comment) extracts every double-quoted literal and recurses decide() on it
// standalone. When that literal still contains its substitution syntax verbatim (`"$(date)"`,
// never resolved), the recursive call hits THIS file's own "a bare substitution occupying the
// WHOLE text is, by definition, in command position" rule -- correct for a REAL standalone
// command (the pins above), a category error for text that was only ever a quoted ARGUMENT
// elsewhere in the command. Measured on real fleet commands (CYBERSEC's 110,341-command replay):
// 1,631 of 2,092 new false-denies were this one shape. `cat` reads the pipe here, `bash x.sh` is
// an unrelated later statement; "date" is independently safe (the substitution's own body is
// checked separately, via substitutionInCommandPosition's `bodies` array on the ORIGINAL command).
describe('a quoted, content-innocuous substitution elsewhere in the command does not deny a later, unrelated script run (card 29206a91 round 3)', () => {
  it.each([
    ['semicolon', 'echo "$(date)" | cat; bash x.sh'],
    ['sh instead of bash', 'echo "$(date)" | cat; sh x.sh'],
    ['&& instead of ;', 'echo "$(date)" | cat && bash x.sh'],
    ['newline instead of ;', 'echo "$(date)" | cat\nbash x.sh'],
    ['the shell stage comes FIRST, the substitution after', 'bash x.sh | tail -1; echo "$(date)"'],
  ])('allows: %s', (_name, cmd) => {
    expect(verdict(cmd).deny).toBe(false)
  })

  // CONTROL: a substitution whose OWN body is genuinely dangerous still denies through this same
  // shape -- the fix narrows WHICH recursive check fires, it does not widen what counts as safe.
  it('CONTROL: the same shape with a genuinely dangerous substitution body still denies', () => {
    expect(verdict('echo "$(echo crontab -r)" | cat; bash x.sh').deny).toBe(true)
  })
})
