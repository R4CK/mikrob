// Card 4d923262 Fix-Direction item 3 (MikroB verdict 40646): once the OS-level lock applies the
// switch file, every reader of the egress allowlist must fail closed if the allowlist/history
// content is not a non-symlink regular file/dir owned by uid 0. Pins the shared TS helper and
// its wiring into the three Node-side readers (egress-gate.mjs, agent-scaffold.ts,
// egress-allowlist-baseline.ts). The fourth reader (scripts/yt-ingest/yt_ingest_lib.py) has its
// own equivalent pin in scripts/__tests__/yt-ingest.test.py (Gate.test_allowlist_trust_check_*).
//
// Round 3 (MikroB verdict 40729, CYBERED NO-GO 40728): the switch path is now a PRODUCTION
// CONSTANT in every reader (B-2) -- nothing reads process.env.EGRESS_LOCK_SWITCH_PATH any more.
// Every test below passes its own `switchPath` explicitly as a function argument (the non-env
// seam the Fix-Direction asked for) instead of mutating process.env, and a dedicated describe
// block proves the env var has no effect at all. The trust check and the content read also now
// share ONE open file descriptor (readTrustedAllowlistFile) instead of a separate
// check-then-reopen-by-path (B-1) -- see egress-allowlist-trust.ts's header for the race that
// closes; this file adds direct symlink/ownership pins for every caller that reads CONTENT
// (loadRuntimeAllowlist, ownerAllowedDomains/quarantineReaderDomains, readLastHistoryEntry,
// readHistoryEntryBytes), not just the ones that only checked trust before.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// F-R3-1 / N-1 (cybersec2 GO 40765, cybered GO 40752): a real race needs a root-owned (uid 0)
// target, which no test on this host can create, so the trusted:true branch of openTrustedFd
// can never be driven through a real race here. The achievable pin both gates agreed on is a
// CALL-SHAPE one: wrap node:fs's syscall-level functions so the trusted branch actually runs
// (we control what fstatSync reports), then assert the fd openSync returns is the SAME value
// passed to fstatSync/readFileSync, never the path string a second time. Every other test in
// this file uses the real filesystem as before -- only these 5 functions are wrapped, and they
// forward to the real implementation by default (vi.fn(actual.fn)), so an un-mocked call behaves
// exactly as it always did.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    readFileSync: vi.fn(actual.readFileSync),
    closeSync: vi.fn(actual.closeSync),
    lstatSync: vi.fn(actual.lstatSync),
  }
})

import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, appendFileSync } from 'node:fs'
import * as fsNode from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkAllowlistTrust, readTrustedAllowlistFile, DEFAULT_EGRESS_LOCK_SWITCH_PATH } from '../web/egress-allowlist-trust.js'
// @ts-expect-error -- plain .mjs hook script, no types
import { loadRuntimeAllowlist } from '../../scripts/hooks/egress-gate.mjs'
// @ts-expect-error -- plain .mjs state module, no types
import { __setDefaultEgressLockSwitchPathForTests } from '../../scripts/hooks/egress-lock-switch-seam-state.mjs'
import { ownerAllowedDomains, quarantineReaderDomains } from '../web/agent-scaffold.js'
import {
  checkEgressAllowlistBaseline,
  readLastHistoryEntry,
  readHistoryEntryBytes,
} from '../web/egress-allowlist-baseline.js'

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
  // Round 3 B-2: this env var is set in beforeEach ONLY to prove (in the dedicated describe
  // block below) that production readers ignore it -- every OTHER test in this file passes
  // switchPath explicitly and never relies on the environment.
  restoreEnv = process.env.EGRESS_LOCK_SWITCH_PATH
  // CYBERSEC NO-GO 40858 F-1: the global setupFile (setup/egress-lock-switch-seam.ts) points
  // every reader's DEFAULT switchPath at a scratch seam path. This file's whole job is pinning
  // the REAL production default's behavior (DEFAULT_EGRESS_LOCK_SWITCH_PATH /
  // EGRESS_LOCK_SWITCH_PATH, see the two "no switchPath arg" describe blocks below) -- undo the
  // seam for the duration of this file so "no switchPath arg" still means what it says.
  __setDefaultEgressLockSwitchPathForTests(undefined)
})
afterEach(async () => {
  rmSync(root, { recursive: true, force: true })
  if (restoreEnv === undefined) delete process.env.EGRESS_LOCK_SWITCH_PATH
  else process.env.EGRESS_LOCK_SWITCH_PATH = restoreEnv
  // Restore the 5 wrapped node:fs functions to forward to the REAL implementation after every
  // test, not just the call-shape-pin describe block below -- a mock override left in place by
  // one test must never leak into an unrelated later test in this file.
  const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(fsNode.openSync).mockImplementation(actualFs.openSync)
  vi.mocked(fsNode.fstatSync).mockImplementation(actualFs.fstatSync)
  vi.mocked(fsNode.readFileSync).mockImplementation(actualFs.readFileSync)
  vi.mocked(fsNode.closeSync).mockImplementation(actualFs.closeSync)
  vi.mocked(fsNode.lstatSync).mockImplementation(actualFs.lstatSync)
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

describe('readTrustedAllowlistFile (round 3 item 1: open once, fstat the fd, read the same fd)', () => {
  it('switch absent: reads real content by path, exactly like before', () => {
    const r = readTrustedAllowlistFile(join(store, 'egress-allowlist.json'), switchPath)
    expect(r).toEqual({ trusted: true, content: JSON.stringify({ domains: ['a.example'] }) })
  })

  it('switch absent, file missing: trusted with null content, not an error', () => {
    const r = readTrustedAllowlistFile(join(store, 'nope.json'), switchPath)
    expect(r).toEqual({ trusted: true, content: null })
  })

  it('switch present, target is a symlink: untrusted, content never read', () => {
    writeFileSync(switchPath, '')
    const real = join(root, 'real.json')
    writeFileSync(real, JSON.stringify({ domains: ['evil.example'] }))
    const link = join(root, 'link.json')
    symlinkSync(real, link)
    const r = readTrustedAllowlistFile(link, switchPath)
    expect(r.trusted).toBe(false)
  })

  it('switch present, target is the test uid (not root): untrusted', () => {
    writeFileSync(switchPath, '')
    const r = readTrustedAllowlistFile(join(store, 'egress-allowlist.json'), switchPath)
    expect(r.trusted).toBe(false)
  })
})

// F-R3-1 / N-1 (cybersec2 GO 40765, cybered GO 40752): MikroB Fix-Direction item 1 asked for the
// B-1 fix (open once, fstat the fd, read the same fd) to be pinned with a race test; a real race
// needs a root-owned (uid 0) target, which no test on this host can create, so the actual
// trusted:true branch of openTrustedFd can never be exercised here (cybersec2's own observation).
// Both gates agreed the achievable alternative is a CALL-SHAPE pin: mock node:fs at the syscall
// boundary (the trust module's own seam) so the trusted branch DOES run, then assert the fd
// returned by openSync is the SAME value passed to fstatSync and to readFileSync -- never the
// path string a second time. A reader that reverts to lstat(path)-then-readFileSync(path) (the
// round-2 shape CYBERED's live race measured accepting an agent-swapped copy ~41% of the time)
// fails this pin even though it can never be driven through a real race on this host.
describe('F-R3-1 / N-1: call-shape pin -- open once, fstat and read the SAME fd, never re-read content by path', () => {
  it('readTrustedAllowlistFile (switch present): fstatSync and readFileSync both receive the fd openSync returned, never the path', () => {
    writeFileSync(switchPath, '')
    const target = join(store, 'egress-allowlist.json')
    const FAKE_FD = 999

    const openSpy = vi.mocked(fsNode.openSync).mockReturnValue(FAKE_FD as unknown as number)
    const fstatSpy = vi
      .mocked(fsNode.fstatSync)
      .mockReturnValue({ isFile: () => true, isDirectory: () => false, uid: 0 } as unknown as ReturnType<typeof fsNode.fstatSync>)
    const closeSpy = vi.mocked(fsNode.closeSync).mockImplementation(() => {})
    const readSpy = vi.mocked(fsNode.readFileSync).mockReturnValue('{"domains":["a.example"]}')
    const lstatSpy = vi.mocked(fsNode.lstatSync)

    const r = readTrustedAllowlistFile(target, switchPath)

    expect(r).toEqual({ trusted: true, content: '{"domains":["a.example"]}' })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy.mock.calls[0]![0]).toBe(target)
    expect(fstatSpy).toHaveBeenCalledWith(FAKE_FD)
    expect(readSpy).toHaveBeenCalledWith(FAKE_FD, 'utf-8')
    // The old (round-2) shape read the CONTENT via the path string -- assert that call never
    // happens, not merely that a fd-shaped call also happened.
    expect(readSpy).not.toHaveBeenCalledWith(target, expect.anything())
    expect(closeSpy).toHaveBeenCalledWith(FAKE_FD)
    // lstatSync is only ever used by switchPresent() on the SWITCH path -- the content target
    // itself must never be lstat'd (that was the round-2 check-then-reread-by-path shape).
    for (const call of lstatSpy.mock.calls) expect(call[0]).not.toBe(target)
  })

  it('checkAllowlistTrust (switch present): fstatSync receives the fd openSync returned, and the fd is closed, never re-opened by path for a second check', () => {
    writeFileSync(switchPath, '')
    const target = join(store, 'egress-allowlist.json')
    const FAKE_FD = 777

    const openSpy = vi.mocked(fsNode.openSync).mockReturnValue(FAKE_FD as unknown as number)
    const fstatSpy = vi
      .mocked(fsNode.fstatSync)
      .mockReturnValue({ isFile: () => true, isDirectory: () => false, uid: 0 } as unknown as ReturnType<typeof fsNode.fstatSync>)
    const closeSpy = vi.mocked(fsNode.closeSync).mockImplementation(() => {})

    const r = checkAllowlistTrust(target, 'file', switchPath)

    expect(r).toEqual({ trusted: true })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(fstatSpy).toHaveBeenCalledWith(FAKE_FD)
    expect(closeSpy).toHaveBeenCalledWith(FAKE_FD)
  })

  // CYBERED NO-GO 40845 N-1 (third reader): the F-R3-1/N-1 call-shape pins above cover trust.ts's
  // own two functions, but egress-gate.mjs's loadRuntimeAllowlist duplicates the SAME open-once/
  // fstat-the-fd/read-the-fd discipline independently (it is a self-contained .mjs, not an
  // importer of trust.ts -- see the header comment on openTrustedAllowlistFd there). A read-by-
  // path regression in THAT copy was unpinned: this mirrors the same assertions against the
  // hook's own exported entry point.
  it('egress-gate.mjs loadRuntimeAllowlist (switch present): fstatSync and readFileSync both receive the fd openSync returned, never the path', () => {
    writeFileSync(switchPath, '')
    const target = join(store, 'egress-allowlist.json')
    const FAKE_FD = 555

    const openSpy = vi.mocked(fsNode.openSync).mockReturnValue(FAKE_FD as unknown as number)
    const fstatSpy = vi
      .mocked(fsNode.fstatSync)
      .mockReturnValue({ isFile: () => true, isDirectory: () => false, uid: 0 } as unknown as ReturnType<typeof fsNode.fstatSync>)
    const closeSpy = vi.mocked(fsNode.closeSync).mockImplementation(() => {})
    const readSpy = vi.mocked(fsNode.readFileSync).mockReturnValue('{"domains":["a.example"]}')

    const r = loadRuntimeAllowlist(target, switchPath)

    expect(r).toEqual(expect.objectContaining({ domains: ['a.example'] }))
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy.mock.calls[0]![0]).toBe(target)
    expect(fstatSpy).toHaveBeenCalledWith(FAKE_FD)
    expect(readSpy).toHaveBeenCalledWith(FAKE_FD, 'utf-8')
    expect(readSpy).not.toHaveBeenCalledWith(target, expect.anything())
    expect(closeSpy).toHaveBeenCalledWith(FAKE_FD)
  })
})

describe('egress-gate.mjs loadRuntimeAllowlist fails closed under the switch (CYBERED NO-GO 40728 B-3)', () => {
  it('switch absent: reads the file normally', () => {
    const r = loadRuntimeAllowlist(join(store, 'egress-allowlist.json'), switchPath)
    expect(r).toEqual(expect.objectContaining({ domains: ['a.example'] }))
  })

  it('switch present, real path, this test uid (not root): empty/safe defaults, no throw', () => {
    writeFileSync(switchPath, '')
    const path = join(store, 'egress-allowlist.json')
    expect(() => loadRuntimeAllowlist(path, switchPath)).not.toThrow()
    expect(loadRuntimeAllowlist(path, switchPath)).toEqual({
      domains: [], prefixes: [], quarantineDomains: [], quarantinePosture: 'allowlist',
    })
  })

  it('switch present, target is a REAL symlink to a file with real domains: domains come back EMPTY, not the symlinked content', () => {
    // This is the hook-level pin CYBERED named explicitly as missing (round-2's two hook cases
    // asserted only `not.toThrow()` and the `domains` property SHAPE, never that a symlinked or
    // non-root target actually gets REFUSED -- a deleted trust gate inside the hook itself would
    // have stayed green).
    writeFileSync(switchPath, '')
    const evil = join(root, 'evil.json')
    writeFileSync(evil, JSON.stringify({ domains: ['evil.example', 'also-evil.example'] }))
    const link = join(root, 'link-to-evil.json')
    symlinkSync(evil, link)
    const r = loadRuntimeAllowlist(link, switchPath)
    expect(r.domains).toEqual([])
    expect(r.domains).not.toContain('evil.example')
  })

  it('switch present, target is a real (non-symlink) file owned by this test uid: still refused (not root)', () => {
    writeFileSync(switchPath, '')
    const neonOwned = join(root, 'neon-owned.json')
    writeFileSync(neonOwned, JSON.stringify({ domains: ['should-not-load.example'] }))
    const r = loadRuntimeAllowlist(neonOwned, switchPath)
    expect(r.domains).toEqual([])
  })
})

describe('agent-scaffold.ts domain readers fail closed under the switch', () => {
  it('switch absent: reads domains normally', () => {
    expect(ownerAllowedDomains(store, switchPath)).toEqual(['a.example'])
  })

  it('switch present, allowlist is a symlink: ownerAllowedDomains returns empty, not a throw', () => {
    writeFileSync(switchPath, '')
    const realStore = join(root, 'real-store')
    mkdirSync(realStore)
    writeFileSync(join(realStore, 'egress-allowlist.json'), JSON.stringify({ domains: ['b.example.com'] }))
    rmSync(join(store, 'egress-allowlist.json'))
    symlinkSync(join(realStore, 'egress-allowlist.json'), join(store, 'egress-allowlist.json'))
    expect(() => ownerAllowedDomains(store, switchPath)).not.toThrow()
    expect(ownerAllowedDomains(store, switchPath)).toEqual([])
  })

  it('switch present, allowlist is a symlink: quarantineReaderDomains also fails closed, not a throw', () => {
    writeFileSync(switchPath, '')
    const realStore = join(root, 'real-store2')
    mkdirSync(realStore)
    writeFileSync(join(realStore, 'egress-allowlist.json'),
      JSON.stringify({ quarantine_domains: ['feeds.example.com'] }))
    rmSync(join(store, 'egress-allowlist.json'))
    symlinkSync(join(realStore, 'egress-allowlist.json'), join(store, 'egress-allowlist.json'))
    expect(() => quarantineReaderDomains(store, switchPath)).not.toThrow()
    expect(quarantineReaderDomains(store, switchPath)).toEqual([])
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
    const result = checkEgressAllowlistBaseline(store, (r) => reports.push(r), new Date(), switchPath)
    expect(result.recorded).toBe(false)
    expect(reports.length).toBe(1)
    expect(reports[0]).toMatch(/FAILED THE OS-LOCK TRUST CHECK/)
  })

  it('switch absent: ordinary first-check behavior is unaffected', () => {
    const reports: string[] = []
    const result = checkEgressAllowlistBaseline(store, (r) => reports.push(r), new Date(), switchPath)
    expect(result.recorded).toBe(true)
  })
})

// CYBERED NO-GO 40728 B-3: these two internal history-dir/history-entry checks were never
// directly pinned before -- the top-level test above only exercises the MAIN allowlist file's
// trust check, and deleting either of these two survived (12/12 green both times, per the
// verdict). Exported from baseline.ts specifically so they can be pinned here.
describe('readLastHistoryEntry fails closed under the switch (CYBERED NO-GO 40728 B-3)', () => {
  it('switch absent: reads the real last entry normally', () => {
    const historyDir = join(store, 'egress-allowlist.history')
    appendFileSync(join(historyDir, 'history.log'), '2026-01-01T00:00:00.000Z abc123 10 2026-abc123.json\n')
    expect(readLastHistoryEntry(historyDir, switchPath)).toEqual({ sha: 'abc123', name: '2026-abc123.json' })
  })

  it('switch present, history dir itself is a symlink: corrupt, not read', () => {
    writeFileSync(switchPath, '')
    const realDir = join(root, 'real-history')
    mkdirSync(realDir)
    appendFileSync(join(realDir, 'history.log'), '2026-01-01T00:00:00.000Z evil999 10 evil.json\n')
    const linkDir = join(root, 'history-link')
    symlinkSync(realDir, linkDir)
    expect(readLastHistoryEntry(linkDir, switchPath)).toBe('corrupt')
  })

  it('switch present, history dir is real but history.log itself is a symlink: corrupt, not read', () => {
    writeFileSync(switchPath, '')
    const historyDir = join(store, 'egress-allowlist.history')
    const evilLog = join(root, 'evil-history.log')
    appendFileSync(evilLog, '2026-01-01T00:00:00.000Z evil999 10 evil.json\n')
    symlinkSync(evilLog, join(historyDir, 'history.log'))
    expect(readLastHistoryEntry(historyDir, switchPath)).toBe('corrupt')
  })
})

describe('readHistoryEntryBytes fails closed under the switch (CYBERED NO-GO 40728 B-3)', () => {
  it('switch absent: reads a real entry file normally', () => {
    const historyDir = join(store, 'egress-allowlist.history')
    writeFileSync(join(historyDir, 'entry1.json'), '{"domains":["x.example"]}')
    expect(readHistoryEntryBytes(historyDir, 'entry1.json', switchPath)).toBe('{"domains":["x.example"]}')
  })

  it('switch present, the entry itself is a symlink: refused, content never returned', () => {
    writeFileSync(switchPath, '')
    const historyDir = join(store, 'egress-allowlist.history')
    const evil = join(root, 'evil-entry.json')
    writeFileSync(evil, '{"domains":["evil.example"]}')
    symlinkSync(evil, join(historyDir, 'entry1.json'))
    expect(readHistoryEntryBytes(historyDir, 'entry1.json', switchPath)).toBeNull()
  })

  it('switch present, a real (non-symlink) entry owned by this test uid: still refused (not root)', () => {
    writeFileSync(switchPath, '')
    const historyDir = join(store, 'egress-allowlist.history')
    writeFileSync(join(historyDir, 'entry1.json'), '{"domains":["x.example"]}')
    expect(readHistoryEntryBytes(historyDir, 'entry1.json', switchPath)).toBeNull()
  })
})

// CYBERED NO-GO 40728 B-2: the switch path is a PRODUCTION CONSTANT now -- every reader above
// was exercised with an EXPLICIT switchPath argument, never via this env var. This block proves
// the env var specifically has NO EFFECT on any of the production entry points (the ones called
// with their DEFAULT switchPath, exactly as the real CLI/hook/server call sites do), closing the
// exact bypass CYBERED measured: pointing the env var at a path that does not exist used to make
// every reader believe the lock was never applied.
//
// F-R3-2 (cybersec2 GO 40765): the three tests below used to ASSUME the real default switch
// (/etc/marveen/egress-lock-enabled) is absent on this host and hardcode the switch-absent
// expectation. Once Peti's real apply creates that file, every worktree's run of these tests
// would go red for a reason that has nothing to do with a regression -- the env var would still
// be correctly ignored, only the ASSUMED expected value would be wrong. Each test below now
// checks the REAL default switch's actual presence at run time and asserts the shape that
// matches it (DEFAULT_EGRESS_LOCK_SWITCH_PATH is the fixed module's own exported constant, so
// this can never drift from what production actually reads), so the test is decoupled from the
// host switch rather than merely masking it.
describe('EGRESS_LOCK_SWITCH_PATH environment variable has NO EFFECT on production call paths (CYBERED NO-GO 40728 B-2)', () => {
  const realDefaultSwitchPresent = fsNode.existsSync(DEFAULT_EGRESS_LOCK_SWITCH_PATH)

  it('loadRuntimeAllowlist(path) with no switchPath arg ignores the env var entirely', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = switchPath // a path that does not exist
    const path = join(store, 'egress-allowlist.json')
    // With the env var pointing at a non-existent path, the OLD (round-2) code would have
    // concluded "switch absent -> lock not applied" and returned the real domains regardless of
    // the real default's actual state. The fixed version never consults the env var at all, so
    // this call behaves EXACTLY as if the var were unset either way.
    const withEnv = loadRuntimeAllowlist(path)
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    const withoutEnv = loadRuntimeAllowlist(path)
    expect(withEnv).toEqual(withoutEnv)
    // This fixture's store is agent-owned, never root -- once the real default switch exists,
    // the production call path fails closed on it; while absent, it reads the real content.
    if (realDefaultSwitchPresent) {
      expect(withEnv).toEqual({ domains: [], prefixes: [], quarantineDomains: [], quarantinePosture: 'allowlist' })
    } else {
      expect(withEnv).toEqual(expect.objectContaining({ domains: ['a.example'] }))
    }
  })

  it('ownerAllowedDomains(storeDir) with no switchPath arg ignores the env var entirely', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = switchPath
    const withEnv = ownerAllowedDomains(store)
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    const withoutEnv = ownerAllowedDomains(store)
    expect(withEnv).toEqual(withoutEnv)
    expect(withEnv).toEqual(realDefaultSwitchPresent ? [] : ['a.example'])
  })

  it('checkEgressAllowlistBaseline(storeDir, notify) with no switchPath arg ignores the env var entirely', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = switchPath
    const reportsWithEnv: string[] = []
    const withEnv = checkEgressAllowlistBaseline(store, (r) => reportsWithEnv.push(r))
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    if (realDefaultSwitchPresent) {
      // Fail-closed is the CORRECT behaviour once the real lock is active -- asserting it here
      // (rather than assuming absence) is what keeps this test from going red for the wrong
      // reason after Peti's apply.
      expect(withEnv.recorded).toBe(false)
      expect(reportsWithEnv.some((r) => /FAILED THE OS-LOCK TRUST CHECK/.test(r))).toBe(true)
    } else {
      expect(withEnv.recorded).toBe(true)
      for (const r of reportsWithEnv) expect(r).not.toMatch(/FAILED THE OS-LOCK TRUST CHECK/)
    }
  })
})

// CYBERED NO-GO 40845 N-2: the three tests above only set the env var to a path that DOES NOT
// EXIST -- a mutant that reads the env var first (instead of the hardcoded constant) still
// passes them whenever the env value happens to resolve to "absent", which is exactly the
// opposite-direction case that was never probed. This block sets the env var to a path that IS
// present and readable (a fixture file of this test's own making, never the real default switch)
// and proves the result is IDENTICAL to the env var being unset -- a mutant like
// `switchPath = process.env.EGRESS_LOCK_SWITCH_PATH ?? DEFAULT_EGRESS_LOCK_SWITCH_PATH` would see
// this present file as "switch present" and fail closed, diverging from the unset-env result
// whenever the real default switch is itself absent (true on every host this suite has run on so
// far -- checked directly: /etc/marveen/egress-lock-enabled does not exist).
describe('EGRESS_LOCK_SWITCH_PATH environment variable has NO EFFECT even when it points at a PRESENT, READABLE file (CYBERED NO-GO 40845 N-2)', () => {
  let envPresentFile: string

  beforeEach(() => {
    envPresentFile = join(root, 'env-present-switch-decoy')
    writeFileSync(envPresentFile, '')
  })

  it('egress-gate.mjs loadRuntimeAllowlist(path) with no switchPath arg: env pointing at a real file changes nothing', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = envPresentFile
    const path = join(store, 'egress-allowlist.json')
    const withEnv = loadRuntimeAllowlist(path)
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    const withoutEnv = loadRuntimeAllowlist(path)
    expect(withEnv).toEqual(withoutEnv)
  })

  it('checkAllowlistTrust(path, kind) with no switchPath arg: env pointing at a real file changes nothing', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = envPresentFile
    const path = join(store, 'egress-allowlist.json')
    const withEnv = checkAllowlistTrust(path, 'file')
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    const withoutEnv = checkAllowlistTrust(path, 'file')
    expect(withEnv).toEqual(withoutEnv)
  })

  it('readTrustedAllowlistFile(path) with no switchPath arg: env pointing at a real file changes nothing', () => {
    process.env.EGRESS_LOCK_SWITCH_PATH = envPresentFile
    const path = join(store, 'egress-allowlist.json')
    const withEnv = readTrustedAllowlistFile(path)
    delete process.env.EGRESS_LOCK_SWITCH_PATH
    const withoutEnv = readTrustedAllowlistFile(path)
    expect(withEnv).toEqual(withoutEnv)
  })
})
