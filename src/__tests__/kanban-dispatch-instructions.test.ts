import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { kanbanMoveInstructions, DISPATCH_SAFE_CARD_ID_RE } from '../web/routes/kanban.js'
import { MAIN_AGENT_ID, OWNER_NAME } from '../config.js'
import { recipeLine, runRecipeLine, RECIPE_TOKEN } from './helpers/kanban-recipe.js'
import { execFileSync as git } from 'node:child_process'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'

// The status probe: the one line that pipes the board into a program.
const probeLine = (out: string): string | undefined =>
  out.split('\n').find((l) => l.includes('marveen-api.sh kanban-list |'))

// A card dispatched to an agent used to just say "drag it to done" -- but a
// headless agent cannot drag, and the run left no record on the card. The
// instructions now give the agent the exact curl to post a REVIEW result
// summary and to move the card to waiting, so the dispatched task's RESULT
// lands on its own card (visible in the dashboard UI) -- the lightweight
// alternative to per-session cards. Card 7fda4058 (2026-08-07): the template
// used to tell every agent to self-close to "done", which collides with the
// standing gate rule (only MikroB/QA close a finished card) -- an agent that
// followed the template literally would have bypassed the gate.
describe('kanbanMoveInstructions', () => {
  it('gives the agent the command to post a REVIEW result comment AND to move to waiting, never self-close to done (run for real: what reaches the wire)', async () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    // Step 1: a human-readable REVIEW result comment lands on the card; the text comes from a file the agent writes.
    const c = await runRecipeLine(recipeLine(out, 'kanban-comment', 'abc123', 'cody'), { 'kanban-abc123-eredmeny.txt': 'REVIEW -- Kész, a PR #1 nyitva.' })
    expect([c.method, c.url, c.body]).toEqual(['POST', '/api/kanban/abc123/comments', { author: 'cody', content: 'REVIEW -- Kész, a PR #1 nyitva.' }])
    // Step 2: move to waiting, NOT done -- closing is MikroB/gate's job.
    const d = await runRecipeLine(recipeLine(out, 'kanban-move', 'abc123', 'waiting'))
    expect([d.method, d.url, d.body]).toEqual(['POST', '/api/kanban/abc123/move', { status: 'waiting', expected_status: 'in_progress', actor: 'cody' }])
    expect(d.headers.authorization).toBe(`Bearer ${RECIPE_TOKEN}`)
    expect(out).not.toMatch(/kanban-move abc123 done\b/)
    // It must NOT rely on the agent "dragging" the card (a headless agent can't).
    expect(out).not.toContain('húzd "done"-ra')
  })

  // Without an actor the board cannot tell a self-pickup from an assignment, so
  // every move curl the agent is handed names the agent as the mover -- including
  // the in_progress self-pickup, which is the one the dispatcher used to echo back.
  // Fork policy (not upstream's): the template never offers a self-close-to-done move
  // (card 7fda4058, the test above) -- only 'in_progress' (self-pickup) and 'waiting'
  // (the completion step) are instructed, so 'done' is deliberately excluded here.
  it('names the agent as the actor on every move it is told to make (fork: no self-close to done)', async () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    for (const status of ['in_progress', 'waiting']) {
      expect((await runRecipeLine(recipeLine(out, 'kanban-move', 'abc123', status))).body).toMatchObject({ status, actor: 'cody' })
    }
    expect((await runRecipeLine(recipeLine(out, 'kanban-move', 'abc123', 'waiting'))).body).toMatchObject({ expected_status: 'in_progress' })
    expect(() => recipeLine(out, 'kanban-move', 'abc123', 'done')).toThrow()
  })

  // The hand-back: a sub-agent's card goes to the main agent, the main agent's to the owner (a name like "Szabolcs").
  // Card e25a549a / RedHat NO-GO (komment 15997, B1): a sub-agent's escalateTo is MAIN_AGENT_ID, and
  // kanban-assignee-guard STRUCTURALLY forbids assignee=MAIN_AGENT_ID -- so the sub-agent branch has no
  // kanban-assign step at all (the direct comment to escalateTo IS the hand-back signal there); only the
  // main-agent branch (escalateTo=OWNER_NAME, not a forbidden value) still reassigns.
  it('hands the card back with kanban-assign only on the main-agent branch (sub-agent: no assign-to-MAIN_AGENT_ID step)', async () => {
    const sub = kanbanMoveInstructions('abc123', 'cody')
    expect(() => recipeLine(sub, 'kanban-assign', 'abc123', MAIN_AGENT_ID)).toThrow()
    const main = await runRecipeLine(recipeLine(kanbanMoveInstructions('abc123', MAIN_AGENT_ID), 'kanban-assign', 'abc123', OWNER_NAME))
    expect(main.body).toEqual({ assignee: OWNER_NAME, actor: MAIN_AGENT_ID })
  })

  // VOICETOKENLEAK1101 round 2 (#2080 review 5727304277): no command in the message carries the token, not even
  // a $(cat ...) that would put its VALUE on the argv at run time: the helper reads it itself.
  it('carries no token and no token read: no $(cat, no .dashboard-token, no Authorization in the text', async () => {
    for (const target of ['cody', MAIN_AGENT_ID]) {
      const out = kanbanMoveInstructions('abc123', target)
      expect(out).not.toContain('$(cat')
      expect(out).not.toContain('.dashboard-token')
      expect(out).not.toContain('Authorization')
      expect(out).not.toContain('curl ')
    }
    const line = recipeLine(kanbanMoveInstructions('abc123', 'cody'), 'kanban-move', 'abc123', 'waiting')
    expect((await runRecipeLine(line)).argv.join(' ')).not.toContain(RECIPE_TOKEN)
  })

  // The dispatch fires once, when the card enters in_progress, and is correct at
  // that moment -- but the message rides the normal inter-agent queue and a busy
  // session may read it a round later, after the work is already done. The guard
  // cannot live at dispatch time (the card is not `testing` yet when the message
  // is written), so it has to be IN the message. These assert it is there, that it
  // is actionable, and that it is read BEFORE the work rather than after it.
  it('tells the reader to re-check the card status before starting', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    expect(out).toContain('MIELŐTT NEKIKEZDESZ')
    expect(out).toContain('testing')
    expect(out).toContain('NE kezdj bele')
  })

  it('hands over the status check as a runnable command, not as an instruction to compose', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    const probe = probeLine(out)
    expect(probe).toBeDefined()
    // The board comes through the helper, which reads the token itself.
    expect(probe!.trim().startsWith('bash ')).toBe(true)
    expect(probe).not.toContain('$(cat')
  })

  // Text assertions cannot tell a working command from a plausible-looking one,
  // and this line's whole value is that the reader can paste it. So run the
  // program it emits: once against a board (the answer must be THIS card's status
  // AND description, not a neighbour's) and once against the error object the
  // endpoint returns when the token cannot be read -- the shape that made the
  // first draft die on a Python TypeError, which is the one answer a pre-flight
  // check must never give.
  const runProbeProgram = (out: string, stdin: string): string => {
    const probe = probeLine(out)!
    const program = probe.slice(probe.indexOf('python3 -c "') + 'python3 -c "'.length).replace(/"\s*$/, '')
    return execFileSync('python3', ['-c', program], { input: stdin, encoding: 'utf-8' }).trim()
  }

  // 2026-09-15, 7ed56208: an agent that ran exactly this probe never saw a
  // card-specific closing-status override, because the probe printed only the
  // status field -- the override lived one field over, in description, which
  // the probe never fetched. The probe now prints both.
  it('the emitted program reports THIS card status and description, and survives an error response', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    const board = JSON.stringify([
      { id: 'zzz999', status: 'in_progress', description: 'neighbour, must not leak' },
      { id: 'abc123', status: 'testing', description: 'zaro-statusz: review, nem done' },
    ])
    expect(runProbeProgram(out, board)).toBe('status: testing\ndescription: zaro-statusz: review, nem done')
    expect(runProbeProgram(out, JSON.stringify([{ id: 'zzz999', status: 'done' }]))).toBe('nincs ilyen kartya')
    const noDesc = runProbeProgram(out, JSON.stringify([{ id: 'abc123', status: 'planned', description: null }]))
    expect(noDesc).toBe('status: planned\ndescription: (nincs)')
    const err = runProbeProgram(out, JSON.stringify({ error: 'Unauthorized' }))
    expect(err).toContain('Unauthorized')
    expect(err).not.toContain('Traceback')
    // The helper's failure: its FAIL line goes to stderr and stdout stays empty. Still an answer, never a traceback.
    const none = runProbeProgram(out, '')
    expect(none).toContain('ismeretlen -- a kartya-lista nem jott meg')
    expect(none).not.toContain('Traceback')
  })

  // UPSTREAM-SYNC part 2/3 (939502615): removed "the status probe pipes the auth line into
  // curl -H @-, never splices it into curl argv" (card 41d8e96f regression guard). That guard
  // pinned a raw-curl-plus-printf-auth splicing bug that can no longer occur: the merge
  // resolution of kanban.ts's kanbanMoveInstructions (VOICETOKENLEAK1101 round 2) replaced
  // every raw curl/printf/auth line in this template with scripts/marveen-api.sh calls, which
  // read the token themselves -- there is no `auth` variable, no printf line, and no curl
  // invocation left anywhere in the template to splice. The invariant this guard protected
  // (token never lands in a command's own argv) is now covered by the "carries no token and no
  // token read" test above (`expect(out).not.toContain('curl ')`).

  it('puts the warning BEFORE the completion steps -- it is a pre-flight check', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    expect(out.indexOf('MIELŐTT NEKIKEZDESZ')).toBeLessThan(out.indexOf('Amikor VÉGEZTÉL'))
    // And it is the first thing in the block, not buried mid-message.
    expect(out.startsWith('MIELŐTT NEKIKEZDESZ')).toBe(true)
  })


  // UPSTREAM-SYNC BATCH 4 (card 0b550d89): removed the two upstream tests that lived here
  // ("says the card own closing status outranks the template default" / "puts the ranking
  // sentence with step 2..."). Both assert step 2 literally says `"status":"done","actor":...`
  // and reads `2) Állítsd a kártyát done-ra` -- upstream's own, unchanged step 2. This fork's
  // step 2 says `"status":"waiting"` (the test right above this comment already pins that,
  // `toContain('"status":"waiting"')`, and it is untouched by this batch): the builder never
  // sets a closing status directly, the escalateTo/gate decides it after the REVIEW comment
  // (CLAUDE.md rule 4). Upstream's "program-specific closing status" sentence, declined in
  // kanban.ts's own merge resolution (see DECISIONS.md 2026-10-09 / 0b550d89 entry) for the
  // same reason, has no step-2 "done" left to rank against on this fork. Not adapted -- removed.

  // CARD 64c455da (WhiteHat M1 a 0b550d89 gate-ből): a "MIELŐTT NEKIKEZDESZ" szekció egy MÁSIK,
  // mondatban (a description-mezőt olvasó útmutatóban) ugyanezt az upstream gate-bypass koncepciót
  // hordozta tovább -- "más záró-státusz ... felülírja ... lásd a 2) lépésnél" -- szerveroldali
  // done-gate hiányában ez egy kártyaleírásból jövő injekciós emelő volt: egy kártya szövege
  // rávehetett volna egy ügynököt, hogy gate nélkül döntse el a záró-státuszt. Ez a teszt pirosra
  // vált, ha a szöveg BÁRHOL (nem csak a már letörölt escalation-résznél) visszakapja ezt a jogot.
  it('the description-override guidance never grants override rights over the closing status', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    // The description CAN carry stronger rules than the template (e.g. "no live restart") --
    // that general mechanism stays. What must NEVER appear again is a sentence pointing a
    // description-driven override AT the closing-status step.
    expect(out).not.toMatch(/más záró-státusz/)
    expect(out).not.toMatch(/felülírja.*2\)\s*lépésnél/)
    // Positive control: the sentence that explains the description can override NON-gate
    // defaults is still present, so this is not a vacuous "the feature was deleted" pass.
    expect(out).toContain('description')
    expect(out).toContain('nincs éles restart')
  })

  // Card e25a549a / RedHat NO-GO (komment 15997, B1): a kanban-assignee-guard strukturálisan
  // tiltja az assignee=MAIN_AGENT_ID írást (Peti 10943), de ez a sablon a nem-main-agent ágon
  // pontosan EZT a PUT-ot írta elő elakadás esetén ("told át <escalateTo>-re"), ahol
  // escalateTo=MAIN_AGENT_ID -- a tanácsolt lépés a guard miatt mindig 400-at adott volna. A
  // kártya a végrehajtón marad, a közvetlenül MAIN_AGENT_ID-hez szóló komment + a "waiting"
  // státusz a jelzés (MikroB saját waiting-sweepje olvassa ki, CLAUDE.md 4a szabály).
  it('a sub-agent escalation path never instructs reassigning the card to MAIN_AGENT_ID', () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    expect(out).not.toContain(`"assignee":"${MAIN_AGENT_ID}"`)
    expect(out).toContain(`a TE NEVEDEN marad`)
  })

  // Positive control: the main-agent's OWN escalation (to the human operator) is a different
  // value (OWNER_NAME, never the forbidden "mikrob"), so the reassignment step is untouched
  // there -- this guards against the fix accidentally deleting the main-agent branch too.
  // VOICETOKENLEAK1101 round 2 rendered this as a marveen-api.sh kanban-assign call (no raw
  // PUT body) for every branch, so the assertion checks the new recipe shape, not the old JSON.
  it('the main agent escalating to the operator still reassigns the card (unaffected branch)', () => {
    const out = kanbanMoveInstructions('abc123', MAIN_AGENT_ID)
    expect(out).toContain(`kanban-assign abc123 ${OWNER_NAME} --actor ${MAIN_AGENT_ID}`)
  })

  // UPSTREAM-SYNC part 2/3 (939502615): removed "EVERY curl invocation in the template is piped
  // from its own auth line, never preceded by a curl line" (RedHat NO-GO bd32ad68, Finding 2).
  // Same reason as the status-probe guard removed above: this merge's resolution of
  // kanbanMoveInstructions drops every raw curl/printf/auth line from the template in favor of
  // scripts/marveen-api.sh calls, so `curlLineIdx.length` would now be 0 and the guard's own
  // `toBeGreaterThan(0)` non-vacuity assertion would fail first -- there is nothing left to pin.

  // Dani 64894 (2): only an id the helper takes is dispatched, so a recipe step never fails on the id, and a '..' never
  // reaches a path. (3): the main agent's payload files land in the project root, where git must ignore them.
  it('dispatches only the helper\'s card-id shape: no dot, at most 64 characters', () => {
    for (const ok of ['abc123', 'A_b-9', 'x'.repeat(64)]) expect(DISPATCH_SAFE_CARD_ID_RE.test(ok), ok).toBe(true)
    for (const bad of ['a.b', '..', 'x'.repeat(65), 'a b', 'a/b', '']) expect(DISPATCH_SAFE_CARD_ID_RE.test(bad), bad).toBe(false)
  })

  it("the main agent's payload files are ignored by git", () => {
    for (const f of ['kanban-abc123-eredmeny.txt', 'kanban-abc123-bizonyitek.txt', 'kanban-abc123-kerdes.txt']) {
      const r = git('git', ['-C', PROJECT_ROOT, 'check-ignore', '-q', join(PROJECT_ROOT, f)], { stdio: 'pipe' })
      expect(r).toBeDefined() // check-ignore exits 0 only when ignored (a non-zero exit throws)
    }
  })
})
