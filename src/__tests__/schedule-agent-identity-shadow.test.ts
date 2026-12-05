// Card a01d8a3d (shadow mode) + c0190969 (ENFORCE round). POST/PUT /api/schedules took the `agent`
// field straight from the request body with no comparison to the caller's own authenticated
// identity -- any caller clearing the generic bearer gate could self-schedule as ANY agent.
//
// F-C (MikroB decision, DECISIONS.md 2026-12-05): ENFORCE (refuse on mismatch) applies ONLY to
// `device`-kind callers, cryptographically bound to their key (52114c2f) -- a mismatch there is
// refused with 403, the write never happens. A `token`-kind caller's identity is a self-declared
// X-Agent-Id header with no cryptographic binding, so that comparison stays warn-only PERMANENTLY
// (a stated limitation, not an interim step): the write succeeds, a warning is logged.
//
// SANDBOX: mirrors schedule-once.test.ts's HOME/SCHEDULED_TASKS_DIR isolation and fakeCtx pattern.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

const tmpHome = mkdtempSync(join(tmpdir(), 'schedule-agent-identity-shadow-home-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome

let io: typeof import('../web/scheduled-tasks-io.js')
let route: typeof import('../web/routes/schedules.js')
let logger: typeof import('../logger.js')['logger']

beforeAll(async () => {
  io = await import('../web/scheduled-tasks-io.js')
  route = await import('../web/routes/schedules.js')
  logger = (await import('../logger.js')).logger
})
afterAll(() => {
  process.env.HOME = realHome
  rmSync(tmpHome, { recursive: true, force: true })
})

beforeEach(() => { rmSync(io.SCHEDULED_TASKS_DIR, { recursive: true, force: true }) })

type Auth = import('../web/routes/types.js').RouteContext['auth']

function fakeCtx(method: string, path: string, body: unknown, auth: Auth) {
  const req = new EventEmitter() as never as import('../web/routes/types.js').RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => {}
  const state = { statusCode: 0, body: '' }
  const res = {
    writeHead(code: number) { state.statusCode = code; return res },
    end(data?: unknown) { state.body = String(data ?? '') },
    setHeader() {},
  } as never
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  return { ctx: { req, res, path, method, url: new URL(`http://localhost${path}`), fedPeer: null, auth } as never, state }
}

async function call(method: string, path: string, body: unknown, auth: Auth) {
  const { ctx, state } = fakeCtx(method, path, body, auth)
  expect(await route.tryHandleSchedules(ctx)).toBe(true)
  return state
}

describe('shadow-mode agent-identity mismatch on POST /api/schedules', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => { warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger) })

  const mismatchLogs = () =>
    warn.mock.calls.filter((c: unknown[]) => typeof c[1] === 'string' && /caller identity does not match/.test(c[1] as string))

  it('F-C: agent-key device claiming a DIFFERENT agent is REFUSED (403), the write never happens', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-mismatch-post', prompt: 'p', schedule: '0 9 * * *', agent: 'cybersec' },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(403)
    expect(mismatchLogs()).toHaveLength(1)
    expect(mismatchLogs()[0]![0]).toMatchObject({ callerIdentity: 'backend', declaredAgent: 'cybersec' })
    expect(io.readScheduledTask('shadow-mismatch-post')).toBeNull()
  })

  it('X-Agent-Id token claiming a DIFFERENT agent: write succeeds, a warning is logged', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-mismatch-token', prompt: 'p', schedule: '0 9 * * *', agent: 'cybersec' },
      { kind: 'token', agent: 'backend' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(1)
    expect(mismatchLogs()[0]![0]).toMatchObject({ callerIdentity: 'backend', declaredAgent: 'cybersec' })
  })

  it('matching identity: no warning, write succeeds', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-match', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(0)
  })

  it('plain shared token (no agent claim) declaring any agent: no warning -- the owner-equivalent path is untouched', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-owner', prompt: 'p', schedule: '0 9 * * *', agent: 'cybersec' },
      { kind: 'token' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(0)
  })

  it('a non-agent device key (e.g. a phone/Bridge pairing) declaring an agent: no warning (agentKeyToAgentId is null)', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-phone', prompt: 'p', schedule: '0 9 * * *', agent: 'cybersec' },
      { kind: 'device', device: "Peti's iPhone", deviceId: 2, scope: 'full' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(0)
  })

  it('F-C: PUT /api/schedules/<name> with a mismatched agent field by a DEVICE caller is REFUSED (403), no update applied', async () => {
    await call(
      'POST', '/api/schedules',
      { name: 'shadow-put', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'token' }
    )
    warn.mockClear()
    const state = await call(
      'PUT', '/api/schedules/shadow-put',
      { agent: 'cybersec', prompt: 'should-not-apply' },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(403)
    expect(mismatchLogs()).toHaveLength(1)
    expect(mismatchLogs()[0]![0]).toMatchObject({ callerIdentity: 'backend', declaredAgent: 'cybersec' })
    expect(io.readScheduledTask('shadow-put')?.prompt).toBe('p')
  })

  it('PUT with a mismatched agent field by a TOKEN caller: write succeeds, warning logged (permanent shadow-only on this comparison)', async () => {
    await call(
      'POST', '/api/schedules',
      { name: 'shadow-put-token', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'token' }
    )
    warn.mockClear()
    const state = await call(
      'PUT', '/api/schedules/shadow-put-token',
      { agent: 'cybersec' },
      { kind: 'token', agent: 'backend' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(1)
    expect(mismatchLogs()[0]![0]).toMatchObject({ callerIdentity: 'backend', declaredAgent: 'cybersec' })
  })

  it('F-D: PUT with NO agent field in the body still checks caller identity against the schedule\'s STORED owner (device caller: REFUSED)', async () => {
    await call(
      'POST', '/api/schedules',
      { name: 'owner-check', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'token' }
    )
    warn.mockClear()
    const state = await call(
      'PUT', '/api/schedules/owner-check',
      { prompt: 'p2' },
      { kind: 'device', device: 'agent:cybersec', deviceId: 2, scope: 'full' }
    )
    expect(state.statusCode).toBe(403)
    expect(mismatchLogs()).toHaveLength(1)
    expect(mismatchLogs()[0]![0]).toMatchObject({ callerIdentity: 'cybersec', declaredAgent: 'backend' })
    expect(io.readScheduledTask('owner-check')?.prompt).toBe('p')
  })

  it('F-D: PUT by the actual stored owner, no agent field in the body: no warning', async () => {
    await call(
      'POST', '/api/schedules',
      { name: 'owner-match', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'token' }
    )
    warn.mockClear()
    const state = await call(
      'PUT', '/api/schedules/owner-match',
      { prompt: 'p2' },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(0)
  })

  it('F-B: an oversized or control-char-bearing declaredAgent is capped and sanitized in the logged object (token caller, write succeeds)', async () => {
    const dirty = `${'x'.repeat(100)}\u0000\u0001`
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-oversized', prompt: 'p', schedule: '0 9 * * *', agent: dirty },
      { kind: 'token', agent: 'backend' }
    )
    expect(state.statusCode).toBe(200)
    expect(mismatchLogs()).toHaveLength(1)
    const logged = mismatchLogs()[0]![0] as { declaredAgent: string }
    expect(logged.declaredAgent.length).toBeLessThanOrEqual(64)
    expect(logged.declaredAgent).not.toMatch(/[\u0000-\u001f]/)
  })

  it('F-B/F-C: sanitization also applies on the REFUSED (device) path\'s log line', async () => {
    const dirty = `${'x'.repeat(100)}\u0000\u0001`
    const state = await call(
      'POST', '/api/schedules',
      { name: 'shadow-oversized-device', prompt: 'p', schedule: '0 9 * * *', agent: dirty },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(403)
    expect(mismatchLogs()).toHaveLength(1)
    const logged = mismatchLogs()[0]![0] as { declaredAgent: string }
    expect(logged.declaredAgent.length).toBeLessThanOrEqual(64)
    expect(logged.declaredAgent).not.toMatch(/[\u0000-\u001f]/)
  })
})

describe('F-A: shared-token-without-X-Agent-Id blind spot counter', () => {
  let info: ReturnType<typeof vi.spyOn>
  beforeEach(() => { info = vi.spyOn(logger, 'info').mockImplementation(() => logger) })

  const blindSpotLogs = () =>
    info.mock.calls.filter((c: unknown[]) => typeof c[1] === 'string' && /shadow blind spot/.test(c[1] as string))

  it('plain shared token, no X-Agent-Id: the blind-spot counter fires (shadow could not check this caller at all)', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'blindspot-post', prompt: 'p', schedule: '0 9 * * *', agent: 'cybersec' },
      { kind: 'token' }
    )
    expect(state.statusCode).toBe(200)
    expect(blindSpotLogs()).toHaveLength(1)
  })

  it('device-key caller: no blind-spot log (identity was derivable)', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'blindspot-device', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'device', device: 'agent:backend', deviceId: 1, scope: 'full' }
    )
    expect(state.statusCode).toBe(200)
    expect(blindSpotLogs()).toHaveLength(0)
  })

  it('token caller WITH X-Agent-Id: no blind-spot log (identity was derivable)', async () => {
    const state = await call(
      'POST', '/api/schedules',
      { name: 'blindspot-token-identified', prompt: 'p', schedule: '0 9 * * *', agent: 'backend' },
      { kind: 'token', agent: 'backend' }
    )
    expect(state.statusCode).toBe(200)
    expect(blindSpotLogs()).toHaveLength(0)
  })
})
