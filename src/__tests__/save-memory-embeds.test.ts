// saveMemory must vectorise on WRITE, like saveAgentMemory (card f27c999b, B-wave 4/6).
//
// The two writers had drifted: saveAgentMemory generated an embedding, saveMemory did not, so a row
// written through the second path reached semantic search only once backfillEmbeddings() ran -- and
// that runs at STARTUP (index.ts), not on a timer. The nightly daily-log digest is written through
// saveMemory, so its row was unsearchable until the next restart.
//
// MEASURED, and it corrects the note that asked for this fix: 0 of 1509 rows on the live install are
// unvectorised, including all 20 digest rows. The backfill works. What was wrong was the WINDOW and
// the dependency on a sweep nobody schedules -- not a permanent hole. Saying it the stronger way
// would have sent the next reader looking for missing rows that are not missing.
//
// Asserted on the SOURCE rather than by writing to a database: the embedding call is fire-and-forget
// (deliberately -- a memory write must not wait on Ollama), so a behavioural test would race it, and
// mocking the generator would only prove the mock was called.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const DB_TS = readFileSync(join(import.meta.dirname, '..', 'db.ts'), 'utf-8')

/** The body of one exported function, from its signature to the next top-level `export`. */
function functionBody(name: string): string {
  const start = DB_TS.indexOf(`export function ${name}(`)
  expect(start, `${name} not found in db.ts`).toBeGreaterThan(-1)
  const next = DB_TS.indexOf('\nexport ', start + 1)
  return DB_TS.slice(start, next > start ? next : undefined)
}

/** Same as functionBody, but for a module-private (non-exported) top-level function. */
function privateFunctionBody(name: string): string {
  const start = DB_TS.indexOf(`function ${name}(`)
  expect(start, `${name} not found in db.ts`).toBeGreaterThan(-1)
  const next = DB_TS.indexOf('\n}', start)
  expect(next, `${name} body never closes`).toBeGreaterThan(start)
  return DB_TS.slice(start, next)
}

describe('both memory writers vectorise on write', () => {
  // Upstream #2168 (embedding_model stamped per row) + #2124 (retract/supersede): saveAgentMemory
  // now shares its embed-and-write step with backfillEmbeddings via scheduleEmbedding() instead of
  // inlining it, and every embedding UPDATE also stamps embedding_model and guards against writing
  // a stale vector over a row edited in between (AND content = ? AND keywords IS ?). saveMemory
  // still inlines its own call. Either shape counts, as long as a real UPDATE lands somewhere in
  // the call chain.
  const EMBEDDING_UPDATE_RX = /UPDATE memories SET embedding = \?, embedding_model = \? WHERE id = \?/
  it.each(['saveMemory', 'saveAgentMemory'])('%s generates an embedding', (fn) => {
    const body = functionBody(fn)
    const delegates = /\bscheduleEmbedding\(/.test(body)
    expect(body).toMatch(delegates ? /\bscheduleEmbedding\(/ : /\bgenerateEmbedding\(/)
    const embedPath = delegates ? privateFunctionBody('scheduleEmbedding') : body
    if (delegates) expect(embedPath).toMatch(/\bgenerateEmbedding\(/)
    expect(embedPath).toMatch(EMBEDDING_UPDATE_RX)
  })

  it.each(['saveMemory', 'saveAgentMemory'])('%s captures lastInsertRowid to update the right row', (fn) => {
    // Without the id the UPDATE has nothing to target, and an embedding written against the wrong
    // row is worse than none: it makes an unrelated memory match a query it has nothing to do with.
    const body = functionBody(fn)
    expect(body).toContain('lastInsertRowid')
  })

  it.each(['saveMemory', 'saveAgentMemory'])('%s does not let an embedding failure break the write', (fn) => {
    // Fire-and-forget on purpose: Ollama being down must cost the vector, never the memory.
    expect(functionBody(fn)).toMatch(/\.catch\(\(\)\s*=>\s*\{?\s*\}?\)/)
  })

  it('the startup backfill still exists -- this fix narrows the window, it does not replace it', () => {
    // Rows written before this change, and any write whose embedding call failed, still depend on
    // backfillEmbeddings(). Removing it while calling this "fixed" would strand exactly those.
    // Upstream #2168: the backfill now also re-embeds a row whose embedding_model is stale (a
    // model switch) and skips a retracted row (#2124) -- same WHERE clause, wider condition.
    expect(DB_TS).toContain('export async function backfillEmbeddings()')
    expect(DB_TS).toContain('SELECT id, content, keywords FROM memories WHERE (embedding IS NULL OR (embedding_model IS NOT NULL AND embedding_model != ?)) AND retracted_at IS NULL')
  })
})
