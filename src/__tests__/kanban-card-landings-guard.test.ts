// Card 339ad171 (F2.2, Feladat 471d0fdc): the done-guard reading card_landings, warn-only first.
// Kesz-ha: LANDING_GUARD=warn|enforce|off (default warn); tests for missing row, a row that does
// NOT name the gated sha ("non-ancestor sha" in the card's own wording), and the "Landing: n/a"
// exemption; force:true by mikrob still possible (audited by the existing write path, not by
// this guard).
import { describe, it, expect, beforeEach, vi } from 'vitest'

interface Card {
  id: string
  project: string | null
  description: string | null
}
interface Comment {
  author: string
  content: string
}

let card: Card | undefined
let comments: Comment[] = []
let landings: Array<{ card_id: string; work_sha: string; merge_sha: string }> = []
const addedComments: Array<{ cardId: string; author: string; content: string }> = []

vi.mock('../db.js', () => ({
  getKanbanCard: (id: string) => {
    if (id === 'throws') throw new Error('db unavailable')
    return card && card.id === id ? card : undefined
  },
  getKanbanComments: () => comments,
  listCardLandings: (cardId: string) => landings.filter((l) => l.card_id === cardId),
  addKanbanComment: (cardId: string, author: string, content: string) => {
    addedComments.push({ cardId, author, content })
    comments = [...comments, { author, content }]
  },
}))
vi.mock('../kanban-force-actors.js', () => ({
  isForceActor: (force: boolean) => force === true,
}))
vi.mock('../web/kanban-landed-guard.js', () => ({
  PROJECT_REPOS: {
    marveen: { root: '/x', mainRef: 'origin/develop' },
    mopsion: { root: '/y', mainRef: 'origin/main' },
    cleancore: { root: '/y', mainRef: 'origin/main' },
  },
  NO_REPO_PROJECTS: new Set(['', 'ingatlan']),
  GENERATED_COMMENT_AUTHORS: new Set(['local-llm', 'gate-pretriage', 'gemini-orch-review']),
}))
vi.mock('../web/kanban-gate-completeness-guard.js', () => ({
  GATE_AGENT_NAMES: new Set(['qa', 'qa2', 'cybersec', 'cybersec2', 'cybered']),
  // Stand-in for the real anchoredGateVerdict (kanban-gate-completeness-guard.ts), kept aligned
  // with its actual regex (CYBERSEC NO-GO 40795, L-3): the WHITEHAT/REDHAT aliases and the
  // (?![-\w]) outcome boundary -- not a bare \b -- so "GO-WITH-CONDITIONS" is correctly NOT "GO"
  // here either. See the unmocked L-3 test below for a control against the real implementation.
  anchoredGateVerdict: (content: string) => {
    const body = content.replace(/^(?:[ \t]*Gate-SHA\s*:[^\n]*\n|[ \t]*\n)*/i, '')
    const m =
      /^\s*(?:REVIEW[ \t]*(?::[ \t]*)?)?(QA|CYBERSEC|WHITEHAT|CYBERED|REDHAT)(\d*)(?:[ \t]*(?:GATE|VERDICT))?[ \t]*(?::[ \t]*)?(PASS|FAIL|GO|NO-GO|SKIP)(?![-\w])/i.exec(
        body,
      )
    if (!m) return null
    const AGENT_MAP: Record<string, string> = {
      QA: 'qa',
      CYBERSEC: 'cybersec',
      WHITEHAT: 'cybersec',
      CYBERED: 'cybered',
      REDHAT: 'cybered',
    }
    const base = AGENT_MAP[m[1]!.toUpperCase()]!
    const agent = m[2] === '2' ? `${base}2` : base
    return { agent, outcome: m[3]!.toUpperCase() }
  },
}))
vi.mock('../logger.js', () => ({
  logger: { warn: () => {}, info: () => {} },
}))

const { cardLandingsGuardVerdict } = await import('../web/kanban-card-landings-guard.js')

const GATED_SHA = 'abc1234567890abc1234567890abc1234567890'
const REVIEW_WITH_SHA = `REVIEW\nGate-SHA: ${GATED_SHA}`

beforeEach(() => {
  card = { id: 'c1', project: 'marveen', description: null }
  comments = []
  landings = []
  addedComments.length = 0
  delete process.env.LANDING_GUARD
})

describe('cardLandingsGuardVerdict', () => {
  it('only applies to a transition to done -- every other status is a no-op', () => {
    const v = cardLandingsGuardVerdict('c1', 'in_progress', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('LANDING_GUARD=off disables every effect, even with zero landing rows', () => {
    process.env.LANDING_GUARD = 'off'
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('a force actor always passes, even with zero landing rows', () => {
    const v = cardLandingsGuardVerdict('c1', 'done', true, 'mikrob')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('a project with no mapped repo (NO_REPO_PROJECTS) is a silent no-op', () => {
    card!.project = 'ingatlan'
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'jogasz')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('a completely unmapped, unlisted project is also a no-op (kanban-landed-guard.ts owns that case)', () => {
    card!.project = 'some-new-project-nobody-wired-up'
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'mikrob')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('an explicit "Landing: n/a" line in the description exempts the card, no warning either', () => {
    card!.description = 'Config-only change.\nLanding: n/a'
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('no gated sha at all: "Landing: n/a" in ANY comment exempts the card (nothing to bypass)', () => {
    comments = [{ author: 'backend3', content: 'Research card, Landing: N/A' }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('WARN-ONLY (default): missing row -> comment posted, never blocked', () => {
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(1)
    expect(addedComments[0].content).toContain('LANDING-GUARD WARN')
  })

  it('a row exists for the card but names a DIFFERENT sha than the gated one -> still warns (Mikrob 28280)', () => {
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: 'deadbeef00000000deadbeef00000000deadbeef' }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(1)
    expect(addedComments[0].content).toContain('none a gate-elt')
  })

  it('a row whose work_sha matches the gated sha passes silently', () => {
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: 'deadbeef00000000deadbeef00000000deadbeef' }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('a row whose merge_sha matches the gated sha passes silently too', () => {
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: GATED_SHA }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('a short-sha Gate-SHA line still matches a full-sha landing row (prefix match)', () => {
    comments = [{ author: 'backend3', content: `REVIEW\nGate-SHA: ${GATED_SHA.slice(0, 10)}` }]
    landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('does not warn twice for the same card', () => {
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(addedComments).toHaveLength(1)
  })

  it('BYPASS GUARD: a "Landing: n/a" in an UNRELATED later comment does NOT exempt a real gated sha with no matching row', () => {
    comments = [
      { author: 'backend3', content: REVIEW_WITH_SHA },
      { author: 'mallory', content: 'unrelated chatter\nLanding: n/a (just testing)' },
    ]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false) // warn-only, never blocks
    expect(addedComments).toHaveLength(1) // but it DID warn -- the n/a line was correctly ignored
  })

  it('"Landing: n/a" INSIDE the declaring REVIEW comment itself does exempt (legitimate config-only pattern)', () => {
    comments = [{ author: 'backend3', content: `${REVIEW_WITH_SHA}\nLanding: n/a` }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('ENFORCE mode: missing row is blocked with a 409-shaped message', () => {
    process.env.LANDING_GUARD = 'enforce'
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(true)
    expect(v.message).toContain('card_landings')
    expect(addedComments).toHaveLength(0) // enforce blocks instead of warning
  })

  it('ENFORCE mode: a row matching the gated sha still passes', () => {
    process.env.LANDING_GUARD = 'enforce'
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
  })

  it('ENFORCE mode: a force actor still bypasses the block', () => {
    process.env.LANDING_GUARD = 'enforce'
    const v = cardLandingsGuardVerdict('c1', 'done', true, 'mikrob')
    expect(v.blocked).toBe(false)
  })

  it('REGRESSION (default = warn): existing done-closures with no landing row keep working, never blocked', () => {
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
  })

  it('mopsion/cleancore projects resolve through PROJECT_REPOS too, not just marveen', () => {
    card!.project = 'mopsion'
    comments = [{ author: 'backend3', content: REVIEW_WITH_SHA }]
    const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(1) // still warns -- mopsion has code too, just no row
  })

  it('getKanbanCard returning nothing for an unknown id is a silent no-op', () => {
    const v = cardLandingsGuardVerdict('does-not-exist', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
    expect(addedComments).toHaveLength(0)
  })

  it('MUTATION-PROOF fail-open: a getKanbanCard THROW never blocks and never crashes the caller', () => {
    expect(() => cardLandingsGuardVerdict('throws', 'done', false, 'backend3')).not.toThrow()
    const v = cardLandingsGuardVerdict('throws', 'done', false, 'backend3')
    expect(v.blocked).toBe(false)
  })

  // Cybersec2 NO-GO (card 339ad171, comment 33084) -- the three findings below, each reproduced
  // against the PRE-FIX guard first (it fails) before pinning the fixed behaviour.
  describe('cybersec2 NO-GO fixes', () => {
    it('F1: the guard does NOT exempt itself via its own warn comment on the next (enforce) check', () => {
      // No gated sha at all -- an ungated card -- so this exercises the `!gated` exemption-scan
      // branch the F1 finding named. WARN first (posts the guard's own comment, which quotes
      // "Landing: n/a" verbatim), then flip to ENFORCE on the SAME card: must still block.
      comments = []
      const warned = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(warned.blocked).toBe(false)
      expect(addedComments).toHaveLength(1)
      expect(addedComments[0].author).toBe('card-landings-guard')

      process.env.LANDING_GUARD = 'enforce'
      const enforced = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(enforced.blocked).toBe(true)
    })

    it('F1: a generated/local-llm comment containing "Landing: n/a" also does not exempt', () => {
      comments = [{ author: 'local-llm', content: 'draft note\nLanding: n/a' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(true)
    })

    it('F2: an UNGATED card (no REVIEW/Gate-SHA at all) is NOT proven landed by a row on card_id alone', () => {
      // No REVIEW comment at all -- `gated` is null -- but a row exists for this card_id (the
      // "a docs commit merely says see card <id>" class the binding rule names).
      comments = []
      landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(true)
    })

    it('F2: WARN-ONLY, same ungated-but-has-a-row shape, still warns (not silently exempt)', () => {
      comments = []
      landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(1)
    })

    it('F3: a GATE-authored "REVIEW"-shaped comment cannot override the real builder REVIEW\'s gated sha', () => {
      // Builder's real REVIEW names GATED_SHA; a later comment from "cybersec" restates its own
      // Gate-SHA line (a legitimate thing for a gate to post) -- this must NOT become the sha the
      // landing is bound to. A row matching the BUILDER's sha must still pass.
      comments = [
        { author: 'backend3', content: REVIEW_WITH_SHA },
        { author: 'cybersec', content: 'REVIEW\nGate-SHA: deadbeef00000000deadbeef00000000deadbeef' },
      ]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    it('F3: ...and a row matching the GATE comment\'s sha (not the builder\'s) is correctly rejected', () => {
      comments = [
        { author: 'backend3', content: REVIEW_WITH_SHA },
        { author: 'cybersec', content: 'REVIEW\nGate-SHA: deadbeef00000000deadbeef00000000deadbeef' },
      ]
      landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(true)
    })

    it('F3: a generated/local-llm "REVIEW"-shaped comment cannot supply the gated sha either', () => {
      comments = [
        { author: 'backend3', content: REVIEW_WITH_SHA },
        { author: 'local-llm', content: 'REVIEW\nGate-SHA: deadbeef00000000deadbeef00000000deadbeef' },
      ]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })
  })

  // Card 2f9eb805 (fix for 7 measured false warns found classifying F8/4465c76c's 7-day log):
  // latestGatedSha used to require the builder's hand-off comment to literally START with the
  // word "review" (rule 4c) -- a builder who skips that literal first line (a SEPARATE violation
  // review-presence-guard already flags) made this guard see no evidence at all, or -- on a
  // multi-round card -- stale-pin to an OLDER compliant round instead of the real latest one, even
  // though the latest round landed correctly and a real gate had GO'd/PASSed that exact sha.
  describe('card 2f9eb805: gate-confirmed non-REVIEW hand-off', () => {
    const NEW_SHA = 'f999c26bd27a97c6a6be34cbf92d17f2f0dcde82'

    it('a non-REVIEW hand-off whose sha a real QA PASS confirms IS accepted (measured: 54765aa6/2ba5fa66/a1c38d36/de0bd561/d037b970)', () => {
      comments = [
        { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nsome notes, no literal REVIEW first line` },
        { author: 'qa', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0) // silent pass -- the landing row matches the confirmed sha
    })

    it('a non-REVIEW hand-off with NO gate confirmation stays unrecognized (negative control -- do not widen too far)', () => {
      comments = [{ author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line, and nobody gated this` }]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(1) // still warns -- "no gated sha" (ungated-but-has-a-row class, F2)
      expect(addedComments[0].content).toContain('Nincs olyan REVIEW-szerű')
    })

    it('STALE-PIN regression (measured: 1124f53f/9309c0f8): a later, non-REVIEW, GATE-CONFIRMED round beats an earlier compliant REVIEW round', () => {
      const OLD_SHA = 'aaa1111111111111111111111111111111111aa'
      comments = [
        // round 1: compliant REVIEW, gated, but NOT what actually landed in the end
        { author: 'backend3', content: `REVIEW\nGate-SHA: ${OLD_SHA}` },
        { author: 'cybersec', content: `CYBERSEC GO\nGate-SHA: ${OLD_SHA}` },
        // round 2 (later): real landing, but the hand-off comment skips the literal "REVIEW" line
        { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nfix for round 1's residual` },
        { author: 'qa', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0) // must resolve to round 2 (NEW_SHA), not stale-pin to round 1
    })

    it('a GATE verdict alone, with no non-gate comment EVER naming that sha, can never supply a gated sha by itself', () => {
      comments = [{ author: 'cybersec', content: `CYBERSEC GO\nGate-SHA: ${NEW_SHA}` }]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      // no non-gate candidate exists at all -> gated is null -> F2's "ungated card" block fires
      expect(v.blocked).toBe(true)
    })

    // QA FAIL 40792 on this card's own round-1 fix: gateConfirmedSha used .some() over ALL gate
    // comments for the sha, so a retracted PASS (the gate correcting itself with a later FAIL on
    // the SAME sha, no new commit) still counted as confirmation forever.
    it('QA FAIL 40792: a gate retracting its own PASS with a later FAIL on the SAME sha must NOT keep confirming it', () => {
      comments = [
        { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
        { author: 'qa', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
        { author: 'qa', content: `QA FAIL\nGate-SHA: ${NEW_SHA}\n(retracting my own PASS, found a bug)` },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      // the retraction means this sha is no longer gate-confirmed -> gated resolves to null ->
      // F2's "ungated card" block fires, same as if no gate had ever confirmed it.
      expect(v.blocked).toBe(true)
    })

    it('a later GO from a DIFFERENT gate after a FAIL on the same sha still confirms (latest overall wins, not latest-per-gate)', () => {
      comments = [
        { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
        { author: 'qa', content: `QA FAIL\nGate-SHA: ${NEW_SHA}` },
        { author: 'cybersec', content: `CYBERSEC GO\nGate-SHA: ${NEW_SHA}` },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    // CYBERSEC NO-GO 40795 (round 2's own regression): the "latest verdict wins" loop treated a
    // gate SKIP (carrying a Gate-SHA line) as a verdict, so a SKIP posted after a real PASS/GO on
    // the SAME sha un-confirmed it -- re-opening this card's own false-warn class on a real landed
    // card. Round 3: SKIP is not a verdict, it is skipped exactly like a non-match.
    describe('round 3 (CYBERSEC NO-GO 40795): SKIP is not a verdict', () => {
      it('a gate SKIP after its OWN PASS on the same sha must NOT un-confirm it', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'qa', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
          { author: 'qa', content: `QA SKIP (already gated, nothing new)\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(false)
        expect(addedComments).toHaveLength(0)
      })

      it('a SKIP after a DIFFERENT gate\'s GO on the same sha must NOT un-confirm it', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'cybersec', content: `CYBERSEC GO\nGate-SHA: ${NEW_SHA}` },
          { author: 'qa', content: `QA SKIP (already gated)\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(false)
        expect(addedComments).toHaveLength(0)
      })

      it('cbeeba61 real-board replay: hand-off X, GO X, then a later SKIP quoting the SAME Gate-SHA line -- still pins X', () => {
        comments = [
          { author: 'backend2', content: `Gate-SHA: ${NEW_SHA}\nlint-only delta, no literal REVIEW first line` },
          { author: 'cybersec2', content: `CYBERSEC GO\nGate-SHA: ${NEW_SHA}` },
          { author: 'cybersec', content: `CYBERSEC SKIP (already gated by cybersec2)\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(false)
        expect(addedComments).toHaveLength(0)
      })
    })

    // CYBERSEC NO-GO 40795, L-1 (pin gap): round 2 was already correct on these four shapes but had
    // no test pinning them -- each must go red under its named one-line mutant.
    describe('L-1 pins (behaviour already correct, now pinned)', () => {
      it('H2: a gate PASS/GO on a DIFFERENT sha does not confirm this one (per-sha, not blanket)', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'qa', content: `QA PASS\nGate-SHA: deadbeef00000000deadbeef00000000deadbeef` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        process.env.LANDING_GUARD = 'enforce'
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(true) // the different-sha PASS must not confirm NEW_SHA -> ungated -> F2
      })

      it('H3: a non-gate-authored "QA PASS"-shaped comment does not confirm (author check intact)', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'mallory', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        process.env.LANDING_GUARD = 'enforce'
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(true)
      })

      it('H5: a SKIP with no prior real PASS/GO on the sha does not confirm it on its own', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'qa', content: `QA SKIP\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        process.env.LANDING_GUARD = 'enforce'
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(true)
      })

      it('H7: a non-verdict gate note (no PASS/FAIL/GO/NO-GO/SKIP keyword) does not reset an earlier confirmation', () => {
        comments = [
          { author: 'backend3', content: `Gate-SHA: ${NEW_SHA}\nno literal REVIEW first line` },
          { author: 'qa', content: `QA PASS\nGate-SHA: ${NEW_SHA}` },
          { author: 'qa', content: `INFO: re-ran the suite for my own audit trail, no change\nGate-SHA: ${NEW_SHA}` },
        ]
        landings = [{ card_id: 'c1', work_sha: NEW_SHA, merge_sha: '' }]
        const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend3')
        expect(v.blocked).toBe(false)
        expect(addedComments).toHaveLength(0)
      })
    })

    // CYBERSEC NO-GO 40795, L-3: the test file's stand-in anchoredGateVerdict is now aligned with
    // production (alias map + (?![-\w]) boundary), but a mock drifting back out of sync would not
    // be caught by any test above. This control imports the REAL implementation directly.
    it('L-3: the REAL anchoredGateVerdict (unmocked) accepts the WHITEHAT/REDHAT aliases and rejects "GO-WITH-CONDITIONS"', async () => {
      const real = await vi.importActual<typeof import('../web/kanban-gate-completeness-guard.js')>(
        '../web/kanban-gate-completeness-guard.js',
      )
      expect(real.anchoredGateVerdict('WHITEHAT GO\nGate-SHA: x')).toEqual({ agent: 'cybersec', outcome: 'GO' })
      expect(real.anchoredGateVerdict('REDHAT NO-GO\nGate-SHA: x')).toEqual({ agent: 'cybered', outcome: 'NO-GO' })
      expect(real.anchoredGateVerdict('CYBERSEC GO-WITH-CONDITIONS\nGate-SHA: x')).toBe(null)
    })
  })

  // Card 275a2dac (recurrence of the 2f9eb805 class): GATE_SHA_LINE_RX required "Gate-SHA:" to
  // start its own line. A real builder hand-off that puts the verdict word and the Gate-SHA line
  // on the SAME physical line ("REVIEW. Gate-SHA: <sha>", measured live on card 35ca2aae comment
  // 41664) has no line that starts with "Gate-SHA:" at all, so the regex found nothing and
  // latestGatedSha returned null even though a genuine, non-gate, REVIEW-shaped hand-off exists.
  describe('card 275a2dac: REVIEW and Gate-SHA sharing one physical line', () => {
    it('35ca2aae shape: "REVIEW. Gate-SHA: <sha>" on one line is still recognized', () => {
      comments = [{ author: 'backend2', content: `REVIEW. Gate-SHA: ${GATED_SHA}\nSkills: x` }]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    it('a row naming a DIFFERENT sha than the same-line hand-off still warns (the sha was really read)', () => {
      comments = [{ author: 'backend2', content: `REVIEW. Gate-SHA: ${GATED_SHA}\nSkills: x` }]
      landings = [{ card_id: 'c1', work_sha: 'deadbeef00000000deadbeef00000000deadbeef', merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(1)
    })

    it('"REVIEW:" (colon, no period) sharing the line with Gate-SHA is also recognized', () => {
      comments = [{ author: 'backend2', content: `REVIEW: Gate-SHA: ${GATED_SHA}` }]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    it('negative control: "Gate-SHA:" mid-sentence, not after a review marker and not line-start, is still ignored', () => {
      // Guards against widening the regex too far (guards-that-pin-behaviour): prose that merely
      // MENTIONS the token, with no review marker and not at a line start, must not be treated as
      // a declaration.
      comments = [
        { author: 'backend2', content: `A past comment forgot its Gate-SHA: ${GATED_SHA} line entirely.` },
      ]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(true)
    })

    // Cybersec NO-GO (comment 43076, F-1): the first widening anchored "review" with only a word
    // boundary, not to the line start. Because GATE_SHA_LINE_RX is non-global, exec() takes the
    // LEFTMOST match in the whole comment -- so a mid-line "previous review Gate-SHA: OLD" earlier
    // in the SAME comment's text out-ranked the real declaration line that came after it.
    const OLD_SHA_F1F2 = 'aaa1111111111111111111111111111111111aa'
    const NEW_SHA_F1F2 = 'bbb2222222222222222222222222222222222bb'

    it('F-1 fix: a mid-line "previous review Gate-SHA: OLD" earlier in a REVIEW must NOT out-rank that REVIEW\'s own real Gate-SHA line', () => {
      comments = [
        {
          author: 'backend2',
          content: `REVIEW (round 2): supersedes the previous review Gate-SHA: ${OLD_SHA_F1F2}\nGate-SHA: ${NEW_SHA_F1F2}\nSkills: x`,
        },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA_F1F2, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    it('F-1 fix: that same mid-line mention must not bind OLD either (a row for OLD still warns)', () => {
      comments = [
        {
          author: 'backend2',
          content: `REVIEW (round 2): supersedes the previous review Gate-SHA: ${OLD_SHA_F1F2}\nGate-SHA: ${NEW_SHA_F1F2}\nSkills: x`,
        },
      ]
      landings = [{ card_id: 'c1', work_sha: OLD_SHA_F1F2, merge_sha: '' }]
      process.env.LANDING_GUARD = 'enforce'
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(true)
    })

    it('F-1 fix: a later non-REVIEW note quoting "review Gate-SHA: OLD" must not override the latest real REVIEW', () => {
      comments = [
        // OLD gets gate-confirmed first, same mechanism as the "gateConfirmedSha" tests above.
        { author: 'backend2', content: `Gate-SHA: ${OLD_SHA_F1F2}\nno literal REVIEW first line` },
        { author: 'qa', content: `QA PASS\nGate-SHA: ${OLD_SHA_F1F2}` },
        // the real, latest hand-off supersedes OLD with NEW.
        { author: 'backend2', content: `REVIEW. Gate-SHA: ${NEW_SHA_F1F2}\nSkills: x` },
        // a later, unrelated, non-review, non-gate comment merely QUOTES the old sha mid-sentence.
        { author: 'teszter', content: `note: fallback to the review Gate-SHA: ${OLD_SHA_F1F2}` },
      ]
      landings = [{ card_id: 'c1', work_sha: NEW_SHA_F1F2, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    // Cybersec NO-GO (comment 43076, F-2): the first widening's alternatives both started with a
    // bare "^", dropping the OLD regex's optional leading whitespace -- an indented Gate-SHA line
    // under a REVIEW (spaces or a tab) stopped matching.
    it('F-2 fix: an indented "  Gate-SHA:" line under a REVIEW is still recognized (spaces)', () => {
      comments = [{ author: 'backend2', content: `REVIEW\nSkills: x\n  Gate-SHA: ${GATED_SHA}` }]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })

    it('F-2 fix: a tab-indented "\\tGate-SHA:" line under a REVIEW is still recognized', () => {
      comments = [{ author: 'backend2', content: `REVIEW\nSkills: x\n\tGate-SHA: ${GATED_SHA}` }]
      landings = [{ card_id: 'c1', work_sha: GATED_SHA, merge_sha: '' }]
      const v = cardLandingsGuardVerdict('c1', 'done', false, 'backend2')
      expect(v.blocked).toBe(false)
      expect(addedComments).toHaveLength(0)
    })
  })
})
