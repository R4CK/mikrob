// Card fa5ef179 -- the governance gate could be bypassed by INPUT SIZE ALONE.
//
// Cybersec measured it while gating f16b3165 and correctly called it pre-existing: the gate reached
// the right DENY, but at 96 KB it took 10.36 s and at 130 KB 19.54 s, while the hook is registered
// with `timeout: 10` and the caller treats a timed-out hook as NON-blocking. So a large inert filler
// pushed the evaluation past the deadline and the real payload was allowed unexamined.
//
// TWO SEPARATE THINGS ARE FIXED HERE, and the distinction matters for what these tests pin:
//   1. the CAUSE -- an accidental quadratic in the path-prefix pattern (`(?:\S*\/)?` scanning to
//      end-of-input at every position on space-free text). Removing it is what closes the bypass.
//   2. a BACKSTOP -- a fail-closed size ceiling, so that if some future pattern reintroduces an
//      amplification, the input an attacker may feed it is bounded. It denies rather than allowing,
//      which is the opposite of what the timeout does.
//
// The root cause BELOW both of these -- that a timed-out governance hook fails OPEN at all -- is a
// fleet-wide behaviour change and is Peti's call, raised separately. These tests deliberately do not
// assume it changes.
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

const SCHED = 'cron' + 'tab -'
const GATE = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'scripts', 'self-pace-gate.mjs')

// The reported attack shape: inert filler with no whitespace, then a real scheduler call.
const attack = (segments: number): string => ':|'.repeat(segments) + ':;' + SCHED

const decide = (command: string): { deny: boolean; reason?: string } =>
  gateDecision('Bash', { command }) as { deny: boolean; reason?: string }

describe('the reported bypass: a large inert filler must not outrun the hook deadline', () => {
  // Card 29206a91 round 3 (MikroB DECISION 40887, after backend's own normal-path measurement and
  // CYBERSEC/CYBERED's independent confirmation): the upstream self-pace-gate.mjs port this card
  // carries (foldName/NFKC, new SECURITY_TABLES, the case/in/esac state machine in
  // substitutionInCommandPosition) costs ~0.12ms more per call than develop on ordinary commands
  // (2.8-3.1x relative, measured interleaved with an order-swap control -- see
  // self-pace-gate-normal-path-cost.test.ts below) and 2.1-2.9x on this test's own adversarial
  // filler shape (cybered 40889 F-1(e): 150/260/395/529ms at 16k/32k/48k/65k segments on the tip
  // vs 70/92/144/187ms on develop). MikroB accepted the absolute cost (0.12ms against a Bash tool
  // call that itself costs hundreds of ms) because the relative multiplier alone, without the
  // absolute figure, is not a meaningful ceiling -- and ordered the 5s/15-round wall-clock BUDGET
  // (an artifact of vitest's own 5000ms default test timeout, not a deliberate security bound)
  // replaced by (a) the ratio-based linearity assert below, unchanged, which is what actually
  // prevents the bypass (a fast machine can meet an absolute bound while still being quadratic),
  // and (b) the REAL deadline this backstop exists to beat: the hook's registered 10s timeout,
  // not an arbitrary tighter number. The fail-closed verdict itself (DENY on this input) is never
  // loosened by this change.
  it.each([
    ['48k segments (~96KB, measured 10.36s before the original fix)', 48000],
    ['65k segments (~130KB, measured 19.54s before the original fix)', 65000],
  ])('%s still DENIES, and fast enough to matter', (_name, segments) => {
    const cmd = attack(segments)
    const t0 = Date.now()
    const verdict = decide(cmd)
    const elapsed = Date.now() - t0
    // The verdict was always correct -- it just arrived too late to be applied.
    expect(verdict.deny, 'the gate must still reach DENY on this input').toBe(true)
    // The registered hook timeout is 10s and the caller treats a timed-out hook as NON-blocking
    // (fails OPEN) -- that is the actual deadline this backstop exists to beat, not a tighter
    // number picked for margin. The scaling assertion below stays the real regression guard -- it
    // is ratio-based, so it is insensitive to a machine's (or a dependency's) absolute speed.
    expect(elapsed, `took ${elapsed}ms; the hook timeout is 10000ms and the caller fails OPEN`).toBeLessThan(10000)
  }, 15000)

  // card ea7e0492: a single Date.now() sample is noisy under scheduler/GC jitter (observed flaky in
  // the full fleet-test run, stable in isolation, reproduced here under artificial CPU contention).
  // Measuring all trials of one size, then all of the other, is not enough: a contention burst that
  // happens to land during the second size's whole phase inflates every one of its trials while the
  // first size's trials (measured earlier) dodge it -- a differential, not just per-sample, bias.
  // INTERLEAVING each small/large pair keeps both sizes exposed to the same moment-to-moment load, so
  // a transient burst skews one paired round, not one size's entire measurement window; taking the
  // min across rounds then discards that round without dragging the other size's minimum down with it.
  const measureInterleaved = (small: string, large: string, rounds = 15): { ms1: number; ms2: number } => {
    let bestSmall = Infinity
    let bestLarge = Infinity
    for (let i = 0; i < rounds; i++) {
      let t = Date.now(); decide(small); bestSmall = Math.min(bestSmall, Date.now() - t)
      t = Date.now(); decide(large); bestLarge = Math.min(bestLarge, Date.now() - t)
    }
    return { ms1: Math.max(1, bestSmall), ms2: Math.max(1, bestLarge) }
  }

  it('scales roughly LINEARLY, which is the property that actually prevents the bypass', () => {
    // A time bound alone can be met by a fast machine while the shape is still quadratic. Doubling
    // the input must not quadruple the work: measured 4x per doubling before the fix, ~2x after.
    // card 29206a91 round 3: this test's own 15-round measurement loop (30 decide() calls on this
    // branch's slower-per-call code) is what was tripping vitest's default 5000ms test timeout --
    // not this ratio assertion, which stays unchanged and is the real regression guard. Given an
    // explicit, generous timeout instead of silently relying on the 5000ms default.
    const { ms1, ms2 } = measureInterleaved(attack(16000), attack(32000))
    expect(ms2 / ms1, `doubling the input multiplied the work by ${(ms2 / ms1).toFixed(1)}x`).toBeLessThan(3)
  }, 20000)
})

describe('the fail-closed size ceiling (the backstop)', () => {
  it('DENIES a command larger than the ceiling instead of examining it', () => {
    const verdict = decide('echo ' + 'a'.repeat(1048600))
    expect(verdict.deny).toBe(true)
    // The reason is what lets the hook explain itself; a size refusal reported as a self-pace
    // violation would send the reader after the wrong bug.
    expect(verdict.reason).toBe('oversized')
  })

  it('leaves everything below the ceiling completely untouched', () => {
    expect(decide('echo ' + 'a'.repeat(1048500)).deny).toBe(false)
    expect(decide('ls -la').deny).toBe(false)
    expect(decide(`curl -sS -d @- http://x <<'J'\n${SCHED}\nJ`).deny).toBe(false)
    // ...and a real invocation under the ceiling is still caught on its merits, not its size.
    expect(decide(SCHED).deny).toBe(true)
  })

  it('measures BYTES, not UTF-16 units, because the work being bounded is over bytes', () => {
    // A 3-byte-per-character string is over the ceiling well before its String.length is.
    const multibyte = 'echo ' + 'é'.repeat(600000) // 2 bytes each -> ~1.2MB
    expect(decide(multibyte).reason).toBe('oversized')
  })
})

describe('the LIVE hook, not just the exported function', () => {
  it('emits a real deny envelope with an actionable message for an oversized command', () => {
    // deny() exits 0 and signals through a JSON envelope on stdout, so an exit-code check would
    // report every case as allowed. Read the envelope.
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo ' + 'a'.repeat(1048600) } })
    const out = execFileSync(process.execPath, [GATE], { input: payload, encoding: 'utf-8' })
    const parsed = JSON.parse(out) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny')
    const reason = parsed.hookSpecificOutput?.permissionDecisionReason ?? ''
    // Rule 12: the message must say what happened and what to do instead, not just refuse.
    expect(reason).toContain('Tul nagy')
    expect(reason.toLowerCase()).toContain('fajlba')
  })
})

describe('the path-prefix narrowing changed performance, NOT detection', () => {
  // The fix replaced `(?:\S*\/)?` with a bounded class. A narrower class matches fewer things and
  // could therefore deny LESS -- the direction that opens holes -- so every path spelling an
  // invocation can wear is pinned here. A 180-shape before/after sweep showed zero verdict changes
  // in either direction; these are the representative cases.
  it.each([
    ['bare', SCHED],
    ['absolute path', `/usr/bin/${SCHED}`],
    ['relative path', `./tools/${SCHED}`],
    ['inside an absolute-path shell wrapper', `/usr/local/bin/bash -c "${SCHED}"`],
    ['inside a relative-path shell wrapper', `./tools/sh -c '${SCHED}'`],
    ['piped into an absolute-path shell', `echo "${SCHED}" | /usr/local/bin/bash`],
    ['here-string into an absolute-path shell', `/usr/bin/bash <<< "${SCHED}"`],
    ['process substitution into an absolute-path shell', `/usr/local/bin/bash <(echo "${SCHED}")`],
  ])('still denies: %s', (_name, cmd) => {
    expect(decide(cmd).deny).toBe(true)
  })

  it.each([
    ['reading form with an absolute path', '/usr/bin/cron' + 'tab -l'],
    ['neutral absolute-path wrapper', '/usr/local/bin/bash -c "echo hi"'],
    ['legit payload through an absolute-path curl', `/usr/bin/curl -sS -d @- http://x <<'J'\n${SCHED}\nJ`],
  ])('still allows: %s', (_name, cmd) => {
    expect(decide(cmd).deny).toBe(false)
  })
})

describe('an escaped separator in a path is a literal character, not a boundary (Cybered NO-GO, round 3)', () => {
  // The narrowed class from the describe block above was a plain negated char class, with no
  // escape awareness: `[^\s|;&<>()]*`. Inside an unquoted bash word, though, `\<` and `\>` (and the
  // rest) ARE ordinary characters, not separators -- the backslash consumes them. Cybered proved it
  // live: `bash -c '/tmp/a\<b/crontab -r'` runs the binary from a directory literally named `a<b`,
  // while the plain char class stopped scanning right at the escaped `<` and named an earlier,
  // curl/git-shaped sibling as the owner instead -- exactly the class this file's own comment above
  // said could not happen ("cannot appear ... in an unquoted command path"), true only for the
  // unescaped form.
  const SCHED_BIN = SCHED.split(' ')[0]

  it.each([
    ['escaped <', `/tmp/a\\<b/${SCHED_BIN} -r`],
    ['escaped >', `/tmp/a\\>b/${SCHED_BIN} -r`],
    ['escaped < before a shell name (bash -c)', `/tmp/a\\<b/bash -c "${SCHED}"`],
    ['escaped < before a shell name (pipe)', `echo "${SCHED}" | /tmp/a\\<b/bash`],
  ])('still denies: %s', (_name, cmd) => {
    expect(decide(cmd).deny).toBe(true)
  })

  it('control: a plain path with a literal X in the same position is unaffected', () => {
    expect(decide(`/tmp/aXb/${SCHED_BIN} -r`).deny).toBe(true)
  })

  it('control: an escaped separator in a NEUTRAL path stays allowed', () => {
    expect(decide('/tmp/a\\<b/echo -r').deny).toBe(false)
  })

  it('the escape-aware class does not reopen the quadratic it was built to close', () => {
    // `(?:\\.|[^...])*` consumes an escaped pair as one unit rather than backtracking into it, so a
    // long escape-free run still matches in one pass -- the original attack shape (no backslashes at
    // all) must stay linear.
    const filler = ':|'.repeat(65000)
    const cmd = filler + ':;' + SCHED
    const t0 = Date.now()
    expect(decide(cmd).deny).toBe(true)
    expect(Date.now() - t0).toBeLessThan(5000)
  })
})
