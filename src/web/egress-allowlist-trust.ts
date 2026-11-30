import { lstatSync } from 'node:fs'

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
// A function, not a precomputed constant: a default parameter expression runs at CALL time in
// JS/TS, so reading process.env here (rather than snapshotting it once at module-load time) is
// what lets a test override the env var in beforeEach and have every call see it -- a module-load
// snapshot would freeze whatever the env held before the test ever set it.
function defaultSwitchPath(): string {
  return process.env.EGRESS_LOCK_SWITCH_PATH || DEFAULT_EGRESS_LOCK_SWITCH_PATH
}

export type AllowlistTrustResult = { trusted: true } | { trusted: false; reason: string }

function switchPresent(switchPath: string): boolean {
  try {
    lstatSync(switchPath)
    return true
  } catch {
    return false
  }
}

/** Fail-closed trust check for an egress-allowlist path once the OS-level lock is active.
 *  `kind` is 'file' for store/egress-allowlist.json, 'dir' for store/egress-allowlist.history
 *  itself, and 'file' again for an individual entry inside that history directory. Returns
 *  `{ trusted: true }` unconditionally when the switch file is absent (lock not applied). */
export function checkAllowlistTrust(
  path: string,
  kind: 'file' | 'dir',
  switchPath: string = defaultSwitchPath(),
): AllowlistTrustResult {
  if (!switchPresent(switchPath)) return { trusted: true }
  let st
  try {
    st = lstatSync(path)
  } catch {
    return { trusted: false, reason: `egress lock is active (${switchPath}) but ${path} could not be stat'd` }
  }
  if (st.isSymbolicLink()) {
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) and ${path} is a symlink -- refusing to follow it`,
    }
  }
  if (kind === 'file' ? !st.isFile() : !st.isDirectory()) {
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) and ${path} is not a plain ${kind === 'file' ? 'file' : 'directory'}`,
    }
  }
  if (st.uid !== 0) {
    return {
      trusted: false,
      reason: `egress lock is active (${switchPath}) and ${path} is not root-owned (uid=${st.uid})`,
    }
  }
  return { trusted: true }
}
