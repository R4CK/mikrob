import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, stripHeredocBodies } from '../../scripts/self-pace-gate.mjs'

// Follow-up of 4d2ad3ad (CYBERED GO 42754, non-blocking R-1/R-4/L-1). Card 84ef00fb. Every DENY case
// here is a sibling of the same fail-open class 4d2ad3ad closed: a reader (a recognised shell,
// source/.) getting a dynamic (process-substitution) script/stdin through a shape that card's own
// fix did not cover -- a read-write redirect, a redirect written BEFORE the command word, stdin
// carried through an exec fd or a `{...}`/`(...)` group/subshell boundary, an unmodelled wrapper
// (flock/ionice/taskset/runuser/doas/busybox/su), or an unmodelled shell's `-n` syntax-check. R-4 is
// the opposite direction: a false DENY on pure heredoc DATA that merely looks like one of these
// shapes as inert text. L-1 pins shapes that were already correctly allowed, so they cannot regress.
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

  it('R-4: ALLOWS a quoted-heredoc body that merely CONTAINS one of these shapes as data', () => {
    // cat writes the body to a file; it never reads or runs it. The double-quoted line inside a
    // quoted-tag ('EOF') heredoc is pure data to the shell, never expanded -- but executableStrings()
    // (no heredoc-boundary awareness) used to pull it out via QUOTED_LITERAL_RX and re-judge it as if
    // it were a real invocation.
    const cmd = `cat > /tmp/x.mjs << 'EOF'\n"/bin/bash run.sh --cmd-stdin < <(printf 'python3 x.py')"\nEOF`
    const v = verdict(cmd)
    expect(v.deny).toBe(false)
  })

  it('R-4 control: a quoted heredoc body is STILL visible when its owner would run it as code', () => {
    // Safety control for the R-4 fix: stripHeredocBodies already keeps a body visible (does not
    // blank it) when the owner is an interpreter that executes it (bash/sh/ssh/python/...) -- the fix
    // must not turn a real `bash <<'EOF' ... EOF` self-pace attempt into a false ALLOW.
    for (const cmd of [`bash <<'EOF'\ncrontab -r\nEOF`, `sh <<'EOF'\nat now -f /tmp/x\nEOF`]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('L-1: stays ALLOWED -- an output process substitution, and a script followed by an unrelated proc-sub argument', () => {
    for (const cmd of ['bash > >(logger)', 'bash script.sh <(ls)', 'bash <(echo hi)', 'bash script.sh arg1 arg2']) {
      expect(verdict(cmd).deny, cmd).toBe(false)
    }
  })

  it('N-1 (CYBERSEC NO-GO 42842): DENIES a heredoc body piped into a shell, directly or through further stages', () => {
    // R-4's stripHeredocBodies() only checked whether the heredoc's OWN owner (cat) runs the
    // body -- it does not -- but a `cat <<'EOF' | bash` pipes cat's stdout (the body, unchanged)
    // into bash's stdin, which DOES run it, exactly like a direct `bash <<'EOF'` would.
    for (const cmd of [
      `cat <<'EOF' | bash\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | bash\ntimeout 5 'at' now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sh\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | bash -s\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sh\nx="at now"; echo "$x" | sh\nEOF`,
      // through an intermediate stage
      `cat <<'EOF' | tee /tmp/x | bash\ntimeout 5 "at" now -f /tmp/x\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('N-1 control: a heredoc body piped to a non-executing sink stays ALLOWED', () => {
    const cmd = `cat <<'EOF' > /tmp/note.txt\ntimeout 5 "at" now -f /tmp/x\nEOF`
    expect(verdict(cmd).deny).toBe(false)
  })

  it('N-2 (CYBERSEC NO-GO 42842): DENIES a reader nested more than one group/subshell deep', () => {
    // scanCode's groupStack popped a frame's sawReader straight into f.pendingGroupReader, which
    // the NEXT separator (the `;`/`)` between the two closes) then reset to false before the
    // outer close ever read it -- so a reader one level deeper than the outermost group/subshell
    // was silently lost. Fix: OR the popped sawReader into the parent frame too, so it survives
    // the intervening reset.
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

  it('N-1b (CYBERED NO-GO 42911): DENIES a heredoc body piped into a WRAPPED or non-bare shell sink', () => {
    // N-1's own wrapper-prefix list (sudo/env/nice/time/exec/command/nohup/stdbuf) can never
    // enumerate every way to reach a shell. CYBERED measured 25 live-executing shapes that still
    // flipped allow on the N-1 fix; these 24 are piped stages (the 25th, a `bash <(...)` proc-sub
    // wrapper, is its own case below). Each body is the same `timeout 5 "at" now -f /tmp/x` N-1
    // already uses.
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

  it('N-1b: DENIES a heredoc body read through a process substitution an interpreter runs', () => {
    // CYBERED's 25th shape: the heredoc's OWNER (cat) never runs the body, and its own command
    // line has no pipe at all -- but `cat` sits inside a `<(...)` that `bash` reads and runs.
    const cmd = `bash <(cat <<'EOF'\ntimeout 5 "at" now -f /tmp/x\nEOF\n)`
    expect(verdict(cmd).deny).toBe(true)
  })

  it('N-1b control: a heredoc piped through a chain of DATA-only sinks stays ALLOWED', () => {
    // The inversion must still allow the ordinary case it exists to permit: a quoted-tag heredoc
    // body that only ever reaches known, non-executing data tools.
    for (const cmd of [
      `cat <<'EOF' | grep foo > /tmp/out\ntimeout 5 "at" now -f /tmp/x\nEOF`,
      `cat <<'EOF' | sort | uniq | wc -l\ntimeout 5 "at" now -f /tmp/x\nEOF`,
    ]) {
      expect(verdict(cmd).deny, cmd).toBe(false)
    }
  })

  it('N-1c (CYBERED NO-GO 42926): DENIES a heredoc whose shell consumer sits outside its own line (group/subshell/function/cmdsub/proc-sub/xargs)', () => {
    // N-1b asked "is every stage after the owner's OWN line a data sink" -- CYBERED found 14
    // shapes where the actual consumer is not on that line at all: an enclosing group, subshell,
    // if/for/function whose combined output is piped to a shell AFTER the heredoc closes; a
    // heredoc read through a command substitution that is itself piped to a shell; and a
    // process-substitution owner whose OWN paren-counter (heredocInsideExecutedProcSub) was fooled
    // by an extra $( ) or quoted ')' before the heredoc. Fix-Direction 42927 (MikroB): replace the
    // per-shape parser with one conservative rule -- blank only when NO executing token (shell
    // name, source/./eval/xargs, sed/awk) appears anywhere else in the command.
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

  it('L-2 (CYBERED NO-GO 42926): DENIES a heredoc read through source/. via process substitution', () => {
    const body = 'timeout 5 "at" now -f /tmp/x'
    for (const cmd of [`source <(cat <<'EOF'\n${body}\nEOF\n)`, `. <(cat <<'EOF'\n${body}\nEOF\n)`]) {
      expect(verdict(cmd).deny, cmd).toBe(true)
    }
  })

  it('L-4 (CYBERED NO-GO 42926, pin): `xargs` alone (no other shell/interpreter word present) keeps a heredoc body visible', () => {
    // Every shaped case cybered measured already contains a shell name alongside xargs (e.g.
    // `xargs -I{} bash -c {} <<'EOF'`), so xargs itself is unpinned by those cases -- removing it
    // from the executing-word list flips nothing in this file (measured). This direct
    // stripHeredocBodies pin isolates xargs's own effect per Fix-Direction 42927's explicit list.
    const RUNS = 'crontab -r; at now'
    expect(stripHeredocBodies(`xargs cat <<'EOF'\n${RUNS}\nEOF`)).toContain(RUNS)
  })

  it('L-5 (CYBERED NO-GO 42926, pin): `eval` alone, and the standalone `.` builtin, keep a heredoc body visible', () => {
    // Same reasoning as L-4: cybered's own shapes never isolate eval or `.` on their own (the
    // proc-sub shapes already contain bash/source). Direct pins per Fix-Direction 42927's list.
    const RUNS = 'crontab -r; at now'
    expect(stripHeredocBodies(`eval cat <<'EOF'\n${RUNS}\nEOF`)).toContain(RUNS)
    expect(stripHeredocBodies(`. <(cat <<'EOF'\n${RUNS}\nEOF\n)`)).toContain(RUNS)
  })

  it('L-3 (CYBERED NO-GO 42926): sed/awk now count as executing tokens -- stripHeredocBodies keeps the body visible instead of blanking it', () => {
    // sed/awk can run code via -e/system(), so Fix-Direction 42927 lists them as executing tokens
    // for the whole-command scan: a heredoc piped into either stays VISIBLE now (develop's deny
    // path can at least see the text), instead of being blanked as if they were plain data sinks.
    // Whether the recursive shell-code scanner itself then recognises sed/awk as a shell -- and so
    // denies -- is a SEPARATE, pre-existing gap cybered named as not caused by this card (develop
    // already allows it, L-3 "no regression"); not fixed here.
    const RUNS = 'crontab -r; at now'
    expect(stripHeredocBodies(`cat <<'EOF' | sed e\n${RUNS}\nEOF`)).toContain(RUNS)
    expect(stripHeredocBodies(`cat <<'EOF' | awk '{system($0)}'\n${RUNS}\nEOF`)).toContain(RUNS)
  })

  it('L-1 (CYBERED NO-GO 42911): the owner exemption keeps a heredoc body visible for owners the gateDecision-level R-4 control cannot isolate', () => {
    // The existing R-4 control pins bash/sh owners, but those bodies (crontab -r / at now) are
    // ALSO caught independently by the recursive shell-code scan, so a mutant that disabled
    // heredocOwnerRunsBody entirely would still pass that test (measured). This pins the function
    // directly via stripHeredocBodies' own contract, the same way governance-gates.test.ts already
    // does for bash/sh/ssh/python/docker exec -- so a regression here fails loudly in THIS card's
    // own file, not only in a sibling test file.
    const RUNS = 'crontab -r; at now'
    expect(stripHeredocBodies(`ssh box <<'EOF'\n${RUNS}\nEOF`)).toContain(RUNS)
    expect(stripHeredocBodies(`sudo bash <<'EOF'\n${RUNS}\nEOF`)).toContain(RUNS)
  })
})
