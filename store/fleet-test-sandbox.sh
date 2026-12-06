#!/bin/bash -p
# bwrap sandbox wrapper for store/fleet-test.sh (card fd074adc, F1 of
# store/onfejlesztes/2026-11-26.md item 1, Peti approval Telegram 14809).
#
# WHY THIS EXISTS. The 15:12 incident (cybersec gate, card e99c3dc1, msg 25105): a gate ran
# fleet-test.sh's destructive git reset/clean/checkout sequence against a MODIFIED COPY of the
# script, and that copy's reset --hard landed on the LIVE clone ($ROOT) instead of the disposable
# test tree. fleet-test.sh's own in-script checks (ROOT_GUARD_BLOCK, the `-ef` comparison) only
# help when the TRUSTED script runs -- a modified copy can simply omit them. This wrapper makes
# the live clone's working tree read-only at the KERNEL level, inside the sandbox, so the SAME
# MISTAKE (a reset/clean/checkout or a plain write landing on $ROOT instead of the test tree)
# fails with a permission error when it happens through this wrapper.
#
# NOT COVERED, STATED NOT DROPPED (CYBERED NO-GO 43073 N-2, fix round after QA FAIL 43070 /
# CYBERSEC GO-conditional 43071 on comment 43065's sha): the sandbox is only entered when
# fleet-test.sh's OWN top-of-file check (the 8-line insert right after `set -uo pipefail`) re-execs
# into this wrapper. A MODIFIED COPY of fleet-test.sh -- the exact 15:12-incident shape -- can
# simply delete that check and run unsandboxed; measured live by CYBERED. So this commit protects
# a run of the TRUSTED fleet-test.sh; it is NOT yet a backstop against a modified copy, and the
# card's own acceptance item 2 ("the 15:12 incident script on a modified copy leaves the live
# clone HEAD/status unchanged") is NOT met by this design. Closing that needs an entry point
# OUTSIDE the file a modified copy controls (a hook/permission rule that only lets the canonical
# store/fleet-test.sh run un-sandboxed, or always routes through this wrapper regardless of which
# script path is invoked) -- a bigger change, MikroB's call, tracked as a follow-up, not silently
# implied by this card.
#
# SCOPE (Design A from the plan-grilling comment on card fd074adc, comment 43057): wraps the
# WHOLE fleet-test.sh run (setup + vitest), not just the vitest invocation -- the destructive git
# calls happen in setup, before vitest ever starts, so only wrapping vitest would not touch the
# incident class at all. MEASURED (grep of fleet-test.sh): the only paths this script ever WRITES
# are $TEST_TREE itself, the TEST TREE'S OWN git-worktree admin directory under
# $ROOT/.git/worktrees (not every other worktree's), and a handful of lock/log/tmp paths that are
# either siblings of $ROOT or specific files under $ROOT/store -- it never writes to $ROOT's own
# tracked working-tree files or $ROOT/.git's own HEAD/index/refs. Those writable paths stay
# writable; the rest of the live clone is read-only.
#
# NARROWED (CYBERED NO-GO 43073 N-1, CYBERSEC GO-conditional 43071 F-2, fix round on top of
# 03aad63fc): the first shipped version bound the WHOLE $ROOT/.git/worktrees directory read-write,
# which holds every OTHER agent's worktree admin data too -- CYBERED measured that a sandboxed
# process could corrupt or delete a FOREIGN worktree's HEAD/config.worktree, and that with
# extensions.worktreeConfig=true (true on the live clone) a planted config.worktree setting runs
# on the HOST the next time anyone runs git in that worktree -- a sandbox escape, not just
# corruption. Fixed: resolve (and if missing, create) ONLY the test tree's own admin directory
# OUTSIDE the sandbox, and bind only that one directory read-write. No other worktree's admin
# directory is ever bound.
#
# RE-NARROWED, NOT TRUSTED (CYBERED NO-GO 43098 N-3, fix round 3 on top of e32b1b5e): the fix above
# resolved the admin dir by READING the "gitdir: <path>" line INSIDE $TEST_TREE/.git -- but
# $TEST_TREE is bound read-write by this very wrapper (Design A), so a sandboxed run can rewrite
# that line, and the NEXT invocation (outside the sandbox) blindly trusted whatever path it named,
# writable. CYBERED measured this as a renewed sandbox escape in two runs: plant the pointer at a
# FOREIGN worktree's admin dir, $ROOT, $ROOT/store or $ROOT/.git/hooks, and the second run binds
# that path read-write, host git config/hooks and all. Fixed: never read the pointer inside the
# test tree. Scan $ROOT/.git/worktrees/*/gitdir instead -- the REVERSE pointer git itself writes
# under $ROOT, never bound writable for any worktree other than the one this wrapper resolves --
# and bind whichever entry's reverse pointer resolves to $TEST_TREE/.git itself. A sandboxed run
# can still corrupt its OWN entry's reverse pointer, but that only breaks the match (fail-closed,
# exit 3 before bwrap ever runs, no mkdir -p on an unresolved path either); it can never redirect
# the match onto a foreign admin dir, since every other entry stays read-only throughout.
#
# ENVIRONMENT: deliberately NOT stripped (no `env -i`/`--clearenv`). This sandbox's threat model
# is filesystem confinement of our OWN trusted script, not secret-hygiene for a third-party
# engine (contrast store/rea-bwrap-sandbox.sh, which sandboxes a less-trusted npm package and
# does strip env) -- fleet-test.sh reads ~20 env vars (FLEET_TEST_*, MARVEEN_*, CORES, REF,
# WEB_PORT, ...) and a hand-maintained allowlist of them is exactly the kind of enumeration that
# silently drifts out of sync; bwrap passes the caller's environment through unchanged unless
# told otherwise, so the simplest correct choice is to let it.
#
# GUARDED (CYBERSEC GO-conditional 43071 F-1, fix round): letting the environment through means a
# caller-supplied override (FLEET_TEST_TREE, FLEET_TEST_TMPDIR_ROOT, FLEET_TEST_LOG_DIR,
# FLEET_TEST_CACHE_ROOT, MIKROB_SUITE_LOCK_PREFIX/CLEANCORE_SUITE_LOCK_PREFIX) decides WHICH path
# gets bound writable -- CYBERSEC measured six variants (e.g. FLEET_TEST_TREE=$ROOT, or
# FLEET_TEST_TMPDIR_ROOT set to $ROOT's own parent) that make the wrapper itself bind $ROOT, or an
# ancestor of $ROOT, writable: exactly the ROOT_GUARD_BLOCK mistake, re-opened by this wrapper
# instead of caught by it. Fixed: any such override is rejected (exit 3, fail-closed) if its
# resolved path equals $ROOT, lies inside $ROOT, or is $ROOT/an ancestor of $ROOT. Only applies to
# EXPLICIT overrides -- the defaults this wrapper constructs itself are known-safe, narrow
# subpaths and are not run through this check.
#
# EXTENDED (CYBERED NO-GO 43098 N-4, fix round 3): FLEET_TEST_LOCK_LOG is the same class of
# override -- bound writable, caller-chosen -- that F-1 above missed. Added to the same check.
#
# OPT-IN FOR NOW (FLEET_TEST_SANDBOX=1 to enable, unset/0 = unsandboxed, unchanged today's
# behavior): fleet-test.sh is "the ONE way the fleet runs tests or gates a land" (its own header)
# -- shipping this sandbox as the MANDATORY default without a single real run against the live,
# concurrently-used fleet lock infrastructure would be a direct replacement of the working path,
# which kodminosegi-elv 9 forbids for a risky change. Flipping the default (and therefore making
# "no bwrap -> refuse to start" literally true, as the card's acceptance criterion reads) is a
# follow-up decision once this opt-in path has a dry-run track record.
#
# Shebang `-p` (same reasoning as store/rea-bwrap-sandbox.sh, card 9518b377 komment 24721/24727):
# ignores every BASH_FUNC_<name>%% imported function from the caller's environment, including
# shadowed builtins. Anyone invoking this as `bash fleet-test-sandbox.sh` instead of executing it
# directly bypasses the shebang; such callers must use `bash -p` explicitly.
#
# WHAT IS STILL NOT COVERED (stated, not silently dropped):
#   - --unshare-pid is deliberately NOT used. fleet-test.sh's own ORPHAN_CLEANUP_BLOCK (card
#     fc1bb414) finds and kills leaked vitest workers from a PAST run via `pgrep -f` + `kill -9`
#     against the HOST's /proc -- an unshared pid namespace would make that logic blind to (and
#     unable to kill) exactly the processes it exists to clean up. The sandbox's protection here
#     is filesystem confinement, not process isolation.
#   - --unshare-net is deliberately NOT used. The source research note (onfejlesztes/2026-11-26.md
#     item 1) names localhost-service and docker-using tests as needing an explicit network
#     allowlist "egyszeri hangolás" (one-time tuning) -- undone here, so network stays open, same
#     as unsandboxed. A future round can close this once those tests are identified and allowlisted.
#   - The test tree and its own admin dir are WRITABLE BY DESIGN (Design A, comment 43057). A
#     sandboxed run can plant a config.worktree/fsmonitor setting or a payload there (CYBERED
#     43073 R-1), and the next unsandboxed run in that same tree would execute it. Inherent to
#     wrapping setup+vitest instead of only vitest; with the opt-in off nothing changes today.
#   - npm ci's rare fallback path (package-lock.json mismatch, fleet-test.sh ~line 1000) may need
#     $HOME/.npm cache writes on a cold cache; HOME is read-only here. Known gap, not yet hit in
#     testing; if it bites, the fix is one more --bind line, not a design change.
set -euo pipefail

FLEET_TEST_SCRIPT="${1:?fleet-test-sandbox.sh: internal error -- no script path passed}"
shift

REG_PATH="$PATH"
export PATH=/usr/bin:/bin

resolve_trusted_bin() {
  local name="$1" cand
  for cand in /usr/bin/"$name" /bin/"$name" /usr/local/bin/"$name"; do
    if [ -x "$cand" ]; then
      echo "$cand"
      return 0
    fi
  done
  echo "fleet-test-sandbox: $name not found at a trusted absolute path (/usr/bin, /bin, /usr/local/bin) -- refusing to start (fail-closed)" >&2
  exit 3
}
BASH_BIN="$(resolve_trusted_bin bash)"
DIRNAME_BIN="$(resolve_trusted_bin dirname)"
MKDIR_BIN="$(resolve_trusted_bin mkdir)"
GIT_BIN="$(resolve_trusted_bin git)"
REALPATH_BIN="$(resolve_trusted_bin realpath)"

BWRAP_BIN=""
for cand in /usr/bin/bwrap /bin/bwrap /usr/local/bin/bwrap; do
  if [ -x "$cand" ]; then
    BWRAP_BIN="$cand"
    break
  fi
done
if [ -z "$BWRAP_BIN" ]; then
  echo "fleet-test-sandbox: bwrap not found -- refusing to start (fail-closed, card fd074adc acceptance criterion)" >&2
  exit 3
fi

# Mirror fleet-test.sh's OWN constants (see that script's header for the authoritative formulas;
# this duplication is the documented, accepted cost of Design A -- see the plan-grilling comment,
# card fd074adc comment 43057). Must stay in sync with fleet-test.sh if those formulas ever change.
ROOT="/home/neon/marveen"
TEST_TREE="${FLEET_TEST_TREE:-/home/neon/marveen-test}"
case "$TEST_TREE" in
  /*) : ;;
  *) TEST_TREE="$PWD/$TEST_TREE" ;;
esac
LOCK_FILE="${ROOT}-test.lock"
LOCK_LOG="${FLEET_TEST_LOCK_LOG:-${ROOT}-fleet-test-lock.log}"
TREE_TICKET_DIR="${LOCK_FILE}.tickets"
CPU_LOCK_PREFIX="${MIKROB_SUITE_LOCK_PREFIX:-${CLEANCORE_SUITE_LOCK_PREFIX:-${ROOT}/store/.cleancore-suite-slot}}"
SLOT_TICKET_DIR="${CPU_LOCK_PREFIX}.tickets"
# Capture whether the CALLER set these BEFORE the default-substitution below overwrites the same
# variable name -- `VAR="${VAR:-default}"` makes `[ -n "$VAR" ]` true afterwards even when the
# caller never set it, which would make the F-1 override-only check below fire on every run,
# including the safe defaults (caught live: a first draft rejected its OWN default
# FLEET_TEST_CACHE_ROOT as "inside $ROOT").
_FTTR_OVERRIDDEN="${FLEET_TEST_TMPDIR_ROOT:+1}"
_FTLD_OVERRIDDEN="${FLEET_TEST_LOG_DIR:+1}"
_FTCR_OVERRIDDEN="${FLEET_TEST_CACHE_ROOT:+1}"
FLEET_TEST_TMPDIR_ROOT="${FLEET_TEST_TMPDIR_ROOT:-${ROOT}-tmp}"
FLEET_TEST_LOG_DIR="${FLEET_TEST_LOG_DIR:-${ROOT}-fleet-test-logs}"
# Result cache (card d9fdc25c): written on a full-suite run's success/failure, under
# $ROOT/store by default -- same "don't bind store/ wholesale" reasoning as the CPU-slot locks.
FLEET_TEST_CACHE_ROOT="${FLEET_TEST_CACHE_ROOT:-${ROOT}/store/.fleet-test-cache}"
# Same source fleet-test.sh itself reads (store/env-compat-lib.sh's env_compat_get: new name wins,
# then the retired CLEANCORE_ name, else the default) -- CYBERSEC/QA fix round, comment 43070: the
# slot-lock bind range must track THIS, not `nproc`, or a caller who raises
# CLEANCORE_SUITE_SLOTS/MIKROB_SUITE_SLOTS past the host's core count (fleet-test.sh's own die()
# message names this as the documented contention remedy) loses its slot file inside the sandbox.
ENV_COMPAT_LIB="$("$DIRNAME_BIN" -- "$0")/env-compat-lib.sh"
# shellcheck source=env-compat-lib.sh
. "$ENV_COMPAT_LIB"
CPU_SLOTS="$(env_compat_get MIKROB_SUITE_SLOTS CLEANCORE_SUITE_SLOTS 3)"

# F-1 fix (CYBERSEC GO-conditional 43071): refuse, fail-closed, any EXPLICIT env override whose
# resolved path equals $ROOT, lies inside $ROOT, or is $ROOT/an ancestor of $ROOT -- binding such a
# path writable would re-open the exact mistake ROOT_GUARD_BLOCK exists to catch. realpath -m: the
# target directory may not exist yet (this runs before any mkdir below).
reject_if_overlaps_root() {
  local label="$1" path="$2" resolved
  resolved="$("$REALPATH_BIN" -m -- "$path" 2>/dev/null || echo "$path")"
  case "$resolved" in
    "$ROOT")
      echo "fleet-test-sandbox: \$$label resolves to \$ROOT ($ROOT) itself -- refusing to bind it writable (fail-closed, would reopen the live clone)" >&2
      exit 3 ;;
    "$ROOT"/*)
      echo "fleet-test-sandbox: \$$label ($resolved) lies inside \$ROOT ($ROOT) -- refusing to bind it writable (fail-closed, would punch a writable hole into the live clone)" >&2
      exit 3 ;;
  esac
  case "$ROOT" in
    "$resolved"/*)
      echo "fleet-test-sandbox: \$$label ($resolved) is an ancestor of \$ROOT ($ROOT) -- refusing to bind it writable (fail-closed, would make \$ROOT writable too)" >&2
      exit 3 ;;
  esac
}
[ -n "${FLEET_TEST_TREE:-}" ] && reject_if_overlaps_root "FLEET_TEST_TREE" "$TEST_TREE"
[ -n "$_FTTR_OVERRIDDEN" ] && reject_if_overlaps_root "FLEET_TEST_TMPDIR_ROOT" "$FLEET_TEST_TMPDIR_ROOT"
[ -n "$_FTLD_OVERRIDDEN" ] && reject_if_overlaps_root "FLEET_TEST_LOG_DIR" "$FLEET_TEST_LOG_DIR"
[ -n "$_FTCR_OVERRIDDEN" ] && reject_if_overlaps_root "FLEET_TEST_CACHE_ROOT" "$FLEET_TEST_CACHE_ROOT"
# N-4 fix (CYBERED NO-GO 43098): same class as the four above -- LOCK_LOG is read from
# FLEET_TEST_LOCK_LOG (not reassigned into it, so no self-referential-default issue to guard
# against here; see the _FTTR_OVERRIDDEN comment above).
[ -n "${FLEET_TEST_LOCK_LOG:-}" ] && reject_if_overlaps_root "FLEET_TEST_LOCK_LOG" "$LOCK_LOG"
if [ -n "${MIKROB_SUITE_LOCK_PREFIX:-}" ] || [ -n "${CLEANCORE_SUITE_LOCK_PREFIX:-}" ]; then
  reject_if_overlaps_root "MIKROB_SUITE_LOCK_PREFIX/CLEANCORE_SUITE_LOCK_PREFIX" "$CPU_LOCK_PREFIX"
fi

"$MKDIR_BIN" -p "$TEST_TREE" "$TREE_TICKET_DIR" "$SLOT_TICKET_DIR" "$FLEET_TEST_TMPDIR_ROOT" \
  "$FLEET_TEST_LOG_DIR" "$FLEET_TEST_CACHE_ROOT" 2>/dev/null || true
: >>"$LOCK_FILE" 2>/dev/null || true
: >>"$LOCK_LOG" 2>/dev/null || true
# fleet_test_take_ticket() (fleet-test.sh) writes a "<ticket_dir>.seq.lock" / "<ticket_dir>.seq"
# SIBLING pair next to each ticket dir, not inside it -- measured live: a first sandboxed run
# without this failed with "Read-only file system" on SLOT_TICKET_DIR.seq.lock. Pre-create both
# siblings for both ticket dirs so they can be bound explicitly below.
: >>"${TREE_TICKET_DIR}.seq.lock" 2>/dev/null || true
: >>"${TREE_TICKET_DIR}.seq" 2>/dev/null || true
: >>"${SLOT_TICKET_DIR}.seq.lock" 2>/dev/null || true
: >>"${SLOT_TICKET_DIR}.seq" 2>/dev/null || true

# N-1/F-2 fix (CYBERED NO-GO 43073, CYBERSEC GO-conditional 43071): resolve (and if missing,
# bootstrap) the test tree's OWN git-worktree admin directory OUTSIDE the sandbox, so only THAT
# directory needs a writable bind -- never the whole $ROOT/.git/worktrees, which holds every
# OTHER agent's worktree admin data. Bootstrap mirrors fleet-test.sh's own one-time creation
# (DESTRUCTIVE_RESET_BLOCK, ~line 1121: `git worktree add --detach "$TEST_TREE" "$TARGET"`) using
# HEAD when no ref override is given, same as fleet-test.sh's own default (`[ -n "$REF" ] || REF="$(git rev-parse HEAD)"`).
# fleet-test.sh's own creation check (`[ ! -d "$TEST_TREE/.git" ] && [ ! -f "$TEST_TREE/.git" ]`) is
# idempotent, so a second attempt from inside the sandbox later is a harmless no-op.
if [ ! -e "$TEST_TREE/.git" ]; then
  "$GIT_BIN" -C "$ROOT" worktree add --detach "$TEST_TREE" "$("$GIT_BIN" -C "$ROOT" rev-parse HEAD)" \
    >/dev/null 2>&1 || true
fi
# N-3 fix (CYBERED NO-GO 43098): do NOT read the "gitdir: <path>" line INSIDE $TEST_TREE/.git --
# that file lives under $TEST_TREE, which this wrapper binds read-write, so a sandboxed run can
# rewrite it to name any path, and a later invocation (outside the sandbox, right here) would
# then resolve and bind whatever it named. Instead scan git's OWN host-side reverse pointers
# ($ROOT/.git/worktrees/*/gitdir, written by git itself on worktree creation, never bound
# writable here for any worktree other than the one this loop ends up matching) and take the
# entry whose reverse pointer resolves to $TEST_TREE/.git itself.
#
# N-5 fix (CYBERED NO-GO 43142, supersedes the single-match version of this block): round 3's
# comparison used `realpath -e "$TEST_TREE/.git"`, and realpath -e FOLLOWS A SYMLINK -- so a
# sandboxed run could replace $TEST_TREE/.git (also inside the read-write test tree) with a
# symlink to a FOREIGN worktree's .git file, and the next invocation would resolve the symlink
# and match the foreign reverse pointer, binding the foreign admin dir read-write (CYBERED's E1/E2,
# mutant M4). Fixed: require $TEST_TREE/.git to be a plain file, never a symlink -- a plant can at
# most break the match (fail-closed), never redirect it. The comparison KEY is the realpath of the
# PARENT directory plus the literal ".git" (never realpath on the .git file itself, so a symlink's
# target plays no part in the key), and each reverse pointer's key is built the same way (realpath
# of dirname(target) plus basename(target)), compared as plain strings. EXACTLY ONE match is
# required, with NO first-match break: the live clone has hundreds of worktree admin dirs, and a
# loop that stops at the first hit is itself attacker-steerable by sort order (a sandboxed run can
# still corrupt its OWN entry's reverse pointer, which would otherwise free up the first-match slot
# for a foreign entry sorting after it -- scanning every entry and requiring exactly one closes
# that regardless of order).
TEST_TREE_ADMIN_DIR=""
if [ -f "$TEST_TREE/.git" ] && [ ! -L "$TEST_TREE/.git" ]; then
  _test_tree_real="$("$REALPATH_BIN" -e -- "$TEST_TREE" 2>/dev/null || true)"
  if [ -n "$_test_tree_real" ]; then
    _test_tree_git_key="$_test_tree_real/.git"
    _match_count=0
    _match_candidate=""
    for _wt_dir in "$ROOT"/.git/worktrees/*/; do
      [ -d "$_wt_dir" ] || continue
      _gitdir_file="${_wt_dir}gitdir"
      [ -f "$_gitdir_file" ] || continue
      _gitdir_target="$(cat "$_gitdir_file" 2>/dev/null || true)"
      [ -n "$_gitdir_target" ] || continue
      _gitdir_target_dir_real="$("$REALPATH_BIN" -e -- "$(dirname -- "$_gitdir_target")" 2>/dev/null || true)"
      [ -n "$_gitdir_target_dir_real" ] || continue
      _gitdir_target_key="$_gitdir_target_dir_real/$(basename -- "$_gitdir_target")"
      if [ "$_gitdir_target_key" = "$_test_tree_git_key" ]; then
        _match_count=$((_match_count + 1))
        _candidate="$("$REALPATH_BIN" -e -- "$_wt_dir" 2>/dev/null || true)"
        case "$_candidate" in
          "$ROOT"/.git/worktrees/*) _match_candidate="$_candidate" ;;
        esac
      fi
    done
    [ "$_match_count" -eq 1 ] && TEST_TREE_ADMIN_DIR="$_match_candidate"
  fi
fi
# Fail CLOSED, not wide and not trusting-by-default (card fd074adc N-1, N-3, N-5), if the admin
# dir could not be resolved this way -- bootstrap failure, a symlinked .git, a never-matching or
# ambiguous (0 or 2+) pointer, or the N-3/N-5 attacks themselves. Exit before bwrap ever runs: no
# bind beats a silent fallback to the whole worktrees directory (N-1) or trusting an unverified
# in-tree pointer or symlink (N-3/N-5). No mkdir -p on an unresolved path either.
if [ -z "$TEST_TREE_ADMIN_DIR" ]; then
  echo "fleet-test-sandbox: could not resolve \$TEST_TREE's git-worktree admin directory from \$ROOT/.git/worktrees metadata -- refusing to start (fail-closed, card fd074adc N-3/N-5)" >&2
  exit 3
fi

BIND_ARGS=(
  --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind /etc /etc
  --proc /proc --dev /dev --tmpfs /tmp
)
[ -d /lib64 ] && BIND_ARGS+=(--ro-bind /lib64 /lib64)
[ -n "${HOME:-}" ] && [ -d "$HOME" ] && BIND_ARGS+=(--ro-bind "$HOME" "$HOME")

# The live clone, read-only, THEN the specific writable carve-outs this script itself needs
# layered back on top (bwrap applies bind args in order; a later bind on the same path wins).
BIND_ARGS+=(--ro-bind "$ROOT" "$ROOT")
# TEST_TREE_ADMIN_DIR is guaranteed non-empty here (the script already exited 3 above otherwise).
BIND_ARGS+=(--bind "$TEST_TREE_ADMIN_DIR" "$TEST_TREE_ADMIN_DIR")
BIND_ARGS+=(--bind "$SLOT_TICKET_DIR" "$SLOT_TICKET_DIR")
# CPU_LOCK_PREFIX-N.lock files, N=1..CPU_SLOTS (fleet-test.sh's own loop, `for ((i = 1; i <=
# CPU_SLOTS; i++))`, acquire_cpu_slot) -- bind store/ itself would also expose the dashboard token
# and the sqlite db read-write, which this script never needs. Pre-create and bind only the
# specific slot files, over the SAME 1-indexed range fleet-test.sh itself uses, not `nproc`.
for ((_n = 1; _n <= CPU_SLOTS; _n++)); do
  _slot_path="${CPU_LOCK_PREFIX}-${_n}.lock"
  : >>"$_slot_path" 2>/dev/null || true
  BIND_ARGS+=(--bind "$_slot_path" "$_slot_path")
done
BIND_ARGS+=(--bind "$LOCK_FILE" "$LOCK_FILE")
BIND_ARGS+=(--bind "$LOCK_LOG" "$LOCK_LOG")
BIND_ARGS+=(--bind "$TREE_TICKET_DIR" "$TREE_TICKET_DIR")
BIND_ARGS+=(--bind "${TREE_TICKET_DIR}.seq.lock" "${TREE_TICKET_DIR}.seq.lock")
BIND_ARGS+=(--bind "${TREE_TICKET_DIR}.seq" "${TREE_TICKET_DIR}.seq")
BIND_ARGS+=(--bind "${SLOT_TICKET_DIR}.seq.lock" "${SLOT_TICKET_DIR}.seq.lock")
BIND_ARGS+=(--bind "${SLOT_TICKET_DIR}.seq" "${SLOT_TICKET_DIR}.seq")
BIND_ARGS+=(--bind "$TEST_TREE" "$TEST_TREE")
BIND_ARGS+=(--bind "$FLEET_TEST_TMPDIR_ROOT" "$FLEET_TEST_TMPDIR_ROOT")
BIND_ARGS+=(--bind "$FLEET_TEST_LOG_DIR" "$FLEET_TEST_LOG_DIR")
BIND_ARGS+=(--bind "$FLEET_TEST_CACHE_ROOT" "$FLEET_TEST_CACHE_ROOT")

export PATH="$REG_PATH"
exec "$BWRAP_BIN" "${BIND_ARGS[@]}" --new-session --die-with-parent --setenv _FLEET_TEST_SANDBOXED 1 \
  "$BASH_BIN" "$FLEET_TEST_SCRIPT" "$@"
