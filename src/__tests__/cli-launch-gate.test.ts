// Card 6b10a6b8 (upstream PICKERCLIKAPU923, item 1 of 4): the model picker/PUT path must refuse a
// model the INSTALLED Claude Code CLI cannot actually launch. claude-cli-support.ts /
// claude-cli-version.ts already existed and were already unit-tested, but NOTHING called them
// (grep-verified before this card: zero call sites outside their own test files) -- a customer
// pinned on an old CLI (install-linux.sh CLAUDE_PIN) could pick claude-fable-5-1/claude-opus-5-5,
// the agent would come up, and every prompt would 400 unrecognized_model in the pane with nothing
// in the launch path catching it. This pins the wiring, not the pure classification (that is
// claude-cli-support.test.ts's job).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { agentDir, readAgentModel } from '../web/agent-config.js'
import { scaffoldAgentDir } from '../web/agent-scaffold.js'
import { CLI_VERSION_OVERRIDE_ENV, resetClaudeCliVersionCache } from '../web/claude-cli-version.js'
import { initDatabase } from '../db.js'
import type { RouteContext } from '../web/routes/types.js'

// Card af6466a5 (WhiteHat L1, 6b10a6b8): POST /api/agents (agent-create) was gated by this card
// too, but the only test that covered the call site was the source-grep "wiring contract" test
// below (a text count of `refuseIfCliCannotLaunch(`, comments included) -- it does not drive the
// route at all, so a regression that deletes the POST call site but leaves a comment mentioning
// the function name by name would keep the count unchanged and the suite green. The personality
// generation step (generateClaudeMd/generateSoulMd) and the team-notification write
// (createAgentMessage) are stubbed: neither is this card's concern, and both are slow/have side
// effects outside the test (a real LLM call, a real row in the live message queue).
vi.mock('../web/agent-scaffold.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../web/agent-scaffold.js')>()
  return { ...orig, generateClaudeMd: vi.fn(async () => '# stub\n'), generateSoulMd: vi.fn(async () => '# stub\n') }
})
vi.mock('../db.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../db.js')>()
  return { ...orig, createAgentMessage: vi.fn() }
})

const { tryHandleAgents, refuseIfCliCannotLaunch } = await import('../web/routes/agents.js')

const AGENT = 'clitest-6b10a6b8'

beforeEach(() => {
  initDatabase(':memory:')
  resetClaudeCliVersionCache()
  delete process.env[CLI_VERSION_OVERRIDE_ENV]
  if (!existsSync(agentDir(AGENT))) { mkdirSync(agentDir(AGENT), { recursive: true }); scaffoldAgentDir(AGENT) }
})

afterEach(() => {
  resetClaudeCliVersionCache()
  delete process.env[CLI_VERSION_OVERRIDE_ENV]
  rmSync(agentDir(AGENT), { recursive: true, force: true })
})

describe('refuseIfCliCannotLaunch (unit)', () => {
  it('fails OPEN when the CLI version is unmeasured (no override, no binary assumed)', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = ''
    expect(await refuseIfCliCannotLaunch('claude-opus-5-5')).toBeNull()
  })

  it('refuses a model below its recorded minimum CLI version, with the version and threshold in the message', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const refusal = await refuseIfCliCannotLaunch('claude-opus-5-5')
    expect(refusal).not.toBeNull()
    expect(refusal?.message).toContain('2.1.110')
    expect(refusal?.message).toContain('2.1.280')
    expect(refusal?.message).toContain('claude-opus-5-5')
    expect(refusal?.code).toBe('cli_unsupported')
    expect(refusal?.params).toEqual({ model: 'claude-opus-5-5', version: '2.1.110', minCli: '2.1.280' })
  })

  it('the message is proper, fully-accented Hungarian by default, not a transliterated/hardcoded copy', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const refusal = await refuseIfCliCannotLaunch('claude-opus-5-5')
    expect(refusal?.message).toContain('telepített')
    expect(refusal?.message).toContain('verzió')
    expect(refusal?.message).toContain('legalább')
  })

  it('switches to English when DASHBOARD_LANG is set to en', async () => {
    const mod = await import('../settings-store.js')
    const spy = vi.spyOn(mod, 'getEffectiveSettingValue').mockReturnValue('en')
    try {
      process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
      const refusal = await refuseIfCliCannotLaunch('claude-opus-5-5')
      expect(refusal?.message).toContain('The installed Claude Code CLI')
      expect(refusal?.message).not.toContain('telepített')
    } finally {
      spy.mockRestore()
    }
  })

  it('allows the same model once the installed CLI meets the minimum', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.280'
    expect(await refuseIfCliCannotLaunch('claude-opus-5-5')).toBeNull()
  })

  it('never refuses a model with no recorded CLI constraint', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    expect(await refuseIfCliCannotLaunch('claude-sonnet-5')).toBeNull()
  })
})

async function putModel(name: string, model: string): Promise<{ status: number; body: any }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  const out: { status: number; body: any } = { status: 0, body: null }
  const res = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
    setHeader() {},
  }
  const url = new URL(`http://localhost:3420/api/agents/${encodeURIComponent(name)}`)
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify({ model })))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const handled = await tryHandleAgents(
    { req, res, path: url.pathname, method: 'PUT', url } as unknown as RouteContext,
    join(PROJECT_ROOT, 'web'),
  )
  expect(handled).toBe(true)
  return { status: out.status || 200, body: out.body }
}

describe('PUT /api/agents/:name -- CLI-launch gate wired into the real route', () => {
  it('400s and does NOT persist the model when the installed CLI cannot launch it', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const before = readAgentModel(AGENT)
    const r = await putModel(AGENT, 'claude-opus-5-5')
    expect(r.status).toBe(400)
    expect(r.body?.error).toContain('2.1.280')
    expect(readAgentModel(AGENT)).toBe(before) // unchanged -- the refusal must happen before the write
  })

  it('200s and persists the model once the installed CLI can launch it', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.280'
    const r = await putModel(AGENT, 'claude-opus-5-5')
    expect(r.status).toBe(200)
    expect(r.body?.ok).toBe(true)
    expect(readAgentModel(AGENT)).toBe('claude-opus-5-5')
  })

  it('still 400s on a syntactically invalid id BEFORE the CLI gate ever runs', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.280'
    const r = await putModel(AGENT, "x'; id; echo '")
    expect(r.status).toBe(400)
    expect(r.body?.error).not.toContain('Claude Code CLI')
  })
})

const POST_AGENT_REFUSED = 'clitest-post-refused-6b10a6b8'
const POST_AGENT_ALLOWED = 'clitest-post-allowed-6b10a6b8'

async function postAgent(name: string, model: string): Promise<{ status: number; body: any }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  const out: { status: number; body: any } = { status: 0, body: null }
  const res = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
    setHeader() {},
  }
  const url = new URL('http://localhost:3420/api/agents')
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit(
      'data',
      Buffer.from(JSON.stringify({ name, description: 'cli-launch-gate POST test agent', model })),
    )
    ;(req as unknown as EventEmitter).emit('end')
  })
  const handled = await tryHandleAgents(
    { req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'session' } } as unknown as RouteContext,
    join(PROJECT_ROOT, 'web'),
  )
  expect(handled).toBe(true)
  return { status: out.status || 200, body: out.body }
}

describe('POST /api/agents -- CLI-launch gate wired into the real route', () => {
  afterEach(() => {
    rmSync(agentDir(POST_AGENT_REFUSED), { recursive: true, force: true })
    rmSync(agentDir(POST_AGENT_ALLOWED), { recursive: true, force: true })
  })

  it('400s and does NOT create the agent when the installed CLI cannot launch the model', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const r = await postAgent(POST_AGENT_REFUSED, 'claude-opus-5-5')
    expect(r.status).toBe(400)
    expect(r.body?.error).toContain('2.1.280')
    expect(existsSync(agentDir(POST_AGENT_REFUSED))).toBe(false) // the refusal must happen before scaffolding
  })

  it('200s and creates the agent on the chosen model once the installed CLI can launch it', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.280'
    const r = await postAgent(POST_AGENT_ALLOWED, 'claude-opus-5-5')
    expect(r.status).toBe(200)
    expect(r.body?.ok).toBe(true)
    expect(readAgentModel(POST_AGENT_ALLOWED)).toBe('claude-opus-5-5')
  })
})

// MUTATION PROOF: remove the gate (the shape the fix replaced) and the 400 test above would pass
// on a model the installed CLI genuinely cannot run -- false green. Pinned as a source check so a
// future refactor that drops the call site, not just a logic bug inside it, is caught too.
describe('wiring contract', () => {
  it('both the POST and PUT handlers call the gate before persisting the model', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(join(import.meta.dirname, '..', 'web', 'routes', 'agents.ts'), 'utf8')
    const hits = [...src.matchAll(/refuseIfCliCannotLaunch\(/g)]
    // One definition + at least two call sites (POST create, PUT update).
    expect(hits.length).toBeGreaterThanOrEqual(3)
  })
})
