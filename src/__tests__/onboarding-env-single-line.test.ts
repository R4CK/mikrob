import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// ENVINJECT1028: the onboarding routes write .env one KEY=value line at a time.
// A value carrying a line break would add a line of the caller's choosing, so
// such a value is refused before the live probe and before any write.

const H = vi.hoisted(() => ({ root: '' }))

vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  return { ...a, PROJECT_ROOT: H.root, STORE_DIR: `${H.root}/store-dir`, CHANNEL_PROVIDER: 'telegram' as const }
})
vi.mock('node:os', async (orig) => {
  const a = await orig<typeof import('node:os')>()
  const homedir = () => `${H.root}/fakehome`
  return { ...a, homedir, default: { ...a, homedir } }
})
// The dashboard-login count the credential gate reads (0 = first run, before any login exists).
const U = vi.hoisted(() => ({ users: 0 }))
vi.mock('../db.js', async (orig) => {
  const a = await orig<typeof import('../db.js')>()
  return { ...a, countDashboardUsers: () => U.users }
})
const L = vi.hoisted(() => ({
  create: vi.fn(() => 'started' as const),
  restart: vi.fn(() => ({ ok: true })),
}))
vi.mock('../web/channel-monitor.js', async (orig) => {
  const a = await orig<typeof import('../web/channel-monitor.js')>()
  return { ...a, createMainChannelsSession: L.create, hardRestartMarveenChannels: L.restart }
})

const tmpRoot = mkdtempSync(join(tmpdir(), 'onb-envline-'))
H.root = tmpRoot
mkdirSync(join(tmpRoot, 'store-dir'), { recursive: true })
mkdirSync(join(tmpRoot, 'fakehome'), { recursive: true })
const binDir = join(tmpRoot, 'bin')
mkdirSync(binDir, { recursive: true })
// tmux: no session, no auth in its environment.
writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\ncase "$1" in show-environment) printf "HOME=/x\\n"; exit 0;; has-session) exit 1;; *) exit 0;; esac\n')
chmodSync(join(binDir, 'tmux'), 0o755)
// claude: a probe that neither succeeds nor looks like an auth failure (inconclusive).
const probeLog = join(tmpRoot, 'claude.log')
writeFileSync(join(binDir, 'claude'), `#!/bin/sh\necho probe >> "${probeLog}"\necho "something unexpected" >&2\nexit 1\n`)
chmodSync(join(binDir, 'claude'), 0o755)
const origPath = process.env.PATH
process.env.PATH = `${binDir}:${origPath ?? ''}`

const { tryHandleOnboarding } = await import('../web/routes/onboarding.js')

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => { Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' }) })
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  process.env.PATH = origPath
  rmSync(tmpRoot, { recursive: true, force: true })
})

const envFile = join(tmpRoot, '.env')
beforeEach(() => {
  writeFileSync(envFile, 'MAIN_AGENT_ID=marveen\n')
  rmSync(probeLog, { force: true })
  U.users = 0
})

async function post(path: string, body: unknown, auth: unknown = { kind: 'token' }) {
  let status = 0
  let out = ''
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} })
  const res = { setHeader() {}, writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' } }
  const url = new URL(`http://localhost${path}`)
  await tryHandleOnboarding({ req, res, path: url.pathname, method: 'POST', url, auth } as unknown as Parameters<typeof tryHandleOnboarding>[0])
  return { status, json: out ? JSON.parse(out) : null }
}

// INTENDED (card a9417631 fix round, MikroB decision msg 26761 option b): the mayIssueCredentials
// gate (#2317, this merge) runs BEFORE the line-break check, and this fork's mayIssueCredentials
// has no first-run exception by deliberate decision (card 49960046, reaffirmed here) -- so a bare
// token gets 403 before the body is ever read, and the line-break refusal this describe block
// exists to pin is unreachable with a plain `{kind:'token'}` auth. Asserting the gate's refusal
// here (status 403, nothing probed/written -- the security property this suite actually cares
// about is preserved), not the line-break path itself.
describe('onboarding .env writes are single-line (ENVINJECT1028)', () => {
  it.each([
    ['token', { token: 'sk-ant-oat01-abc\nINJECTED_KEY=1' }],
    ['token (CR)', { token: 'sk-ant-oat01-abc\rINJECTED_KEY=1' }],
    ['apiKey', { apiKey: 'sk-ant-api03-abc\nINJECTED_KEY=1' }],
  ])('a %s with a line break is refused (403, the owner gate), nothing is probed or written', async (_name, body) => {
    const r = await post('/api/onboarding/claude-auth', body)
    expect(r.status).toBe(403)
    const env = readFileSync(envFile, 'utf-8')
    expect(env).not.toMatch(/INJECTED_KEY/)
    expect(env).toBe('MAIN_AGENT_ID=marveen\n')
    expect(existsSync(probeLog)).toBe(false)
  })
})

describe('claude-auth needs the owner once a dashboard login exists (ENVINJECT1028)', () => {
  it('the shared token alone is refused after the first login, nothing is probed or written', async () => {
    U.users = 1
    const r = await post('/api/onboarding/claude-auth', { token: 'sk-ant-oat01-abc' })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('owner_session_required')
    expect(readFileSync(envFile, 'utf-8')).toBe('MAIN_AGENT_ID=marveen\n')
    expect(existsSync(probeLog)).toBe(false)
  })

  // INTENDED (card a9417631 fix round, MikroB decision msg 26761 option b): upstream commit #2317
  // assumed "the first-run wizard runs before [a dashboard login], and is unaffected" -- false on
  // this fork, since mayIssueCredentials (routes/auth.ts) has had NO first-run exception since
  // card 49960046 (predates this merge, retired the bare-token self-escalation bootstrap). Decided
  // NOT to reopen a narrower copy of that door: a fresh install creates its first dashboard user
  // via the local CLI (npm run dashboard-user -- add) BEFORE the wizard can save a Claude token.
  // This pins that decision: a distinct error code naming the CLI, not the generic
  // owner_session_required (misleading when no login can exist yet to "use").
  it('the first-run wizard (no login yet) is refused with a CLI-naming error, not a bare 403', async () => {
    const r = await post('/api/onboarding/claude-auth', { token: 'sk-ant-oat01-abc' })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('first_run_cli_required')
    expect(r.json.error).toContain('npm run dashboard-user -- add')
    expect(existsSync(probeLog)).toBe(false)
    expect(readFileSync(envFile, 'utf-8')).toBe('MAIN_AGENT_ID=marveen\n')
  })

  it('an owner session saves after the first login', async () => {
    U.users = 1
    const r = await post('/api/onboarding/claude-auth', { token: 'sk-ant-oat01-abc' }, { kind: 'session' })
    expect(r.status).toBe(200)
  })

  // Pins kindAllowed's null-safety fix (routes/auth.ts, card a9417631 F-6 follow-up): a literal
  // `null` auth used to reach `auth.kind` and throw (`auth !== undefined` does not catch null),
  // instead of cleanly refusing like a missing/undefined auth does.
  it('no auth context at all (including a literal null) is refused, not a crash', async () => {
    const r = await post('/api/onboarding/claude-auth', { token: 'sk-ant-oat01-abc' }, null)
    expect(r.status).toBe(403)
  })
})

describe('every onboarding .env write goes through the single-line check (ENVINJECT1028)', () => {
  it('setEnvKey checks the entry before it reads or writes the file', () => {
    const src = readFileSync(new URL('../web/routes/onboarding.ts', import.meta.url), 'utf-8')
    expect(src).toContain('function setEnvKey(key: string, value: string): void {\n  assertEnvEntry(key, value)\n')
  })

  it('assertEnvEntry refuses a line break, a NUL and a non-identifier key', async () => {
    const { assertEnvEntry } = await import('../env.js')
    expect(() => assertEnvEntry('A', 'x\ny')).toThrow()
    expect(() => assertEnvEntry('A', 'x\ry')).toThrow()
    expect(() => assertEnvEntry('A', 'x\0y')).toThrow()
    expect(() => assertEnvEntry('A B', 'x')).toThrow()
    expect(() => assertEnvEntry('OWNER_NAME', 'Kiss Anna')).not.toThrow()
  })
})

// Both routes read an optional-looking body ("{}" on a parse failure). A body
// cut off mid-way is refused as such (400 incomplete-body), before the live
// probe and before any write, instead of being read as an empty request.
describe('onboarding routes refuse a body that did not arrive in full', () => {
  async function postCutOff(path: string, partial: string, auth: Parameters<typeof tryHandleOnboarding>[0]['auth'] = { kind: 'session' }) {
    let status = 0
    let out = ''
    const req = Object.assign(new Readable({ read() {} }), { headers: {} })
    req.push(Buffer.from(partial))
    setImmediate(() => req.destroy())
    const res = { setHeader() {}, writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' } }
    const url = new URL(`http://localhost${path}`)
    // Default is the owner's session, which passes every route's gate so the cut-off-body check is
    // exercised past it (identity's first-run and claude-auth's mayIssueCredentials both allow a
    // session, card a9417631). claude-auth's own test below passes a bare token explicitly, to
    // prove the owner gate -- not the body parse -- is what runs first.
    await tryHandleOnboarding({ req, res, path: url.pathname, method: 'POST', url, auth } as unknown as Parameters<typeof tryHandleOnboarding>[0])
    return { status, json: out ? JSON.parse(out) : null }
  }

  it('identity: 400 incomplete-body, .env untouched, no session started', async () => {
    const r = await postCutOff('/api/onboarding/identity', '{"agentName":"Ada","ownerName":"Kis')
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('incomplete-body')
    expect(readFileSync(envFile, 'utf-8')).toBe('MAIN_AGENT_ID=marveen\n')
    expect(L.create).not.toHaveBeenCalled()
  })

  // Same intended ordering as the "first-run wizard" test above: the owner gate runs before the
  // body is even read, so a cut-off body with a bare token gets 403, not 400 incomplete-body.
  it('claude-auth: 403 (the owner gate, before the body is read)', async () => {
    const r = await postCutOff('/api/onboarding/claude-auth', '{"token":"sk-ant-oat01-ab', { kind: 'token' })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('first_run_cli_required')
    expect(readFileSync(envFile, 'utf-8')).toBe('MAIN_AGENT_ID=marveen\n')
    expect(existsSync(probeLog)).toBe(false)
  })
})
