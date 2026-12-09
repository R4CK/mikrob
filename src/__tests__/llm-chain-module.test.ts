// Card 133a9ec2 -- contract-first FE client for the not-yet-live GET /api/llm/chain (Pair-BE
// 954a6a93). Only the pure summing function is tested here (no network, no DOM) -- the proposed
// contract itself lives as a comment on 954a6a93 (comment 37917), not as a runtime demo fallback
// anywhere in product code (Kodminosegi 13): the mock shape used below exists ONLY in this test.
import { describe, it, expect, beforeAll } from 'vitest'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WEB = join(__dirname, '../../web')

type Stage = { stage: string; calls: number; ok?: number }
type SourceBucket = { calls: number; ok: number; error: number }
type Win = {
  llmChainTotals: (stages: Stage[]) => { local: number; online: number }
  llmChainBySource: (stages: Stage[]) => { local: SourceBucket; freellm: SourceBucket; online: SourceBucket }
}

let win: Win
beforeAll(async () => {
  const g = globalThis as unknown as { window: Record<string, unknown> }
  g.window ||= {}
  await import(/* @vite-ignore */ join(WEB, 'app-llm-chain.js') as string)
  win = g.window as unknown as Win
})

describe('the module is importable without a DOM', () => {
  it('exposes the pure helper', () => {
    expect(typeof win.llmChainTotals).toBe('function')
  })
})

describe('llmChainTotals -- local+freellm vs online split for the slider summary', () => {
  it('buckets local and freellm together, online separately', () => {
    const stages = [
      { stage: 'local', calls: 10 },
      { stage: 'freellm', calls: 5 },
      { stage: 'online', calls: 3 },
    ]
    expect(win.llmChainTotals(stages)).toEqual({ local: 15, online: 3 })
  })

  it('treats a missing stage as zero, not an error (pre-freellm-first-live contract)', () => {
    const stages = [{ stage: 'local', calls: 7 }, { stage: 'online', calls: 2 }]
    expect(win.llmChainTotals(stages)).toEqual({ local: 7, online: 2 })
  })

  it('is safe against a non-array or malformed input -- returns all zeros, never throws', () => {
    expect(win.llmChainTotals(undefined as unknown as Stage[])).toEqual({ local: 0, online: 0 })
    expect(win.llmChainTotals([{ stage: 'local', calls: NaN } as unknown as Stage])).toEqual({ local: 0, online: 0 })
  })

  it('returns zero for an empty stages array (the honest "nothing measured yet" state)', () => {
    expect(win.llmChainTotals([])).toEqual({ local: 0, online: 0 })
  })
})

describe('llmChainBySource -- local, freellm and online kept separate with ok/error counts, for the overview tile (card 9aeac76f)', () => {
  it('exposes the helper', () => {
    expect(typeof win.llmChainBySource).toBe('function')
  })

  it('keeps local, freellm and online as three distinct buckets, each with its own ok/error split', () => {
    const stages = [
      { stage: 'local', calls: 10, ok: 9 },
      { stage: 'freellm', calls: 5, ok: 5 },
      { stage: 'online', calls: 3, ok: 2 },
    ]
    expect(win.llmChainBySource(stages)).toEqual({
      local: { calls: 10, ok: 9, error: 1 },
      freellm: { calls: 5, ok: 5, error: 0 },
      online: { calls: 3, ok: 2, error: 1 },
    })
  })

  it('treats a missing stage as an honest all-zero bucket, not an error', () => {
    const stages = [{ stage: 'local', calls: 7, ok: 7 }]
    expect(win.llmChainBySource(stages)).toEqual({
      local: { calls: 7, ok: 7, error: 0 },
      freellm: { calls: 0, ok: 0, error: 0 },
      online: { calls: 0, ok: 0, error: 0 },
    })
  })

  it('is safe against a non-array or malformed input -- returns all zeros, never throws', () => {
    const allZero = { calls: 0, ok: 0, error: 0 }
    expect(win.llmChainBySource(undefined as unknown as Stage[])).toEqual({ local: allZero, freellm: allZero, online: allZero })
    expect(win.llmChainBySource([{ stage: 'local', calls: NaN, ok: NaN } as unknown as Stage])).toEqual({ local: allZero, freellm: allZero, online: allZero })
  })

  it('never reports a negative error count even if ok is reported greater than calls', () => {
    const stages = [{ stage: 'local', calls: 3, ok: 5 }]
    expect(win.llmChainBySource(stages).local).toEqual({ calls: 3, ok: 5, error: 0 })
  })
})
