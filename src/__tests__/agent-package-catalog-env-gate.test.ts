// CYBERSEC NO-GO 45078, F-2 (cybered's refinement): agent-package-routes.test.ts mocks
// settings-store.js entirely, so no test covers the REAL flag resolution chain (readEnvFile ->
// envLayer -> envValueTightens -> getEffectiveSettingValue) for AGENT_CATALOG_ENABLED. This file
// covers that gap with the real settings-store and config-registry, over a mocked .env layer only
// (pattern: cli-inventory-setting-gate.test.ts), exercised through the actual route handler.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'agent-package-catalog-env-gate-'))
const STORE = join(SANDBOX, 'store')
const envFile: Record<string, string> = {}

vi.mock('../config.js', async (orig) => {
  const actual = await orig<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: SANDBOX, STORE_DIR: STORE }
})
vi.mock('../env.js', async (orig) => {
  const actual = await orig<typeof import('../env.js')>()
  return {
    ...actual,
    readEnvFile: (keys?: string[]) => Object.fromEntries(Object.entries(envFile).filter(([k]) => !keys || keys.includes(k))),
  }
})

// remote.js is dynamically imported too, like the lines above: a STATIC import of it would still
// run before SANDBOX/envFile above are initialized (ES static imports always execute before any
// plain top-level code in the importing module, regardless of textual position), and remote.js
// pulls in config.js -> env.js, which calls the mocked readEnvFile() at module-load time -- the
// same "Cannot access 'envFile' before initialization" TDZ failure this avoids.
const store = await import('../settings-store.js')
const { tryHandleAgentPackages } = await import('../web/routes/agent-packages.js')
const { initDatabase } = await import('../db.js')
const { makeRemote } = await import('../web/agent-package/remote.js')
import { TEST_ORIGIN, callRoute, makeFakeServer, type FakeServer } from './helpers/agent-package-fake-server.js'
import type { PackageDeps } from '../web/routes/agent-packages.js'

const KEY = 'AGENT_CATALOG_ENABLED'
let fake: FakeServer
let deps: PackageDeps

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  mkdirSync(STORE, { recursive: true })
  if (existsSync(store.OVERRIDES_PATH)) rmSync(store.OVERRIDES_PATH)
  store.reloadOverridesForTest()
  for (const k of Object.keys(envFile)) delete envFile[k]
  fake = makeFakeServer()
  deps = { keys: [], fetchImpl: fake.fetchImpl, now: () => new Date(), remote: makeRemote(TEST_ORIGIN) }
})

const getCredential = (auth: Parameters<typeof callRoute>[3] = { kind: 'token' }) =>
  callRoute((ctx) => tryHandleAgentPackages(ctx, deps), 'GET', '/api/agent-packages/credential', auth)

describe('AGENT_CATALOG_ENABLED: the real settings-store .env resolution, through the route', () => {
  it('no .env line, no override: default 0, route 404', async () => {
    expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '0', source: 'default' })
    const { out } = await getCredential()
    expect(out).toMatchObject({ status: 404, body: { error: 'agent_catalog_disabled' } })
    expect(fake.requests).toHaveLength(0)
  })

  it.each(['true', 'TRUE', 'on', 'On', 'yes', '01', '2'])(
    '.env = %s is ignored by the overrides-only rule (loosens the default): effective value stays 0, route 404',
    async (value) => {
      envFile[KEY] = value
      expect(store.isEnvValueIgnored(KEY)).toBe(true)
      expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '0', source: 'default' })
      const { out } = await getCredential()
      expect(out).toMatchObject({ status: 404, body: { error: 'agent_catalog_disabled' } })
      expect(fake.requests).toHaveLength(0)
    },
  )

  it('.env = 1 is ALSO ignored by the overrides-only rule: a bare .env line can never carry the loosening value, same as CLI_INVENTORY_DIRS', async () => {
    // envValueTightens(def, '1') is false (loosens('0','1') is true), so the overrides-only rule
    // IGNORES this .env line too -- '1' is itself the loosening value, and a bare .env line can
    // never carry a loosening change past the rule, same as CLI_INVENTORY_DIRS. Only an explicit
    // owner-session override (setOverride) turns it on.
    envFile[KEY] = '1'
    expect(store.isEnvValueIgnored(KEY)).toBe(true)
    expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '0', source: 'default' })
    const { out } = await getCredential()
    expect(out).toMatchObject({ status: 404, body: { error: 'agent_catalog_disabled' } })
  })

  it('.env = 0: tightens (stays off), honored, not ignored', async () => {
    envFile[KEY] = '0'
    expect(store.isEnvValueIgnored(KEY)).toBe(false)
    expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '0', source: 'env' })
  })

  it('an owner override of exactly "1" turns it on regardless of any .env line', async () => {
    envFile[KEY] = 'true'
    expect(store.setOverride(KEY, '1').ok).toBe(true)
    expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '1', source: 'override' })
    const { out } = await getCredential({ kind: 'session', user: 'owner' })
    expect(out).toMatchObject({ status: 200, body: { connected: false } })
  })

  // setOverride's own boolean validation (config-registry.ts's validateSettingValue) already
  // normalises 'true'/'1' to the canonical '1' and rejects anything else ('on', '2', ...) outright
  // -- an owner override can never carry a non-canonical "on" value in the first place, only a raw
  // .env line can (the cases above). This pins that normalisation holds for the values F-1 named.
  it.each(['true', 'on', '2'])('setOverride(%s) either normalises to the canonical "1" or is rejected, never stored as-is', (value) => {
    const result = store.setOverride(KEY, value)
    if (result.ok) expect(store.getEffectiveSettingSource(KEY)).toEqual({ value: '1', source: 'override' })
    else expect(result.error).toBeTruthy()
  })
})
