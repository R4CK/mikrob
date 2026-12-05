#!/bin/bash -p
# bwrap sandbox wrapper for store/fleet-test.sh (card fd074adc, F1 of
# store/onfejlesztes/2026-11-26.md item 1, Peti approval Telegram 14809).
#
# WHY THIS EXISTS. The 15:12 incident (cybersec gate, card e99c3dc1, msg 25105): a gate ran
# fleet-test.sh's destructive git reset/clean/checkout sequence against a MODIFIED COPY of the
# script, and that copy's reset --hard landed on the LIVE clone ($ROOT) instead of the disposable
# test tree. fleet-test.sh's own in-script checks (ROOT_GUARD_BLOCK, the `-ef` comparison) only
# help when the TRUSTED script runs -- a modified copy can simply omit them. This wrapper makes
# the live clone's working tree read-only at the KERNEL level, inside the sandbox, so the same
# mistake fails with a permission error regardless of what script logic runs inside it.
#
# SCOPE (Design A from the plan-grilling comment on card fd074adc, comment 43057): wraps the
# WHOLE fleet-test.sh run (setup + vitest), not just the vitest invocation -- the destructive git
# calls happen in setup, before vitest ever starts, so only wrapping vitest would not touch the
# incident class at all. MEASURED (grep of fleet-test.sh): the only paths this script ever WRITES
# are $TEST_TREE itself, $ROOT/.git/worktrees/* (git's own worktree admin data), and a handful of
# lock/log/tmp paths that are either siblings of $ROOT or specific files under $ROOT/store -- it
# never writes to $ROOT's own tracked working-tree files or $ROOT/.git's own HEAD/index/refs.
# Those writable paths stay writable; the rest of the live clone is read-only.
#
# ENVIRONMENT: deliberately NOT stripped (no `env -i`/`--clearenv`). This sandbox's threat model
# is filesystem confinement of our OWN trusted script, not secret-hygiene for a third-party
# engine (contrast store/rea-bwrap-sandbox.sh, which sandboxes a less-trusted npm package and
# does strip env) -- fleet-test.sh reads ~20 env vars (FLEET_TEST_*, MARVEEN_*, CORES, REF,
# WEB_PORT, ...) and a hand-maintained allowlist of them is exactly the kind of enumeration that
# silently drifts out of sync; bwrap passes the caller's environment through unchanged unless
# told otherwise, so the simplest correct choice is to let it.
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
# WHAT IS NOT COVERED (stated, not silently dropped):
#   - --unshare-pid is deliberately NOT used. fleet-test.sh's own ORPHAN_CLEANUP_BLOCK (card
#     fc1bb414) finds and kills leaked vitest workers from a PAST run via `pgrep -f` + `kill -9`
#     against the HOST's /proc -- an unshared pid namespace would make that logic blind to (and
#     unable to kill) exactly the processes it exists to clean up. The sandbox's protection here
#     is filesystem confinement, not process isolation.
#   - --unshare-net is deliberately NOT used. The source research note (onfejlesztes/2026-11-26.md
#     item 1) names localhost-service and docker-using tests as needing an explicit network
#     allowlist "egyszeri hangolás" (one-time tuning) -- undone here, so network stays open, same
#     as unsandboxed. A future round can close this once those tests are identified and allowlisted.
#   - A caller that sets FLEET_TEST_TREE, FLEET_TEST_TMPDIR_ROOT, FLEET_TEST_LOG_DIR,
#     FLEET_TEST_CACHE_ROOT, or MIKROB_SUITE_LOCK_PREFIX / CLEANCORE_SUITE_LOCK_PREFIX to a path
#     outside what this wrapper
#     resolves below will not get that path bound writable -- the wrapper mirrors fleet-test.sh's
#     OWN default formulas for these (see that script's header), so an override here must also be
#     reflected there, or the run fails loud (permission error), not a silent miss.
#   - npm ci's rare fallback path (package-lock.json mismatch, fleet-test.sh ~line 1000) may need
#     $HOME/.npm cache writes on a cold cache; not bound writable here. Known gap, not yet hit in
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
FLEET_TEST_TMPDIR_ROOT="${FLEET_TEST_TMPDIR_ROOT:-${ROOT}-tmp}"
FLEET_TEST_LOG_DIR="${FLEET_TEST_LOG_DIR:-${ROOT}-fleet-test-logs}"
# Result cache (card d9fdc25c): written on a full-suite run's success/failure, under
# $ROOT/store by default -- same "don't bind store/ wholesale" reasoning as the CPU-slot locks.
FLEET_TEST_CACHE_ROOT="${FLEET_TEST_CACHE_ROOT:-${ROOT}/store/.fleet-test-cache}"

"$MKDIR_BIN" -p "$TEST_TREE" "$TREE_TICKET_DIR" "$SLOT_TICKET_DIR" "$FLEET_TEST_TMPDIR_ROOT" \
  "$FLEET_TEST_LOG_DIR" "$FLEET_TEST_CACHE_ROOT" "$ROOT/.git/worktrees" 2>/dev/null || true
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

BIND_ARGS=(
  --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind /etc /etc
  --proc /proc --dev /dev --tmpfs /tmp
)
[ -d /lib64 ] && BIND_ARGS+=(--ro-bind /lib64 /lib64)
[ -n "${HOME:-}" ] && [ -d "$HOME" ] && BIND_ARGS+=(--ro-bind "$HOME" "$HOME")

# The live clone, read-only, THEN the specific writable carve-outs this script itself needs
# layered back on top (bwrap applies bind args in order; a later bind on the same path wins).
BIND_ARGS+=(--ro-bind "$ROOT" "$ROOT")
BIND_ARGS+=(--bind "$ROOT/.git/worktrees" "$ROOT/.git/worktrees")
BIND_ARGS+=(--bind "$SLOT_TICKET_DIR" "$SLOT_TICKET_DIR")
# CPU_LOCK_PREFIX-N.lock files (N=0..cores-1) are created by fleet-test.sh on first use under
# $ROOT/store -- bind store/ itself would also expose the dashboard token and the sqlite db
# read-write, which this script never needs. Pre-create and bind only the specific slot files.
_cores="$(nproc 2>/dev/null || echo 4)"
for ((_n = 0; _n < _cores; _n++)); do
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
