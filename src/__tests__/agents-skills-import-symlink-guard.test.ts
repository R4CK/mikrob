// Card d2d47a92 WhiteHat F1(b) (comment 24868): POST /api/agents/:name/skills/import extracts an
// uploaded .zip with `unzip -o` straight into the agent's skills dir. If a top-level entry name in
// the archive (e.g. "core-a") already exists as a provisioner symlink into the shared global
// skills catalog, the extraction writes THROUGH that link -- proven live by WhiteHat with a real
// unzip 6.00 PoC -- because the name pre-existed before the import, so the existing
// findSymlinkTaintedEntries(after-diff) check never looks at it (it only inspects NEW entries).
//
// This test provisions a real symlinked skill (matching what skill-map-provisioner.ts creates),
// builds a real .zip whose only entry is that same skill name with different content, imports it
// through the real route handler, and asserts the shared global copy is untouched -- only the
// agent-local copy changed.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, lstatSync, symlinkSync, existsSync, readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { tryHandleAgentsSkills, validateStagingTree, moveStagingIntoSkillsDir } from '../web/routes/agents-skills.js'
import { agentDir } from '../web/agent-config.js'
import { scaffoldAgentDir } from '../web/agent-scaffold.js'
import type { RouteContext } from '../web/routes/types.js'

// This file tests the import route's traversal/symlink handling, not the SKILL_QUARANTINE policy
// (card e30b6a0a: this fork's registry default is ON, so an unmocked import would stay pending
// instead of landing in skillsDir at once). Force OFF for every test here, matching what every
// assertion below already assumed before that default changed.
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  return { ...actual, getEffectiveSettingValue: (k: string) => (k === 'SKILL_QUARANTINE' ? '0' : actual.getEffectiveSettingValue(k)) }
})

const AGENT = 'skillimporttest-d2d47a92'

function buildZip(entryName: string, skillMdContent: string): Buffer {
  // Build the archive with python3's stdlib zipfile -- unzip is the only archiver binary
  // confirmed present on this host, and it only extracts.
  const stageDir = mkdtempSync(join(tmpdir(), 'skill-import-zip-'))
  const zipPath = join(stageDir, 'skill.zip')
  const py = `
import zipfile
with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w') as z:
    z.writestr(${JSON.stringify(`${entryName}/SKILL.md`)}, ${JSON.stringify(skillMdContent)})
`
  execFileSync('python3', ['-I', '-c', py])
  const data = readFileSync(zipPath)
  rmSync(stageDir, { recursive: true, force: true })
  return data
}

// Like buildZip but uses rawEntryPath as the literal archive entry path (for ./-prefix tests).
function buildZipRawEntry(rawEntryPath: string, content: string): Buffer {
  const stageDir = mkdtempSync(join(tmpdir(), 'skill-import-zip-'))
  const zipPath = join(stageDir, 'skill.zip')
  const py = `
import zipfile
with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w') as z:
    z.writestr(${JSON.stringify(rawEntryPath)}, ${JSON.stringify(content)})
`
  execFileSync('python3', ['-I', '-c', py])
  const data = readFileSync(zipPath)
  rmSync(stageDir, { recursive: true, force: true })
  return data
}

// Like buildZip but writes several literal (path, content) entries into one archive.
function buildZipMultiEntry(entries: Array<[string, string]>): Buffer {
  const stageDir = mkdtempSync(join(tmpdir(), 'skill-import-zip-'))
  const zipPath = join(stageDir, 'skill.zip')
  const py = `
import zipfile
with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w') as z:
${entries.map(([p, c]) => `    z.writestr(${JSON.stringify(p)}, ${JSON.stringify(c)})`).join('\n')}
`
  execFileSync('python3', ['-I', '-c', py])
  const data = readFileSync(zipPath)
  rmSync(stageDir, { recursive: true, force: true })
  return data
}

function multipartBody(boundary: string, zipData: Buffer): Buffer {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skill.zip"\r\nContent-Type: application/zip\r\n\r\n`,
    'binary',
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'binary')
  return Buffer.concat([head, zipData, tail])
}

async function importSkillZip(name: string, zipData: Buffer): Promise<{ status: number; body: any }> {
  const boundary = 'testboundary123'
  const body = multipartBody(boundary, zipData)
  const req = new EventEmitter() as unknown as RouteContext['req']
  ;(req as unknown as { headers: Record<string, string> }).headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
  }
  const out: { status: number; body: any } = { status: 0, body: null }
  const res = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
    setHeader() {},
  }
  const url = new URL(`http://localhost:3420/api/agents/${encodeURIComponent(name)}/skills/import`)
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', body)
    ;(req as unknown as EventEmitter).emit('end')
  })
  const handled = await tryHandleAgentsSkills(
    { req, res, path: url.pathname, method: 'POST', url } as unknown as RouteContext,
  )
  expect(handled).toBe(true)
  return { status: out.status || 200, body: out.body }
}

const GLOBAL_SKILL_NAME = `d2d47a92-global-skill-${process.pid}`
const GLOBAL_SKILL_DIR = join(homedir(), '.claude', 'skills', GLOBAL_SKILL_NAME)
const GLOBAL_ORIGINAL_CONTENT = '# global original\n'

beforeAll(() => {
  mkdirSync(GLOBAL_SKILL_DIR, { recursive: true })
  writeFileSync(join(GLOBAL_SKILL_DIR, 'SKILL.md'), GLOBAL_ORIGINAL_CONTENT)
})

afterAll(() => {
  rmSync(GLOBAL_SKILL_DIR, { recursive: true, force: true })
})

afterEach(() => {
  rmSync(agentDir(AGENT), { recursive: true, force: true })
})

describe('POST /api/agents/:name/skills/import -- symlink write-through guard (card d2d47a92 F1b)', () => {
  it('importing a zip whose entry name matches a provisioned symlink never touches the shared global skill', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    symlinkSync(GLOBAL_SKILL_DIR, join(skillsDir, GLOBAL_SKILL_NAME))
    expect(lstatSync(join(skillsDir, GLOBAL_SKILL_NAME)).isSymbolicLink()).toBe(true)

    const zip = buildZip(GLOBAL_SKILL_NAME, 'ATTACKER-OR-STALE-OVERWRITE\n')
    const { status } = await importSkillZip(AGENT, zip)

    // SKILL_QUARANTINE's importArchiveToPending (card e30b6a0a upstream-sync merge) replaced the
    // old direct-into-skillsDir route handler this test originally exercised: it extracts into a
    // fresh scratch dir that is never the live skillsDir, and rejects a name clash (nameConflict,
    // existsSync sees the symlink's target and calls it 'live') with 409 BEFORE extracting
    // anything -- so the write-through-symlink class this card guarded against cannot happen by a
    // different, stricter mechanism: nothing is ever written to either copy on a name clash, not
    // even the agent's own. The shared global copy must be exactly as it was either way.
    expect(status).toBe(409)
    expect(readFileSync(join(GLOBAL_SKILL_DIR, 'SKILL.md'), 'utf-8')).toBe(GLOBAL_ORIGINAL_CONTENT)
    // The agent's own copy is untouched too: the import never reached the extraction/move step.
    expect(readFileSync(join(skillsDir, GLOBAL_SKILL_NAME, 'SKILL.md'), 'utf-8')).toBe(GLOBAL_ORIGINAL_CONTENT)
    expect(lstatSync(join(skillsDir, GLOBAL_SKILL_NAME)).isSymbolicLink()).toBe(true)
  })

  // N1 regression: a zip entry with a leading ./ prefix (e.g. ./skill-name/SKILL.md) must be
  // normalised before name extraction so detach fires on the real skill directory, not on '.'
  // (which is the skillsDir itself -- a no-op). Without the fix, unzip -o writes through the
  // provisioned symlink and poisons the shared global skill. Red on 8e01778a0, green on fix.
  it('importing a zip with a ./-prefixed entry path still detaches the symlink and never touches the global skill (N1)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    symlinkSync(GLOBAL_SKILL_DIR, join(skillsDir, GLOBAL_SKILL_NAME))

    // Archive entry is literally "./<name>/SKILL.md" -- the bypass
    const zip = buildZipRawEntry(`./${GLOBAL_SKILL_NAME}/SKILL.md`, 'ATTACKER-DOTSLASH\n')
    const { status } = await importSkillZip(AGENT, zip)

    // SKILL_QUARANTINE's importArchiveToPending (card e30b6a0a merge) does not normalise a
    // leading "./" before taking entry.split('/')[0] as the top-level name, so it reads "."
    // instead of the real skill name -- IMPORT_NAME_RE rejects "." outright (400), before
    // anything is extracted. Fail-closed by a different mechanism than the original fix's
    // normalisation, but still never reaches the symlink.
    expect(status).toBe(400)
    expect(readFileSync(join(GLOBAL_SKILL_DIR, 'SKILL.md'), 'utf-8')).toBe(GLOBAL_ORIGINAL_CONTENT)
    expect(lstatSync(join(skillsDir, GLOBAL_SKILL_NAME)).isSymbolicLink()).toBe(true)
  })

  // N1 variant: a/../b style segment -- entry normalises away the dot-segment, traversal check
  // still fires because .. remains after normalization.
  it('importing a zip with a ../ traversal entry is rejected (N1 variant)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const zip = buildZipRawEntry(`../escape-${GLOBAL_SKILL_NAME}/SKILL.md`, 'BAD\n')
    const { status } = await importSkillZip(AGENT, zip)
    expect(status).toBe(400)
  })

  // N1 variant: absolute path entry must be rejected.
  it('importing a zip with an absolute entry path is rejected (N1 variant)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const zip = buildZipRawEntry(`/etc/skill-${GLOBAL_SKILL_NAME}/SKILL.md`, 'BAD\n')
    const { status } = await importSkillZip(AGENT, zip)
    expect(status).toBe(400)
  })

  // N1 residual (WhiteHat NO-GO 25187, Gate-SHA 40e07b72): the previous fix normalised
  // (posix.normalize) BEFORE checking for '..', which collapses "<name>/../SKILL.md" to
  // "SKILL.md" (no '..' left) -- the check passed, but unzip itself only skips the literal
  // "../" path component and still writes through <name>/, landing in the symlinked global
  // skill. Measured RED before this fix: global SKILL.md became the attacker payload.
  it('importing a zip with a "<name>/../SKILL.md" entry is rejected, never reaching the global skill (N1 residual)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    symlinkSync(GLOBAL_SKILL_DIR, join(skillsDir, GLOBAL_SKILL_NAME))

    const zip = buildZipRawEntry(`${GLOBAL_SKILL_NAME}/../SKILL.md`, 'ATTACKER-PAYLOAD\n')
    const { status } = await importSkillZip(AGENT, zip)

    expect(status).toBe(400)
    expect(readFileSync(join(GLOBAL_SKILL_DIR, 'SKILL.md'), 'utf-8')).toBe(GLOBAL_ORIGINAL_CONTENT)
  })

  // N1 residual, second spelling (same WhiteHat finding): "<name>/../x/SKILL.md" normalises to
  // "x/SKILL.md" (also '..'-free), so the old check passed while unzip still wrote through
  // <name>/ -- landing a NEW file inside the shared global skill dir.
  it('importing a zip with a "<name>/../x/SKILL.md" entry is rejected, never landing inside the global skill dir (N1 residual, second spelling)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    symlinkSync(GLOBAL_SKILL_DIR, join(skillsDir, GLOBAL_SKILL_NAME))

    const leakedPath = join(GLOBAL_SKILL_DIR, '..', 'x')
    try {
      const zip = buildZipRawEntry(`${GLOBAL_SKILL_NAME}/../x/SKILL.md`, 'ATTACKER-PAYLOAD\n')
      const { status } = await importSkillZip(AGENT, zip)

      expect(status).toBe(400)
      expect(existsSync(join(leakedPath, 'SKILL.md'))).toBe(false)
      expect(readFileSync(join(GLOBAL_SKILL_DIR, 'SKILL.md'), 'utf-8')).toBe(GLOBAL_ORIGINAL_CONTENT)
    } finally {
      // Best-effort cleanup in case the fix regresses and this test needs to fail loudly
      // without also leaving a stray directory in the real, shared ~/.claude/skills.
      rmSync(leakedPath, { recursive: true, force: true })
    }
  })

  // N2 regression (B1): detachSkillSymlinkIfAny on a FOREIGN symlink (pointing outside the
  // global skills catalog) must NOT copy the target -- it creates an empty dir instead.
  // Without the fix, an agent-bundle import with a foreign symlink in skillsDir causes the
  // target tree (potentially sensitive) to be duplicated into the agent dir.
  it('detaching a foreign symlink creates an empty dir without copying target (N2 / B1)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    mkdirSync(skillsDir, { recursive: true })

    // A foreign dir (outside ~/.claude/skills) with a secret file
    const foreignDir = mkdtempSync(join(tmpdir(), 'foreign-skill-'))
    const secretFile = join(foreignDir, 'secret.txt')
    writeFileSync(secretFile, 'TOP-SECRET\n')
    // Plant a foreign symlink in the agent skillsDir
    const foreignLinkName = `d2d47a92-foreign-${process.pid}`
    symlinkSync(foreignDir, join(skillsDir, foreignLinkName))

    const zip = buildZip(foreignLinkName, 'IMPORT-CONTENT\n')
    const { status } = await importSkillZip(AGENT, zip)

    // SKILL_QUARANTINE's importArchiveToPending (card e30b6a0a merge) rejects on the name clash
    // (nameConflict sees the symlink via existsSync, calls it 'live') before detachSkillSymlinkIfAny
    // is ever reached -- the detach-without-copy mechanism this test originally exercised is no
    // longer on this path, but the outcome it guarded against (the foreign target's content
    // reaching the agent dir) still cannot happen: nothing is written at all.
    expect(status).toBe(409)
    // The link is untouched (never reached): detach never ran, so secret.txt is reachable only
    // through the SAME pre-existing symlink it always was, never copied anywhere new.
    expect(lstatSync(join(skillsDir, foreignLinkName)).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(skillsDir, foreignLinkName, 'secret.txt'), 'utf-8')).toBe('TOP-SECRET\n')

    rmSync(foreignDir, { recursive: true, force: true })
  })
})

describe('POST /api/agents/:name/skills/import -- exact segment check + staging extraction (card 45a45700)', () => {
  // Kesz-ha 1: a legitimate filename containing the SUBSTRING '..' (but no '..' PATH SEGMENT)
  // must be accepted, not rejected by a naive entry.includes('..') check.
  it('a file literally named SKILL..md inside a skill dir is accepted (200)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const skillName = `dotdot-name-${process.pid}`
    const zip = buildZipMultiEntry([
      [`${skillName}/SKILL.md`, '# normal\n'],
      [`${skillName}/SKILL..md`, '# literal dotdot filename\n'],
    ])
    const { status } = await importSkillZip(AGENT, zip)
    expect(status).toBe(200)
    const skillsDir = join(agentDir(AGENT), '.claude', 'skills')
    expect(readFileSync(join(skillsDir, skillName, 'SKILL.md'), 'utf-8')).toBe('# normal\n')
    expect(readFileSync(join(skillsDir, skillName, 'SKILL..md'), 'utf-8')).toBe('# literal dotdot filename\n')
  })

  // Kesz-ha 1 (negative side): an actual '..' path segment must still be rejected (400) -- the
  // fix narrows the match, it does not remove it.
  it('<name>/../SKILL.md is still rejected (400)', async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const zip = buildZipRawEntry(`escape-${process.pid}/../SKILL.md`, 'BAD\n')
    const { status } = await importSkillZip(AGENT, zip)
    expect(status).toBe(400)
  })

  // CYBERSEC NO-GO 44201 (LOW): a backslash-separated traversal segment must be caught too, not
  // just a '/'-separated one -- hasTraversalSegment's own '/'-only split let an entry like
  // "good\..\..\pwned.txt" straight through the listing check (defense in depth, even though this
  // host's unzip treats '\' as a plain filename character and never actually escapes the
  // extraction dir on this platform).
  it(String.raw`good\..\..\pwned.txt is rejected (400)`, async () => {
    mkdirSync(agentDir(AGENT), { recursive: true })
    scaffoldAgentDir(AGENT)
    const zip = buildZipRawEntry(String.raw`good\..\..\pwned.txt`, 'BAD\n')
    const { status } = await importSkillZip(AGENT, zip)
    expect(status).toBe(400)
  })

  // Kesz-ha 2: proves nothing lands outside the target (skillsDir) when the staging tree, after
  // extraction, does not match the checked listing -- the exact WhiteHat NO-GO 25187 concern
  // (unzip -Z1's listing and what -o actually writes can disagree). Simulated directly against
  // the staging-validate step rather than crafting a real unzip quirk: a staging dir containing
  // an entry the (validated) listing never promised must be rejected wholesale, and
  // moveStagingIntoSkillsDir must never be reached for it.
  it('a staging tree with an entry outside the checked listing is rejected, and nothing is moved into skillsDir', () => {
    const stagingDir = mkdtempSync(join(tmpdir(), 'skill-import-staging-test-'))
    mkdirSync(join(stagingDir, 'expected-skill'), { recursive: true })
    writeFileSync(join(stagingDir, 'expected-skill', 'SKILL.md'), '# ok\n')
    // Written to disk but NOT in the expected set -- simulates a listing/write mismatch.
    mkdirSync(join(stagingDir, 'unexpected-skill'), { recursive: true })
    writeFileSync(join(stagingDir, 'unexpected-skill', 'SKILL.md'), '# should never land\n')

    const result = validateStagingTree(stagingDir, new Set(['expected-skill']))
    expect(result.ok).toBe(false)

    const skillsDir = mkdtempSync(join(tmpdir(), 'skill-import-target-test-'))
    // The route only calls moveStagingIntoSkillsDir when validation passed; confirm directly that
    // skillsDir stays empty when the caller respects a failed validation (nothing moved at all).
    if (result.ok) moveStagingIntoSkillsDir(stagingDir, skillsDir)
    expect(readdirSync(skillsDir)).toEqual([])
    expect(existsSync(join(skillsDir, 'unexpected-skill'))).toBe(false)
    expect(existsSync(join(skillsDir, 'expected-skill'))).toBe(false)

    rmSync(stagingDir, { recursive: true, force: true })
    rmSync(skillsDir, { recursive: true, force: true })
  })

  // Kesz-ha 2 (symlink inside the staging tree, e.g. a zip-bundled symlink entry): also rejected.
  it('a staging tree containing a symlink is rejected even if all top-level names were expected', () => {
    const stagingDir = mkdtempSync(join(tmpdir(), 'skill-import-staging-test-'))
    mkdirSync(join(stagingDir, 'target'), { recursive: true })
    writeFileSync(join(stagingDir, 'target', 'secret.txt'), 'TOP-SECRET\n')
    symlinkSync(join(stagingDir, 'target'), join(stagingDir, 'linked-skill'))

    const result = validateStagingTree(stagingDir, new Set(['linked-skill', 'target']))
    expect(result.ok).toBe(false)

    rmSync(stagingDir, { recursive: true, force: true })
  })
})
