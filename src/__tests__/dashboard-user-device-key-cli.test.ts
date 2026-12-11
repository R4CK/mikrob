import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'
import type { AuthResult } from '../web/auth-gate.js'

// Mirrors web.ts's own AuthResult -> RouteContext['auth'] narrowing: 'none' has no ctx.auth
// counterpart (the gate 401s before any handler runs), so it maps to undefined here too.
function toCtxAuth(auth: AuthResult): RouteContext['auth'] {
  return auth.kind === 'none' ? undefined : auth
}

// Card d0e35731: `dashboard-user device-key:mint/:revoke` -- the missing CLI path to mint a
// personal (non-agent) device key, which isHumanCaller (game-mode.ts and siblings) already
// treats as human. Same isolated-DB pattern as dashboard-user-agent-key-cli.test.ts (card
// 0244910e), never the real store/claudeclaw.db.
//
// CYBERSEC NO-GO 44419 (round 1, F-2): the original version of this file minted keys through the
// real CLI but never checked, from the SAME process, that the mint/revoke actually changed the
// DB row -- a revoke that counts a key as "Revoked" without deleting it, or an --expires-days
// that is parsed but never persisted, left every assertion here green. Below, `inspectDb()`
// opens the SAME isolated sqlite file the CLI subprocess just wrote (in-process, via the real
// db.js/auth-device-keys.js modules), so the row state itself is pinned, not just the CLI's exit
// code and stdout text.
const { initDatabase } = await import('../db.js')
const { listDeviceKeys, getDeviceKey, mintBridgeDeviceKey } = await import('../web/auth-device-keys.js')

function inspectDb() {
  initDatabase(dbPath)
  return { listDeviceKeys, getDeviceKey }
}

// vi.mock() is hoisted above every import in this file -- including the static
// `import { execFileSync } from 'node:child_process'` below, which means a plain top-level
// `const execFileSpy = vi.fn()` would still run AFTER the factory's first (hoisted) invocation.
// vi.hoisted() hoists together with vi.mock() itself, so execFileSpy exists by the time the
// factory needs it. `Symbol.for('nodejs.util.promisify.custom')` is Node's own stable symbol for
// promisify.custom (unaffected by which module instance imports 'node:util'), used instead of
// importing promisify here to dodge the same hoisting hazard.
const { execFileSpy } = vi.hoisted(() => {
  const fn: any = vi.fn()
  fn[Symbol.for('nodejs.util.promisify.custom')] = (...args: unknown[]) =>
    new Promise((resolve, reject) => {
      fn(...args, (err: unknown, stdout: string, stderr: string) => {
        if (err) reject(Object.assign(err as Error, { stdout, stderr }))
        else resolve({ stdout, stderr })
      })
    })
  return { execFileSpy: fn }
})
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>()
  return { ...actual, execFile: execFileSpy }
})

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const SCRIPT = join(ROOT, 'scripts', 'dashboard-user.ts')

let dir: string
let dbPath: string

function extractKeyLine(stdout: string): string {
  const candidates = stdout.split('\n').filter((l) => /^mvdk_[A-Za-z0-9_-]{20,}$/.test(l))
  expect(candidates.length).toBe(1)
  return candidates[0]!
}

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX, [SCRIPT, ...args], {
      encoding: 'utf-8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DASHBOARD_USER_DB_OVERRIDE: dbPath },
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-user-device-key-cli-'))
  dbPath = join(dir, 'isolated.db')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('dashboard-user device-key:mint / device-key:revoke CLI (d0e35731)', () => {
  it('mint: happy path prints a key-shaped line on stdout', () => {
    const r = run(['device-key:mint', 'Peti'])
    expect(r.status).toBe(0)
    extractKeyLine(r.stdout)
  })

  it('mint: a name starting with the reserved agent: prefix is refused -- it would read as non-human', () => {
    const r = run(['device-key:mint', 'agent:peti'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('reserved for fleet agent identity keys')
  })

  it('mint: an invalid name (semicolon) is rejected', () => {
    const r = run(['device-key:mint', 'semi;colon'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Invalid name')
  })

  it('mint: --expires-days must be a positive number', () => {
    const r = run(['device-key:mint', 'Peti', '--expires-days=0'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Invalid --expires-days')
  })

  it('mint: two different names each mint their own independent key', () => {
    const a = run(['device-key:mint', 'Peti-phone'])
    const b = run(['device-key:mint', 'Peti-laptop'])
    expect(extractKeyLine(a.stdout)).not.toBe(extractKeyLine(b.stdout))
  })

  it('mint: --expires-days is actually persisted as expires_at, not just parsed (CYBERSEC F-2/M3)', () => {
    const before = Math.floor(Date.now() / 1000)
    run(['device-key:mint', 'Peti', '--expires-days=1'])
    const { listDeviceKeys } = inspectDb()
    const row = listDeviceKeys().find((k) => k.name === 'Peti')
    expect(row).toBeDefined()
    expect(row!.expiresAt).not.toBeNull()
    // ~1 day out from "before", with generous slack for test-run time -- not a bare not-null
    // check, which a mutant that always stores null-or-any-nonzero-number would still satisfy.
    expect(row!.expiresAt).toBeGreaterThan(before + 23 * 3600)
    expect(row!.expiresAt).toBeLessThan(before + 25 * 3600)
  })

  it('mint: with no --expires-days, the key never expires (expires_at stays null)', () => {
    run(['device-key:mint', 'Peti'])
    const { listDeviceKeys } = inspectDb()
    expect(listDeviceKeys().find((k) => k.name === 'Peti')!.expiresAt).toBeNull()
  })

  it('revoke: happy path actually deletes the row (CYBERSEC F-2/M1), not just prints a count', () => {
    run(['device-key:mint', 'Peti'])
    const r = run(['device-key:revoke', 'Peti'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Revoked 1 key')
    const { listDeviceKeys } = inspectDb()
    expect(listDeviceKeys().find((k) => k.name === 'Peti')).toBeUndefined()
  })

  it('revoke: a never-minted name reports 0 revoked and a non-zero exit', () => {
    const r = run(['device-key:revoke', 'never-minted-xyz'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('No device key found')
  })

  it('revoke: a name starting with the reserved agent: prefix is refused, not revoked (CYBERSEC NO-GO 44419 F-1)', () => {
    run(['agent-key:mint', 'qa2-fixture'])
    const r = run(['device-key:revoke', 'agent:qa2-fixture'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('agent-key:revoke')
    const { listDeviceKeys } = inspectDb()
    expect(listDeviceKeys().find((k) => k.name === 'agent:qa2-fixture')).toBeDefined()
  })

  it('revoke: a Bridge-paired key (install id set) is refused, pointing at the HTTP route instead (CYBERSEC NO-GO 44419 F-1)', () => {
    initDatabase(dbPath)
    mintBridgeDeviceKey('Phone', 'marveen-remote:fixture-install-id')
    const r = run(['device-key:revoke', 'Phone'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('DELETE /api/auth/device-keys')
    initDatabase(dbPath)
    expect(listDeviceKeys().find((k) => k.name === 'Phone')).toBeDefined()
  })
})

// CYBERSEC NO-GO 44419 F-2: "add one end-to-end test (real CLI mint, real resolveAuth, real
// tryHandleGameMode, scratch DB, execFile mocked): owner key 200 on /on and /off; agent key,
// shared token and agent token 403; after revoke and a cleared cache the key resolves to
// nothing." The author's REVIEW/QA2's own manual checks demonstrated this chain already works;
// this file is what pins it so a regression fails the suite instead of needing a fresh gate
// probe to notice.
describe('end-to-end: CLI-minted device key through the real resolveAuth + tryHandleGameMode chain (d0e35731)', () => {
  const DASHBOARD_TOKEN = 'e2e-shared-fixture-token'

  function fakeReq(authorization?: string): http.IncomingMessage {
    return Object.assign(Readable.from([]), { headers: { authorization } }) as unknown as http.IncomingMessage
  }

  function routeCtx(path: string, method: string, auth: RouteContext['auth']): { ctx: RouteContext; out: { status: number; body: any } } {
    const out: { status: number; body: any } = { status: 0, body: null }
    const res: any = {
      writeHead(status: number) { out.status = status; return res },
      end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
    }
    const req = Readable.from([]) as unknown as http.IncomingMessage
    const url = new URL(`http://localhost:3420${path}`)
    return { ctx: { req, res, path: url.pathname, method, url, auth } as RouteContext, out }
  }

  function mockExecSuccess() {
    // Full GameModeStatus shape, not just {ok:true} -- speakingMessage() (src/game-mode.ts)
    // reads status.errors.length unconditionally, so a half-shaped fixture throws inside the
    // route's own try and gets reported back as a misleading 500, not the 200 this asserts.
    const status = { active: false, setAt: null, by: null, reason: null, errors: [],
      measured: { vram: { present: false }, ollamaUp: true, loadedModels: [] } }
    execFileSpy.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
      cb(null, JSON.stringify(status), '')
    })
  }

  it('owner key mints via the real CLI, resolves via the real resolveAuth, and gets 200 on /on and /off; agent key/shared token/agent token get 403; a revoked+cache-cleared key resolves to nothing', async () => {
    const { resolveAuth } = await import('../web/auth-gate.js')
    const { tryHandleGameMode } = await import('../web/routes/game-mode.js')
    const { _clearDeviceKeyCacheForTest } = await import('../web/auth-device-keys.js')

    const mint = run(['device-key:mint', 'Peti'])
    const ownerKey = extractKeyLine(mint.stdout)
    const agentMint = run(['agent-key:mint', 'backend'])
    const agentKey = extractKeyLine(agentMint.stdout)

    initDatabase(dbPath)
    const url = new URL('http://localhost:3420/api/game-mode/on')
    const ownerAuth = resolveAuth(fakeReq(`Bearer ${ownerKey}`), url, url.pathname, 'POST', DASHBOARD_TOKEN)
    const agentKeyAuth = resolveAuth(fakeReq(`Bearer ${agentKey}`), url, url.pathname, 'POST', DASHBOARD_TOKEN)
    const sharedTokenAuth = resolveAuth(fakeReq(`Bearer ${DASHBOARD_TOKEN}`), url, url.pathname, 'POST', DASHBOARD_TOKEN)
    const agentTokenAuth = resolveAuth(fakeReq('Bearer agent-fixture-token'), url, url.pathname, 'POST', DASHBOARD_TOKEN,
      (provided) => (provided === 'agent-fixture-token' ? 'backend' : null))

    expect(ownerAuth).toMatchObject({ kind: 'device', device: 'Peti' })
    expect(agentKeyAuth).toMatchObject({ kind: 'device', device: 'agent:backend' })
    expect(sharedTokenAuth).toMatchObject({ kind: 'token' })
    expect(agentTokenAuth).toMatchObject({ kind: 'token', tokenAgent: 'backend' })

    mockExecSuccess()
    const onOwner = routeCtx('/api/game-mode/on', 'POST', toCtxAuth(ownerAuth))
    await tryHandleGameMode(onOwner.ctx)
    expect(onOwner.out.status).toBe(200)

    const offOwner = routeCtx('/api/game-mode/off', 'POST', toCtxAuth(ownerAuth))
    await tryHandleGameMode(offOwner.ctx)
    expect(offOwner.out.status).toBe(200)

    for (const [label, auth] of [
      ['agent-issued device key', agentKeyAuth],
      ['shared fleet token', sharedTokenAuth],
      ['authenticated agent token', agentTokenAuth],
    ] as const) {
      const denied = routeCtx('/api/game-mode/on', 'POST', toCtxAuth(auth))
      await tryHandleGameMode(denied.ctx)
      expect(denied.out.status, `${label} must get 403`).toBe(403)
    }

    // Revoke the owner key through the real CLI (separate process -> own cache), then clear
    // THIS process's resolveDeviceKey cache (it was populated above by the ownerAuth calls) --
    // without the clear, the debounced in-memory cache could mask the DB-level revoke for up to
    // LAST_USED_DEBOUNCE_SEC, same caveat CYBERSEC's own J-3 named.
    const revoke = run(['device-key:revoke', 'Peti'])
    expect(revoke.status).toBe(0)
    _clearDeviceKeyCacheForTest()
    const afterRevoke = resolveAuth(fakeReq(`Bearer ${ownerKey}`), url, url.pathname, 'POST', DASHBOARD_TOKEN)
    expect(afterRevoke).toEqual({ kind: 'none' })
  })
})
