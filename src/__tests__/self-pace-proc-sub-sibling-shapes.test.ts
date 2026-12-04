import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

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
})
