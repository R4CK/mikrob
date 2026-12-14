// Agent package installer: the disk phase (subtask 4 of card a7af3fe5).
//
// Base-creation seam (MIKROB-DONTES, kanban comment 45142, option b): upstream ports this step
// through writeAgentBase (src/web/agent-create.ts), an extraction out of routes/agents.ts. This
// fork has not made that extraction -- routes/agents.ts keeps the same 7-step sequence inline
// (POST /api/agents, src/web/routes/agents.ts:1417-1430). writeInstalledAgentBase below replicates
// that exact sequence for the package installer, calling the same already-exported functions
// routes/agents.ts calls; routes/agents.ts itself is unmodified. A future upstream sync on
// install.ts/agent-create.ts should re-check this seam against any change to writeAgentBase.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, isAbsolute, relative, sep } from 'node:path'
import { logger } from '../../logger.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { scaffoldAgentDir, writeAgentSettingsFromProfile, ensureFleetRosterSection, fleetBaseRulesBlock } from '../agent-scaffold.js'
import { writeAgentModel, writeAgentCustomProvider, writeAgentSecurityProfile, writeAgentDisplayName } from '../agent-config.js'
import { loadProfileTemplate } from '../profiles.js'
import { seedContextGuardForNewAgent } from '../context-guard-store.js'
import { appendSkillAudit, globalSkillsRoot, quarantineOn, scanSkillDir } from '../skill-quarantine.js'
import {
  AVATAR_PATH_RE, TEXT_PATH_RE, isForbiddenCodePoint, scanManifestText, scanPackageText, MANIFEST_TEXT_MAX_CHARS, type VerifiedPackage,
} from './verify.js'
import {
  PACKAGE_SHELL_PREFIX_TEXT, agentsBaseDir, dirIdentityOf, hasLaunchTrace, installMarkerState, installingDir, isInstallableName, leftoversDir,
  manifestPathOf, markerPathOf, parseMarker, writeHiddenList, type MarkerContent,
} from './marker.js'

// ---------------------------------------------------------------------------
// Payload path -> disk path (plan 4)
// ---------------------------------------------------------------------------

/**
 * The ONE mapping from a payload path to the path under agents/<slug>/: CLAUDE.md is the package
 * layer PACKAGE.md, skills go under .claude/skills/. Every path the contract's two patterns allow
 * maps; anything else throws.
 */
export function payloadPathToDisk(path: string): string {
  if (!TEXT_PATH_RE.test(path) && !AVATAR_PATH_RE.test(path)) throw new Error('not a package path')
  if (path === 'CLAUDE.md') return 'PACKAGE.md'
  if (path.startsWith('skills/')) return join('.claude', path)
  return path
}

// ---------------------------------------------------------------------------
// The local layer placeholder
// ---------------------------------------------------------------------------

/** The contract's fixed placeholder texts: one paragraph, no heading line, LF at the end. */
export const LOCAL_MD_TEXT = Object.freeze({
  hu: 'Ez a fájl az ügynök helyi, csak rád szabott részét tartalmazza. Az ügynök az első beszélgetésben tölti ki, és a csomag frissítései soha nem írják felül. Kézzel is szerkesztheted.\n',
  en: 'This file holds the local part of this agent that is tailored to you. The agent fills it in during your first conversation, and package updates never overwrite it. You can also edit it by hand.\n',
})

/** Writes LOCAL.md only when there is none (`wx`): an existing one is never overwritten. True when it wrote. */
export function writeLocalIfAbsent(dir: string, lang: 'hu' | 'en'): boolean {
  try {
    writeFileSync(join(dir, 'LOCAL.md'), LOCAL_MD_TEXT[lang], { flag: 'wx', mode: 0o644 })
    return true
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'EEXIST') return false
    throw err
  }
}

/** The shell CLAUDE.md of a package agent: the prefix, then the fleet base rules block. */
export function packageShellText(name: string, driveFolder: string): string {
  return PACKAGE_SHELL_PREFIX_TEXT + '\n' + fleetBaseRulesBlock(name, driveFolder) + '\n'
}

// ---------------------------------------------------------------------------
// The package record
// ---------------------------------------------------------------------------

export interface PackageManifest {
  schema: 1
  payloadSha256: string
  kid: string
  installedAt: string
  updatedAt: string
  payload: Record<string, unknown> & { slug: string; version: string }
}

export type ManifestRead = { state: 'none' } | { state: 'ok'; manifest: PackageManifest } | { state: 'unreadable' }

/** none (no file), ok, or unreadable (corrupt JSON, unknown schema, wrong shape). */
export function readPackageManifest(dir: string): ManifestRead {
  let text: string
  try {
    if (!lstatSync(manifestPathOf(dir)).isFile()) return { state: 'unreadable' }
    text = readFileSync(manifestPathOf(dir), 'utf8')
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 'ENOENT' ? { state: 'none' } : { state: 'unreadable' }
  }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { state: 'unreadable' }
  }
  const o = v as Record<string, unknown>
  if (v === null || typeof v !== 'object' || Array.isArray(v) || o.schema !== 1 || typeof o.payloadSha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(o.payloadSha256) || typeof o.kid !== 'string' || typeof o.installedAt !== 'string'
    || typeof o.updatedAt !== 'string') return { state: 'unreadable' }
  const p = o.payload as Record<string, unknown> | null
  if (p === null || typeof p !== 'object' || Array.isArray(p) || typeof p.slug !== 'string' || typeof p.version !== 'string') {
    return { state: 'unreadable' }
  }
  return { state: 'ok', manifest: o as unknown as PackageManifest }
}

/**
 * The record's bytes. The payload is the signed payload exactly as signed: this is the ONE caller
 * of unverifiedPayloadBytes; nothing shown or written into a file the CLI reads comes from it.
 */
export function manifestRecordText(pkg: VerifiedPackage, at: string, installedAt: string = at): string {
  const payload = Buffer.from(pkg.unverifiedPayloadBytes()).toString('utf8')
  const head = JSON.stringify({ schema: 1, payloadSha256: pkg.payloadSha256, kid: pkg.kid, installedAt, updatedAt: at })
  return head.slice(0, -1) + ',"payload":' + payload + '}\n'
}

function removeMarker(name: string): void {
  try {
    unlinkSync(markerPathOf(name))
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err
  }
}

// ---------------------------------------------------------------------------
// Time stamps and owner notices
// ---------------------------------------------------------------------------

/** `YYYYMMDDTHHMMSSmmmZ`, UTC. */
export function stampOf(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace('.', '')
}

/** `base`, or `base-2`, `base-3`, ... when it is taken. */
function freePath(base: string, suffix = ''): string {
  let p = base + suffix
  for (let i = 2; existsSync(p) || isLink(p); i++) p = `${base}-${i}${suffix}`
  return p
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

export type PendingNoticeKind =
  | 'set_aside' | 'set_aside_failed' | 'orphan_marker' | 'bad_marker' | 'marker_blocked'
  | 'fallback_refused' | 'fallback_scan_finding' | 'start_scan_finding'

export function pendingNoticesDir(): string {
  return join(leftoversDir(), 'pending-notices')
}

/**
 * A notice the owner must see is first written to a file, and only sent later
 * (flushPendingPackageNotices), so it is not lost when the alert path is not up yet or the send fails.
 */
export function writePendingNotice(kind: PendingNoticeKind, name: string, path: string, now: Date): void {
  try {
    mkdirSync(pendingNoticesDir(), { recursive: true, mode: 0o700 })
    const file = freePath(join(pendingNoticesDir(), `${stampOf(now)}-${name}`), '.json')
    atomicWriteFileSync(file, JSON.stringify({ kind, name, path, at: now.toISOString() }) + '\n', { mode: 0o600 })
  } catch (err) {
    logger.error({ err, kind, name, path }, 'agent package owner notice could not be stored')
  }
}

/** The owner-facing text of a notice. No at-sign after white space (names are slugs, paths are ours). */
export function noticeText(n: { kind: string; name: string; path: string }): string {
  switch (n.kind) {
    case 'set_aside':
      return `Agent package install of "${n.name}" was interrupted. The unfinished folder was moved aside to ${n.path}. Nothing of yours was in it; install the package again.`
    case 'set_aside_failed':
      return `Agent package install of "${n.name}" failed, and its unfinished folder could not be moved aside: ${n.path}. The name stays blocked until the folder is removed; the next server start tries again.`
    case 'orphan_marker':
      return `Agent package "${n.name}": a leftover install marker was removed. The install had finished: the agent is ready to use, nothing needs to be deleted or installed again. Folder: ${n.path}`
    case 'bad_marker':
      return `Agent package installer: a malformed install marker was moved aside to ${n.path}. No agent folder was touched.`
    case 'marker_blocked':
      return `Agent package installer: ${n.path} is not a regular file, so it was left alone, and installing "${n.name}" stays blocked until it is removed.`
    case 'fallback_refused':
      return `Agent "${n.name}" could not be started from its fallback folder: its package files are missing or its shell is broken (${n.path}). Start it again from the dashboard to see the reason.`
    case 'fallback_scan_finding':
      return `Agent "${n.name}" started from its fallback folder, and its combined instructions contain text the package rules would refuse. The agent is running; check its PACKAGE.md and LOCAL.md (${n.path}).`
    case 'start_scan_finding':
      return `Agent "${n.name}" started, and its combined instructions contain text the package rules would refuse. The agent is running; check its PACKAGE.md and LOCAL.md (${n.path}).`
    default:
      return `Agent package installer notice for "${n.name}": ${n.path}`
  }
}

/**
 * Sends every stored notice with `send` (the owner alert path), and removes a notice file ONLY
 * after its send succeeded. A failed send leaves it for the next run. Returns how many were sent.
 */
export async function flushPendingPackageNotices(send: (text: string) => Promise<boolean>): Promise<number> {
  let files: string[]
  try {
    files = readdirSync(pendingNoticesDir()).filter((f) => f.endsWith('.json')).sort()
  } catch {
    return 0
  }
  let sent = 0
  for (const f of files) {
    const p = join(pendingNoticesDir(), f)
    let n: { kind: string; name: string; path: string }
    try {
      if (!lstatSync(p).isFile()) continue
      const v = JSON.parse(readFileSync(p, 'utf8')) as { kind?: unknown; name?: unknown; path?: unknown }
      if (typeof v.kind !== 'string' || typeof v.name !== 'string' || typeof v.path !== 'string') continue
      n = v as { kind: string; name: string; path: string }
    } catch {
      continue
    }
    let ok = false
    try {
      ok = await send(noticeText(n))
    } catch {
      ok = false
    }
    if (!ok) continue
    try {
      unlinkSync(p)
      sent++
    } catch (err) {
      logger.warn({ err, file: p }, 'agent package owner notice sent but its file could not be removed')
    }
  }
  return sent
}

// ---------------------------------------------------------------------------
// Setting a folder aside
// ---------------------------------------------------------------------------

/**
 * Moves `agents/<name>` aside with ONE rename (atomic: never half moved) to
 * store/agent-package-leftovers/, THEN removes the marker, and stores an owner notice either way.
 * Returns the new path, or null when the rename failed (the marker then stays: the folder stays
 * hidden and unstartable, and the next try comes at the next request or server start).
 */
export function setAside(name: string, now: Date): string | null {
  const dir = join(agentsBaseDir(), name)
  let target: string
  try {
    mkdirSync(leftoversDir(), { recursive: true, mode: 0o700 })
    target = freePath(join(leftoversDir(), `${name}.${stampOf(now)}`))
    renameSync(dir, target)
  } catch (err) {
    logger.error({ err, name, dir }, 'agent package: the unfinished install folder could not be moved aside')
    writePendingNotice('set_aside_failed', name, dir, now)
    return null
  }
  removeMarker(name)
  logger.warn({ name, from: dir, to: target }, 'agent package: an unfinished install folder was moved aside')
  writePendingNotice('set_aside', name, target, now)
  return target
}

// ---------------------------------------------------------------------------
// The install block -- every step is its own exported function, so a test can stop after any of them
// ---------------------------------------------------------------------------

export interface InstallContext {
  name: string
  pkg: VerifiedPackage
  /** The name the owner chose in the install dialog, already cleaned; else the package's. */
  displayName?: string
  model: string
  driveFolder: string
  lang: 'hu' | 'en'
  now: Date
}

export const agentDirOf = (name: string): string => join(agentsBaseDir(), name)

/** Step 1: the marker, exclusively, without an inode. Throws EEXIST when a marker stands. */
export function step1WriteMarker(c: InstallContext): void {
  mkdirSync(agentsBaseDir(), { recursive: true })
  mkdirSync(installingDir(), { recursive: true, mode: 0o700 })
  const m: MarkerContent = { slug: c.name, version: c.pkg.version, startedAt: c.now.toISOString(), pid: process.pid }
  writeFileSync(markerPathOf(c.name), JSON.stringify(m) + '\n', { flag: 'wx', mode: 0o600 })
}

/** Step 2: the agent directory, exclusively (never recursive into an existing one). Throws EEXIST. */
export function step2Mkdir(c: InstallContext): void {
  mkdirSync(agentDirOf(c.name), { mode: 0o755 })
}

/** Step 3: the real path is where it should be, then the marker gets the directory's identity. */
export function step3Identity(c: InstallContext): void {
  const dir = agentDirOf(c.name)
  const expected = join(realpathSync(agentsBaseDir()), c.name)
  if (realpathSync(dir) !== expected) throw new Error('agent directory is not where it was created')
  const m: MarkerContent = { slug: c.name, version: c.pkg.version, startedAt: c.now.toISOString(), pid: process.pid, ...dirIdentityOf(dir) }
  atomicWriteFileSync(markerPathOf(c.name), JSON.stringify(m) + '\n', { mode: 0o600 })
}

/** Step 3/b: the shell CLAUDE.md, exclusively, without the fleet-roster block: the FIRST file of the folder. */
export function step3bShell(c: InstallContext): void {
  writeFileSync(join(agentDirOf(c.name), 'CLAUDE.md'), packageShellText(c.name, c.driveFolder), { flag: 'wx', mode: 0o644 })
}

export interface InstalledAgentBase {
  model: string
  profileId: string
  customProvider: string | null
  displayName?: string
}

/**
 * Parity checklist against upstream writeAgentBase (MIKROB-DONTES condition 2), verified against
 * routes/agents.ts:1417-1430 (kanban comment 45144):
 *   1. scaffoldAgentDir(name)                                           -- same call
 *   2. writeAgentModel(name, base.model)                                -- same call
 *   3. if (base.customProvider) writeAgentCustomProvider(...)           -- same guard + call
 *   4. writeAgentSecurityProfile(name, base.profileId)                  -- same call
 *   5. writeAgentSettingsFromProfile(name, loadProfileTemplate(...))    -- same call
 *   6. seedContextGuardForNewAgent(name)                                -- same call, same ordering
 *   7. if (base.displayName && base.displayName !== name) writeAgentDisplayName(...) -- same guard + call
 * Not covered here (by design, matching upstream): personality generation (CLAUDE.md/SOUL.md) is a
 * separate step upstream's own caller performs after writeAgentBase; the package installer writes
 * its own CLAUDE.md/SOUL.md from the verified package content instead (step3bShell/step5Files).
 */
export function writeInstalledAgentBase(name: string, base: InstalledAgentBase): void {
  scaffoldAgentDir(name)
  writeAgentModel(name, base.model)
  if (base.customProvider) writeAgentCustomProvider(name, base.customProvider)
  writeAgentSecurityProfile(name, base.profileId)
  writeAgentSettingsFromProfile(name, loadProfileTemplate(base.profileId))
  seedContextGuardForNewAgent(name)
  if (base.displayName && base.displayName !== name) writeAgentDisplayName(name, base.displayName)
}

/** Step 4: the agent base; the display name is the verified one, cut for display. */
export function step4Base(c: InstallContext): void {
  writeInstalledAgentBase(c.name, { model: c.model, profileId: 'default', customProvider: null, displayName: c.displayName ?? displayNameOf(c.pkg) })
}

/** The longest name the install dialog may send; longer is a 400 invalid_display_name. */
export const OWNER_DISPLAY_NAME_MAX_INPUT = 200

/**
 * The display name the owner typed in the install dialog, cleaned the way the package's own is held:
 * line breaks, tabs and every forbidden code point become a space, runs of white space one space, no
 * white space at either end, at most 60 code points. It renames only what the dashboard shows
 * (agent-config displayName): the agent id, the folder and the marker stay the slug. Returns
 * undefined when nothing is left (the package's name then stays) and null when the text breaks a
 * manifest text rule after the cleaning (an import token, a trigger entity): the route answers 400
 * invalid_display_name.
 */
export function ownerDisplayName(raw: string): string | undefined | null {
  const spaced = Array.from(raw, (ch) => {
    const cp = ch.codePointAt(0)!
    return cp === 0x0a || cp === 0x0d || cp === 0x09 || isForbiddenCodePoint(cp) ? ' ' : ch
  }).join('')
  const collapsed = spaced.replace(/\p{White_Space}+/gu, ' ').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  const cut = Array.from(collapsed).slice(0, MANIFEST_TEXT_MAX_CHARS.displayName).join('').replace(/\p{White_Space}+$/u, '')
  if (cut === '') return undefined
  return scanManifestText(cut, MANIFEST_TEXT_MAX_CHARS.displayName) === null ? cut : null
}

/** The verified display name, at most 60 characters (it is already one line without control characters). */
export function displayNameOf(pkg: VerifiedPackage): string | undefined {
  const d = Array.from(pkg.displayName).slice(0, 60).join('')
  return d.length > 0 ? d : undefined
}

/**
 * The package files with their disk paths and bytes. The bytes that will be written are scanned
 * again here, ALL of them before the first write, so a refusal leaves nothing on disk.
 */
export function packageDiskFiles(pkg: VerifiedPackage): Array<{ path: string; bytes: Buffer }> {
  const out = pkg.files.map((f) => ({ path: payloadPathToDisk(f.path), bytes: Buffer.from(f.text, 'utf8') }))
  for (const f of out) {
    if (scanPackageText(f.bytes) !== null) throw new Error('assembled package text refused by the text rules')
  }
  const avatar = pkg.avatarBytes()
  if (pkg.avatar !== null && avatar !== null) out.push({ path: payloadPathToDisk(pkg.avatar.path), bytes: Buffer.from(avatar) })
  return out
}

/**
 * A recursive mkdir follows a symlink standing on its path, so a same-user process could swap a
 * folder for a link between step 2 and the write and send the package files elsewhere (e.g. into
 * the global skills root, past the quarantine). Each folder component is made on its own and
 * checked with lstat, so a link already standing on the path stops the write. This narrows the
 * window, it does not close it: a swap between the lstat and the write is still possible (Node has
 * no openat/O_NOFOLLOW-per-component here).
 */
export function mkdirInsideAgentDir(dir: string, folder: string): void {
  const rel = relative(dir, folder)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('package folder resolves outside the agent directory')
  let cur = dir
  for (const part of rel.split(sep).filter((x) => x !== '')) {
    cur = join(cur, part)
    try { mkdirSync(cur, { mode: 0o755 }) } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
    }
    // One component at a time: a link (or anything but a plain folder) found here stops the write.
    if (!lstatSync(cur).isDirectory()) throw new Error('package folder resolves outside the agent directory')
  }
}

/** Step 5: the package files (0644; folders 0755). */
export function step5Files(c: InstallContext): void {
  const dir = agentDirOf(c.name)
  for (const f of packageDiskFiles(c.pkg)) {
    const p = join(dir, f.path)
    mkdirInsideAgentDir(dir, dirname(p))
    atomicWriteFileSync(p, f.bytes, { mode: 0o644 })
  }
}

/** Step 6: LOCAL.md, only if absent. */
export function step6Local(c: InstallContext): void {
  writeLocalIfAbsent(agentDirOf(c.name), c.lang)
}

/** Step 7: the package record. */
export function step7Manifest(c: InstallContext): void {
  const p = manifestPathOf(agentDirOf(c.name))
  mkdirInsideAgentDir(agentDirOf(c.name), dirname(p))
  atomicWriteFileSync(p, manifestRecordText(c.pkg, c.now.toISOString()), { mode: 0o644 })
}

/** Step 7/b: the fleet-roster block, and the postcondition that it stands (the writer returns silently on a read error). */
export function step7bRoster(c: InstallContext): void {
  ensureFleetRosterSection(c.name)
  const text = readFileSync(join(agentDirOf(c.name), 'CLAUDE.md'))
  if (!hasLaunchTrace(text)) throw new Error('fleet-roster block missing after the install wrote it')
}

/** Step 8: removing the marker. THIS is the commit. */
export function step8Commit(c: InstallContext): void {
  removeMarker(c.name)
}

export type InstallBlockResult =
  | { ok: true }
  | { ok: false; kind: 'marker_exists' }
  | { ok: false; kind: 'dir_exists' }
  | { ok: false; kind: 'failed' }

/** The steps 3/b to 7/b, in order; a test swaps none of them, it stops after one or makes one throw. */
export const BODY_STEPS: ReadonlyArray<(c: InstallContext) => void> = Object.freeze([
  step3bShell, step4Base, step5Files, step6Local, step7Manifest, step7bRoster,
])

/**
 * The install block, synchronous. Never deletes a non-empty folder: a failure after the folder was
 * created and filled sets it aside (setAside) instead of leaving it in place. The hidden list
 * (marker.ts's writeHiddenList) is rewritten after step 1 and at the end, so the name is hidden
 * from the roster for the whole duration the marker counts, matching the card's own scope line
 * ("while the marker COUNTS, the name is hidden from the roster").
 */
export function runInstallBlock(c: InstallContext): InstallBlockResult {
  try {
    step1WriteMarker(c)
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'EEXIST') return { ok: false, kind: 'marker_exists' }
    logger.error({ err, name: c.name }, 'agent package install: the marker could not be written')
    return { ok: false, kind: 'failed' }
  }
  writeHiddenList()
  try {
    return runAfterMarker(c)
  } finally {
    writeHiddenList()
  }
}

function removeMarkerQuietly(name: string): void {
  try { removeMarker(name) } catch (err) { logger.error({ err, name }, 'agent package install: the marker could not be removed') }
}

function runAfterMarker(c: InstallContext): InstallBlockResult {
  try {
    step2Mkdir(c)
  } catch (err) {
    removeMarkerQuietly(c.name)
    if ((err as { code?: unknown } | null)?.code === 'EEXIST') return { ok: false, kind: 'dir_exists' }
    logger.error({ err, name: c.name }, 'agent package install: the agent folder could not be created')
    return { ok: false, kind: 'failed' }
  }
  try {
    step3Identity(c)
  } catch (err) {
    logger.error({ err, name: c.name }, 'agent package install: the new folder could not be checked')
    try { rmdirSync(agentDirOf(c.name)) } catch { /* not empty or gone */ }
    removeMarkerQuietly(c.name)
    return { ok: false, kind: 'failed' }
  }
  try {
    for (const step of BODY_STEPS) step(c)
  } catch (err) {
    logger.error({ err, name: c.name }, 'agent package install failed; the unfinished folder is set aside')
    setAside(c.name, c.now)
    return { ok: false, kind: 'failed' }
  }
  try {
    step8Commit(c)
  } catch (err) {
    // The folder is complete and carries the launch trace: the marker no longer counts, the reaper removes it.
    logger.error({ err, name: c.name }, 'agent package install: the marker could not be removed after a complete install')
  }
  return { ok: true }
}

/**
 * True when agents/ (its real path; its parent while it does not exist yet) and the store are on
 * one device, so a set-aside is one rename. A failed stat counts as a different device (refused).
 */
export function sameDeviceLayout(storeDir: string, stat: (p: string) => { dev: number | bigint } = (p) => lstatSync(realpathSync(p))): boolean {
  try {
    const agents = existsSync(agentsBaseDir()) ? agentsBaseDir() : dirname(agentsBaseDir())
    return String(stat(agents).dev) === String(stat(storeDir).dev)
  } catch {
    return false
  }
}

function writeHiddenListBestEffort(): void {
  try { writeHiddenList() } catch (err) { logger.error({ err }, 'agent package hidden list could not be written') }
}

// ---------------------------------------------------------------------------
// The package skills and the quarantine
// ---------------------------------------------------------------------------

export interface SkillReport {
  quarantineOn: boolean
  /** Always false at install: the package's skills are not held, whatever the switch says. */
  quarantineApplies: false
  /** Pattern name -> count over all the package's skills; never an excerpt. */
  findings: Record<string, number>
  /** The package skills whose name a global skill already has (a folder probe per skill). */
  globalNameCollisions: string[]
}

/**
 * The existing scanner runs in REPORTING mode on the installed skills of `name`: one audit line per
 * skill (store/skills-audit.jsonl, event package_install_scanned, source agent-package) and the
 * counts in the install answer. Nothing is refused for it. Best effort per skill.
 */
export function packageSkillReport(name: string, pkg: VerifiedPackage, now: Date): SkillReport {
  const skills = [...new Set(pkg.files.filter((f) => f.path.startsWith('skills/')).map((f) => f.path.split('/')[1]))].sort()
  const findings: Record<string, number> = {}
  const globalNameCollisions: string[] = []
  for (const skill of skills) {
    try {
      const r = scanSkillDir(join(agentDirOf(name), '.claude', 'skills', skill))
      const counts: Record<string, number> = {}
      for (const f of r.findings) counts[f.pattern] = (counts[f.pattern] ?? 0) + 1
      for (const [k, v] of Object.entries(counts)) findings[k] = (findings[k] ?? 0) + v
      appendSkillAudit({
        at: now.toISOString(), event: 'package_install_scanned', id: `${name}/${skill}`, name: skill, source: 'agent-package',
        target: { scope: 'agent', agent: name }, proposedBy: null, hash: null, replaces: false, findings: counts,
        findingsTruncated: r.findingsTruncated,
      })
    } catch (err) {
      logger.warn({ err, name, skill }, 'agent package install: the skill scan did not run')
    }
    try {
      if (existsSync(join(globalSkillsRoot(), skill))) globalNameCollisions.push(skill)
    } catch { /* the probe is optional */ }
  }
  return { quarantineOn: quarantineOn(), quarantineApplies: false, findings, globalNameCollisions }
}

// ---------------------------------------------------------------------------
// The reaper
// ---------------------------------------------------------------------------

/** The tmp name atomicWriteFileSync leaves for `<slug>.json` (`<file>.<pid>.<ms>.<hex>.tmp`). */
const MARKER_TMP_RE = /^([a-z0-9-]+)\.json\.[0-9]+\.[0-9]+\.[0-9a-f]+\.tmp$/

export interface ReapSummary {
  setAside: number
  removedMarkers: number
  badMarkers: number
  blocked: number
}

/**
 * Walks the markers folder (never agents/ itself), and for each marker decides with
 * installMarkerState: an interrupted install's folder is set aside, an orphan marker is removed, a
 * bad marker is moved to leftovers/bad-markers, a link or folder in a marker's place is left alone
 * with an owner notice. Writes the hidden list at the end. `only` limits it to one name (the install
 * request's own name).
 */
export function reapInterruptedPackageInstalls(opts: { only?: string; now?: () => Date } = {}): ReapSummary {
  const now = (opts.now ?? (() => new Date()))()
  const sum: ReapSummary = { setAside: 0, removedMarkers: 0, badMarkers: 0, blocked: 0 }
  let entries: string[]
  try {
    entries = readdirSync(installingDir())
  } catch {
    entries = []
  }
  if (opts.only !== undefined) entries = entries.filter((e) => e === `${opts.only}.json`)
  for (const e of entries.sort()) {
    try {
      reapEntry(e, now, sum)
    } catch (err) {
      logger.error({ err, entry: e }, 'agent package reaper: an entry could not be handled')
    }
  }
  writeHiddenListBestEffort()
  return sum
}

function reapEntry(entry: string, now: Date, sum: ReapSummary): void {
  const path = join(installingDir(), entry)
  const st = lstatSync(path)
  const tmp = MARKER_TMP_RE.exec(entry)
  if (tmp !== null && isInstallableName(tmp[1]) && st.isFile()) {
    unlinkSync(path)
    return
  }
  const name = entry.endsWith('.json') ? entry.slice(0, -'.json'.length) : entry
  if (!st.isFile()) {
    // A link or a folder in a marker's place is never touched; the owner hears about it.
    logger.error({ entry }, 'agent package reaper: a non-file stands in the markers folder; left alone')
    writePendingNotice('marker_blocked', isInstallableName(name) ? name : 'unknown', path, now)
    sum.blocked++
    return
  }
  let content: MarkerContent | null = null
  if (entry.endsWith('.json') && isInstallableName(name)) {
    try {
      content = parseMarker(readFileSync(path, 'utf8'), name)
    } catch {
      content = null
    }
  }
  if (content === null) {
    // A bad marker is moved aside; nothing under agents/ is touched.
    const badDir = join(leftoversDir(), 'bad-markers')
    mkdirSync(badDir, { recursive: true, mode: 0o700 })
    const target = freePath(join(badDir, `${stampOf(now)}-${entry}`))
    renameSync(path, target)
    logger.warn({ entry, to: target }, 'agent package reaper: a malformed install marker was moved aside')
    writePendingNotice('bad_marker', isInstallableName(name) ? name : 'unknown', target, now)
    sum.badMarkers++
    return
  }
  const dir = join(agentsBaseDir(), name)
  let dst
  try {
    dst = lstatSync(dir)
  } catch {
    dst = null
  }
  const dropMarker = () => { removeMarker(name); sum.removedMarkers++ }
  if (content.ino === undefined) {
    if (dst === null) return dropMarker()
    if (dst.isDirectory() && !dst.isSymbolicLink() && readdirSync(dir).length === 0) {
      rmdirSync(dir)
      return dropMarker()
    }
    logger.warn({ name }, 'agent package reaper: an inode-less marker stood beside a non-empty folder; the folder is left alone')
    return dropMarker()
  }
  if (dst === null) return dropMarker()
  const state = installMarkerState(name)
  if (state.kind === 'valid') {
    if (setAside(name, now) !== null) sum.setAside++
    return
  }
  if (state.kind === 'invalid' && (state.why === 'launch_trace' || state.why === 'not_installer_dir')) {
    dropMarker()
    writePendingNotice('orphan_marker', name, dir, now)
    return
  }
  logger.warn({ name, state }, 'agent package reaper: an orphan marker (another folder stands under the name) was removed; the folder is left alone')
  dropMarker()
}
