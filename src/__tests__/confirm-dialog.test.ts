/**
 * The app's own confirmation dialog (web/app-modals.js confirmDialog), in place of the native
 * confirm(), and the first actions moved onto it: the agent's stop and delete buttons (the
 * main-agent restart button has its own handler test, marveen-restart-button-force.test.ts). The
 * channel page's remove/revoke/disconnect buttons have NOT moved onto it yet (still native
 * confirm() in app-auth-channel.js, card a9417631 upstream-sync note below) -- not covered here.
 *
 * RE-HOMED (card 1535f7f9, Koteg 28 upstream sync): upstream ships this in its one monolithic
 * web/app.js; this fork already split that file into web/app-*.js slices (card 4f5e43e6), and
 * app-modals.js ("Utility modal helpers") is the slice for exactly this kind of generic widget --
 * see its own file-top comment.
 *
 * The SHIPPED function runs against a small fake DOM: only the explicit confirm button resolves true;
 * Cancel, the close button, Escape and the backdrop resolve false; Cancel holds the focus, so Enter on a
 * freshly opened dialog changes nothing; the dialog and its key listener are gone afterwards; texts go in
 * through textContent only.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const APP = readFileSync(new URL('../../web/app-modals.js', import.meta.url), 'utf-8')
const APP_CONNECTORS = readFileSync(new URL('../../web/app-connectors.js', import.meta.url), 'utf-8')
const APP_MEMORIES = readFileSync(new URL('../../web/app-memories.js', import.meta.url), 'utf-8')
const APP_SKILLS_DETAIL = readFileSync(new URL('../../web/app-skills-detail.js', import.meta.url), 'utf-8')
const APP_SCHEDULES = readFileSync(new URL('../../web/app-schedules.js', import.meta.url), 'utf-8')
const APP_KANBAN = readFileSync(new URL('../../web/app-kanban.js', import.meta.url), 'utf-8')
const APP_CLAUDE_PLANS = readFileSync(new URL('../../web/app-claude-plans.js', import.meta.url), 'utf-8')
const APP_IDEAS = readFileSync(new URL('../../web/app-ideas.js', import.meta.url), 'utf-8')
const APP_BG_TASKS = readFileSync(new URL('../../web/app-bg-tasks.js', import.meta.url), 'utf-8')
const HU = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')

const fnStart = APP.indexOf('function confirmDialog(')
const fnEnd = APP.indexOf('\n// === Clipboard fallback (non-secure context / legacy browser) ===', fnStart)
const FN = APP.slice(fnStart, fnEnd)

interface FakeEl {
  tag: string
  className: string
  textContent: string
  type?: string
  attrs: Record<string, string>
  children: FakeEl[]
  listeners: Record<string, ((e: unknown) => void)[]>
  removed: boolean
  focused: boolean
  innerHTML?: string
  setAttribute: (k: string, v: string) => void
  append: (...c: FakeEl[]) => void
  appendChild: (c: FakeEl) => FakeEl
  addEventListener: (ev: string, fn: (e: unknown) => void) => void
  remove: () => void
  focus: () => void
}

function makeDom() {
  const docListeners: Record<string, ((e: unknown) => void)[]> = {}
  const body: FakeEl[] = []
  let focused: FakeEl | null = null
  const el = (tag: string): FakeEl => {
    const e: FakeEl = {
      tag, className: '', textContent: '', attrs: {}, children: [], listeners: {}, removed: false, focused: false,
      setAttribute: (k, v) => { e.attrs[k] = v },
      append: (...c) => { e.children.push(...c) },
      appendChild: (c) => { e.children.push(c); return c },
      addEventListener: (ev, fn) => { (e.listeners[ev] ??= []).push(fn) },
      remove: () => { e.removed = true },
      focus: () => { focused = e },
    }
    Object.defineProperty(e, 'innerHTML', { set: () => { throw new Error('innerHTML used') } })
    return e
  }
  const document = {
    createElement: el,
    addEventListener: (ev: string, fn: (e: unknown) => void) => { (docListeners[ev] ??= []).push(fn) },
    removeEventListener: (ev: string, fn: (e: unknown) => void) => { docListeners[ev] = (docListeners[ev] ?? []).filter((f) => f !== fn) },
    body: { appendChild: (c: FakeEl) => { body.push(c); return c } },
  }
  const all = (root: FakeEl): FakeEl[] => [root, ...root.children.flatMap(all)]
  return {
    document, body, docListeners,
    focused: () => focused,
    find: (pred: (e: FakeEl) => boolean) => all(body[0]).find(pred),
    fire: (target: FakeEl, ev: string, e: unknown = { target }) => { for (const fn of target.listeners[ev] ?? []) fn(e) },
    key: (k: string) => { for (const fn of docListeners.keydown ?? []) fn({ key: k }) },
  }
}

type DialogOpts = { title: string; message: string; okLabel: string; danger?: boolean; content?: unknown }
function open(opts: DialogOpts) {
  const dom = makeDom()
  const t = (k: string) => k
  const confirmDialog = new Function('document', 't', `${FN}\nreturn confirmDialog`)(dom.document, t) as (o: DialogOpts) => Promise<boolean>
  const answer = confirmDialog(opts)
  const overlay = dom.body[0]
  const byText = (txt: string) => dom.find((e) => e.tag === 'button' && e.textContent === txt)!
  return { dom, answer, overlay, ok: byText(opts.okLabel), cancel: byText('common.cancel'), close: byText('×') }
}

const OPTS = { title: 'Stop the agent', message: 'Stop <b>it</b>?', okLabel: 'Stop', danger: true }

describe('confirmDialog', () => {
  it('the function is found in web/app.js', () => {
    expect(fnStart).toBeGreaterThan(-1)
    expect(fnEnd).toBeGreaterThan(fnStart)
  })

  it('shows title, message and buttons as text, a danger button, and Cancel holds the focus', () => {
    const d = open(OPTS)
    expect(d.overlay.attrs).toEqual({ role: 'dialog', 'aria-modal': 'true' })
    expect(d.dom.find((e) => e.tag === 'h2')!.textContent).toBe('Stop the agent')
    expect(d.dom.find((e) => e.tag === 'p')!.textContent).toBe('Stop <b>it</b>?')
    expect(d.ok.className).toBe('btn-danger')
    expect(d.dom.focused()).toBe(d.cancel)
  })

  it('without danger the confirm button is the primary one', () => {
    expect(open({ ...OPTS, danger: false }).ok.className).toBe('btn-primary')
  })

  it('only the confirm button resolves true; the dialog and its key listener are gone afterwards', async () => {
    const d = open(OPTS)
    d.dom.fire(d.ok, 'click')
    await expect(d.answer).resolves.toBe(true)
    expect(d.overlay.removed).toBe(true)
    expect(d.dom.docListeners.keydown).toEqual([])
  })

  it.each([
    ['Cancel', (d: ReturnType<typeof open>) => d.dom.fire(d.cancel, 'click')],
    ['the close button', (d: ReturnType<typeof open>) => d.dom.fire(d.close, 'click')],
    ['Escape', (d: ReturnType<typeof open>) => d.dom.key('Escape')],
    ['the backdrop', (d: ReturnType<typeof open>) => d.dom.fire(d.overlay, 'click', { target: d.overlay })],
  ])('%s resolves false and closes the dialog', async (_name, act) => {
    const d = open(OPTS)
    act(d)
    await expect(d.answer).resolves.toBe(false)
    expect(d.overlay.removed).toBe(true)
    expect(d.dom.docListeners.keydown).toEqual([])
  })

  it('a click inside the dialog is not a backdrop click, and another key is not Escape', async () => {
    const d = open(OPTS)
    d.dom.fire(d.overlay, 'click', { target: d.ok })
    d.dom.key('Enter')
    expect(d.overlay.removed).toBe(false)
    d.dom.fire(d.cancel, 'click')
    await expect(d.answer).resolves.toBe(false)
  })
})

// Review of #2246: the pins below prove that each button asks, not that the answer counts. With the
// `if (!ok) return` removed, "Mégse" would still send the request and every test stayed green.
// So for each call site: the answer of THIS confirmDialog is checked, and returns, before the first
// request the handler sends. (The main-agent restart button proves the same by running its handler:
// marveen-restart-button-force.test.ts, "the first confirm declined: no request at all".)
//
// UPSTREAM-SYNC (card a9417631): upstream's #2246 also pins the channel page's remove/revoke/
// disconnect buttons here -- NOT ADOPTED. Verified against the fork's actual
// web/app-auth-channel.js: removeAllowed/revokeInviteToken/the chDisconnectBtn handler still call
// native confirm(), not confirmDialog (the i18n strings for them landed separately, see the
// 'both languages' check below, but the UI wiring did not). Pinning a pre-confirmDialog guard
// shape would assert against code that does not exist. Porting those three to confirmDialog is
// real frontend production work (same character as the message-router.ts NOT ADOPTED entry
// elsewhere in this file), out of scope for a merge conflict resolution -- flag as a follow-up.
describe('a "no" stops the action: the answer is checked before the request', () => {
  // RE-HOMED (same split as 'the agent actions use it' below): agentStopBtn/deleteAgentBtn live
  // in app-agent-detail.js, not app-modals.js (APP, the confirmDialog widget itself).
  const AGENT_DETAIL = readFileSync(new URL('../../web/app-agent-detail.js', import.meta.url), 'utf-8')
  const site = (anchor: string, request: string) => {
    const i = AGENT_DETAIL.indexOf(anchor)
    const j = i < 0 ? -1 : AGENT_DETAIL.indexOf(request, i)
    return i < 0 || j < 0 ? '' : AGENT_DETAIL.slice(i, j + request.length)
  }

  it.each([
    ['agent stop', "document.getElementById('agentStopBtn').addEventListener('click'", "/stop`, { method: 'POST' })"],
    ['agent delete', "document.getElementById('deleteAgentBtn').onclick = async () => {", "{ method: 'DELETE' })"],
  ])('%s', (_name, anchor, request) => {
    const body = site(anchor, request)
    expect(body, 'handler or its request not found').not.toBe('')
    const ask = body.indexOf('const ok = await confirmDialog({')
    const guard = body.indexOf('if (!ok) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(body.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })
})

describe('the agent actions use it', () => {
  // RE-HOMED (card 1535f7f9): stop/delete/main-agent-restart live in app-agent-detail.js, not
  // app-modals.js (which only hosts the confirmDialog widget itself) -- same split as above.
  const AGENT_DETAIL = readFileSync(new URL('../../web/app-agent-detail.js', import.meta.url), 'utf-8')
  const handler = (anchor: string, endMarker: string) => {
    const i = AGENT_DETAIL.indexOf(anchor)
    return i < 0 ? '' : AGENT_DETAIL.slice(i, AGENT_DETAIL.indexOf(endMarker, i))
  }
  const STOP = handler("document.getElementById('agentStopBtn').addEventListener('click'", 'try {')
  const DELETE = handler("document.getElementById('deleteAgentBtn').onclick = async () => {", 'try {')
  const RESTART = handler("document.getElementById('marveenRestartBtn').addEventListener('click'", 'finally {')

  it.each([
    ['stop', STOP, 'agents.confirm.stop'],
    ['delete', DELETE, 'agents.confirm.delete'],
    ['main-agent restart', RESTART, 'agents.confirm.hard_restart'],
  ])('%s: a danger confirmDialog with its own title and button, no native confirm()', (_name, src, key) => {
    expect(src.length).toBeGreaterThan(50)
    expect(src).toContain('await confirmDialog({')
    expect(src).toContain(`title: t('${key}_title')`)
    expect(src).toContain(`okLabel: t('${key}_ok')`)
    expect(src).toContain('danger: true')
    expect(src).not.toMatch(/(^|[^.\w])confirm\(/)
  })

  // UPSTREAM-SYNC (card a9417631): the channel page's remove/revoke/disconnect confirmDialog
  // behavioral pins (upstream #2246) are NOT ADOPTED here -- see the matching note on the
  // '"no" stops the action' describe above for why (app-auth-channel.js still uses native
  // confirm() for all three). The i18n-key check below is unaffected and stays.

  it.each([
    'channel.confirm.remove_title', 'channel.confirm.remove_ok', 'channel.confirm.revoke_title', 'channel.confirm.revoke_ok',
    'channel.confirm.disconnect_title', 'channel.confirm.disconnect', 'channel.confirm.disconnect_ok', 'channel.toast.disconnected',
    'agents.confirm.hard_restart_title', 'agents.confirm.hard_restart_ok', 'agents.confirm.force_restart_ok',
    'agents.confirm.stop_title', 'agents.confirm.stop_ok', 'agents.confirm.delete_title', 'agents.confirm.delete_ok',
  ])('%s is in both languages', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
  })
})

// Third block: the kanban card and subtask delete, and the shared unsaved-input guard on every modal's
// backdrop (attachOverlayCloseGuard).
describe('the kanban deletes use it', () => {
  // Lives in app-kanban.js (card 1ba4997b-adjacent kanban modularisation), not app.js.
  const handler = (anchor: string, endMarker: string) => {
    const i = APP_KANBAN.indexOf(anchor)
    return i < 0 ? '' : APP_KANBAN.slice(i, APP_KANBAN.indexOf(endMarker, i))
  }
  const CARD_DELETE = handler("document.getElementById('cardDeleteBtn').onclick = async () => {", 'try {')
  const SUBTASK_DELETE = handler('delBtn.onclick = async (e) => {', 'try {')

  it.each([
    ['delete a card', CARD_DELETE, 'kanban.confirm.delete'],
    ['delete a subtask', SUBTASK_DELETE, 'kanban.confirm.delete_subtask'],
  ])('%s: a danger confirmDialog with its own title and button, no native confirm()', (_name, src, key) => {
    expect(src.length).toBeGreaterThan(50)
    expect(src).toContain('await confirmDialog({')
    expect(src).toContain(`title: t('${key}_title')`)
    expect(src).toContain(`okLabel: t('${key}_ok')`)
    expect(src).toContain('danger: true')
    expect(src).not.toMatch(/(^|[^.\w])confirm\(/)
  })

  // Review of #2247: the pins above prove that each button asks, not that the answer counts. With the
  // `if (!confirmed) return` removed on the card delete, "Mégse" would still delete the card and every
  // test stayed green. So: the answer of THIS confirmDialog is checked, and returns, before the DELETE.
  it.each([
    ['delete a card', "document.getElementById('cardDeleteBtn').onclick = async () => {", "{ method: 'DELETE' })"],
    ['delete a subtask', 'delBtn.onclick = async (e) => {', "{ method: 'DELETE' })"],
  ])('%s: a "no" stops it -- the answer is checked before the request', (_name, anchor, request) => {
    const i = APP_KANBAN.indexOf(anchor)
    const j = i < 0 ? -1 : APP_KANBAN.indexOf(request, i)
    const body = i < 0 || j < 0 ? '' : APP_KANBAN.slice(i, j + request.length)
    expect(body, 'handler or its request not found').not.toBe('')
    const ask = body.indexOf('const confirmed = await confirmDialog({')
    const guard = body.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(body.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it.each([
    'kanban.confirm.delete_title', 'kanban.confirm.delete_ok', 'kanban.confirm.delete_subtask_title', 'kanban.confirm.delete_subtask_ok',
    'common.confirm.unsaved_title', 'common.confirm.unsaved', 'common.confirm.unsaved_ok',
  ])('%s is in both languages', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
  })
})

// Fifth block: the skill approval queue (Skills page, a generated skill waiting for approval).
// UPSTREAM-SYNC (card a9417631): NOT ADOPTED. This describe block was upstream's non-conflicting
// addition, but the feature it tests -- the #skillsPending review UI (approve/reject buttons,
// per-file SHA/flagged-file/binary-preview rendering, loadPendingSkills/renderPendingSkills) --
// does not exist in this fork's JS at all (grep-verified: zero hits for loadPendingSkills,
// approve.addEventListener, skillsPending across every web/app*.js). The backend routes
// (GET /api/skills/pending[/:id]) and the HTML container (web/index.html, #skillsPending, hidden)
// already exist, so this is a real, pre-existing gap, not an invented one -- but it is a
// security-sensitive review surface (deciding whether to install an untrusted, possibly
// executable, fleet-wide skill), and building only the confirmDialog-wired approve/reject
// buttons this test checks -- WITHOUT the file-content review rendering a human needs to make
// that decision safely -- would ship something worse than not shipping it: functional buttons
// with nothing to look at before pressing them. Flagged as a follow-up for a dedicated,
// frontend-reviewed card (same posture this file's own CLAUDE.md-level precedent takes for
// every other large upstream UI reintroduction), not guessed at here. Removed rather than left
// red or half-built.

// The SHIPPED guard and overlayHasUnsavedInput, against a fake overlay, with confirmDialog injected.
describe('the unsaved-input guard on a modal backdrop', () => {
  // Lives in app-memories.js (card 72f5f13b): loaded first, before every later module that calls
  // attachOverlayCloseGuard() at its own top level.
  const gStart = APP_MEMORIES.indexOf('function overlayHasUnsavedInput(')
  const gEnd = APP_MEMORIES.indexOf('\n}\n', APP_MEMORIES.indexOf('function attachOverlayCloseGuard(')) + 3
  const GUARD = APP_MEMORIES.slice(gStart, gEnd)

  async function backdropClick(fieldValue: string, answer: boolean, target: 'overlay' | 'inside' = 'overlay') {
    let listener: ((e: { target: unknown }) => Promise<void>) | null = null
    const field = { offsetParent: {}, value: fieldValue }
    const overlay = {
      querySelectorAll: () => [field],
      addEventListener: (_ev: string, fn: (e: { target: unknown }) => Promise<void>) => { listener = fn },
    }
    const asked: { title: string; okLabel: string; danger?: boolean }[] = []
    const closed: unknown[] = []
    const confirmDialog = async (o: { title: string; okLabel: string; danger?: boolean }) => { asked.push(o); return answer }
    const confirm = () => { throw new Error('native confirm() called') }
    const attach = new Function('confirmDialog', 'confirm', 'closeModal', 't', `${GUARD}\nreturn attachOverlayCloseGuard`)(
      confirmDialog, confirm, (o: unknown) => { closed.push(o) }, (k: string) => k,
    ) as (o: unknown) => void
    attach(overlay)
    await listener!({ target: target === 'overlay' ? overlay : {} })
    return { asked, closed: closed.length }
  }

  it('the guard is found in web/app.js', () => {
    expect(gStart).toBeGreaterThan(-1)
    expect(GUARD).toContain('function attachOverlayCloseGuard(')
  })

  it('an empty form closes on a backdrop click, without a dialog', async () => {
    expect(await backdropClick('', false)).toEqual({ asked: [], closed: 1 })
    expect(await backdropClick('   ', false)).toEqual({ asked: [], closed: 1 })
  })

  it('typed text asks first, with a danger button; "no" keeps the modal open', async () => {
    const r = await backdropClick('half a page of notes', false)
    expect(r.asked).toEqual([expect.objectContaining({ title: 'common.confirm.unsaved_title', okLabel: 'common.confirm.unsaved_ok', danger: true })])
    expect(r.closed).toBe(0)
  })

  it('typed text and "yes" closes the modal', async () => {
    expect((await backdropClick('half a page of notes', true)).closed).toBe(1)
  })

  it('a click inside the modal is not a backdrop click', async () => {
    expect(await backdropClick('half a page of notes', true, 'inside')).toEqual({ asked: [], closed: 0 })
  })
})

describe('kanban: the Hungarian texts say "részfeladat", not "subtask" or "alfeladat"', () => {
  it.each(['kanban.modal.subtasks_title', 'kanban.breakdown.created_count', 'kanban.breakdown.accept_btn'])('%s', (key) => {
    const line = HU.split('\n').find((l) => l.includes(`'${key}':`)) ?? ''
    expect(line).toMatch(/észfeladat/)
    expect(line.slice(line.indexOf(':'))).not.toMatch(/subtask/i)
  })

  it('no Hungarian UI text says "alfeladat" any more', () => {
    expect(HU).not.toMatch(/alfeladat/i)
  })

  // Review of #2248: the README said "alfeladat-beágyazás" too; the docs a reader opens first follow the
  // same word as the board.
  //
  // UPSTREAM-SYNC (card a9417631): NOT ADOPTED for README.md specifically. The fork's own
  // "Fleet-workflow" bullet (README.md) uses "alfeladat" as the fleet's actual PROCESS
  // terminology (Fázis -> Feladat -> alfeladat -> al-alfeladat, same word used throughout
  // CLAUDE.md and the project-workflow skill), not a leftover kanban-UI label -- it is a
  // different layer than kanban.modal.subtasks_title etc. above, which already says
  // "részfeladat" from a prior adoption round and is unaffected. Renaming the fleet's own
  // process vocabulary is a real naming decision (would need to touch CLAUDE.md too, fleet-wide,
  // not a merge side effect) -- flag as a follow-up, do not adopt here. docs/kanban.md and
  // docs/ideabox.md do not say "alfeladat" (verified), so only README.md is actually affected.
  it.each(['docs/kanban.md', 'docs/ideabox.md'])('%s does not say "alfeladat" either', (file) => {
    expect(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf-8')).not.toMatch(/alfeladat/i)
  })
})

// Fourth block: the skill, schedule and memory deletes. The memory question was hard-coded, unaccented
// Hungarian with no English; it is a lang key now.
describe('the skill, schedule and memory deletes use it', () => {
  // Each site names the module file it actually lives in now (skills/schedules/memories each
  // modularised to their own app-*.js slice).
  const SITES = [
    ['delete a skill', APP_SKILLS_DETAIL, "const delBtn = item.querySelector('.btn-icon-danger')", 'skills.confirm.delete'],
    ['delete a schedule', APP_SCHEDULES, `row.querySelector('[data-action="delete"]').addEventListener('click'`, 'tasks.confirm.task_delete'],
    ['delete a memory', APP_MEMORIES, "const delBtn = item.querySelector('.btn-danger')", 'memories.confirm.delete'],
  ] as const

  it.each(SITES)('%s: a danger confirmDialog with its own title and button, no native confirm()', (_name, file, anchor, key) => {
    const i = file.indexOf(anchor)
    const src = i < 0 ? '' : file.slice(i, file.indexOf('try {', i))
    expect(src.length).toBeGreaterThan(50)
    expect(src).toContain('await confirmDialog({')
    expect(src).toContain(`title: t('${key}_title')`)
    expect(src).toContain(`message: t('${key}'`)
    expect(src).toContain(`okLabel: t('${key}_ok')`)
    expect(src).toContain('danger: true')
    expect(src).not.toMatch(/(^|[^.\w])confirm\(/)
  })

  it.each(SITES)('%s: a "no" stops it -- the answer is checked before the request', (_name, file, anchor) => {
    const request = "{ method: 'DELETE' })"
    const i = file.indexOf(anchor)
    const j = i < 0 ? -1 : file.indexOf(request, i)
    const body = i < 0 || j < 0 ? '' : file.slice(i, j + request.length)
    expect(body, 'handler or its request not found').not.toBe('')
    const ask = body.indexOf('const confirmed = await confirmDialog({')
    const guard = body.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(body.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('the memory question is no longer hard-coded', () => {
    expect(APP_MEMORIES).not.toContain('Biztosan torlod ezt az emleket')
  })

  it.each(SITES.flatMap(([, , , key]) => [key, `${key}_title`, `${key}_ok`]))('%s is in both languages', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
  })
})

describe('the connector removes and deletes use it', () => {
  const SITES = [
    ['uninstall from the MCP catalog', 'async function catalogUninstall(item) {', 'connectors.confirm.remove', '/uninstall`, { method: \'DELETE\' })'],
    ['delete a GitHub repo', "item.querySelector('.github-repo-delete').addEventListener('click'", 'connectors.confirm.repo_delete', "{ method: 'DELETE' })"],
    ['delete a connector', "document.getElementById('connectorDeleteBtn').onclick", 'connectors.confirm.delete', "{ method: 'DELETE' })"],
  ] as const

  // Lives in app-connectors.js (card 1ba4997b-adjacent connectors modularisation), not app-modals.js.
  const handler = (anchor: string, request: string) => {
    const i = APP_CONNECTORS.indexOf(anchor)
    const j = i < 0 ? -1 : APP_CONNECTORS.indexOf(request, i)
    return i < 0 || j < 0 ? '' : APP_CONNECTORS.slice(i, j + request.length)
  }

  it.each(SITES)('%s: a danger confirmDialog with its own title and button, no native confirm()', (_name, anchor, key, request) => {
    const src = handler(anchor, request)
    expect(src, 'handler or its request not found').not.toBe('')
    expect(src).toContain('await confirmDialog({')
    expect(src).toContain(`title: t('${key}_title')`)
    expect(src).toContain(`message: t('${key}'`)
    expect(src).toContain(`okLabel: t('${key}_ok')`)
    expect(src).toContain('danger: true')
    expect(src).not.toMatch(/(^|[^.\w])confirm\(/)
  })

  it.each(SITES)('%s: a "no" stops it -- the answer is checked before the request', (_name, anchor, _key, request) => {
    const body = handler(anchor, request)
    expect(body, 'handler or its request not found').not.toBe('')
    const ask = body.indexOf('const confirmed = await confirmDialog({')
    const guard = body.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(body.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('the two hard-coded, unaccented questions are gone', () => {
    expect(APP).not.toContain('`Torlod: ${r.name')
    expect(APP).not.toContain('Biztosan torlod: ${connector.name}')
  })

  it('the GitHub repo install questions have their titles and buttons in both languages', () => {
    for (const key of ['install_confirm_title', 'install_confirm_ok', 'scripts_skipped_confirm_title', 'scripts_skipped_confirm_ok', 'github_repos']) {
      expect(HU).toContain(`'connectors.${key}':`)
      expect(EN).toContain(`'connectors.${key}':`)
    }
  })

  it('a multi-paragraph question keeps its line breaks', () => {
    const CSS = readFileSync(new URL('../../web/style.css', import.meta.url), 'utf-8')
    const rule = CSS.slice(CSS.indexOf('.confirm-dialog p {'), CSS.indexOf('}', CSS.indexOf('.confirm-dialog p {')))
    expect(rule).toContain('white-space: pre-line')
  })

  it('the GitHub repo section has no unaccented labels left', () => {
    const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
    // RE-HOMED (card e3639e67): the GitHub repo section lives in app-connectors.js, not
    // app-modals.js -- checking APP here was vacuous and missed a real title="Torles"/
    // title="Frissites" leftover (fixed this card; see "no unaccented 'Torles' tooltip" above).
    for (const src of [APP_CONNECTORS, HTML]) {
      expect(src).not.toContain('Telepites')
      expect(src).not.toContain('GitHub repok')
      expect(src).not.toContain('title="Frissites"')
    }
  })

  it.each(SITES.flatMap(([, , key]) => [key, `${key}_title`, `${key}_ok`]))('%s is in both languages', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
  })
})

describe('the Claude plan delete uses it', () => {
  // RE-HOMED (card e3639e67, upstream commit 6a8f7d254): deleteClaudePlan/claudePlanUsers and the
  // wiring that calls them live in web/app-claude-plans.js (this fork's own card c6e8a919 module
  // split, already on develop before this card), not app-modals.js -- the generic confirmDialog()
  // widget itself is the only thing app-modals.js has, so the Claude-plan-specific source for this
  // whole describe block reads from APP_CLAUDE_PLANS.
  const between = (from: string, to: string) => {
    const i = APP_CLAUDE_PLANS.indexOf(from)
    const j = i < 0 ? -1 : APP_CLAUDE_PLANS.indexOf(to, i)
    return i < 0 || j < 0 ? '' : APP_CLAUDE_PLANS.slice(i, j)
  }
  const DEL = between('async function deleteClaudePlan(', '\n}\n')
  const USERS = between('async function claudePlanUsers(', '\n}\n')

  it('the handler was found', () => {
    expect(DEL).not.toBe('')
    expect(USERS).not.toBe('')
  })

  // The real deleteClaudePlan and claudePlanUsers, with the dialog captured and the Hungarian texts filled in.
  function load(agentList: unknown, answer = false) {
    const asked: string[] = []
    const calls: Array<{ url: string; method: string }> = []
    const tr = (key: string, vars: Record<string, string> = {}) => {
      const line = HU.split('\n').find(l => l.includes(`'${key}':`)) ?? ''
      const text = line.slice(line.indexOf(':') + 1).trim().replace(/^'|',?$/g, '')
      return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '')
    }
    const fetchStub = async (url: string, init: { method?: string } = {}) => {
      calls.push({ url, method: init.method || 'GET' })
      if (url === '/api/agents') {
        if (agentList instanceof Error) throw agentList
        return { ok: true, json: async () => agentList }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const run = new Function('confirmDialog', 't', 'fetch', 'showToast', 'loadClaudePlansList', 'readActionReply', 'refusalReason',
      `${USERS}\n}\n${DEL}\n}\nreturn deleteClaudePlan`)(
      async (o: { message: string }) => { asked.push(o.message); return answer },
      tr, fetchStub, () => {}, async () => {},
      async (res: { ok: boolean; json: () => Promise<unknown> }) => ({ ok: res.ok, body: await res.json().catch(() => ({})) }),
      (res: { status?: number }, body: { error?: string }) => body?.error || `HTTP ${res.status ?? ''}`,
    ) as (plan: Record<string, unknown>, rotationUsers?: string[]) => Promise<void>
    return { run, asked, calls }
  }

  it('the Vault sentence only for a token-mode plan: a configDir plan has no token there', async () => {
    const h = load([])
    await h.run({ id: 'p1', label: 'Mappás', configDir: '/home/x/.claude-p1' })
    await h.run({ id: 'p2', label: 'Tokenes', tokenSecretId: 'claude-plan-token-p2' })
    expect(h.asked[0]).toContain('"Mappás"?')
    expect(h.asked[0]).not.toContain('Vault')
    expect(h.asked[1]).toContain('"Tokenes"? A tokenje a Vaultból is törlődik.')
  })

  it('the agents set to the plan in the agent editor are named too, next to the rotation record, once each', async () => {
    const h = load([
      { name: 'kutato', claudePlan: 'p1' },
      { name: 'irnok', claudePlan: 'p1' },
      { name: 'masik', claudePlan: 'p9' },
      { name: 'semmi', claudePlan: null },
    ])
    await h.run({ id: 'p1', label: 'Mappás', configDir: '/x' }, ['fo', 'irnok'])
    expect(h.asked[0]).toContain('\n\nEzek az ügynökök erre a planre vannak állítva: "fo", "irnok", "kutato".')
    expect(h.asked[0]).not.toMatch(/masik|semmi/)
  })

  it('no agent on the plan: no second paragraph; an unreadable agent list still names the rotation record', async () => {
    const none = load([{ name: 'masik', claudePlan: 'p9' }])
    await none.run({ id: 'p1', label: 'Mappás', configDir: '/x' })
    expect(none.asked[0]).not.toContain('\n\n')
    const broken = load(new Error('network'))
    await broken.run({ id: 'p1', label: 'Mappás', configDir: '/x' }, ['fo'])
    expect(broken.asked[0]).toContain('"fo"')
  })

  it('a "no" sends no DELETE, a "yes" sends it after the question', async () => {
    const no = load([])
    await no.run({ id: 'p1', label: 'Mappás', configDir: '/x' })
    expect(no.calls.filter(c => c.method === 'DELETE')).toEqual([])
    const yes = load([], true)
    await yes.run({ id: 'p1', label: 'Mappás', configDir: '/x' })
    expect(yes.calls.filter(c => c.method === 'DELETE')).toEqual([{ url: '/api/claude-plans/p1', method: 'DELETE' }])
  })

  it('a danger confirmDialog with its own title and button, naming the plan by its label, no native confirm()', () => {
    expect(DEL).toContain('const confirmed = await confirmDialog({')
    expect(DEL).toContain("title: t('settings.claude_plans.confirm_delete_title')")
    expect(DEL).toContain("t('settings.claude_plans.confirm_delete', { label: plan.label || id })")
    expect(DEL).toContain("okLabel: t('settings.claude_plans.confirm_delete_ok')")
    expect(DEL).toContain('danger: true')
    expect(DEL).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
  })

  it('a "no" stops it, before the request', () => {
    const ask = DEL.indexOf('const confirmed = await confirmDialog({')
    const guard = DEL.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(DEL.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('the agents on the plan are named in a second paragraph, from the rotation state and the agent list', () => {
    expect(APP_CLAUDE_PLANS).toContain("const planUsers = Object.entries(state.activePlanByAgent || {}).filter(([, id]) => id === plan.id).map(([agent]) => agent)")
    expect(APP_CLAUDE_PLANS).toContain("delBtn.addEventListener('click', () => deleteClaudePlan(plan, planUsers))")
    expect(DEL).toContain('const users = await claudePlanUsers(id, rotationUsers)')
    expect(DEL).toContain("if (plan.tokenSecretId) message += ' ' + t('settings.claude_plans.confirm_delete_token')")
    expect(DEL).toContain("if (users.length) message += '\\n\\n' + t('settings.claude_plans.confirm_delete_used_by', { agents: ")
  })

  it('the old texts are gone, and the keys are in both languages with their placeholders', () => {
    for (const lang of [HU, EN]) {
      expect(lang.split('\n').find(l => l.includes("'settings.claude_plans.confirm_delete':"))).not.toContain('regisztry')
      for (const key of ['settings.claude_plans.confirm_delete', 'settings.claude_plans.confirm_delete_title', 'settings.claude_plans.confirm_delete_ok',
        'settings.claude_plans.confirm_delete_used_by', 'settings.claude_plans.confirm_delete_token', 'settings.claude_plans.confirm_switch', 'settings.claude_plans.confirm_switch_title', 'settings.claude_plans.confirm_switch_ok']) {
        expect(lang, key).toContain(`'${key}':`)
      }
      expect(lang.split('\n').find(l => l.includes("'settings.claude_plans.confirm_delete':"))).toContain('{label}')
      // The Vault is its own sentence, added only for a token-mode plan.
      expect(lang.split('\n').find(l => l.includes("'settings.claude_plans.confirm_delete':"))).not.toContain('Vault')
      expect(lang.split('\n').find(l => l.includes("'settings.claude_plans.confirm_delete_used_by':"))).toContain('{agents}')
      expect(lang.split('\n').find(l => l.includes("'settings.claude_plans.confirm_switch':"))).toContain('{label}')
    }
    expect(HU.split('\n').find(l => l.includes("'settings.claude_plans.confirm_switch':"))).not.toMatch(/agent|session/)
  })
})

describe('the Vault deletes use it', () => {
  const SITES = [
    ['delete a secret from the Connectors list', "<span class=\"github-repo-date\">${escapeHtml(s.id)} &middot; ${date}</span>", 'vault.confirm.delete', "{ method: 'DELETE' })"],
    ['delete an SSH key', "tbody.querySelectorAll('.ssh-key-delete-btn').forEach", 'vault.ssh.confirm.key_delete', "{ method: 'DELETE' })"],
    ['delete an SSH server', "document.querySelectorAll('.ssh-delete-btn').forEach", 'vault.ssh.confirm.server_delete', "{ method: 'DELETE' })"],
    ['delete a secret from the Vault page', "list.querySelectorAll('.vault-card-delete').forEach", 'vault.confirm.delete', "{ method: 'DELETE' })"],
  ] as const

  // RE-HOMED (card e3639e67, upstream commit 6a8f7d254): the Vault/SSH delete sites live in
  // web/app-connectors.js (card 4f5e43e6's module split), not app-modals.js.
  const handler = (anchor: string, request: string) => {
    const i = APP_CONNECTORS.indexOf(anchor)
    const j = i < 0 ? -1 : APP_CONNECTORS.indexOf(request, i)
    return i < 0 || j < 0 ? '' : APP_CONNECTORS.slice(i, j + request.length)
  }

  it.each(SITES)('%s: a danger confirmDialog with its own title and button, no native confirm()', (_name, anchor, key, request) => {
    const src = handler(anchor, request)
    expect(src, 'handler or its request not found').not.toBe('')
    expect(src).toContain('await confirmDialog({')
    expect(src).toContain(`title: t('${key}_title')`)
    expect(src).toContain(`t('${key}', { name: `)
    expect(src).toMatch(/\bmessage(: t\(|,)/)
    expect(src).toContain(`okLabel: t('${key}_ok')`)
    expect(src).toContain('danger: true')
    expect(src).not.toMatch(/(^|[^.\w])confirm\(/)
  })

  it.each(SITES)('%s: a "no" stops it -- the answer is checked before the request', (_name, anchor, _key, request) => {
    const body = handler(anchor, request)
    expect(body, 'handler or its request not found').not.toBe('')
    const ask = body.indexOf('const confirmed = await confirmDialog({')
    const guard = body.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(body.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('the SSH key question names the servers that lose the key, and both lists reload after it', () => {
    const src = handler("tbody.querySelectorAll('.ssh-key-delete-btn').forEach", 'await loadSshServers()')
    expect(src, 'handler or its server reload not found').not.toBe('')
    expect(src, 'the server reload must be in this handler').not.toContain('function _refreshKeySelects')
    expect(src).toContain('_sshServers')
    expect(src).toContain("if (servers.length) message += '\\n\\n' + t('vault.ssh.confirm.key_delete_servers', { servers: ")
    expect(src).toContain('if (!res.ok) showToast(')
    expect(src).toContain('await loadSshKeys()')
    for (const lang of [HU, EN]) {
      const line = lang.split('\n').find(l => l.includes("'vault.ssh.confirm.key_delete_servers':")) || ''
      expect(line).toContain('{servers}')
    }
  })

  it('the hard-coded questions and the "Törlés sikertelen" toast are gone', () => {
    expect(APP_CONNECTORS).not.toContain('`Torlod: ${s.label}?`')
    expect(APP_CONNECTORS).not.toContain('`Torlod: ${id}?`')
    expect(APP_CONNECTORS).not.toContain('`Törlöd: ${id}?`')
    expect(APP_CONNECTORS).not.toContain('Biztosan törlöd ezt a kulcsot?')
    expect(APP_CONNECTORS).not.toContain("showToast('Törlés sikertelen')")
  })

  it('no unaccented "Torles" tooltip is left', () => {
    const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
    expect(APP_CONNECTORS).not.toContain('title="Torles"')
    expect(HTML).not.toContain('title="Torles"')
  })

  it('the Vault and Paths sections have no unaccented labels left, and they translate', () => {
    const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
    for (const gone of ['titkositott', 'Kulcs nev ', 'placeholder="Ertek"', '>Hozzaad<', ' Utvonalak ']) expect(HTML).not.toContain(gone)
    for (const key of ['connectors.vault_section', 'connectors.vault_id_ph', 'connectors.vault_value_ph', 'connectors.external_paths']) {
      expect(HTML).toContain(`"${key}"`)
      expect(HU).toContain(`'${key}':`)
      expect(EN).toContain(`'${key}':`)
    }
  })

  it.each([...new Set(SITES.flatMap(([, , key]) => [key, `${key}_title`, `${key}_ok`]))])('%s is in both languages and names the item', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
    if (!key.endsWith('_title') && !key.endsWith('_ok')) {
      for (const lang of [HU, EN]) {
        const line = lang.split('\n').find(l => l.includes(`'${key}':`)) || ''
        expect(line).toContain('{name}')
      }
    }
  })
})

describe('the pending retry cancel and the background task stop use it', () => {
  // RE-HOMED (card e3639e67, upstream commit 6a8f7d254): the pending-retry cancel lives in
  // web/app-schedules.js and the background-task stop/view in web/app-bg-tasks.js (card
  // 4f5e43e6's module split), not app-modals.js.
  const PENDING = (() => {
    const i = APP_SCHEDULES.indexOf("container.querySelectorAll('[data-action=\"cancel-pending\"]').forEach")
    const j = i < 0 ? -1 : APP_SCHEDULES.indexOf('\n}\n', i)
    return i < 0 || j < 0 ? '' : APP_SCHEDULES.slice(i, j)
  })()
  const between = (from: string, to: string) => {
    const i = APP_BG_TASKS.indexOf(from)
    const j = i < 0 ? -1 : APP_BG_TASKS.indexOf(to, i)
    return i < 0 || j < 0 ? '' : APP_BG_TASKS.slice(i, j)
  }
  const BG = between('async function cancelBgTask(', '\n}\n')
  const VIEW = between('async function viewBgTask(', '\n}\n')

  it('the handlers were found', () => {
    for (const part of [PENDING, BG, VIEW]) expect(part).not.toBe('')
  })

  it('the pending retry cancel: a danger confirmDialog naming the task and its agent, no native confirm()', () => {
    expect(PENDING).toContain('const confirmed = await confirmDialog({')
    expect(PENDING).toContain("title: t('tasks.confirm.cancel_pending_title')")
    expect(PENDING).toContain("t('tasks.confirm.cancel_pending', { name: r.taskName || id, agent: r.agentName })")
    expect(PENDING).toContain("t('tasks.confirm.cancel_pending_no_agent', { name: (r && r.taskName) || id })")
    expect(PENDING).toContain("okLabel: t('tasks.confirm.cancel_pending_ok')")
    expect(PENDING).toContain('danger: true')
    expect(PENDING).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
  })

  it('a failed cancel says so in a translated toast instead of only the console, and the list is reloaded', () => {
    expect(PENDING).toContain("if (!res.ok) showToast(t('tasks.toast.cancel_pending_error'))")
    expect(PENDING).toContain("catch {\n        showToast(t('tasks.toast.cancel_pending_error'))")
    expect(PENDING).not.toContain('console.error')
  })

  it('the background task stop: a danger confirmDialog naming the task and its agent, no native confirm()', () => {
    expect(BG).toContain('const confirmed = await confirmDialog({')
    expect(BG).toContain("title: t('bgTasks.cancel.title')")
    expect(BG).toContain("t('bgTasks.cancel.confirm', { id, agent })")
    expect(BG).toContain("okLabel: t('bgTasks.cancel.ok')")
    expect(BG).toContain('danger: true')
    expect(BG).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
    // RE-WIRED (develop 8827de46f: inline onclick attributes replaced with addEventListener
    // delegation, CSP/injection hardening). The button carries data-task-id/data-agent-id instead
    // of baking the ids into an inline handler string; the delegated click listener must forward
    // BOTH to cancelBgTask, or the confirm dialog silently loses the agent name on every stop.
    expect(APP_BG_TASKS).toContain('data-action="cancel" data-task-id="${esc(task.id)}" data-agent-id="${esc(task.agent_id)}"')
    expect(APP_BG_TASKS).toContain("cancelBgTask(id, btn.getAttribute('data-agent-id') || undefined)")
  })

  it('without an agent name the question has no empty parentheses', async () => {
    // The real cancelBgTask, with the dialog captured and "no" answered.
    const asked: string[] = []
    const tr = (key: string, vars: Record<string, string> = {}) => {
      const line = HU.split('\n').find(l => l.includes(`'${key}':`)) ?? ''
      const text = line.slice(line.indexOf(':') + 1).trim().replace(/^'|',?$/g, '')
      return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '')
    }
    const run = new Function('confirmDialog', 't', 'fetch', `${BG}\n}\nreturn cancelBgTask`)(
      async (o: { message: string }) => { asked.push(o.message); return false },
      tr,
      () => { throw new Error('no request after a "no"') },
    )
    await run('bg-1', 'marketing')
    await run('bg-2', '')
    await run('bg-3', undefined)
    expect(asked[0]).toContain('bg-1 (marketing)?')
    for (const m of asked.slice(1)) {
      expect(m).not.toContain('()')
      expect(m).toMatch(/bg-\d\? A futó munka megszakad/)
    }
    expect(PENDING).toContain('message: (r && r.agentName)\n')
  })

  it('a "no" stops both, before the request', () => {
    for (const handler of [PENDING, BG]) {
      const ask = handler.indexOf('const confirmed = await confirmDialog({')
      const guard = handler.indexOf('if (!confirmed) return')
      expect(ask).toBeGreaterThan(-1)
      expect(guard).toBeGreaterThan(ask)
      expect(handler.slice(0, guard)).not.toMatch(/\bfetch\(/)
    }
  })

  it('the hard-coded "Hiba" toasts are gone from the background task section', () => {
    expect(BG).not.toContain("showToast('Hiba')")
    expect(VIEW).not.toContain("showToast('Hiba')")
    expect(BG).toContain("showToast(t('bgTasks.toast.stop_error'))")
    expect(VIEW).toContain("showToast(t('bgTasks.load_error'))")
  })

  it('the keys are in both languages, with their placeholders', () => {
    for (const key of ['tasks.confirm.cancel_pending', 'tasks.confirm.cancel_pending_title', 'tasks.confirm.cancel_pending_ok', 'tasks.toast.cancel_pending_error',
      'tasks.confirm.cancel_pending_no_agent', 'bgTasks.cancel.confirm_no_agent',
      'bgTasks.cancel.confirm', 'bgTasks.cancel.title', 'bgTasks.cancel.ok', 'bgTasks.toast.stop_error', 'bgTasks.load_error']) {
      for (const lang of [HU, EN]) expect(lang, key).toContain(`'${key}':`)
    }
    for (const lang of [HU, EN]) {
      const pending = lang.split('\n').find(l => l.includes("'tasks.confirm.cancel_pending':")) ?? ''
      expect(pending).toContain('{name}')
      expect(pending).toContain('{agent}')
      const bg = lang.split('\n').find(l => l.includes("'bgTasks.cancel.confirm':")) ?? ''
      expect(bg).toContain('{id}')
      expect(bg).toContain('{agent}')
      for (const key of ['tasks.confirm.cancel_pending_no_agent', 'bgTasks.cancel.confirm_no_agent']) {
        const line = lang.split('\n').find(l => l.includes(`'${key}':`)) ?? ''
        expect(line, key).not.toContain('{agent}')
        expect(line, key).not.toContain('(')
      }
    }
  })
})

// DEFERRED (card e3639e67, DECISIONS.md "custom-provider delete not ported" entry): upstream's
// provider-delete pins a usedBy-aware delete (confirmDialog naming agents on the provider, a
// usage warning) over a custom-AI-provider list+delete feature this fork does not have AT ALL --
// confirmed: src/web/custom-providers.ts has no DELETE route, and no 'data-provider-delete' /
// usedBy concept exists anywhere in web/*.js. Unlike the Claude-plan/idea cases above (frontend
// wiring missing, backend already there), here BOTH sides are missing: a bigger net-new feature,
// not a file-move or a confirm()->confirmDialog() port. Owner: card 1fa4a9d9 (backend3, Pair-FE
// fron-ted, contract-first; MikroB msg 31477) -- that card re-enables this block.
describe('the custom provider delete uses it', () => {
  it('deferred -- see the DEFERRED comment above this describe block', () => {
    expect(true).toBe(true)
  })

  const anchor = "tbody.querySelectorAll('[data-provider-delete]').forEach"
  const handler = (() => {
    const i = APP.indexOf(anchor)
    const end = "catch { showToast(t('providers.toast.delete_error')) }"
    const j = i < 0 ? -1 : APP.indexOf(end, i)
    return i < 0 || j < 0 ? '' : APP.slice(i, j + end.length)
  })()

  if (false) {
  it('a danger confirmDialog with its own title and button, naming the provider, no native confirm()', () => {
    expect(handler, 'handler not found').not.toBe('')
    expect(handler).toContain('const confirmed = await confirmDialog({')
    expect(handler).toContain("title: t('providers.confirm.delete_title')")
    expect(handler).toContain("t('providers.confirm.delete', { name: (p && p.label) || id })")
    expect(handler).toContain("okLabel: t('providers.confirm.delete_ok')")
    expect(handler).toContain('danger: true')
    expect(handler).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
  })

  it('a "no" stops it -- the answer is checked before the request', () => {
    const ask = handler.indexOf('const confirmed = await confirmDialog({')
    const guard = handler.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(handler.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('the question names the agents that use the provider, from the list\'s usedBy', () => {
    expect(handler).toContain('const users = (p && p.usedBy) || []')
    expect(handler).toContain("if (users.length) message += '\\n\\n' + t('providers.confirm.delete_used_by', { agents: ")
  })

  it('a failed delete shows a translated toast, or the server\'s reason', () => {
    expect(handler).toContain("showToast(err.error || t('providers.toast.delete_error'))")
    expect(handler).toContain('loadAvailableModels()')
  })

  it('the hard-coded question and error are gone, and the keys are in both languages', () => {
    expect(APP).not.toContain('providert?`')
    expect(APP).not.toContain("alert('Hiba a törléskor.')")
    for (const key of ['providers.confirm.delete_title', 'providers.confirm.delete', 'providers.confirm.delete_used_by', 'providers.confirm.delete_ok', 'providers.toast.delete_error']) {
      for (const lang of [HU, EN]) expect(lang, key).toContain(`'${key}':`)
    }
    for (const lang of [HU, EN]) {
      expect(lang.split('\n').find(l => l.includes("'providers.confirm.delete':"))).toContain('{name}')
      expect(lang.split('\n').find(l => l.includes("'providers.confirm.delete_used_by':"))).toContain('{agents}')
    }
  })
  }
})

describe('the idea and idea attachment deletes use it', () => {
  // RE-HOMED (card e3639e67, upstream commit 6a8f7d254): deleteIdeaItem lives in
  // web/app-ideas.js (card 4f5e43e6's module split), not app-modals.js -- same reason as the
  // Claude-plan describe block above.
  const between = (from: string, to: string) => {
    const i = APP_IDEAS.indexOf(from)
    const j = i < 0 ? -1 : APP_IDEAS.indexOf(to, i)
    return i < 0 || j < 0 ? '' : APP_IDEAS.slice(i, j)
  }
  const IDEA = between('async function deleteIdeaItem(', '\n}\n')

  it('the handler was found', () => {
    expect(IDEA).not.toBe('')
  })

  it('the idea delete: a danger confirmDialog with its own title and button, naming the idea, no native confirm()', () => {
    expect(IDEA).toContain('const confirmed = await confirmDialog({')
    expect(IDEA).toContain("title: t('ideas.confirm.delete_title')")
    expect(IDEA).toContain("t('ideas.confirm.delete', { title: (idea && idea.title) || id })")
    expect(IDEA).toContain("okLabel: t('ideas.confirm.delete_ok')")
    expect(IDEA).toContain('danger: true')
    expect(IDEA).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
    // it borrowed the Kanban card's question before
    expect(IDEA).not.toContain('kanban.confirm.delete')
  })

  it('the idea delete says that its attachments and comments go with it', () => {
    expect(IDEA).toContain("'\\n\\n' + t('ideas.confirm.delete_children')")
  })

  // RE-ENABLED (card d9425eee, fron-ted): the idea-attachment frontend UI (upload widget, list
  // rendering with a PDF-text marker, download links, delete button) is now built in
  // web/app-ideas.js against the existing backend (src/web/routes/ideas.ts). The upstream spec's
  // literal `onclick="deleteIdeaAttachmentItem(...)"` wiring is NOT used here: this fork's CSP
  // (card bac41395/807d6afb, src/__tests__/csp.test.ts) has no 'unsafe-inline' on script-src, so
  // an inline onclick= attribute built into innerHTML is silently dropped by the browser -- the
  // same class of bug that test guards against for app-ideas.js by name. The button instead
  // carries data-action="delete-attachment" + data-attachment-id/-filename, picked up by a
  // delegated click listener on #ideaAttachmentsList, matching every other idea action button's
  // existing data-action pattern in this file.
  it('the attachment delete: a danger confirmDialog naming the file, no native confirm(), and no inline onclick= (CSP)', () => {
    const ATTACH = between('async function deleteIdeaAttachmentItem(', '\n}\n')
    expect(ATTACH).toContain('const confirmed = await confirmDialog({')
    expect(ATTACH).toContain("title: t('ideas.detail.attach.confirm_delete_title')")
    expect(ATTACH).toContain("t('ideas.detail.attach.confirm_delete', { name: filename || '' })")
    expect(ATTACH).toContain("okLabel: t('ideas.detail.attach.confirm_delete_ok')")
    expect(ATTACH).toContain('danger: true')
    expect(ATTACH).not.toMatch(/(^|[^.\w])(confirm|alert)\(/)
    expect(APP_IDEAS).not.toContain('onclick="deleteIdeaAttachmentItem(')
    expect(APP_IDEAS).toContain('data-action="delete-attachment"')
    expect(APP_IDEAS).toContain("deleteIdeaAttachmentItem(btn.dataset.attachmentId, btn.dataset.attachmentFilename)")
  })

  it('a "no" stops it, before the request', () => {
    const ask = IDEA.indexOf('const confirmed = await confirmDialog({')
    const guard = IDEA.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(IDEA.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  // CYBERSEC J-2 (card f206006f, follow-up to d9425eee comment 45125, mutant M5): the IDEA block
  // above already pins this for the idea delete itself, but the attachment delete is a separate
  // handler with its own confirmDialog call and its own fetch -- unpinned, M5 (ignore the confirm
  // result) stayed green on the prior gate.
  it('the attachment delete: a "no" stops it, before the request', () => {
    const ATTACH = between('async function deleteIdeaAttachmentItem(', '\n}\n')
    const ask = ATTACH.indexOf('const confirmed = await confirmDialog({')
    const guard = ATTACH.indexOf('if (!confirmed) return')
    expect(ask).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(ask)
    expect(ATTACH.slice(0, guard)).not.toMatch(/\bfetch\(/)
  })

  it('a failed idea delete shows the server\'s reason or a translated toast, and the list is not reloaded as if it worked', () => {
    expect(IDEA).toContain("showToast(err.error || t('ideas.toast.delete_error'), 'error')")
    expect(IDEA).toContain("catch { showToast(t('ideas.toast.delete_error'), 'error'); return }")
    expect(IDEA).toContain("showToast(err.error || t('ideas.toast.delete_error'), 'error')\n      return\n    }")
    expect(IDEA.indexOf('loadIdeasPage()')).toBeGreaterThan(IDEA.indexOf('if (!res.ok) {'))
  })

  it('the keys are in both languages, with their placeholders', () => {
    for (const key of ['ideas.confirm.delete_title', 'ideas.confirm.delete', 'ideas.confirm.delete_children', 'ideas.confirm.delete_ok',
      'ideas.detail.attach.confirm_delete', 'ideas.detail.attach.confirm_delete_title', 'ideas.detail.attach.confirm_delete_ok', 'ideas.toast.delete_error']) {
      for (const lang of [HU, EN]) expect(lang, key).toContain(`'${key}':`)
    }
    for (const lang of [HU, EN]) {
      expect(lang.split('\n').find(l => l.includes("'ideas.confirm.delete':"))).toContain('{title}')
      expect(lang.split('\n').find(l => l.includes("'ideas.detail.attach.confirm_delete':"))).toContain('{name}')
    }
  })
})
