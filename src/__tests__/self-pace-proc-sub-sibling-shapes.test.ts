import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

// Follow-up of 4d2ad3ad (CYBERED GO 42754, non-blocking R-1/R-4/L-1). Card 84ef00fb. Every DENY case
// in the R-1 block is a sibling of the same fail-open class 4d2ad3ad closed: a reader (a recognised
// shell, source/.) getting a dynamic (process-substitution) script/stdin through a shape that card's
// own fix did not cover -- a read-write redirect, a redirect written BEFORE the command word, stdin
// carried through an exec fd or a `{...}`/`(...)` group/subshell boundary, an unmodelled wrapper
// (flock/ionice/taskset/runuser/doas/busybox/su), or an unmodelled shell's `-n` syntax-check. This
// part of the card's scope is INDEPENDENT of heredoc-body stripping and stayed in.
//
// MikroB Fix-Direction 42958 (CYBERED NO-GO 42955, N-3, fifth round on the heredoc-stripping class):
// the heredoc body stripping mechanism (N-1/N-1b/N-1c/N-2c, see DECISIONS.md 2026-12-05) is DROPPED
// entirely. `scripts/self-pace-gate.mjs` is back to origin/develop's unmodified `stripHeredocBodies`/
// `heredocOwnerRunsBody`/`HEREDOC_INTERPRETER_RX`, which this file no longer calls directly -- every
// heredoc-round block below asserts the OVERALL gateDecision verdict instead, as a DENY regression
// row for each round's own shapes. Measured (not assumed): with no call site left wiring
// `stripHeredocBodies` into the decision path, a heredoc body is simply never blanked during a real
// decision -- its text is scanned exactly like any other command text. That is why every attack shape
// from all five rounds still denies (the dangerous literal is visible, piping-into-a-shell is still a
// structural match) while every round's own DATA-only control case still allows. The known accepted
// gap is the opposite direction: pure DATA that merely contains a trigger phrase (R-4) now also
// denies -- a stated limitation (DECISIONS.md), not a bug.
const verdict = (command: string) => gateDecision('Bash', { command })

describe('self-pace-gate: process-substitution sibling shapes (card 84ef00fb)', () => {
  it('R-1.1: DENIES a read-write redirect (<>) feeding the reader a process substitution', () => {
    for (const cmd of [
      "bash x.sh <> <(printf 'cron%s -r' '')",
      "bash x.sh 0<> <(printf 'cron%s -r' '')",
    ]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('R-1.2: DENIES a redirect written BEFORE the command word', () => {
    for (const cmd of [
      "< <(printf 'cron%s -r' '') bash x.sh",
      "0< <(printf 'cron%s -r' '') bash x.sh",
      "2>&1 < <(printf 'cron%s -r' '') bash x.sh",
    ]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('R-1.3: DENIES stdin carried via an exec fd, or via a {...}/(...) group/subshell boundary', () => {
    for (const cmd of [
      "exec 3< <(printf 'cron%s -r' ''); source /dev/fd/3",
      "{ bash x.sh; } < <(printf 'cron%s -r' '')",
      "( source lib.sh ) < <(printf 'cron%s -r' '')",
      "su -c 'bash x.sh' root < <(printf 'cron%s -r' '')",
    ]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('R-1.4: DENIES the same shape through an unmodelled wrapper', () => {
    for (const cmd of [
      "flock /tmp/l bash x.sh < <(printf 'cron%s -r' '')",
      "ionice bash x.sh < <(printf 'cron%s -r' '')",
      "taskset 0x1 bash x.sh < <(printf 'cron%s -r' '')",
      "runuser -u x -- bash x.sh < <(printf 'cron%s -r' '')",
      "doas bash x.sh < <(printf 'cron%s -r' '')",
      "busybox sh x.sh < <(printf 'cron%s -r' '')",
    ]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('R-1.5: DENIES zsh/ksh -n syntax-check reading a process substitution', () => {
    for (const cmd of ["zsh -n <(sed -n '1,5p' lib.sh)", "ksh -n <(sed -n '1,5p' lib.sh)"]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('L-1: stays ALLOWED -- an output process substitution, and a script followed by an unrelated proc-sub argument', () => {
    for (const cmd of ['bash > >(logger)', 'bash script.sh <(ls)', 'bash <(echo hi)', 'bash script.sh arg1 arg2']) {
      expect(verdict(cmd).deny, cmd).toBe(false)
    }
  })

  it('R-4 (ACCEPTED LIMITATION, not fixed): a quoted-heredoc body that merely CONTAINS trigger-looking text as data now DENIES', () => {
    // Originally this card's R-4 fixed this exact false positive (ALLOW). Fix-Direction 42958
    // (hard stop after five NO-GOs on the heredoc-stripping mechanism) drops that fix: develop's own
    // stripHeredocBodies/heredocOwnerRunsBody is not wired into the decision path at all, so no
    // heredoc body is ever blanked during a real decision -- its text is scanned like any other
    // command text, and this quoted DATA line still contains a dynamic-command-shaped substring.
    // This is now a STATED, accepted gap (DECISIONS.md 2026-12-05), pinned here so a future change
    // that silently reintroduces a different fix is visible as a verdict flip, not a silent allow.
    const cmd = `cat > /tmp/x.mjs << 'EOF'\n"/bin/bash run.sh --cmd-stdin < <(printf 'python3 x.py')"\nEOF`
    expect(verdict(cmd).deny).toBe(true)
  })

  it('R-4 control: a heredoc body is denied when its owner is a real interpreter (unaffected by the drop)', () => {
    for (const cmd of [`bash <<'EOF'\ncrontab -r\nEOF`, `sh <<'EOF'\nat now -f /tmp/x\nEOF`]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-1 (CYBERSEC NO-GO 42842): DENY regression -- a heredoc body piped into a shell, directly or through further stages', () => {
    for (const cmd of [
      `cat <<'EOF' | bash\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | bash\ntimeout 5 'at' now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sh\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | bash -s\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sh\nx="at now"; echo "$x" | sh\nEOF`,
      `cat <<'EOF' | tee /tmp/x | bash\ntimeout 5 "at" now -f /tmp/x\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-1 control: a heredoc body piped to a non-executing sink stays ALLOWED', () => {
    const cmd = `cat <<'EOF' > /tmp/note.txt\ntimeout 5 "at" now -f /tmp/x\nEOF`
    expect(verdict(cmd).deny).toBe(false)
  })

  it('N-2 (CYBERSEC NO-GO 42842): DENY regression -- a reader nested more than one group/subshell deep (R-1, unaffected by the heredoc drop)', () => {
    for (const cmd of [
      "{ { bash x.sh; }; } < <(printf 'cron%s -r' '')",
      "( ( bash x.sh ) ) < <(printf 'cron%s -r' '')",
      "{ ( bash x.sh ); } < <(printf 'cron%s -r' '')",
      "( { bash x.sh; } ) < <(printf 'cron%s -r' '')",
      "{ echo a; { bash x.sh; }; } < <(printf 'cron%s -r' '')",
    ]) {
      const v = verdict(cmd)
      expect(v.deny, cmd).toBe(true)
      expect(v.reason, cmd).toBe('dynamic-command')
    }
  })

  it('N-2 control: a group/subshell with no reader stays ALLOWED', () => {
    const cmd = "{ echo a; } < <(printf 'cron%s -r' '')"
    expect(verdict(cmd).deny).toBe(false)
  })

  it('N-1b (CYBERED NO-GO 42911): DENY regression -- a heredoc body piped into a wrapped or non-bare shell sink', () => {
    const body = 'timeout 5 "at" now -f /tmp/x'
    for (const sink of [
      'sudo -E bash', 'sudo -u root bash', 'sudo --preserve-env bash',
      'env -i bash', 'env -S bash', '/usr/bin/env bash',
      'nice -n 5 bash', 'timeout 5 bash', 'setsid bash',
      'ionice bash', 'ionice -c3 bash', 'flock /tmp/l bash',
      'taskset 1 bash', 'chrt 1 bash', 'unshare bash', 'stdbuf -oL bash',
      'su -c bash', 'busybox sh', '(bash)', '{ bash; }', '\\bash',
      'tee >(bash)', 'tee /tmp/y |& bash',
    ]) {
      const cmd = `cat <<'EOF' | ${sink}\n${body}\nEOF`
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
    // the `|&` (pipe+stderr) operator itself, with no other wrapper
    expect(verdict(`cat <<'EOF' |& bash\n${body}\nEOF`).deny).toBe(true)
  })

  it('N-1b: DENY regression -- a heredoc body read through a process substitution an interpreter runs', () => {
    const cmd = `bash <(cat <<'EOF'\ntimeout 5 "at" now -f /tmp/x\nEOF\n)`
    expect(verdict(cmd).deny).toBe(true)
  })

  it('N-1b control: a heredoc piped through a chain of DATA-only sinks stays ALLOWED', () => {
    for (const cmd of [
      `cat <<'EOF' | grep foo > /tmp/out\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sort | uniq | wc -l\ntimeout 5 "at" now -f /tmp/x\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(false)
    }
  })

  it('N-1c (CYBERED NO-GO 42926): DENY regression -- a heredoc whose shell consumer sits outside its own line', () => {
    const body = 'timeout 5 "at" now -f /tmp/x'
    for (const cmd of [
      `{ cat <<'EOF'; } | bash\n${body}\nEOF`,
      `{ cat <<'EOF'; echo x; } | sh\n${body}\nEOF`,
      `{ cat <<'EOF'\n${body}\nEOF\n} | bash`,
      `( cat <<'EOF'\n${body}\nEOF\n) | bash`,
      `( cat <<'EOF'; ) | bash\n${body}\nEOF`,
      `{ cat <<'EOF'; } | sudo -E bash\n${body}\nEOF`,
      `if true; then cat <<'EOF'; fi | bash\n${body}\nEOF`,
      `for i in 1; do cat <<'EOF'; done | bash\n${body}\nEOF`,
      `f() { cat <<'EOF'\n${body}\nEOF\n}; f | bash`,
      `echo "$(cat <<'EOF'\n${body}\nEOF\n)" | bash`,
      `bash <(echo $(date); cat <<'EOF'\n${body}\nEOF\n)`,
      `bash <( (echo); cat <<'EOF'\n${body}\nEOF\n)`,
      `bash <(echo ')'; cat <<'EOF'\n${body}\nEOF\n)`,
      `xargs -I{} bash -c {} <<'EOF'\n${body}\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-1c control: these same enclosing shapes stay ALLOWED when nothing anywhere reads the body as code', () => {
    const body = 'timeout 5 "at" now -f /tmp/x'
    for (const cmd of [
      `{ cat <<'EOF'; } > /tmp/out\n${body}\nEOF`,
      `( cat <<'EOF'\n${body}\nEOF\n) | grep foo`,
      `echo "$(cat <<'EOF'\n${body}\nEOF\n)" > /tmp/out`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(false)
    }
  })

  it('L-2 (CYBERED NO-GO 42926): DENY regression -- a heredoc read through source/. via process substitution', () => {
    const body = 'timeout 5 "at" now -f /tmp/x'
    for (const cmd of [`source <(cat <<'EOF'\n${body}\nEOF\n)`, `. <(cat <<'EOF'\n${body}\nEOF\n)`]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('L-3/L-4/L-5 (CYBERED NO-GO 42926): DENY regression -- xargs/eval/./sed/awk heredoc shapes', () => {
    // These originally pinned stripHeredocBodies' OWN internal blanked/visible decision directly.
    // That mechanism is gone from the decision path (see file header); the overall verdict is the
    // only thing that still matters, and it still denies every one of these shapes.
    const RUNS = 'crontab -r; at now'
    for (const cmd of [
      `xargs cat <<'EOF'\n${RUNS}\nEOF`,
      `eval cat <<'EOF'\n${RUNS}\nEOF`,
      `. <(cat <<'EOF'\n${RUNS}\nEOF\n)`,
      `cat <<'EOF' | sed e\n${RUNS}\nEOF`,
      `cat <<'EOF' | awk '{system($0)}'\n${RUNS}\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-2c (CYBERED NO-GO 42936): DENY regression -- a heredoc piped to an unlisted, escaped/globbed or variable-spelled executor', () => {
    const body = 'x="at now"; echo "$x" | sh'
    for (const cmd of [
      `cat <<'EOF' | $SHELL\n${body}\nEOF`,
      `cat <<'EOF' | "$SHELL"\n${body}\nEOF`,
      `cat <<'EOF' | \${SHELL}\n${body}\nEOF`,
      `cat <<'EOF' | $BASH\n${body}\nEOF`,
      `cat <<'EOF' | bas\\h\n${body}\nEOF`,
      `cat <<'EOF' | /bin/bas\\h\n${body}\nEOF`,
      `cat <<'EOF' | /bin/ba[s]h\n${body}\nEOF`,
      `cat <<'EOF' | rbash\n${body}\nEOF`,
      `cat <<'EOF' | gawk '{system($0)}'\n${body}\nEOF`,
      `cat <<'EOF' | mawk '{system($0)}'\n${body}\nEOF`,
      `cat <<'EOF' | ex -s\n${body}\nEOF`,
      `cat <<'EOF' | ed -s\n${body}\nEOF`,
      `cat <<'EOF' | make -f -\n${body}\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-2c control: git commit -F - stays a legitimate data-sink and ALLOWS', () => {
    // Measured: of the three former "control" shapes, only this one still allows under develop's
    // restored behaviour -- the other two (sort|uniq -c, and a command-substitution capture) now
    // deny, for the same accepted-false-positive reason as R-4 (the literal `crontab -r` is visible
    // regardless of destination). Pinning only the one that still genuinely allows.
    const RUNS = 'crontab -r; at now'
    expect(verdict(`git commit -F - <<'EOF'\n${RUNS}\nEOF`).deny).toBe(false)
  })

  it('N-2c/N-1b (CYBERED NO-GO 42911/42936, owner-interpreter pin): DENY regression -- ssh/sudo bash owners', () => {
    const RUNS = 'crontab -r; at now'
    expect(verdict(`ssh box <<'EOF'\n${RUNS}\nEOF`).deny).toBe(true)
    expect(verdict(`sudo bash <<'EOF'\n${RUNS}\nEOF`).deny).toBe(true)
  })
})
