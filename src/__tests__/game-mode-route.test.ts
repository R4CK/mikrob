// GET/POST /api/game-mode (card 77f70f8f, Peti Telegram 14912/14914): the dashboard's and the
// Telegram commands' shared entry point onto store/game-mode.sh. The shell script's own behavior
// (which systemd units it stops/starts, the order, state persistence) is pinned by
// store/game-mode.selftest.sh; this file pins the HTTP surface -- auth gating and status/transition
// JSON shape -- by mocking execFile so the real script never runs under vitest.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

// The module under test does `promisify(execFile)`. Node's REAL execFile carries a
// `util.promisify.custom` implementation that resolves {stdout, stderr} from the callback's 2nd
// and 3rd args; a plain vi.fn() mock lacks that symbol, so generic promisify would resolve the
// bare stdout VALUE instead (dropping stderr) -- the mock needs the same symbol, or every
// "success" case silently resolves to `undefined.stdout` and gets misread as a failure.
const execFileSpy: any = vi.fn()
;(execFileSpy as any)[promisify.custom] = (...args: unknown[]) =>
  new Promise((resolve, reject) => {
    execFileSpy(...args, (err: unknown, stdout: string, stderr: string) => {
      if (err) reject(Object.assign(err as Error, { stdout, stderr }))
      else resolve({ stdout, stderr })
    })
  })
vi.mock('node:child_process', async orig => {
  const actual = await orig<typeof import('node:child_process')>()
  return { ...actual, execFile: execFileSpy }
})

const { tryHandleGameMode } = await import('../web/routes/game-mode.js')

function ctx(path: string, method: string, body?: unknown, auth?: RouteContext['auth']): { ctx: RouteContext; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url, auth } as RouteContext, out }
}

const STATUS_INACTIVE = { active: false, setAt: null, by: null, reason: null, errors: [], measured: { vram: { present: false }, ollamaUp: true, loadedModels: [] } }
const STATUS_ACTIVE = { active: true, setAt: 123, by: 'peti', reason: 'gaming', errors: [], measured: { vram: { present: true, usedMiB: 900, totalMiB: 6144 }, ollamaUp: false, loadedModels: [] } }

// execFile's node-style (err, stdout, stderr) callback, promisified by the module under test.
function mockExec(stdout: string, exitCode = 0) {
  execFileSpy.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
    if (exitCode === 0) cb(null, stdout, '')
    else cb(Object.assign(new Error('exit'), { stdout, code: exitCode }), stdout, '')
  })
}

beforeEach(() => {
  execFileSpy.mockReset()
})

describe('GET /api/game-mode', () => {
  it('returns the measured status from the script, any auth (read-only)', async () => {
    mockExec(JSON.stringify(STATUS_INACTIVE))
    const { ctx: c, out } = ctx('/api/game-mode', 'GET')
    const handled = await tryHandleGameMode(c)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual(STATUS_INACTIVE)
    expect(execFileSpy.mock.calls[0][1]).toContain('status')
  })

  it('a script failure is surfaced as 500, not a silent empty body', async () => {
    execFileSpy.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
      cb(new Error('boom'), '', '')
    })
    const { ctx: c, out } = ctx('/api/game-mode', 'GET')
    await tryHandleGameMode(c)
    expect(out.status).toBe(500)
  })
})

describe('POST /api/game-mode/on and /off -- human-credential-only (unlike the kill switch, neither direction is a safe default to leave open)', () => {
  it.each([
    ['the shared agent bearer (kind: token)', { kind: 'token' } as RouteContext['auth']],
    ['no auth principal at all', undefined],
    ['a federation peer credential', { kind: 'federation', peer: 'some-peer' } as RouteContext['auth']],
    ['an agent-issued device key', { kind: 'device', device: 'agent:backend', deviceId: 1 } as RouteContext['auth']],
  ])('/on is refused (403) with %s, and the script is never invoked', async (_label, auth) => {
    const { ctx: c, out } = ctx('/api/game-mode/on', 'POST', { reason: 'test' }, auth)
    await tryHandleGameMode(c)
    expect(out.status).toBe(403)
    expect(execFileSpy).not.toHaveBeenCalled()
  })

  it('card d0e35731: the 403 body tells the refused caller what to do, not just that it failed', async () => {
    const { ctx: c, out } = ctx('/api/game-mode/on', 'POST', { reason: 'test' }, { kind: 'token' })
    await tryHandleGameMode(c)
    expect(out.status).toBe(403)
    // CYBERSEC NO-GO 44419 F-2: the OLD (pre-card) text already contains "eszkozkulcs" (inside
    // "eszkozkulcsaval"), so a bare .toContain('eszkozkulcs') passes even if this card's new
    // sentence is reverted -- vacuous (M9). Assert the actual new sentence instead.
    expect(out.body.error).toContain('device-key:mint')
  })

  it.each([
    ['the shared agent bearer (kind: token)', { kind: 'token' } as RouteContext['auth']],
    ['an agent-issued device key', { kind: 'device', device: 'agent:backend', deviceId: 1 } as RouteContext['auth']],
  ])('/off is ALSO refused (403) with %s -- restoring a service is not the safe direction either', async (_label, auth) => {
    const { ctx: c, out } = ctx('/api/game-mode/off', 'POST', undefined, auth)
    await tryHandleGameMode(c)
    expect(out.status).toBe(403)
    expect(execFileSpy).not.toHaveBeenCalled()
  })

  it('/on succeeds with an owner browser session, forwarding the reason to the script', async () => {
    mockExec(JSON.stringify(STATUS_ACTIVE))
    const { ctx: c, out } = ctx('/api/game-mode/on', 'POST', { reason: 'gaming' }, { kind: 'session', user: 'peti' })
    await tryHandleGameMode(c)
    expect(out.status).toBe(200)
    expect(out.body.status).toEqual(STATUS_ACTIVE)
    expect(out.body.ok).toBe(true)
    const args: string[] = execFileSpy.mock.calls[0][1]
    expect(args).toContain('on')
    expect(args[args.indexOf('--reason') + 1]).toBe('gaming')
  })

  it('/on succeeds with a human (non agent-named) device key', async () => {
    mockExec(JSON.stringify(STATUS_ACTIVE))
    const { ctx: c, out } = ctx('/api/game-mode/on', 'POST', {}, { kind: 'device', device: 'phone', deviceId: 1 })
    await tryHandleGameMode(c)
    expect(out.status).toBe(200)
  })

  it('/off succeeds with an owner session and never requires a reason', async () => {
    mockExec(JSON.stringify(STATUS_INACTIVE))
    const { ctx: c, out } = ctx('/api/game-mode/off', 'POST', undefined, { kind: 'session', user: 'peti' })
    await tryHandleGameMode(c)
    expect(out.status).toBe(200)
    expect(out.body.status).toEqual(STATUS_INACTIVE)
  })

  it('a partial failure (some steps failed) comes back as ok:false with a 502, naming the step (rule 12)', async () => {
    const partial = { ...STATUS_ACTIVE, errors: [{ step: 'stop_ollama_service', ok: false, detail: 'connection refused' }] }
    mockExec(JSON.stringify(partial), 1)
    const { ctx: c, out } = ctx('/api/game-mode/on', 'POST', {}, { kind: 'session', user: 'peti' })
    await tryHandleGameMode(c)
    expect(out.status).toBe(502)
    expect(out.body.ok).toBe(false)
    expect(out.body.message).toContain('stop_ollama_service')
  })
})
