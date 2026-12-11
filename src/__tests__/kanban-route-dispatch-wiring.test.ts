// The card-build-route.sh enforcement this file used to pin at the real route-handler level
// (card 64f56f97) is retired (card e41f45ee) -- see kanban-route-dispatch.ts's own header.
// What remains is fireCardWorktree's wiring (card 562698d4 LOW-2), proven at the same real
// route-handler level (same harness as kanban-dispatch-put.test.ts: real in-memory DB, real
// tryHandleKanban), not just the fireCardWorktree unit in isolation.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import type http from 'node:http'

// Card 97f9ca58: kanban-route-dispatch.ts now calls spawn(), not execFile() (execFile silently
// drops the `detached` option in this environment -- see that file's own header). The fake child
// here emits 'exit' on the next microtask, mirroring the old queueMicrotask(cb) timing.
const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn<(cmd: string, args: readonly string[], opts: unknown) => EventEmitter & { pid: number; stdout: EventEmitter }>(() => {
    const child = new EventEmitter() as EventEmitter & { pid: number; stdout: EventEmitter }
    child.pid = 12345
    child.stdout = new EventEmitter()
    queueMicrotask(() => child.emit('exit', 0, null))
    return child
  }),
}))

// kanban.ts's import graph also reaches kanban-landed-guard.ts and
// kanban-dedup-prefilter-guard.ts, which import execFile (unused by this test's scenarios,
// but the named import still has to resolve against the mock module). This also covers card
// 2b9a116e's agent-process.js module-load-time `promisify(execFile)` need (isAgentRunning is
// separately mocked below, so no real reap call happens; importOriginal's real execFile just
// needs to exist for the import).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mockSpawn,
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'orin',
  BOT_NAME: 'Orin',
  OWNER_NAME: 'Owner',
}))

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['dex'],
  readAgentDisplayName: (n: string) => n,
}))

vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => true,
}))

import { initDatabase, createKanbanCard, getDb } from '../db.js'
import { tryHandleKanban } from '../web/routes/kanban.js'

async function call(method: string, path: string, body: unknown): Promise<number> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  let status = 200
  const res = {
    writeHead: vi.fn((s: number) => { status = s }),
    end: vi.fn(),
    setHeader: vi.fn(),
  } as unknown as http.ServerResponse
  const handled = await tryHandleKanban({
    req, res, path, method, url: new URL(`http://localhost${path}`),
  } as never)
  expect(handled).toBe(true)
  return status
}

const put = (id: string, fields: Record<string, unknown>) => call('PUT', `/api/kanban/${id}`, fields)
const move = (id: string, status: string, actor?: string) =>
  call('POST', `/api/kanban/${id}/move`, { status, sort_order: 0, actor, force: true })

// LOW-2 (card 562698d4 CYBERSEC GO 38028, this card e7e2d224 item 2): the two kanban.ts call
// sites of fireCardWorktree (PUT path, /move path) were unpinned -- deleting either call left all
// 20 tests in the dispatch + wiring files green. This looks for agent-worktree-marveen.sh at the
// real route-handler level, so a removed call site (not just a removed/weakened flag/title check
// inside fireCardWorktree itself, already pinned in kanban-route-dispatch.test.ts) turns red.
function worktreeCalls(): Array<{ agent: string; cardId: string }> {
  return mockSpawn.mock.calls
    .filter((c) => (c[1] as string[]).some((a) => String(a).includes('agent-worktree-marveen.sh')))
    .map((c) => {
      const args = c[1] as string[]
      const cardFlagIdx = args.indexOf('--card')
      return { agent: args[1]!, cardId: args[cardFlagIdx + 1]! }
    })
}

const ORIGINAL_MARVEEN_CARD_WORKTREE = process.env.MARVEEN_CARD_WORKTREE

beforeEach(() => {
  mockSpawn.mockClear()
  initDatabase(':memory:')
  delete process.env.MARVEEN_CARD_WORKTREE
})

afterEach(() => {
  if (ORIGINAL_MARVEEN_CARD_WORKTREE === undefined) delete process.env.MARVEEN_CARD_WORKTREE
  else process.env.MARVEEN_CARD_WORKTREE = ORIGINAL_MARVEEN_CARD_WORKTREE
})

// LOW-2 (card 562698d4 CYBERSEC GO 38028 -> this card e7e2d224 item 2): fireCardWorktree's own
// flag/title gating is pinned at the unit level in kanban-route-dispatch.test.ts. What was NOT
// pinned is that the two kanban.ts call sites (PUT path, /move path) actually invoke it at all --
// cybersec measured both "remove the call from the PUT path" and "remove the call from the /move
// path" leaving all 20 pre-existing tests green. These tests exercise the real route handler
// (tryHandleKanban), not fireCardWorktree directly, so removing either call site turns one of them
// red while leaving fireCardWorktree's own unit tests untouched.
describe('fireCardWorktree wiring at the kanban write path (card 562698d4 L3, LOW-2 follow-up)', () => {
  it('PUT to in_progress, flag ON, [MikroB] title, fresh planned card: fires agent-worktree-marveen.sh for the assignee', async () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    createKanbanCard({ id: 'wtcard1', title: '[MikroB] fresh planned card', assignee: 'dex' })
    expect(await put('wtcard1', { status: 'in_progress' })).toBe(200)
    expect(worktreeCalls()).toContainEqual({ agent: 'dex', cardId: 'wtcard1' })
  })

  it('POST /move to in_progress, flag ON, [MikroB] title, fresh planned card: fires it too', async () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    createKanbanCard({ id: 'wtcard2', title: '[MikroB] fresh planned card', assignee: 'dex' })
    expect(await move('wtcard2', 'in_progress', 'dex')).toBe(200)
    expect(worktreeCalls()).toContainEqual({ agent: 'dex', cardId: 'wtcard2' })
  })

  it('flag OFF (unset): neither path fires it, even with a [MikroB] title and an assignee', async () => {
    createKanbanCard({ id: 'wtcard3', title: '[MikroB] fresh planned card', assignee: 'dex' })
    expect(await put('wtcard3', { status: 'in_progress' })).toBe(200)
    createKanbanCard({ id: 'wtcard4', title: '[MikroB] fresh planned card', assignee: 'dex' })
    expect(await move('wtcard4', 'in_progress', 'dex')).toBe(200)
    expect(worktreeCalls()).toHaveLength(0)
  })

  it('flag ON, title has no [MikroB] tag: neither path fires it', async () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    createKanbanCard({ id: 'wtcard5', title: 'an ordinary mopsion card', assignee: 'dex' })
    expect(await put('wtcard5', { status: 'in_progress' })).toBe(200)
    createKanbanCard({ id: 'wtcard6', title: 'an ordinary mopsion card', assignee: 'dex' })
    expect(await move('wtcard6', 'in_progress', 'dex')).toBe(200)
    expect(worktreeCalls()).toHaveLength(0)
  })

  it('a gate-FAIL reopen (waiting -> in_progress) does NOT re-fire it (same fresh-dispatch-only scoping as card-build-route.sh)', async () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    createKanbanCard({ id: 'wtcard7', title: '[MikroB] reopen case', assignee: 'dex' })
    await move('wtcard7', 'in_progress', 'dex')
    mockSpawn.mockClear()
    getDb().prepare("UPDATE kanban_cards SET status = 'waiting' WHERE id = ?").run('wtcard7')
    await move('wtcard7', 'in_progress', 'dex')
    expect(worktreeCalls()).toHaveLength(0)
  })
})
