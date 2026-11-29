import { describe, it, expect, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrate, upsertNode, upsertEdge, upsertAnchor } from '../kg/store.js'
import { buildForCardPackage } from '../kg/for-card.js'

vi.mock('../db.js', async () => {
  const actual = await vi.importActual<typeof import('../db.js')>('../db.js')
  return {
    ...actual,
    generateEmbedding: vi.fn(async () => null),
    getKanbanCard: vi.fn((id: string) => {
      if (id === 'cardA') {
        return { id: 'cardA', title: 'Fix hybridSearch guard', description: 'touches src/db.ts', project: 'MikroB' }
      }
      return undefined
    }),
  }
})

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  migrate(db)
  return db
}

describe('buildForCardPackage (MT-07 dispatch package, EK-MT-6)', () => {
  it('unknown cardId returns 200-shape (empty arrays), never throws', async () => {
    const db = freshDb()
    const pkg = await buildForCardPackage(db, 'does-not-exist')
    expect(pkg.solutions).toEqual([])
    expect(pkg.known_pitfalls).toEqual([])
    expect(pkg.decisions).toEqual([])
    expect(pkg.cross_project_refs).toEqual([])
    db.close()
  })

  it('EK-MT-6: a known pitfall anchored on a file the card mentions is included', async () => {
    const db = freshDb()
    upsertNode(db, {
      id: 'finding:1', type: 'finding', project: 'mikrob', title: 'QA FAIL',
      body: 'regression on hybridSearch', source_ref: 'kanban_verdicts:1', gate_sha: 'deadbee',
      extractor: 'manual', status: 'active',
    })
    upsertAnchor(db, { node_id: 'finding:1', repo: 'marveen', path: 'src/db.ts', sha: 'deadbee' })
    const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
    expect(pkg.known_pitfalls.map((e) => e.card_id)).toContain('finding:1')
    const entry = pkg.known_pitfalls.find((e) => e.card_id === 'finding:1')!
    expect(entry.verdict).toBe('QA FAIL')
    expect(entry.gate_sha).toBe('deadbee')
    // Card 5ecf6133 (CYBERSEC/CYBERED: "an agent gets sol:3a7c...:0 with nothing that says what it
    // is"): the node's own title must reach the package so the id is actually usable.
    expect(entry.title).toBe('QA FAIL')
    db.close()
  })

  it('a node with no gate_sha never leaks body/snippet free text, even with KG_INJECT_TEXT on (F1 contract, narrowed by card dbd2e272)', async () => {
    const prev = process.env.KG_INJECT_TEXT
    process.env.KG_INJECT_TEXT = 'on'
    const db = freshDb()
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
      body: 'SECRET PROSE THAT MUST NOT LEAK', source_ref: 'kanban_comments:1', extractor: 'manual',
      status: 'active',
    })
    const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
    const serialized = JSON.stringify(pkg)
    expect(serialized).not.toContain('SECRET PROSE')
    db.close()
    process.env.KG_INJECT_TEXT = prev
  })

  // --- card dbd2e272: body/snippet text now CAN leave the package, but only for a node whose
  // source verdict is confirmed (status 'active', set by capture-pipeline.ts only on AGREE +
  // card done) AND whose gate_sha is a real, LANDED commit (card_landings.work_sha match) AND
  // only when KG_INJECT_TEXT=on. Any one of those missing -> no `text` field, same as before.
  describe('text field (KG_INJECT_TEXT, Kesz-ha 1-4 of card dbd2e272)', () => {
    function withLandingsTable(db: Database.Database): void {
      db.exec(`CREATE TABLE IF NOT EXISTS card_landings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, work_sha TEXT NOT NULL,
        merge_sha TEXT NOT NULL, repo TEXT NOT NULL, landed_at INTEGER NOT NULL, landed_by TEXT NOT NULL
      )`)
    }
    function recordLanding(db: Database.Database, workSha: string): void {
      db.prepare(
        `INSERT INTO card_landings (card_id, work_sha, merge_sha, repo, landed_at, landed_by)
         VALUES ('cardA', ?, '1111111111111111111111111111111111111111', 'marveen', 0, 'test')`,
      ).run(workSha)
    }
    const LANDED_SHA = 'a'.repeat(40)

    it('status active + landed gate_sha + flag on -> text is present, capped, from body', async () => {
      const prev = process.env.KG_INJECT_TEXT
      process.env.KG_INJECT_TEXT = 'on'
      const db = freshDb()
      withLandingsTable(db)
      recordLanding(db, LANDED_SHA)
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'the actual fix substance', source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'active',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
      const entry = pkg.solutions.find((e) => e.card_id === 'sol:1')!
      expect(entry.text).toBe('the actual fix substance')
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })

    it('status draft never gets text, even with a landed gate_sha and flag on (drafts never)', async () => {
      const prev = process.env.KG_INJECT_TEXT
      process.env.KG_INJECT_TEXT = 'on'
      const db = freshDb()
      withLandingsTable(db)
      recordLanding(db, LANDED_SHA)
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'unconfirmed draft prose', source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'draft',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0, k: 5 })
      expect(JSON.stringify(pkg)).not.toContain('unconfirmed draft prose')
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })

    // hybridKgSearch itself only ever surfaces 'active'/'stale' nodes (SEARCHABLE_STATUSES in
    // search.ts) -- a 'draft' node above never even reaches toEntry(), so the test above alone
    // does not exercise THIS module's own status check. A 'stale' node does reach toEntry, so it
    // is the one case that actually pins textFor()'s `status !== 'active'` gate.
    it('status stale never gets text either, even though search surfaces it (only active is confirmed)', async () => {
      const prev = process.env.KG_INJECT_TEXT
      process.env.KG_INJECT_TEXT = 'on'
      const db = freshDb()
      withLandingsTable(db)
      recordLanding(db, LANDED_SHA)
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'stale prose', source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'stale',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
      expect(JSON.stringify(pkg)).not.toContain('stale prose')
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })

    it('status active + gate_sha set but NOT in card_landings -> no text (unlanded, fail closed)', async () => {
      const prev = process.env.KG_INJECT_TEXT
      process.env.KG_INJECT_TEXT = 'on'
      const db = freshDb()
      withLandingsTable(db)
      // deliberately no recordLanding() call -- gate_sha is real-shaped but never landed
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'unlanded prose', source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'active',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
      expect(JSON.stringify(pkg)).not.toContain('unlanded prose')
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })

    it('status active + landed gate_sha, but KG_INJECT_TEXT unset/off -> no text field at all (flag default off)', async () => {
      const prev = process.env.KG_INJECT_TEXT
      delete process.env.KG_INJECT_TEXT
      const db = freshDb()
      withLandingsTable(db)
      recordLanding(db, LANDED_SHA)
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'flag-off prose', source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'active',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
      const entry = pkg.solutions.find((e) => e.card_id === 'sol:1')!
      expect(entry.text).toBeUndefined()
      expect(JSON.stringify(pkg)).not.toContain('flag-off prose')
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })

    it('text is capped to the per-entry budget, not the whole body', async () => {
      const prev = process.env.KG_INJECT_TEXT
      process.env.KG_INJECT_TEXT = 'on'
      const db = freshDb()
      withLandingsTable(db)
      recordLanding(db, LANDED_SHA)
      upsertNode(db, {
        id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
        body: 'y'.repeat(2000), source_ref: 'kanban_comments:1', gate_sha: LANDED_SHA,
        extractor: 'manual', status: 'active',
      })
      const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
      const entry = pkg.solutions.find((e) => e.card_id === 'sol:1')!
      expect(entry.text!.length).toBeLessThan(600)
      db.close()
      process.env.KG_INJECT_TEXT = prev
    })
  })

  it('cross_project_refs only carries card_id + error_class, never body', async () => {
    const db = freshDb()
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'mikrob', title: 'Fix hybridSearch guard',
      source_ref: 'kanban_comments:1', extractor: 'manual', status: 'active',
    })
    upsertNode(db, {
      id: 'sol:foreign', type: 'solution', project: 'mopsion', title: 'Similar fix elsewhere',
      body: 'MOPSION SECRET PROSE', source_ref: 'kanban_comments:2', extractor: 'manual', status: 'active',
    })
    upsertEdge(db, { src: 'sol:1', dst: 'sol:foreign', rel: 'similar_to', source: 'test' })
    const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0 })
    expect(pkg.cross_project_refs.length).toBeGreaterThan(0)
    expect(JSON.stringify(pkg.cross_project_refs)).not.toContain('MOPSION SECRET PROSE')
    expect(Object.keys(pkg.cross_project_refs[0]!).sort()).toEqual(['card_id', 'error_class'])
    db.close()
  })

  it('truncates to maxChars, dropping decisions before solutions, and flags truncated', async () => {
    const db = freshDb()
    const bigBody = 'x'.repeat(400)
    for (let i = 0; i < 5; i++) {
      upsertNode(db, {
        id: `sol:${i}`, type: 'solution', project: 'mikrob', title: `Fix hybridSearch guard ${i}`,
        body: bigBody, source_ref: `kanban_comments:${i}`, extractor: 'manual', status: 'active',
      })
      upsertNode(db, {
        id: `dec:${i}`, type: 'decision', project: 'mikrob', title: `hybridSearch decision ${i}`,
        body: bigBody, source_ref: `DECISIONS.md:${i}`, extractor: 'manual', status: 'active',
      })
    }
    const pkg = await buildForCardPackage(db, 'cardA', { minScore: 0, k: 5, maxChars: 500 })
    expect(pkg.meta.truncated).toBe(true)
    expect(JSON.stringify(pkg).length).toBeLessThanOrEqual(500 + 200) // small slack: one pop can overshoot slightly before the next check
    expect(pkg.decisions.length).toBeLessThan(5)
    db.close()
  })
})
