import { lstatSync, openSync, fstatSync, closeSync, readFileSync, constants as fsConstants } from 'node:fs'

// Card 4d923262 Fix-Direction item 3 (MikroB verdict 40646, following CYBERSEC NO-GO 40641/40648
// and CYBERED NO-GO 40644 on store/egress-allowlist-os-lock.sh): the OS-level lock protects the
// two inodes (store/egress-allowlist.json, store/egress-allowlist.history/) once Peti applies it,
// but store/ itself stays agent-owned -- an agent can still rename the directory away and recreate
// one with its own copy, or replace either target with a symlink, and every reader below would
// silently read the replacement. Once the lock is applied, Peti's script also creates this
// root-owned switch file outside the agent-writable tree; its mere presence is what every reader
// checks before trusting the allowlist/history content. Absent the switch (not yet applied, or
// rolled back), this is a no-op -- current behavior is unchanged, nothing breaks before Peti
// applies.
export const DEFAULT_EGRESS_LOCK_SWITCH_PATH = '/etc/marveen/egress-lock-enabled'

// CYBERSEC NO-GO 40858 F-1: 30 vitest tests across 3 unrelated files (egress-allowlist-selfedit,
// quarantine-allowlist-render, prompt-injection-defense) plus 1 wiring test call these readers
// with NO switchPath argument, so once Peti's real apply creates the switch file, every one of
// their non-root fixtures starts failing the trust check and the suites go red -- not a
// regression, just coupling nobody closed. This mutable, IN-PROCESS-ONLY override is what the
// global setupFile (src/__tests__/setup/egress-lock-switch-seam.ts) points at a scratch path, so
// every caller that omits switchPath gets a harmless default regardless of the real host state.
// NOT process.env (B-2, CYBERED NO-GO 40728/40752, CYBERSEC NO-GO 40641/40648/40858): nothing in
// production code ever calls the setter -- only test setup does.
//
// The override state itself lives in a separate, dependency-free module (not here, not in
// egress-gate.mjs) -- see egress-lock-switch-seam-state.mjs's own header for the module-caching
// bug that forced that split: a setupFile importing THIS file directly (to call a locally-defined
// setter) caches it with the real node:fs before egress-allowlist-os-lock-trust.test.ts's own
// vi.mock('node:fs', ...) can intercept it.
// @ts-expect-error -- plain .mjs state module, no types
import { getEgressLockSwitchPathOverrideForTests, __setDefaultEgressLockSwitchPathForTests } from '../../scripts/hooks/egress-lock-switch-seam-state.mjs'

export function getDefaultEgressLockSwitchPath(): string {
  return (getEgressLockSwitchPathOverrideForTests() as string | undefined) ?? DEFAULT_EGRESS_LOCK_SWITCH_PATH
}

export { __setDefaultEgressLockSwitchPathForTests }

// Round 3 (MikroB verdict 40729, CYBERED NO-GO 40728):
//
// B-1 (HIGH): the round-2 version here did lstatSync(path) for the check, and every caller then
// read the content with a SEPARATE readFileSync(path) call. Between those two steps an
// agent-controlled directory-exchange (renameat2 RENAME_EXCHANGE on the ancestor directory)
// presents the TRUSTED (root-owned) inode to the check and the AGENT's own copy to the
// subsequent read -- measured live: a swap loop pinned to a separate core got an agent-controlled
// copy accepted in ~41% of 50000 calls against the unmodified reader shape, 0% once the check and
// the read share one open file descriptor. openTrustedFd below opens the target ONCE with
// O_NOFOLLOW and fstats the OPENED DESCRIPTOR, never the path again; readTrustedAllowlistFile
// reads from that SAME descriptor. A swap after the open cannot redirect either the fstat or the
// read: both act on the inode the fd refers to, by definition, regardless of what the path
// resolves to afterwards.
//
// B-2 (MEDIUM): the round-2 default here read process.env.EGRESS_LOCK_SWITCH_PATH, so an agent
// could point the switch check at a path that does not exist and make every reader believe the
// lock was never applied -- bypassing the whole mechanism without touching either locked inode
// (measured: domains accepted with the env var pointing at a missing path, refused with it
// pointing at the real switch). The switch path is now a CONSTANT on every production call path
// -- nothing in this module reads process.env. The `switchPath` parameter below is a non-env
// seam, not a reintroduction of the same hole: it is a function argument a caller passes
// explicitly in source (tests construct their own root-equivalent fixtures and pass that path),
// never a value an external process can set by exporting a variable into this process's
// environment.
function switchPresent(switchPath: string): boolean {
  try {
    lstatSync(switchPath)
    return true
  } catch {
    return false
  }
}

export type AllowlistTrustResult = { trusted: true } | { trusted: false; reason: string }

type OpenTrustedResult = { trusted: true; fd: number } | { trusted: false; reason: string }

function openTrustedFd(path: string, kind: 'file' | 'dir', switchPath: string): OpenTrustedResult {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (kind === 'dir' ? fsConstants.O_DIRECTORY : 0)
  let fd: number
  try {
    fd = openSync(path, flags)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? String(e)
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) but ${path} could not be opened without following a symlink (${code})`,
    }
  }
  let st
  try {
    st = fstatSync(fd)
  } catch (e) {
    closeSync(fd)
    const code = (e as NodeJS.ErrnoException).code ?? String(e)
    return { trusted: false, reason: `egress lock is active (${switchPath}) but ${path} could not be fstat'd (${code})` }
  }
  if (kind === 'file' ? !st.isFile() : !st.isDirectory()) {
    closeSync(fd)
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) and ${path} is not a plain ${kind === 'file' ? 'file' : 'directory'}`,
    }
  }
  if (st.uid !== 0) {
    closeSync(fd)
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) and ${path} is not root-owned (uid=${st.uid})`,
    }
  }
  return { trusted: true, fd }
}

/** Fail-closed trust check for an egress-allowlist path once the OS-level lock is active.
 *  `kind` is 'file' for store/egress-allowlist.json, 'dir' for store/egress-allowlist.history
 *  itself, and 'file' again for an individual entry inside that history directory. Returns
 *  `{ trusted: true }` unconditionally when the switch file is absent (lock not applied).
 *  Use `readTrustedAllowlistFile` instead when the caller also needs the FILE's content -- this
 *  function's own fd is closed before returning, so re-reading the path afterwards reopens
 *  exactly the race item 1 above exists to close. */
export function checkAllowlistTrust(
  path: string,
  kind: 'file' | 'dir',
  switchPath: string = getDefaultEgressLockSwitchPath(),
): AllowlistTrustResult {
  if (!switchPresent(switchPath)) return { trusted: true }
  const opened = openTrustedFd(path, kind, switchPath)
  if (!opened.trusted) return opened
  closeSync(opened.fd)
  return { trusted: true }
}

export type TrustedRead = { trusted: true; content: string | null } | { trusted: false; reason: string }

/** Open, fstat and read a trusted FILE through the SAME file descriptor -- see the item-1 header
 *  comment above for the race this closes. `content` is `null` when the switch is absent and the
 *  file does not exist (current, pre-lock behavior: missing file, not an error). When the switch
 *  is present, a missing/unopenable file is UNTRUSTED (fail closed), same as a symlink or a
 *  wrong-owner file -- it is not treated as "legitimately absent". */
export function readTrustedAllowlistFile(
  path: string,
  switchPath: string = getDefaultEgressLockSwitchPath(),
): TrustedRead {
  if (!switchPresent(switchPath)) {
    try {
      return { trusted: true, content: readFileSync(path, 'utf-8') }
    } catch {
      return { trusted: true, content: null }
    }
  }
  const opened = openTrustedFd(path, 'file', switchPath)
  if (!opened.trusted) return opened
  try {
    return { trusted: true, content: readFileSync(opened.fd, 'utf-8') }
  } finally {
    closeSync(opened.fd)
  }
}
