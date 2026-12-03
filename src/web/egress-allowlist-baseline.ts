// EGRESSSELFEDIT824: a hash baseline for store/egress-allowlist.json, and a report of every
// change to it, whoever made it and by whatever route.
//
// WHY: the allowlist is the gate egress-gate.mjs applies to every agent, and it is a plain
// file in the agents' own tree. On 2026-08-24 a nested sub-agent added a domain to it and
// removed it again. Afterwards nobody could prove the file was back to its old bytes: store/
// is gitignored, and no copy or hash existed. self-pace-gate.mjs now refuses the casual write
// routes for sub-agents, but a hook reads a command STRING -- a script that builds the path at
// runtime, or a glob that never spells the name, is invisible to it. This module is the layer
// that does not depend on the route: it compares the file's bytes with the last recorded ones.
//
// What it does on every check (dashboard boot + every change the file watcher sees):
//   - sha256 of the current bytes (or "missing");
//   - if that differs from the last history entry: a full copy into
//     store/egress-allowlist.history/<UTC-stamp>-<sha12>.json, a line in history.log, and a
//     report (the domain-level diff) to the main agent;
//   - the very first check only writes the baseline, it has nothing to compare against.
// The boot check is what catches a write made while the dashboard was down.
//
// HONEST LIMIT: every agent runs as the same OS user, so the history directory is as writable
// as the file itself. This makes a change VISIBLE and the previous bytes RECOVERABLE; it does
// not make the file unwritable. That needs an OS-level owner or flag, an owner decision.
//
// Card 86c1372a (RedHat GO on 1f4c046b, F-RH1): "previous" used to be re-derived on every check
// by reading the LAST file in the history directory -- and that directory was,
// until this same card's companion fix in self-pace-gate.mjs, writable by a sub-agent through the
// native Write tool (the Bash-side check already refused it by name, the file-tool check did
// not). A decoy entry dropped there with a later timestamp could make the next check believe the
// decoy's bytes were already the approved baseline, silencing any future report of the real
// change (the "history decoy" bypass). The dashboard process now keeps the approved sha/bytes in
// its OWN memory, keyed by store dir, and compares against THAT -- not a re-read of the (still,
// defense-in-depth, same-OS-user-writable) history directory. The history directory keeps
// recording every observed version for recovery, as before; it is simply no longer the source of
// truth for "did this change".
//
// This also moves detection off the 5s mtime-poll (watchFile) onto fs.watch on the store
// directory, which gets an event per write syscall rather than per timer tick -- a value written
// and reverted within a second (the measured "1s pickup-putback" bypass) now produces two
// separate, immediately-detected events instead of one silent round trip between poll ticks.
// watchFile stays wired too, as a slower backstop (its own comment on why mtime-polling survives
// a replaced file still applies -- fs.watch on some platforms can lose a watch across an
// unlink+recreate).
//
// WHAT THIS STILL DOES NOT DO: write the approved bytes back over an unapproved change. Doing
// that unconditionally would also revert the one LEGITIMATE route to this file -- the operator (or
// main agent) editing store/egress-allowlist.json directly to grant a domain, which is the
// workflow egress-gate.mjs's own top comment documents ("add it to store/egress-allowlist.json,
// then re-run the WebFetch"). This module cannot tell that edit apart from an attacker's at the
// byte level, and there is no approval step wired to anything yet -- adding a silent auto-revert
// here would break a working, documented feature without Peti's sign-off. See the REVIEW on this
// card for the explicit follow-up question.
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, writeFileSync, appendFileSync,
  watchFile, unwatchFile, watch as fsWatch,
} from 'node:fs'
import { join, basename as pathBasename } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { createAgentMessage } from '../db.js'
import { logger } from '../logger.js'
import { checkAllowlistTrust, readTrustedAllowlistFile, getDefaultEgressLockSwitchPath } from './egress-allowlist-trust.js'

export const HISTORY_DIRNAME = 'egress-allowlist.history'
const MISSING = 'missing'
const ALLOWLIST_FILENAME = 'egress-allowlist.json'

// The approved baseline, in process memory only -- keyed by store dir so tests using distinct
// temp dirs never see each other's state, and never read back from the history directory.
const approved = new Map<string, { sha: string; bytes: Buffer | null; historyName: string }>()

export interface BaselineResult {
  /** sha256 of the current bytes, or 'missing' */
  sha: string
  /** the previous recorded sha, null on the very first check */
  previous: string | null
  /** true when a new history entry was written */
  recorded: boolean
  /** the report sent (null when nothing changed or on the first baseline) */
  report: string | null
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

// Card 0e5bbc65 F1: the LAST entry a prior process recorded in history.log, read from disk --
// used only once, by the FIRST check of a fresh process (prev === null in the in-memory map),
// to catch a change made while nothing was running. This does not make the history dir the
// source of truth in general (see the HONEST LIMIT above): an ongoing process still compares
// only against its own in-memory `approved` baseline.
//
// Card 0e5bbc65 CYBERED NO-GO (comment 28194): the history dir is in the SAME trust domain as
// the allowlist itself (same OS user), so a compromised agent can poison history.log (replace
// it with a directory, chmod it unreadable, truncate/corrupt its last line, or delete it) to
// make this read fail. Returns null ONLY when the history dir has never been created at all
// (a genuine first-ever boot for this store dir -- "a true first-ever run... still stays
// quiet" test) -- never for a read/parse failure on an EXISTING history dir, which signals
// 'corrupt' instead so the caller treats it as an UNKNOWN prior (never throws, never silently
// adopts the current bytes as if nothing happened).
// Exported for the round-3 trust-check pins (CYBERED NO-GO 40728 B-3): the top-level
// checkEgressAllowlistBaseline test only exercises the MAIN allowlist file's trust check; these
// two have their own, separate fd-based checks and need their own direct pin so a future removal
// of either is caught here, not just by the harder-to-set-up boot-time integration path.
export function readLastHistoryEntry(
  historyDir: string,
  switchPath: string = getDefaultEgressLockSwitchPath(),
): { sha: string; name: string } | 'corrupt' | null {
  if (!existsSync(historyDir)) return null
  // Card 4d923262 Fix-Direction item 3: once the OS-level lock is active, a history dir that
  // fails the trust check (symlink, not root-owned) is exactly as unusable as a poisoned one --
  // fold it into the same 'corrupt' path the S1/S2/S4/S5 cases below already handle.
  if (!checkAllowlistTrust(historyDir, 'dir', switchPath).trusted) return 'corrupt'
  // Round 3 item 1: history.log itself is read through the SAME open-fd-then-read path as the
  // main allowlist file (readTrustedAllowlistFile), not a separate trust-check-then-reopen -- the
  // historyDir check above only proves the DIRECTORY was trustworthy at that instant, the log
  // FILE's own fd-based check is what actually protects the bytes read below.
  const logFile = join(historyDir, 'history.log')
  const read = readTrustedAllowlistFile(logFile, switchPath)
  if (!read.trusted) return 'corrupt'
  if (read.content === null) return 'corrupt' // history dir exists, log missing -- deleted (S2)
  const lines = read.content.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length === 0) return 'corrupt'
  const parts = lines[lines.length - 1].split(' ')
  if (parts.length < 4) return 'corrupt' // malformed last line (S1)
  return { sha: parts[1], name: parts[3] }
}

export function readHistoryEntryBytes(
  historyDir: string,
  name: string,
  switchPath: string = getDefaultEgressLockSwitchPath(),
): string | null {
  const p = join(historyDir, name)
  const read = readTrustedAllowlistFile(p, switchPath)
  return read.trusted ? read.content : null
}

type Lists = Record<string, string[] | string>
function parseLists(text: string | null): Lists | null {
  if (text === null) return {}
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    const out: Lists = {}
    for (const [k, v] of Object.entries(j)) {
      if (Array.isArray(v)) out[k] = v.map((x) => String(x))
      else if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return null
  }
}

/** Human-readable, domain-level difference between two versions of the file. */
export function describeAllowlistChange(before: string | null, after: string | null): string {
  if (after === null) return 'the file was DELETED'
  const a = parseLists(before)
  const b = parseLists(after)
  if (b === null) return 'the new content is NOT valid JSON (egress-gate falls back to the built-in list)'
  if (a === null) return 'the previous content was not valid JSON; new keys: ' + Object.keys(b).join(', ')
  const lines: string[] = []
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const x = a[key]; const y = b[key]
    if (Array.isArray(x) || Array.isArray(y)) {
      const xs = new Set(Array.isArray(x) ? x : []); const ys = new Set(Array.isArray(y) ? y : [])
      const added = [...ys].filter((d) => !xs.has(d)); const removed = [...xs].filter((d) => !ys.has(d))
      if (added.length) lines.push(`${key} +${added.join(', +')}`)
      if (removed.length) lines.push(`${key} -${removed.join(', -')}`)
    } else if (x !== y) {
      lines.push(`${key}: ${x ?? '(none)'} -> ${y ?? '(none)'}`)
    }
  }
  return lines.length ? lines.join('; ') : 'bytes changed, lists unchanged (formatting only)'
}

// 2026-10-03T07:41:02.123Z -> 20261003T074102123Z (sortable, no characters a path dislikes)
function stamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, '')
}

/**
 * Compare the allowlist with its last APPROVED (in-memory) version; record and report a
 * difference. `notify` receives the report text (production: an agent message to the main
 * agent). The history directory is still written on every change, for recovery -- it is not
 * consulted for the comparison (card 86c1372a; see the module header).
 */
export function checkEgressAllowlistBaseline(
  storeDir: string,
  notify: (report: string) => void,
  now: Date = new Date(),
  switchPath: string = getDefaultEgressLockSwitchPath(),
): BaselineResult {
  const file = join(storeDir, ALLOWLIST_FILENAME)
  const historyDir = join(storeDir, HISTORY_DIRNAME)
  const prev = approved.get(storeDir) ?? null
  // Card 4d923262 Fix-Direction item 3: the OS-level lock protects the two inodes once applied,
  // but not the path to them -- an agent-owned store/ can still be renamed away and recreated
  // with a replacement. Round 3 item 1: the trust check and the content read now share ONE open
  // file descriptor (readTrustedAllowlistFile) instead of a separate check-then-reopen-by-path --
  // see egress-allowlist-trust.ts's header for the measured race that closes.
  const fileRead = readTrustedAllowlistFile(file, switchPath)
  if (!fileRead.trusted) {
    const report =
      `[EGRESS-ALLOWLIST] store/egress-allowlist.json FAILED THE OS-LOCK TRUST CHECK: ${fileRead.reason}. ` +
      'Treating as untrusted (not read) until this is fixed -- this is exactly the ancestor-directory-swap/' +
      'symlink class the OS-level lock (card 4d923262) does not cover on its own.'
    try { notify(report) } catch { /* best effort */ }
    return { sha: MISSING, previous: prev?.sha ?? null, recorded: false, report }
  }
  const bytes = fileRead.content === null ? null : Buffer.from(fileRead.content, 'utf-8')
  const sha = bytes ? sha256(bytes) : MISSING
  if (prev && prev.sha === sha) return { sha, previous: prev.sha, recorded: false, report: null }

  // Card 0e5bbc65 F1: this is the FIRST check this process has ever done for this store dir --
  // read what a PRIOR process last recorded, before we write our own entry below, so a change
  // made while nothing was running is still reported instead of silently adopted as the new
  // baseline.
  const bootPrior = prev ? null : readLastHistoryEntry(historyDir, switchPath)

  const name = `${stamp(now)}-${sha.slice(0, 12)}${bytes ? '.json' : '.missing'}`
  // Card 0e5bbc65 CYBERED NO-GO (28194, S4/S5): history.log itself can be poisoned (replaced by
  // a directory, chmod'd unreadable) by the same compromised-agent threat model readLastHistoryEntry
  // above defends against. Recording to a broken history dir must not crash this check -- a failed
  // recording still leaves the in-memory `approved` baseline set below and the report (if any) sent.
  try {
    mkdirSync(historyDir, { recursive: true })
    writeFileSync(join(historyDir, name), bytes ?? '')
    appendFileSync(join(historyDir, 'history.log'), `${now.toISOString()} ${sha} ${bytes ? bytes.length : 0} ${name}\n`)
  } catch { /* detection must survive a poisoned history dir; recovery copies are best-effort */ }

  if (!prev) {
    approved.set(storeDir, { sha, bytes, historyName: name })
    // Card 0e5bbc65 CYBERED NO-GO (28194): a history dir that exists but whose last entry
    // cannot be read or parsed is itself suspicious -- report it instead of either throwing
    // (which would disable every later check too, since watchEgressAllowlistBaseline's catch
    // swallows it before the baseline is ever set) or silently adopting the current bytes.
    if (bootPrior === 'corrupt') {
      const report =
        `[EGRESS-ALLOWLIST] store/egress-allowlist.json BOOT-TIME CHECK: the history log at store/${HISTORY_DIRNAME}/history.log is unreadable or malformed (missing, corrupted, or replaced), so the version from BEFORE this boot is UNKNOWN. ` +
        `Recording the current bytes (sha ${sha.slice(0, 12)}) as a fresh baseline -- this cannot prove whether a change happened while nothing was running. ` +
        'Investigate the history log directly.'
      try { notify(report) } catch { /* the record above stands even if the report fails */ }
      return { sha, previous: null, recorded: true, report }
    }
    if (bootPrior && bootPrior.sha !== sha) {
      const before = bootPrior.sha === MISSING ? null : readHistoryEntryBytes(historyDir, bootPrior.name, switchPath)
      const report =
        `[EGRESS-ALLOWLIST] store/egress-allowlist.json CHANGED WHILE NOTHING WAS RUNNING (BOOT-TIME check; ${describeAllowlistChange(before, bytes ? bytes.toString('utf-8') : null)}). ` +
        `sha ${bootPrior.sha.slice(0, 12)} -> ${sha.slice(0, 12)}. Previous version: store/${HISTORY_DIRNAME}/${bootPrior.name}. ` +
        'If you did not make or approve this change, restore the previous version and find out who wrote it: ' +
        'sub-agents may not edit this file (EGRESSSELFEDIT824).'
      try { notify(report) } catch { /* the record above stands even if the report fails */ }
      return { sha, previous: bootPrior.sha, recorded: true, report }
    }
    return { sha, previous: null, recorded: true, report: null }
  }

  const before = prev.sha === MISSING ? null : (prev.bytes ? prev.bytes.toString('utf-8') : null)
  const report =
    `[EGRESS-ALLOWLIST] store/egress-allowlist.json CHANGED (${describeAllowlistChange(before, bytes ? bytes.toString('utf-8') : null)}). ` +
    `sha ${prev.sha.slice(0, 12)} -> ${sha.slice(0, 12)}. Previous version: store/${HISTORY_DIRNAME}/${prev.historyName}. ` +
    'If you did not make or approve this change, restore the previous version and find out who wrote it: ' +
    'sub-agents may not edit this file (EGRESSSELFEDIT824).'
  try { notify(report) } catch { /* the record above stands even if the report fails */ }
  approved.set(storeDir, { sha, bytes, historyName: name })
  return { sha, previous: prev.sha, recorded: true, report }
}

/**
 * Check once now (catches a change made while the dashboard was down), then on every change
 * either watcher sees. fs.watch on the store DIRECTORY (not the file) for immediate, per-write
 * detection -- card 86c1372a, closing the window a fixed-interval poll left open. watchFile
 * (mtime polling) stays wired too, as a slower backstop: its own original reason (surviving the
 * file being replaced, same as the reader re-render watcher) still holds, and fs.watch can lose
 * its handle across an unlink+recreate on some platforms. Returns a stop function.
 */
export function watchEgressAllowlistBaseline(
  storeDir: string,
  notify: (report: string) => void,
  intervalMs = 5000,
): () => void {
  const file = join(storeDir, ALLOWLIST_FILENAME)
  const run = () => {
    try { checkEgressAllowlistBaseline(storeDir, notify) } catch { /* a failed check must not crash the server */ }
  }
  run()
  watchFile(file, { interval: intervalMs }, run)
  mkdirSync(storeDir, { recursive: true })
  const dirWatcher = fsWatch(storeDir, (_event, filename) => {
    if (filename && pathBasename(String(filename)) === ALLOWLIST_FILENAME) run()
  })
  dirWatcher.on('error', () => { /* fs.watch is the fast path; watchFile still covers us */ })
  return () => {
    unwatchFile(file, run)
    dirWatcher.close()
  }
}

/**
 * The production report: a `system` message in the main agent's queue, written the moment the
 * change is seen. Its value is exactly that it is ALREADY QUEUED: a history directory rewritten
 * later (same OS user) does not take back a message that has been sent.
 */
export function queueAllowlistReport(report: string): void {
  logger.warn({ report }, 'egress-allowlist.json changed')
  createAgentMessage('system', MAIN_AGENT_ID, report)
}
