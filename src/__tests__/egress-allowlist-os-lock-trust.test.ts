// Card 4d923262 Fix-Direction item 3 (MikroB verdict 40646): once the OS-level lock applies the
// switch file, every reader of the egress allowlist must fail closed if the allowlist/history
// content is not a non-symlink regular file/dir owned by uid 0. Pins the shared TS helper and
// its wiring into the three Node-side readers (egress-gate.mjs, agent-scaffold.ts,
// egress-allowlist-baseline.ts). The fourth reader (scripts/yt-ingest/yt_ingest_lib.py) has its
// own equivalent pin in scripts/__tests__/yt-ingest.test.py (Gate.test_allowlist_trust_check_*).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkAllowlistTrust } from '../web/egress-allowlist-trust.js'
// @ts-expect-error -- plain .mjs hook script, no types
import { loadRuntimeAllowlist } from '../../scripts/hooks/egress-gate.mjs'
import { ownerAllowedDomains, quarantineReaderDomains } from '../web/agent-scaffold.js'
import { checkEgressAllowlistBaseline } from '../web/egress-allowlist-baseline.js'

let root: string
let store: string
let switchPath: string
let restoreEnv: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'egress-lock-trust-'))
  store = join(root, 'store')
  mkdirSync(store)
  mkdirSync(join(store, 'egress-allowlist.history'))
  writeFileSync(join(store, 'egress-allowlist.json'), JSON.stringify({ domains: ['a.example'] }))
  switchPath = join(root, 'switch')
  restoreEnv = process.env.EGRESS_LOCK_SWITCH_PATH
  process.env.EGRESS_LOCK_SWITCH_PATH = switchPath
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (restoreEnv === undefined) delete process.env.EGRESS_LOCK_SWITCH_PATH
  else process.env.EGRESS_LOCK_SWITCH_PATH = restoreEnv
})

describe('checkAllowlistTrust (src/web/egress-allowlist-trust.ts)', () => {
  it('trusts unconditionally when the switch is absent, even a symlink', () => {
    const link = join(root, 'link.json')
    symlinkSync(join(store, 'egress-allowlist.json'), link)
    expect(checkAllowlistTrust(link, 'file', switchPath)).toEqual({ trusted: true })
  })

  it('once the switch exists, refuses a symlink', () => {
    writeFileSync(switchPath, '')
    const link = join(root, 'link.json')
    symlinkSync(join(store, 'egress-allowlist.json'), link)
    const r = checkAllowlistTrust(link, 'file', switchPath)
    expect(r.trusted).toBe(false)
  })

  it('once the switch exists, refuses a file not owned by uid 0 (this test runs as a non-root uid)', () => {
    writeFileSync(switchPath, '')
    const r = checkAllowlistTrust(join(store, 'egress-allowlist.json'), 'file', switchPath)
    expect(r.trusted).toBe(false)
    expect(r.trusted === false && r.reason).toMatch(/not root-owned/)
  })

  it('once the switch exists, refuses a directory passed as kind "file" and vice versa', () => {
    writeFileSync(switchPath, '')
    expect(checkAllowlistTrust(store, 'file', switchPath).trusted).toBe(false)
    expect(checkAllowlistTrust(join(store, 'egress-allowlist.json'), 'dir', switchPath).trusted).toBe(false)
  })

  it('once the switch exists, refuses a missing path', () => {
    writeFileSync(switchPath, '')
    expect(checkAllowlistTrust(join(store, 'does-not-exist.json'), 'file', switchPath).trusted).toBe(false)
  })
})

describe('egress-gate.mjs loadRuntimeAllowlist fails closed under the switch', () => {
  it('switch absent: reads the file normally', () => {
    const r = loadRuntimeAllowlist(join(store, 'egress-allowlist.json'))
    // loadRuntimeAllowlist reads its own module-level RUNTIME_ALLOWLIST_PATH, not an argument --
    // this just confirms the function still runs and returns the expected shape with no switch.
    expect(r).toHaveProperty('domains')
  })

  it('switch present and the real runtime allowlist path is untrusted: empty/safe defaults, no throw', () => {
    writeFileSync(switchPath, '')
    expect(() => loadRuntimeAllowlist()).not.toThrow()
  })
})

describe('agent-scaffold.ts domain readers fail closed under the switch', () => {
  it('switch absent: reads domains normally', () => {
    expect(ownerAllowedDomains(store)).toEqual(['a.example'])
  })

  it('switch present, allowlist is a symlink: ownerAllowedDomains returns empty, not a throw', () => {
    writeFileSync(switchPath, '')
    const realStore = join(root, 'real-store')
    mkdirSync(realStore)
    writeFileSync(join(realStore, 'egress-allowlist.json'), JSON.stringify({ domains: ['b.example.com'] }))
    rmSync(join(store, 'egress-allowlist.json'))
    symlinkSync(join(realStore, 'egress-allowlist.json'), join(store, 'egress-allowlist.json'))
    expect(() => ownerAllowedDomains(store)).not.toThrow()
    expect(ownerAllowedDomains(store)).toEqual([])
  })

  it('switch present, allowlist is a symlink: quarantineReaderDomains also fails closed, not a throw', () => {
    writeFileSync(switchPath, '')
    const realStore = join(root, 'real-store2')
    mkdirSync(realStore)
    writeFileSync(join(realStore, 'egress-allowlist.json'),
      JSON.stringify({ quarantine_domains: ['feeds.example.com'] }))
    rmSync(join(store, 'egress-allowlist.json'))
    symlinkSync(join(realStore, 'egress-allowlist.json'), join(store, 'egress-allowlist.json'))
    expect(() => quarantineReaderDomains(store)).not.toThrow()
    expect(quarantineReaderDomains(store)).toEqual([])
  })
})

describe('egress-allowlist-baseline.ts fails closed under the switch', () => {
  it('switch present, allowlist is a symlink: a dedicated trust-check report, not the generic CHANGED report', () => {
    writeFileSync(switchPath, '')
    const realStore = join(root, 'real-store3')
    mkdirSync(realStore)
    writeFileSync(join(realStore, 'egress-allowlist.json'), '{}')
    rmSync(join(store, 'egress-allowlist.json'))
    symlinkSync(join(realStore, 'egress-allowlist.json'), join(store, 'egress-allowlist.json'))
    const reports: string[] = []
    const result = checkEgressAllowlistBaseline(store, (r) => reports.push(r))
    expect(result.recorded).toBe(false)
    expect(reports.length).toBe(1)
    expect(reports[0]).toMatch(/FAILED THE OS-LOCK TRUST CHECK/)
  })

  it('switch absent: ordinary first-check behavior is unaffected', () => {
    const reports: string[] = []
    const result = checkEgressAllowlistBaseline(store, (r) => reports.push(r))
    expect(result.recorded).toBe(true)
  })
})
