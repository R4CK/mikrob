// #2405 review: the open thread's live poll compares the newest page it polls
// with the newest page it drew. created_at is whole seconds and the API pages by
// (created_at DESC, id DESC); when the client sorted by created_at alone, two
// messages in the same second at the page boundary put different ids into the
// two pages, the signatures never matched and every poll redrew the thread.
// The functions run OUT OF the shipped web/app-messages.js, against a fake API
// that orders the way db.ts does. Adopted for card 5720608c (upstream 70737076c,
// base feature e59cdae0f) -- see app-messages.js for the ported implementation.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app-messages.js'), 'utf-8')

type Msg = { id: number; created_at: number; status: string; result: string | null; completed_at: number | null }

function harness(server: Msg[], opts: { fetchImpl?: typeof fetch; ownerName?: string; container?: any } = {}) {
  const start = APP.indexOf('function chatWithReplies(')
  const end = APP.indexOf('function renderChatBubbles(')
  // A moved or renamed function must fail the test, not quietly produce a stub.
  if (start < 0 || end < start) throw new Error('chat live-poll functions not found in web/app-messages.js')
  const limits: number[] = []
  const container = opts.container || {
    innerHTML: '', scrollHeight: 1000, scrollTop: 1000, clientHeight: 0, offsetParent: {},
    insertAdjacentHTML() {},
  }
  const document = { hidden: false, getElementById: (id: string) => (id === 'chatBubbles' ? container : null) }
  const defaultFetch = async (url: string) => {
    const limit = Number(new URL(url, 'http://x').searchParams.get('limit'))
    limits.push(limit)
    const page = [...server].sort((a, b) => b.created_at - a.created_at || b.id - a.id).slice(0, limit)
    return { ok: true, json: async () => page }
  }
  const fetch = opts.fetchImpl || defaultFetch
  const state = { agent: 'kodolo', minLoadedId: null, hasMore: true, loading: false, liveSig: null as string | null, liveTimer: null, loadedCount: 0 }
  const fns = new Function(
    'document', 'fetch', 'chatThreadState', 'CHAT_PAGE_SIZE', 't', 'buildBubbleHtml', 'escapeHtml', 'chatOwnerName',
    `${APP.slice(start, end)}; return { pollChatThread, fetchChatPage, chatListSig, chatSortAsc, chatWithReplies }`,
  )(document, fetch, state, 10, (k: string) => k, (_m: Msg) => '', (s: string) => s, () => opts.ownerName || '')
  return { ...fns, state, limits, container }
}

const msg = (id: number, created_at: number): Msg => ({ id, created_at, status: 'done', result: 'ok', completed_at: created_at })

describe('chat live poll: same-second messages at the page boundary', () => {
  it('after a 22-message redraw the next poll matches liveSig and does not redraw', async () => {
    // ids 1..30, one second apart, except the 10th and 11th newest (21 and 20) share a second.
    const server = Array.from({ length: 30 }, (_, i) => msg(i + 1, 1_000 + i + 1))
    server[19].created_at = server[20].created_at
    const h = harness(server)
    await h.fetchChatPage('kodolo', null, 22, 'replace')
    expect(h.state.loadedCount).toBe(22)
    const newest = [...server].sort((a, b) => b.created_at - a.created_at || b.id - a.id).slice(0, 10)
    expect(h.state.liveSig).toBe(h.chatListSig(h.chatSortAsc(newest)))
    h.limits.length = 0
    await h.pollChatThread()
    await h.pollChatThread()
    expect(h.limits).toEqual([10, 10])
  })

  it('a tie is broken by id, oldest first', () => {
    const h = harness([])
    expect(h.chatSortAsc([msg(5, 7), msg(3, 7), msg(4, 6)]).map((m: Msg) => m.id)).toEqual([4, 3, 5])
  })
})

describe('chat live poll: a paginated thread keeps its oldest row when a message arrives', () => {
  it('22 loaded, one new message: the redraw asks for 23', async () => {
    const server = Array.from({ length: 30 }, (_, i) => msg(i + 1, 1_000 + i + 1))
    const h = harness(server)
    await h.fetchChatPage('kodolo', null, 22, 'replace')
    server.push(msg(31, 2_000))
    h.limits.length = 0
    await h.pollChatThread()
    expect(h.limits).toEqual([10, 23])
    expect(h.state.loadedCount).toBe(23)
  })

  it('a status change only (no new id) redraws the same count', async () => {
    const server = Array.from({ length: 30 }, (_, i) => msg(i + 1, 1_000 + i + 1))
    server[29].status = 'pending'
    const h = harness(server)
    await h.fetchChatPage('kodolo', null, 22, 'replace')
    server[29].status = 'done'
    h.limits.length = 0
    await h.pollChatThread()
    expect(h.limits).toEqual([10, 22])
  })
})

// Card 6a7dda6d LOW-1 (CYBERSEC 44316 on 5720608c, Gate-SHA 77de47fca...): fetchChatPage
// had no agent re-check after its await, so a late response for an abandoned thread
// could still render into the now-current #chatBubbles pane and clobber the new
// thread's state.liveSig/loadedCount. Fixed by returning early when
// chatThreadState.agent no longer matches the agent this call fetched for.
describe('chat live poll: stale response after an await is dropped (card 6a7dda6d LOW-1)', () => {
  it('a late response for an abandoned thread does not touch the container or the new thread state', async () => {
    const serverA: Msg[] = [msg(1, 1_000)]
    let resolveA!: (v: { ok: true; json: () => Promise<Msg[]> }) => void
    const pendingA = new Promise<{ ok: true; json: () => Promise<Msg[]> }>((res) => { resolveA = res })
    // thread A's fetch hangs until the test resolves it manually, after thread B has
    // already loaded through the same fetchChatPage call (real loadChatThread shares one
    // chatThreadState and one #chatBubbles container across threads, same as here).
    const fetchImpl = async (url: string) => (url.includes('agent=A') ? pendingA : {
      ok: true, json: async () => [msg(2, 2_000)],
    })
    const h = harness(serverA, { fetchImpl: fetchImpl as any })
    const pA = h.fetchChatPage('A', null, 10, 'replace') // starts, then awaits pendingA
    h.state.loading = false // loadChatThread resets this synchronously when switching threads
    h.state.agent = 'B' // owner switched threads while A's fetch was still in flight
    await h.fetchChatPage('B', null, 10, 'replace') // B's own load completes first
    const sigAfterB = h.state.liveSig
    const containerAfterB = h.container.innerHTML
    resolveA({ ok: true, json: async () => serverA })
    await pA // A's late response arrives now, after B already rendered
    expect(h.state.agent).toBe('B')
    expect(h.state.liveSig).toBe(sigAfterB) // not overwritten by A's stale data
    expect(h.container.innerHTML).toBe(containerAfterB) // pane still shows B, not A
  })
})

// Card 6a7dda6d LOW-2, M6 (CYBERSEC 44316 mutant survivor): chatWithReplies only
// synthesizes a reply bubble for a closed message the OWNER sent; an agent-to-agent
// closed message must not get one. The shipped test harness previously stubbed
// chatOwnerName to always return '', so the owner-only branch was never exercised
// (falsy owner short-circuits the check either way) and this mutant had no pin.
describe('chat live poll: reply bubble is owner-only (card 6a7dda6d LOW-2, pins mutant M6)', () => {
  it('a closed message FROM the owner gets a synthetic reply row', () => {
    const h = harness([], { ownerName: 'mikrob' })
    const sent = { ...msg(1, 1_000), from_agent: 'mikrob', to_agent: 'backend', result: 'done, see PR' }
    const out = h.chatWithReplies([sent])
    expect(out).toHaveLength(2)
    expect(out[1]).toMatchObject({ from_agent: 'backend', to_agent: 'mikrob', content: 'done, see PR', status: 'reply' })
  })

  it('a closed agent-to-agent message (not from the owner) gets no reply row', () => {
    const h = harness([], { ownerName: 'mikrob' })
    const sent = { ...msg(1, 1_000), from_agent: 'backend', to_agent: 'qa', result: 'done, see PR' }
    const out = h.chatWithReplies([sent])
    expect(out).toHaveLength(1)
  })
})

// Card 6a7dda6d LOW-2, M7 (CYBERSEC 44316 mutant survivor): loadChatThread must start
// the live poll after its initial render, or new messages/replies never appear until
// the owner manually reopens the thread. Source-level check (CYBERSEC's suggested
// shape) since loadChatThread touches panel/DOM wiring outside this file's harness.
describe('chat live poll: loadChatThread wires up the live poll (card 6a7dda6d LOW-2, pins mutant M7)', () => {
  it('loadChatThread calls startChatLivePoll after its initial fetchChatPage', () => {
    const fnStart = APP.indexOf('async function loadChatThread(')
    const fnEnd = APP.indexOf('function buildBubbleHtml(')
    if (fnStart < 0 || fnEnd < fnStart) throw new Error('loadChatThread not found in web/app-messages.js')
    const body = APP.slice(fnStart, fnEnd)
    expect(body).toMatch(/startChatLivePoll\(\)/)
  })
})
