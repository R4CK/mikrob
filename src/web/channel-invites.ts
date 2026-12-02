// Channel invite tokens for one-click pairing.
//
// Flow:
// 1. Operator generates an invite via POST /api/agents/:name/channels/:provider/invites.
//    The token + expiry is stored in invites.json (a sidecar next to access.json).
//    access.json's dmPolicy is flipped to 'pairing' so the channel plugin will
//    actually issue codes for unknown senders during the validity window.
// 2. The invitee opens the deep-link (Telegram: t.me/<bot>?start=invite-TOKEN, Slack: CLI pair),
//    the plugin creates a pending entry in access.json (standard pairing behaviour).
// 3. This monitor (started in src/index.ts) polls both files every few seconds.
//    When it sees a pending entry in access.json while at least one non-used,
//    non-expired invite token exists in invites.json, it auto-approves the entry:
//    marks the token used (in invites.json), moves the senderId into allowFrom
//    (in access.json), drops the pending row, restores allowlist policy if no
//    other invites are still active.
//
// Why a sidecar file: access.json is co-owned by the channel plugin (e.g.
// telegram@claude-plugins-official). That plugin rewrites access.json from its
// own schema on every pairing event and does NOT preserve unknown keys, so an
// `invites` map written into access.json gets silently wiped the moment an
// invitee triggers a pending entry. Storing tokens in invites.json — which the
// plugin never reads or writes — keeps them safe across plugin saves.
//
// The invite-token is a "shared secret" that grants exactly one auto-approve.
// Tokens are 16 random bytes (base64url, ~22 chars), unguessable in practice.
import { existsSync, readdirSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { logger } from '../logger.js'
import { channelStateDir, type ChannelProviderType } from '../channel-provider.js'
import { agentDir, readJsonObjectForWrite } from './agent-config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { safeJoin, writeFileNoFollowSync, isPlausibleChannelSenderId } from './sanitize.js'

interface InviteEntry {
  createdAt: number
  expiresAt: number
  used: boolean
  usedBy?: string
  usedAt?: number
}

// access.json is co-owned by the channel plugin. We only ever touch the fields
// the plugin also understands (dmPolicy, allowFrom, pending); invite tokens live
// in the sidecar InvitesFile so the plugin can't clobber them.
interface AccessFile {
  dmPolicy?: 'pairing' | 'allowlist' | 'disabled'
  allowFrom?: string[]
  groups?: Record<string, unknown>
  pending?: Record<string, { senderId: string; chatId: string; createdAt: number; expiresAt: number; replies?: number }>
}

interface InvitesFile {
  invites?: Record<string, InviteEntry>
}

const INVITE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

export function agentChannelDir(name: string, mainAgentId: string, provider: ChannelProviderType): string {
  return name === mainAgentId
    ? channelStateDir(provider)
    : channelStateDir(provider, agentDir(name))
}

// invites.json sits next to access.json in the same channel state dir.
function invitesPathFor(accessPath: string): string {
  return join(accessPath, '..', 'invites.json')
}

function readAccess(path: string): AccessFile {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as AccessFile
  } catch {
    return {}
  }
}

function writeAccess(path: string, data: AccessFile): void {
  mkdirSync(join(path, '..'), { recursive: true })
  atomicWriteFileSync(path, JSON.stringify(data, null, 2))
}

function readInvites(path: string): InvitesFile {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as InvitesFile
  } catch {
    return {}
  }
}

function writeInvites(path: string, data: InvitesFile): void {
  mkdirSync(join(path, '..'), { recursive: true })
  atomicWriteFileSync(path, JSON.stringify(data, null, 2))
}

function pruneInvites(store: InvitesFile, now: number): boolean {
  if (!store.invites) return false
  let mutated = false
  for (const [token, inv] of Object.entries(store.invites)) {
    if (inv.expiresAt < now && !inv.used) {
      delete store.invites[token]
      mutated = true
    }
  }
  return mutated
}

function activeInviteCount(store: InvitesFile, now: number): number {
  if (!store.invites) return 0
  let n = 0
  for (const inv of Object.values(store.invites)) {
    if (!inv.used && inv.expiresAt >= now) n++
  }
  return n
}

export interface CreateInviteResult {
  token: string
  expiresAt: number
  deepLink?: string
}

export function createInvite(
  accessPath: string,
  botUsername: string | undefined,
  provider: ChannelProviderType = 'telegram',
  ttlMs: number = INVITE_DEFAULT_TTL_MS,
): CreateInviteResult {
  const invitesPath = invitesPathFor(accessPath)
  // ACCESSREADFAIL1030: both files are read BEFORE anything is written, and
  // strictly: a missing file is {}, an existing one that cannot be read or is
  // not a JSON object throws (the route answers 500) instead of the lenient
  // readers' {} -- which wrote back a one-key access.json / an invites.json
  // without the other invites.
  const store = readJsonObjectForWrite(invitesPath) as InvitesFile
  const access = readJsonObjectForWrite(accessPath) as AccessFile
  const now = Date.now()
  pruneInvites(store, now)

  const token = randomBytes(16).toString('base64url').slice(0, 22)
  const entry: InviteEntry = {
    createdAt: now,
    expiresAt: now + ttlMs,
    used: false,
  }
  store.invites = store.invites || {}
  store.invites[token] = entry
  writeInvites(invitesPath, store)

  // Flip dmPolicy to 'pairing' so the plugin issues codes for unknown senders
  // during the validity window. This is the one field we must set in access.json;
  // the plugin preserves it across its own writes.
  if (access.dmPolicy !== 'disabled') {
    access.dmPolicy = 'pairing'
    writeAccess(accessPath, access)
  }

  let deepLink: string | undefined
  if (provider === 'telegram' && botUsername) {
    const cleanUsername = botUsername.replace(/^@/, '')
    deepLink = `https://t.me/${cleanUsername}?start=invite-${token}`
  }
  return { token, expiresAt: entry.expiresAt, deepLink }
}

export function listInvites(accessPath: string): Array<{ token: string; createdAt: number; expiresAt: number; used: boolean; usedBy?: string; deepLink?: string }> {
  const invitesPath = invitesPathFor(accessPath)
  const store = readInvites(invitesPath)
  const now = Date.now()
  if (pruneInvites(store, now)) writeInvites(invitesPath, store)
  if (!store.invites) return []
  return Object.entries(store.invites).map(([token, inv]) => ({
    token,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
    used: inv.used,
    usedBy: inv.usedBy,
  }))
}

export function revokeInvite(accessPath: string, token: string): boolean {
  const invitesPath = invitesPathFor(accessPath)
  const store = readInvites(invitesPath)
  if (!store.invites?.[token]) return false
  delete store.invites[token]
  writeInvites(invitesPath, store)
  if (activeInviteCount(store, Date.now()) === 0) {
    const access = readAccess(accessPath)
    if (access.dmPolicy === 'pairing') {
      access.dmPolicy = 'allowlist'
      writeAccess(accessPath, access)
    }
  }
  return true
}

export function runInviteMonitorTick(mainAgentId: string, agentsRoot: string): void {
  const providerTypes: ChannelProviderType[] = ['telegram', 'slack']

  for (const provider of providerTypes) {
    const targets: Array<{ name: string; accessPath: string }> = []
    const mainAccess = join(channelStateDir(provider), 'access.json')
    if (existsSync(mainAccess)) targets.push({ name: mainAgentId, accessPath: mainAccess })
    if (existsSync(agentsRoot)) {
      let entries: string[]
      try { entries = readdirSync(agentsRoot) } catch { entries = [] }
      for (const e of entries) {
        const p = join(channelStateDir(provider, join(agentsRoot, e)), 'access.json')
        if (existsSync(p)) targets.push({ name: e, accessPath: p })
      }
    }

    for (const { name, accessPath } of targets) {
      const invitesPath = invitesPathFor(accessPath)
      const store = readInvites(invitesPath)
      if (!store.invites) continue

      const access = readAccess(accessPath)
      const now = Date.now()
      if (pruneInvites(store, now)) writeInvites(invitesPath, store)

      const live = Object.entries(store.invites)
        .filter(([, inv]) => !inv.used && inv.expiresAt >= now)
        .sort((a, b) => a[1].createdAt - b[1].createdAt)
      if (live.length === 0) {
        if (activeInviteCount(store, now) === 0 && access.dmPolicy === 'pairing') {
          access.dmPolicy = 'allowlist'
          writeAccess(accessPath, access)
        }
        continue
      }

      const pendingEntries = Object.entries(access.pending || {})
        .sort((a, b) => a[1].createdAt - b[1].createdAt)
      if (pendingEntries.length === 0) continue

      const [pCode, pEntry] = pendingEntries[0]
      const [tToken, tEntry] = live[0]

      // Card 3d186397 QA FAIL delta (10812, MikroB decision): pEntry.senderId is plugin-written,
      // unvalidated external channel content (same class as routes/agents.ts's pairing-approval
      // write). The first cut of this fix only guarded the MARKER file write (wrapped in its own
      // try/catch, warn-only) -- an invalid senderId still got pushed into allowFrom, the pending
      // code consumed, and the invite token spent, all BEFORE the marker write was ever
      // attempted. Unlike the human-approval route this sweep runs with NO human review at all,
      // so a rejected senderId silently becoming a real allowlist entry is worse here, not
      // better. The senderId must be validated BEFORE any of those effects; on rejection, this
      // entry is skipped entirely (not approved, not consumed) so the next tick can retry it --
      // the actual auto-approval logic for OTHER valid entries, in other providers/agents, is
      // unaffected (this is a `continue` of the inner loop, not the whole sweep).
      const approvedDir = join(accessPath, '..', 'approved')
      // Card 25aaada5 B2: see routes/agents.ts's own comment on isPlausibleChannelSenderId --
      // same shapes, same "check before any mutation" requirement, checked first here too.
      if (!isPlausibleChannelSenderId(pEntry.senderId)) {
        logger.warn({ name, provider, senderId: pEntry.senderId }, 'invite-monitor: rejected implausible senderId shape, not auto-approving')
        continue
      }
      let markerPath: string
      try {
        markerPath = safeJoin(approvedDir, pEntry.senderId)
      } catch (err) {
        logger.warn({ err, name, provider, senderId: pEntry.senderId }, 'invite-monitor: rejected invalid senderId, not auto-approving')
        continue
      }

      // Card 25aaada5 N1 (RedHat 16934/17101): the symlink-safe marker write must happen BEFORE
      // the allowFrom/pending/invite mutation, not after -- this sweep runs with NO human review
      // at all (see the 3d186397 comment above), so a symlink-at-the-marker failure silently
      // leaving a half-approved sender (allowFrom populated, invite spent, marker missing) is
      // worse here than on the human-approval route. On write failure, skip this entry entirely
      // (not approved, not consumed) so a later tick can retry it -- same "every effect or none"
      // ordering as the isPlausibleChannelSenderId/safeJoin checks above.
      try {
        mkdirSync(approvedDir, { recursive: true })
        // Card 25aaada5: writeFileNoFollowSync refuses to follow a symlink already sitting at
        // markerPath instead of silently writing through it (see sanitize.ts's own comment).
        writeFileNoFollowSync(markerPath, '')
      } catch (err) {
        logger.warn({ err, name, senderId: pEntry.senderId }, 'invite-monitor: rejected (symlink or write failure), not auto-approving')
        continue
      }

      if (!access.allowFrom) access.allowFrom = []
      if (!access.allowFrom.includes(pEntry.senderId)) access.allowFrom.push(pEntry.senderId)
      if (access.pending) delete access.pending[pCode]

      tEntry.used = true
      tEntry.usedBy = pEntry.senderId
      tEntry.usedAt = now

      if (activeInviteCount(store, now) === 0) access.dmPolicy = 'allowlist'

      writeAccess(accessPath, access)
      writeInvites(invitesPath, store)
      logger.info({ name, provider, senderId: pEntry.senderId, invite: inviteLogRef(tToken) }, 'Channel invite auto-approved')
    }
  }
}

/**
 * A short, non-reversible reference to an invite token, for logs (card 961843fb).
 *
 * The approval line used to log the token ITSELF, which put a live invite credential into the
 * journal -- the same class as the startup-token leak closed on card 62631948, and the journal is
 * readable by anyone who can read the service log. It is only LOW because the token is single-use
 * (`usedAt` is set before this line runs), but "already spent" is a property of the flow, not of
 * the logging, and the flow can change.
 *
 * senderId alone would have been enough for audit correlation; the digest prefix is kept so a
 * specific invite stays identifiable when several are outstanding for the same sender. Eight hex
 * characters of SHA-256 over a 128-bit random token: enough to tell invites apart in a log, and
 * not enough to recover or brute-force one.
 */
export function inviteLogRef(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 8)
}

let inviteMonitorInterval: NodeJS.Timeout | null = null

export function startInviteMonitor(mainAgentId: string, agentsRoot: string, intervalMs = 3000): void {
  if (inviteMonitorInterval) return
  try { runInviteMonitorTick(mainAgentId, agentsRoot) } catch (err) {
    logger.error({ err }, 'invite-monitor first tick failed')
  }
  inviteMonitorInterval = setInterval(() => {
    try {
      runInviteMonitorTick(mainAgentId, agentsRoot)
    } catch (err) {
      logger.error({ err }, 'invite-monitor tick failed')
    }
  }, intervalMs)
  logger.info({ intervalMs }, 'Channel invite monitor started')
}

export function stopInviteMonitor(): void {
  if (inviteMonitorInterval) {
    clearInterval(inviteMonitorInterval)
    inviteMonitorInterval = null
  }
}
