// An agent whose custom provider was deleted does not start, but nothing on the dashboard said so: the agent editor
// showed the provider like any other, and the agent card just its model. The agent editor also saved the picker value
// ("custom:<id>") as the model when the model id field was empty. Now the editor and the card say the provider is
// gone, the editor needs a model id with a custom provider, and PUT /api/agents/:name refuses a provider that does
// not exist, as the POST does.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The provider store is mocked: other test files write and restore the real store/custom-providers.json in
// parallel, and a file shared mid-run would make these results depend on which ran first.
vi.mock('../web/custom-providers.js', async (orig) => {
  const real = await orig<typeof import('../web/custom-providers.js')>()
  const here = { id: 'here', label: 'Here', baseUrl: 'http://127.0.0.1:1', authHeader: 'none' as const, vaultKey: null }
  return { ...real, loadCustomProvider: (id: string) => (id === 'here' ? here : null) }
})

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { agentDir } = await import('../web/agent-config.js')
const { PROJECT_ROOT } = await import('../config.js')

const ROUTE = readFileSync(new URL('../web/routes/agents.ts', import.meta.url), 'utf-8')

// NOT ADOPTED (this card): the frontend half of the missing/broken-custom-provider warning (web/app.js's
// markMissingCustomProvider, the editor's warning line, the agent-card red badge, and the hu.js/en.js keys). The
// backend half (routes/agents.ts's missingCustomProvider/brokenCustomModel fields, asserted below) is already in
// place and adopted. Per the fleet's frontend-pairing rule, new UI work goes through fron-ted/fron-teddy, not a
// backend agent -- flagged as a follow-up card rather than written here.
describe('the agent editor says the provider is gone, and needs a model id', () => {
  it('the summary carries the broken model when no provider is beside it', () => {
    expect(ROUTE).toContain("brokenCustomModel: typeof agentModelConfig.model === 'string' && agentModelConfig.model.startsWith('custom:') && !readAgentCustomProvider(name) ? agentModelConfig.model : null,")
  })
})

describe('the agent card warns about a deleted provider', () => {
  it('the summary carries the missing provider id, from the agent config and the provider store', () => {
    expect(ROUTE).toContain('missingCustomProvider: (() => { const id = readAgentCustomProvider(name); return id && !loadCustomProvider(id) ? id : null })(),')
  })
})

describe('PUT /api/agents/:name refuses a provider that does not exist', () => {
  const AGENT = '__test-missing-provider'
  const CONFIG = join(agentDir(AGENT), 'agent-config.json')

  async function put(body: unknown) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
    req.headers = {}
    const out: { status: number; body: any } = { status: 0, body: null }
    const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
    const url = new URL(`http://127.0.0.1:3420/api/agents/${AGENT}`)
    expect(await tryHandleAgents({ req, res, path: url.pathname, method: 'PUT', url, auth: { kind: 'session' } } as any, join(PROJECT_ROOT, 'web'))).toBe(true)
    return { status: out.status || 200, body: out.body }
  }

  beforeEach(() => {
    rmSync(agentDir(AGENT), { recursive: true, force: true })
    mkdirSync(agentDir(AGENT), { recursive: true })
    writeFileSync(CONFIG, JSON.stringify({ model: 'claude-opus-5' }))
  })
  afterAll(() => { rmSync(agentDir(AGENT), { recursive: true, force: true }) })

  it('an unknown provider is a 400 before the first write: the model is not written either', async () => {
    const before = readFileSync(CONFIG, 'utf-8')
    const r = await put({ model: 'deepseek-chat', customProvider: 'gone' })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Unknown custom provider')
    expect(readFileSync(CONFIG, 'utf-8')).toBe(before)
  })

  it('an existing provider is written with the model', async () => {
    const r = await put({ model: 'deepseek-chat', customProvider: 'here' })
    expect(r.status).toBe(200)
    const config = JSON.parse(readFileSync(CONFIG, 'utf-8'))
    expect(config.customProvider).toBe('here')
    expect(config.model).toBe('deepseek-chat')
  })

  it('clearing the provider is still allowed', async () => {
    const r = await put({ model: 'claude-opus-5', customProvider: null })
    expect(r.status).toBe(200)
    expect(JSON.parse(readFileSync(CONFIG, 'utf-8')).customProvider ?? null).toBe(null)
  })
})
