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

const store = await import('../settings-store.js')
const registry = await import('../config-registry.js')
const { tryHandleAgentPackages } = await import('../web/routes/agent-packages.js')
const { initDatabase } = await import('../db.js')
import { TEST_ORIGIN, callRoute, makeFakeServer, type FakeServer } from './helpers/agent-package-fake-server.js'
import { makeRemote } from '../web/agent-package/remote.js'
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

const getCredential = () => callRoute((ctx) => tryHandleAgentPackages(ctx, deps), 'GET', '/api/agent-packages/credential', { kind: 'token' })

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
    const { out } = await getCredential()
    expect(out).toMatchObject({ status: 200, body: { connected: false } })
  })

  it.each(['true', 'on', '2'])('an owner override of %s (not canonical "1") still leaves the route disabled', async (value) => {
    expect(store.setOverride(KEY, value).ok).toBe(true)
    expect(store.getEffectiveSettingSource(KEY)).toEqual({ value, source: 'override' })
    const { out } = await getCredential()
    expect(out).toMatchObject({ status: 404, body: { error: 'agent_catalog_disabled' } })
  })
})
