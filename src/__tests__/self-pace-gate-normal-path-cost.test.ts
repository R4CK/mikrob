// Card 29206a91 round 3 (MikroB DECISION 40887, item 2): an ABSOLUTE micro-benchmark ceiling on
// the per-call cost of gateDecision() on ORDINARY commands, so a future regression that makes
// this hook noticeably slower for every Bash call in the fleet is caught even if the relative
// multiplier against develop stays flat (a ratio-only guard would miss "everything got 10x
// slower together"; an absolute-only guard would miss "this got quadratically worse on an
// attack shape but barely moves on ordinary input" -- this file is the absolute half, the
// oversize-failclosed.test.ts linearity assert is the ratio half, and backend's own one-off
// measurement in inter-agent msg 27143/kanban comment 40886 established the baseline this
// ceiling is set against).
//
// Baseline (backend, 3 runs + an order-swap control, interleaved per-command, JIT-warmed): this
// branch's self-pace-gate.mjs averaged 0.175-0.181ms/call on these 10 shapes, develop averaged
// 0.061-0.063ms/call (2.8-3.1x relative). MikroB accepted the absolute delta (~0.12ms against a
// Bash tool call that itself costs hundreds of ms) and set a ceiling with about 3x headroom over
// today's figure, not a ratio against develop -- so a future regression on THIS branch alone
// (without needing a second develop checkout to compare against) still trips this guard.
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

const decide = (command: string): { deny: boolean; reason?: string } =>
  gateDecision('Bash', { command }) as { deny: boolean; reason?: string }

// The same 10 everyday shapes backend measured in kanban comment 40886 -- no attack filler, no
// oversize input, just the commands a dev agent runs constantly.
const NORMAL_COMMANDS = [
  'ls -la',
  'git status',
  'npm test',
  'npm run build',
  'grep -rn "foo" src/ | head -20',
  'curl -sS https://example.com/api/v1/resource?id=123',
  'docker run --rm -v /app:/app -w /app node:20 npm ci',
  'find . -name "*.test.ts" -exec cat {} \\;',
  'echo "hello world" | tee /tmp/out.txt',
  'pip install -r requirements.txt',
]

describe('normal-path per-call cost stays under an absolute ceiling (card 29206a91 round 3)', () => {
  it('average decide() cost on 10 everyday command shapes is under 0.5ms/call', () => {
    // JIT warm-up: the first handful of calls into a freshly-loaded module are noticeably
    // slower (no inline caches yet), and this guard is about steady-state cost, not cold start.
    for (let i = 0; i < 20; i++) {
      for (const cmd of NORMAL_COMMANDS) decide(cmd)
    }

    const ROUNDS = 100
    const t0 = process.hrtime.bigint()
    for (let r = 0; r < ROUNDS; r++) {
      for (const cmd of NORMAL_COMMANDS) decide(cmd)
    }
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
    const perCallMs = elapsedMs / (ROUNDS * NORMAL_COMMANDS.length)

    // ~3x headroom over the 0.175-0.181ms/call backend measured on this branch (comment 40886),
    // so ordinary machine/load variance does not false-fail this, but a future ~3x-or-worse
    // regression on top of today's cost does.
    expect(perCallMs, `${perCallMs.toFixed(4)}ms/call average over ${ROUNDS * NORMAL_COMMANDS.length} calls`)
      .toBeLessThan(0.5)
  })

  it('none of the 10 everyday shapes are denied -- a slow-but-wrong verdict would not be caught above', () => {
    for (const cmd of NORMAL_COMMANDS) {
      expect(decide(cmd).deny, `"${cmd}" should not be denied`).toBe(false)
    }
  })
})
