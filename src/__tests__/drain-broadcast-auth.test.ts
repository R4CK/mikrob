import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'
import { agentDir } from '../web/agent-config.js'
import { initDatabase, getAgentMessage, listAgentMessages } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import type { RouteContext } from '../web/routes/types.js'

// Card cbeccdfc (Restart protocol F3, parent 2658f4f8, plan 41735 R7): who may tag a row with
// drain_id, a structural "stop at a safe point" marker agent-boot-reconcile.sh matches to CLOSE
// a pending row instead of letting a fresh boot deliver a stale stop order. Mirrors
// urgent-bus-auth.test.ts (795d1f48 a) exactly: only a full device key the install lists in
// MESSAGE_DRAIN_DEVICE_IDS; the shared dashboard token (the agent API) cannot set it.

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MESSAGE_DRAIN_DEVICE_IDS: '7',
}))

type Auth = RouteContext['auth']

function fakeCtx(body: unknown, auth: Auth, path = '/api/messages'): { ctx: RouteContext; res: { statusCode: number; body: string } } {
  const req = new EventEmitter() as unknown as RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => { /* readBody over-limit hook */ }
  const state = { statusCode: 0, body: '' }
  const res = {
    writeHead(code: number) { state.statusCode = code; return res },
    end(data?: unknown) { state.body = String(data ?? '') },
    setHeader() { /* not used by json() */ },
    getHeader() { return undefined },
  } as unknown as RouteContext['res']
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  return { ctx: { req, res, path, method: 'POST', url: new URL(`http://localhost${path}`), fedPeer: null, auth } as RouteContext, res: state }
}

async function post(body: unknown, auth: Auth): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const { ctx, res } = fakeCtx(body, auth)
  const handled = await tryHandleMessages(ctx)
  expect(handled).toBe(true)
  return { statusCode: res.statusCode, json: JSON.parse(res.body) }
}

const TOKEN: Auth = { kind: 'token' } as Auth
const LISTED_KEY: Auth = { kind: 'device', device: 'drain-broadcaster', deviceId: 7, scope: 'full' } as Auth
const UNLISTED_KEY: Auth = { kind: 'device', device: 'masik-eszkoz', deviceId: 8, scope: 'full' } as Auth
const rowCount = () => listAgentMessages(10_000).length
const SENDER = 'drain-teszt-cbeccdfc'

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
  mkdirSync(agentDir(SENDER), { recursive: true })
})
afterAll(() => { rmSync(agentDir(SENDER), { recursive: true, force: true }) })

describe('POST /api/messages: drain_id only on a device key the install lists (cbeccdfc)', () => {
  it('the shared dashboard token: 403, and no row is written', async () => {
    const before = rowCount()
    const r = await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'stop at a safe point', drain_id: 'drain-1' }, TOKEN)
    expect(r.statusCode).toBe(403)
    expect(String(r.json.error)).toMatch(/drain_id/i)
    expect(String(r.json.error)).toMatch(/MESSAGE_DRAIN_DEVICE_IDS/)
    expect(rowCount()).toBe(before)
  })

  it('an unlisted full key: 403 as well, no row (same key without drain_id is accepted)', async () => {
    const before = rowCount()
    const r = await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'x', drain_id: 'drain-2' }, UNLISTED_KEY)
    expect(r.statusCode).toBe(403)
    expect(rowCount()).toBe(before)
    expect((await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'ordinary' }, UNLISTED_KEY)).statusCode).toBe(200)
  })

  it('the listed full key: 200, and the stored row carries the drain_id', async () => {
    const r = await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'stop at a safe point', drain_id: 'drain-3' }, LISTED_KEY)
    expect(r.statusCode).toBe(200)
    const stored = getAgentMessage(Number(r.json.id))
    expect(stored?.drain_id).toBe('drain-3')
  })

  it('drain_id must be a non-empty string: a number or blank string is a 400, before anything is written', async () => {
    const before = rowCount()
    const r1 = await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'x', drain_id: 123 }, LISTED_KEY)
    expect(r1.statusCode).toBe(400)
    const r2 = await post({ from: SENDER, to: MAIN_AGENT_ID, content: 'x', drain_id: '   ' }, LISTED_KEY)
    expect(r2.statusCode).toBe(400)
    expect(rowCount()).toBe(before)
  })

  it('without drain_id, the agent API works as before and the row has no drain_id', async () => {
    const r = await post({ from: MAIN_AGENT_ID, to: MAIN_AGENT_ID, content: 'ordinary row' }, TOKEN)
    expect(r.statusCode).toBe(200)
    expect(getAgentMessage(Number(r.json.id))?.drain_id).toBeNull()
  })
})
