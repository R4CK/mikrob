#!/usr/bin/env bash
# agent-checkpoint.sh -- branchless checkpoint ref per card (card 295ae6a3 F1.1, phase ed332869).
# Ideas-only, no code copied, from pingdotgg/t3code @37481f04 (MIT): capture a turn's full
# worktree state as a commit nothing points at except a hidden ref, built from a TEMP index so the
# agent's real index/HEAD/branch/stash are never touched.
#
# Usage:
#   agent-checkpoint.sh <agent> <cardId>   creates refs/mikrob/ckpt/<cardId>/<n> (n = next unused)
#                                           from <agent>'s own worktree, prints "<ref> <sha>"
#   agent-checkpoint.sh --selftest         proves index/HEAD/branch/stash are untouched
#
# Env overrides (tests only -- production uses the real marveen checkout):
#   MARVEEN_MAIN   default /home/neon/marveen (passed through to agent-worktree-marveen.sh)
#
# L3 decision (card 6ff6d1dc, Cybersec finding on 3517b027): `git add -A` intentionally captures
# ALL untracked files in the worktree, including an unguarded secret file (.env, id_rsa,
# credentials.json) if one is sitting there -- this is ACCEPTED, not a gap, because the resulting
# commit lives ONLY under refs/mikrob/ckpt/<cardId>/<n>, a ref this script and
# agent-worktree-marveen.sh never push, fetch, or expose to any remote. The checkpoint is
# local-only by construction. If a future change ever pushes or syncs these refs, an exclusion
# list must be added before this script can be reused as-is.
#
# Exit: 0 ok | 2 bad usage | 3 worktree path does not resolve to a real git worktree
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="${MARVEEN_MAIN:-/home/neon/marveen}"
DB="${MARVEEN_DB:-$MAIN/store/claudeclaw.db}"

die() { echo "agent-checkpoint.sh: $2" >&2; exit "$1"; }

agent_checkpoint() {
  local agent="$1" card="$2" wt_override="${3:-}"
  case "$agent" in *[!a-z0-9-]*|-*|'') die 2 "agent name must match [a-z0-9-]+ (got: $agent)" ;; esac
  case "$card" in *[!0-9a-f]*|'') die 2 "card id must be hex (got: $card)" ;; esac

  # Forgery binding (card 0c03aa06, RedHat finding on 295ae6a3): refuse BEFORE touching the
  # worktree or creating anything if the card's kanban assignee is recorded and names a DIFFERENT
  # agent -- nothing else here checks that the caller actually owns the card it is checkpointing.
  # FAIL-OPEN only on ambiguity ($DB missing, or this specific card has no row yet), matching this
  # file's existing fail-open posture (see sweep_checkpoints' DB-missing die being the one place
  # that's NOT ambiguous -- its whole job IS the DB). A refused forgery must leave no trace: this
  # runs first, so nothing is created at all, not even the checkpoint commit.
  if [ -f "$DB" ]; then
    local assignee
    assignee="$(sqlite3 "$DB" "SELECT assignee FROM kanban_cards WHERE id = '$card'" 2>/dev/null || true)"
    if [ -n "$assignee" ] && [ "${assignee,,}" != "${agent,,}" ]; then
      die 1 "checkpoint refused: card $card is assigned to '$assignee', not '$agent' (forgery binding, card 0c03aa06)"
    fi
  fi

  # C2 (card 06334c7d NO-GO 32965): an optional explicit worktree path, so a caller that already
  # resolved a specific worktree (e.g. post-review.sh's card-worktree-first head_sha lookup) can
  # make the snapshot and the recorded head_sha come from the EXACT SAME tree. Without this, the
  # snapshot always came from the agent's default worktree while head_sha could come from the
  # card worktree -- the recorded row then claimed a sha was checkpointed when the preserved
  # content was actually an unrelated tree.
  local wt
  if [ -n "$wt_override" ]; then
    wt="$wt_override"
  else
    wt="$(MARVEEN_MAIN="$MAIN" bash "$HERE/agent-worktree-marveen.sh" "$agent" --path)"
  fi

  # C3/LOW-1 (card 9aee65a7 CYBERED GO 33001; card f3dc1e58 CYBERED GO 40028 LOW-1): resolve the
  # worktree path to its canonical form EXACTLY ONCE, right here, and use ONLY that resolved path
  # ($wt) for every git operation below. The earlier version re-derived a canonical path just for
  # the refusal comparison, then went on to run `git -C "$wt" ...` against the ORIGINAL,
  # unresolved argument -- if "$wt" is a symlink (or passes through one) whose target flips
  # between this check and the later git calls, the check can see a safe target while the actual
  # snapshot reads through the flipped-to target instead (measured: 117/250 sandbox runs
  # snapshotted the shared clone under a concurrent flip). Resolving once and rebinding $wt to the
  # resolved value closes this structurally: nothing later ever re-reads the original, possibly
  # now-different, symlink.
  #
  # LOW-2 (same CYBERED GO 40028): the resolve must REFUSE on failure, never silently continue as
  # if the check could not run -- the old code's `|| true` on the MAIN-side resolve turned exactly
  # that failure into "skip the check, fail open" (4 stub variants bypassed it). A non-existent
  # path must refuse (never resolve a not-yet-created or already-removed worktree as if real).
  #
  # LOW-1 (CYBERED NO-GO 40327, non-blocking but cheap to close): an external `realpath` binary is
  # found via PATH, so a same-user, same-PATH stub that exits 0 and echoes its argument back
  # (a LYING success, not a failing one) leaves $wt pointed at the original, still-flippable
  # symlink -- 29/60 probe runs then snapshotted the wrong tree, the exact TOCTOU this resolve
  # exists to close. `cd -P`/`pwd -P` are shell BUILTINS, never looked up on PATH, and running them
  # inside a command substitution keeps the `cd` scoped to that subshell only (the function's own
  # cwd is untouched). `cd -P` also fails outright if the path does not exist, giving the same
  # refuse-on-missing behavior `realpath -e` gave.
  #
  # LOW-1, round 2 (CYBERED GO 40339): a PATH binary is not the only way to shadow these -- an
  # EXPORTED BASH FUNCTION named `cd` or `pwd` (same user, same environment) IS reached by a bare
  # `cd`/`pwd` call, since bash checks functions before builtins. Measured: an exported `pwd`
  # function that prints the unresolved path reopened the TOCTOU (30/60 wrong-tree). The `builtin`
  # keyword forces bash straight to the builtin, skipping any function of the same name -- cybered
  # measured 0/60 wrong-tree with it. This narrows the hole to an exported function literally named
  # `builtin` itself (out of scope, same same-user/same-environment threat class as the PATH stubs
  # above, not a privilege boundary this script defends).
  local wt_real
  if ! wt_real="$(builtin cd -P -- "$wt" 2>&1 && builtin pwd -P)" || [ -z "$wt_real" ]; then
    die 3 "worktree path does not resolve to a real git worktree: $wt (cd -P failed: $wt_real) -- run agent-worktree-marveen.sh $agent first; never falling back to the shared clone"
  fi
  wt="$wt_real"

  # Shared-clone identity (LOW-2 direction): a LINKED worktree's own git-dir (its private
  # .git/worktrees/<name> metadata directory) is never the same path as its git-common-dir (the
  # shared repository's real .git); the MAIN clone itself -- or any standalone, non-worktree repo
  # -- has git-dir == git-common-dir. This is a property of the resolved path's OWN git structure,
  # not a comparison against the MARVEEN_MAIN env var (which could itself be wrong, unset, or
  # pointed somewhere other than the actual shared clone) -- the previous version's whole
  # correctness depended on that one env value being right. A non-worktree path (not a git repo at
  # all, or the shared clone) is refused the same way either git-dir call failing is.
  # CYBERED NO-GO 40327 (regression on the GO 40028 fix): --git-dir is printed ABSOLUTE, but
  # --git-common-dir is printed RELATIVE TO THE CURRENT DIRECTORY (e.g. "../.git" from inside a
  # subdirectory of the shared clone, vs ".git" from its root) -- comparing the two raw strings
  # never matches once $wt is a subdirectory, so a subdirectory of the shared clone was silently
  # ACCEPTED (rc 0, whole-clone checkpoint including other agents' untracked in-flight files),
  # where the pre-40028 code refused it (rc 3, by accident: a subdirectory has no .git entry).
  # Fix: ask git for the ABSOLUTE form of both directly (--path-format=absolute, git >= 2.31),
  # so the comparison is well-defined regardless of which directory under the worktree $wt is.
  local git_dir git_common_dir
  if ! git_dir="$(git -C "$wt" rev-parse --path-format=absolute --git-dir 2>&1)" \
    || ! git_common_dir="$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir 2>&1)"; then
    die 3 "worktree path does not resolve to a real git worktree: $wt (run agent-worktree-marveen.sh $agent first; never falling back to the shared clone)"
  fi
  if [ "$git_dir" = "$git_common_dir" ]; then
    die 3 "worktree path refused: '$wt' is not a linked worktree (its git-dir equals its git-common-dir -- this is the shared clone itself, a subdirectory of it, or a standalone repo, card f3dc1e58 LOW-2/CYBERED NO-GO 40327)"
  fi

  local head
  head="$(git -C "$wt" rev-parse HEAD)"

  # Not `local`: an EXIT trap fires after this function's scope is gone, so the trap body needs a
  # variable that survives past the function -- a local here would be unbound by then under `set -u`.
  tmp_index="$(mktemp -u)"
  # L1 (Cybersec finding on 3517b027): a RETURN trap does not fire when `set -e` aborts the whole
  # script on a failing command inside this function -- the script exits before the function ever
  # "returns", leaking tmp_index into TMPDIR. EXIT fires on every process exit, including that one.
  trap 'rm -f "$tmp_index"' EXIT

  # Blank temp index + add -A: git populates it from the CURRENT WORKING TREE (tracked, modified
  # and untracked-but-not-ignored paths), which is exactly the full snapshot a checkpoint wants --
  # same shape t3code uses (apps/server/src/vcs/GitVcsDriverCore.ts:4209, ideas only, no code
  # copied). This never touches $wt/.git/index: GIT_INDEX_FILE redirects every index read/write
  # below to $tmp_index instead.
  GIT_INDEX_FILE="$tmp_index" git -C "$wt" add -A

  local tree commit
  tree="$(GIT_INDEX_FILE="$tmp_index" git -C "$wt" write-tree)"
  commit="$(git -C "$wt" commit-tree "$tree" -p "$head" -m "checkpoint $card")"

  # M1 (Cybersec finding on 3517b027): create-only ref update, not check-then-act. The old code
  # found a free n with `show-ref`, then did an unconditional `update-ref` -- two concurrent runs
  # can both see the same free n, and the second overwrites the first's ref, silently losing a
  # checkpoint. Passing the all-zero value as update-ref's OLD value means "this ref must not
  # already exist"; git then refuses (rc=128) if another run claimed this n first, and we retry
  # with n+1 instead of racing.
  #
  # M1 follow-up (Cybersec finding on 6ff6d1dc/3835c1054): a plain `2>/dev/null && break` cannot
  # tell "ref already taken" apart from any OTHER update-ref failure (read-only refs dir, full
  # disk, corrupt packed-refs) -- both give rc=128, so the old retry loop spun on n forever on a
  # persistent failure, silently, with nothing printed. Capture stderr instead and only retry when
  # git itself says the ref already exists; any other failure is fatal, with git's own message and
  # a bounded attempt count so a persistent-but-unanticipated failure can never spin unbounded.
  local zero_oid
  zero_oid="$(printf '0%.0s' $(seq 1 ${#commit}))"
  local n=1 ref max_attempts=1000 update_err
  while true; do
    ref="refs/mikrob/ckpt/$card/$n"
    update_err="$(git -C "$wt" update-ref "$ref" "$commit" "$zero_oid" 2>&1)" && break
    case "$update_err" in
      *"reference already exists"*) ;;
      *) echo "$update_err" >&2; exit 1 ;;
    esac
    n=$((n + 1))
    [ "$n" -le "$max_attempts" ] || die 1 "update-ref: $max_attempts attempts, all claimed -- giving up"
  done

  # Wire the write (card 0c03aa06, RedHat finding on 295ae6a3): the ref above is the authoritative
  # checkpoint; this row is what lets gate-closure-check.py's _checkpoint_coverage actually find it.
  # Best-effort and non-fatal -- $DB missing (e.g. a test fixture, or MARVEEN_DB pointed elsewhere)
  # must not fail a checkpoint that otherwise succeeded; the git ref is still the source of truth.
  if [ -f "$DB" ]; then
    sqlite3 "$DB" "INSERT INTO card_checkpoints (card_id, n, sha, head_sha, agent, created_at)
      VALUES ('$card', (SELECT COALESCE(MAX(n), 0) + 1 FROM card_checkpoints WHERE card_id = '$card'),
              '$commit', '$head', '$agent', strftime('%s', 'now'));" 2>/dev/null || true
  fi

  echo "$ref $commit"
}

# sweep_checkpoints -- delete refs/mikrob/ckpt/<card>/* for cards done > N days (card F1.1.2).
# Usage: sweep_checkpoints [--dry-run] [--older-than-days N]
sweep_checkpoints() {
  local dry_run=0 older_days=14
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry_run=1; shift ;;
      --older-than-days) older_days="${2:-}"; shift 2 ;;
      *) die 2 "usage: agent-checkpoint.sh --sweep [--dry-run] [--older-than-days N]" ;;
    esac
  done
  case "$older_days" in ''|*[!0-9]*) die 2 "--older-than-days must be a positive integer (got: $older_days)" ;; esac
  # F1 (card 0c03aa06, Cybered 31713): the un-capped value fed into date-arithmetic wraps for a
  # mistyped or injected huge threshold -- measured: 1000000000000000 and 213503982334601 both
  # delete a card's refs done minutes ago, not just astronomically large inputs. 36500 days
  # (100 years) is far past any real retention need, so anything above it is rejected outright
  # rather than trusted to stay negative.
  # F1b (Cybered 31725): the numeric comparison below runs $((10#$older_days)) FIRST, and that is
  # 64-bit signed arithmetic -- a digit string at or above 2^63 wraps to a small or negative number
  # BEFORE the -gt 36500 check ever sees it, sailing under the cap (measured: 9223372036854775808
  # and 18446744073709551615 both still delete a done-today card's refs). Bound the STRING LENGTH
  # before any arithmetic touches it at all: 36500 is 5 digits, so 6+ digits is already over cap,
  # no wrap can hide behind a comparison that never runs.
  case "$older_days" in ??????*) die 2 "--older-than-days too large (max 36500, got: $older_days)" ;; esac
  [ "$((10#$older_days))" -gt 36500 ] && die 2 "--older-than-days too large (max 36500, got: $older_days)"

  [ -f "$DB" ] || die 1 "DB not found: $DB (set MARVEEN_DB to override)"

  local cutoff=$(( $(date +%s) - (10#$older_days) * 86400 ))
  local card_ids
  card_ids="$(sqlite3 "$DB" "SELECT id FROM kanban_cards WHERE status='done' AND updated_at < $cutoff" 2>&1)" \
    || die 1 "sqlite3 query failed: $card_ids"

  local deleted=0 listed=0
  while IFS= read -r card; do
    [ -z "$card" ] && continue
    local refs
    refs="$(git -C "$MAIN" for-each-ref "refs/mikrob/ckpt/$card/" --format='%(refname)' 2>/dev/null)"
    [ -z "$refs" ] && continue
    while IFS= read -r ref; do
      [ -z "$ref" ] && continue
      if [ "$dry_run" -eq 1 ]; then
        echo "would delete: $ref (card $card)"
        listed=$((listed + 1))
      else
        git -C "$MAIN" update-ref -d "$ref"
        echo "deleted: $ref"
        deleted=$((deleted + 1))
      fi
    done <<< "$refs"
  done <<< "$card_ids"

  if [ "$dry_run" -eq 1 ]; then
    echo "sweep: dry-run complete, $listed ref(s) would be deleted (cards done > ${older_days}d)"
  else
    echo "sweep: $deleted ref(s) deleted (cards done > ${older_days}d)"
  fi
}

if [ "${1:-}" = "--selftest" ]; then
  fail=0
  ok() { echo "  ok   $1"; }
  no() { echo "  FAIL $1"; fail=1; }

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  TEST_MAIN="$tmp/main"
  TEST_ROOT="$tmp/worktrees"

  git init -q -b develop "$TEST_MAIN"
  git -C "$TEST_MAIN" config user.email t@t
  git -C "$TEST_MAIN" config user.name t
  git -C "$TEST_MAIN" config commit.gpgsign false
  echo base > "$TEST_MAIN/notes.txt"
  git -C "$TEST_MAIN" add notes.txt
  git -C "$TEST_MAIN" commit -qm base

  ORIGIN="$tmp/origin.git"
  git init -q --bare -b develop "$ORIGIN"
  git -C "$TEST_MAIN" remote add origin "$ORIGIN"
  git -C "$TEST_MAIN" push -q origin develop
  git -C "$TEST_MAIN" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop

  run() { MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" "$@"; }

  # 1. worktree path that does not resolve (never created) -> refuse, exit 3, never touches MAIN.
  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef12 2>&1)"; then
    no "expected refusal for a non-existent worktree, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "never falling back"; then
      ok "non-existent worktree path is refused (exit 3), never falls back to the shared clone"
    else
      no "expected exit 3 with the fallback-refusal message, got rc=$rc out=$out"
    fi
  fi

  # 1b. 3rd-arg override = MARVEEN_MAIN itself, a symlink to it, and "MARVEEN_MAIN/." -- all three
  # must be refused with no checkpoint ref created (card 9aee65a7, CYBERED GO 33001 on 06334c7d).
  refs_before_main="$(git -C "$TEST_MAIN" for-each-ref 'refs/mikrob/ckpt/deadbeef05/' | wc -l)"

  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef05 "$TEST_MAIN" 2>&1)"; then
    no "expected refusal when the 3rd arg is MARVEEN_MAIN itself, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "shared clone"; then
      ok "3rd-arg override = MARVEEN_MAIN itself is refused (exit 3)"
    else
      no "expected exit 3 with a shared-clone refusal message, got rc=$rc out=$out"
    fi
  fi

  symlink_to_main="$tmp/symlink-to-main"
  ln -s "$TEST_MAIN" "$symlink_to_main"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef05 "$symlink_to_main" 2>&1)"; then
    no "expected refusal when the 3rd arg is a symlink to MARVEEN_MAIN, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "shared clone"; then
      ok "3rd-arg override = a symlink to MARVEEN_MAIN is refused (exit 3)"
    else
      no "expected exit 3 with a shared-clone refusal message for the symlink case, got rc=$rc out=$out"
    fi
  fi

  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef05 "$TEST_MAIN/." 2>&1)"; then
    no "expected refusal when the 3rd arg is MARVEEN_MAIN/., got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "shared clone"; then
      ok "3rd-arg override = MARVEEN_MAIN/. is refused (exit 3)"
    else
      no "expected exit 3 with a shared-clone refusal message for MARVEEN_MAIN/., got rc=$rc out=$out"
    fi
  fi

  # 1c. CYBERED NO-GO 40327: a SUBDIRECTORY of MARVEEN_MAIN, and a symlink to that subdirectory,
  # must ALSO be refused -- these are the exact two rows the regression let through (git prints
  # --git-dir absolute but --git-common-dir relative from inside a subdirectory, so the raw-string
  # compare never matched there). A mutant that reverts to the raw-string compare must turn these red.
  main_subdir="$TEST_MAIN/a-subdir"
  mkdir -p "$main_subdir"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef05 "$main_subdir" 2>&1)"; then
    no "expected refusal when the 3rd arg is a SUBDIRECTORY of MARVEEN_MAIN, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "shared clone"; then
      ok "3rd-arg override = a subdirectory of MARVEEN_MAIN is refused (exit 3, CYBERED NO-GO 40327)"
    else
      no "expected exit 3 with a shared-clone refusal message for the subdirectory case, got rc=$rc out=$out"
    fi
  fi

  symlink_to_main_subdir="$tmp/symlink-to-main-subdir"
  ln -s "$main_subdir" "$symlink_to_main_subdir"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef05 "$symlink_to_main_subdir" 2>&1)"; then
    no "expected refusal when the 3rd arg is a symlink to a subdirectory of MARVEEN_MAIN, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "shared clone"; then
      ok "3rd-arg override = a symlink to a subdirectory of MARVEEN_MAIN is refused (exit 3, CYBERED NO-GO 40327)"
    else
      no "expected exit 3 with a shared-clone refusal message for the symlink-to-subdirectory case, got rc=$rc out=$out"
    fi
  fi

  refs_after_main="$(git -C "$TEST_MAIN" for-each-ref 'refs/mikrob/ckpt/deadbeef05/' | wc -l)"
  [ "$refs_before_main" = "$refs_after_main" ] && [ "$refs_after_main" = 0 ] \
    && ok "no checkpoint ref was created for any of the five shared-clone refusals" \
    || no "expected 0 checkpoint refs for deadbeef05 (shared-clone refusals must leave no trace), got $refs_after_main"

  # Now create the real worktree via the sibling script, same env.
  run_wt() { MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$HERE/agent-worktree-marveen.sh" "$@"; }
  run_wt testagent >/dev/null
  WT="$TEST_ROOT/testagent"

  # An UNRELATED, pre-existing stash entry first (committed to the stash and the working tree
  # cleaned again), so "stash list untouched" has something real to prove without `git stash
  # push` later sweeping away the very staged/modified state the checkpoint is supposed to catch
  # (stash push reverts staged + unstaged tracked changes to HEAD by default).
  echo stashme > "$WT/stash-source.txt"
  git -C "$WT" add stash-source.txt
  git -C "$WT" stash push -q -m "selftest stash"

  # Seed real, varied worktree state: a staged file, an unstaged modification, an untracked file.
  echo staged > "$WT/staged.txt"
  git -C "$WT" add staged.txt
  echo modified >> "$WT/notes.txt"
  echo untracked > "$WT/untracked.txt"

  real_index="$(git -C "$WT" rev-parse --git-path index)"
  before_index_hash="$(sha256sum "$real_index" | awk '{print $1}')"
  before_head="$(git -C "$WT" rev-parse HEAD)"
  before_branch="$(git -C "$WT" rev-parse --abbrev-ref HEAD)"
  before_stash="$(git -C "$WT" stash list)"
  before_status="$(git -C "$WT" status --porcelain)"

  out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" testagent cafebabe01)"
  ref="$(echo "$out" | awk '{print $1}')"
  sha="$(echo "$out" | awk '{print $2}')"

  after_index_hash="$(sha256sum "$real_index" | awk '{print $1}')"
  after_head="$(git -C "$WT" rev-parse HEAD)"
  after_branch="$(git -C "$WT" rev-parse --abbrev-ref HEAD)"
  after_stash="$(git -C "$WT" stash list)"
  after_status="$(git -C "$WT" status --porcelain)"

  [ "$ref" = "refs/mikrob/ckpt/cafebabe01/1" ] && ok "first checkpoint for a card is numbered /1" \
    || no "expected refs/mikrob/ckpt/cafebabe01/1, got $ref"

  git -C "$WT" cat-file -e "$sha" 2>/dev/null && ok "checkpoint commit object exists" \
    || no "checkpoint commit $sha does not exist"

  [ "$(git -C "$WT" rev-parse "$sha^")" = "$before_head" ] \
    && ok "checkpoint commit's parent is HEAD (-p HEAD pin)" \
    || no "checkpoint parent should be pre-checkpoint HEAD $before_head, got $(git -C "$WT" rev-parse "$sha^" 2>&1)"

  [ "$before_index_hash" = "$after_index_hash" ] && ok "real index file untouched (byte-identical)" \
    || no "index file CHANGED: $before_index_hash -> $after_index_hash"
  [ "$before_head" = "$after_head" ] && ok "HEAD untouched" || no "HEAD changed: $before_head -> $after_head"
  [ "$before_branch" = "$after_branch" ] && ok "current branch untouched" || no "branch changed: $before_branch -> $after_branch"
  [ "$before_stash" = "$after_stash" ] && ok "stash list untouched" || no "stash list changed"
  [ "$before_status" = "$after_status" ] && ok "working-tree status untouched" || no "working-tree status changed"

  # Checkpointed tree contains the staged + unstaged + untracked changes (the point of the
  # snapshot), proven by reading the commit's tree, not by re-deriving from the live worktree.
  tree_files="$(git -C "$WT" ls-tree -r --name-only "$sha")"
  if echo "$tree_files" | grep -qx staged.txt && echo "$tree_files" | grep -qx untracked.txt \
    && git -C "$WT" show "$sha:notes.txt" | grep -q modified; then
    ok "checkpoint tree captures staged + unstaged + untracked changes"
  else
    no "checkpoint tree missing expected files: $tree_files"
  fi

  # An explicit 3rd-arg worktree path that is a NORMAL (non-shared-clone) worktree still works
  # (card 9aee65a7 Kesz-ha: the new guard must not catch the legitimate case).
  if out3="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" testagent cafebabe02 "$WT" 2>&1)"; then
    ref3="$(echo "$out3" | awk '{print $1}')"
    [ "$ref3" = "refs/mikrob/ckpt/cafebabe02/1" ] \
      && ok "an explicit 3rd-arg worktree path (a normal, non-shared-clone worktree) still works" \
      || no "expected refs/mikrob/ckpt/cafebabe02/1 for an explicit normal worktree override, got $ref3"
  else
    no "an explicit 3rd-arg worktree path (normal worktree) was refused: $out3"
  fi

  # A second checkpoint for the SAME card gets the NEXT number, not a collision.
  out2="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" testagent cafebabe01)"
  ref2="$(echo "$out2" | awk '{print $1}')"
  [ "$ref2" = "refs/mikrob/ckpt/cafebabe01/2" ] && ok "a second checkpoint for the same card is numbered /2" \
    || no "expected refs/mikrob/ckpt/cafebabe01/2, got $ref2"

  # M1 (card 6ff6d1dc): >=4 concurrent checkpoints for the SAME card must end with that many
  # DISTINCT ref numbers -- fails on the pre-fix (Gate-SHA 6858f2bbf) check-then-act version, and
  # on a mutant that drops the old-value argument from update-ref, because two racing runs can
  # then read the same free n and the second silently overwrites the first instead of being
  # refused.
  run_wt concuragent >/dev/null
  conc_out="$(mktemp -d)"
  conc_pids=()
  for i in 1 2 3 4 5 6; do
    ( MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" concuragent deadc0de01 \
        >"$conc_out/$i.out" 2>"$conc_out/$i.err" ) &
    conc_pids+=("$!")
  done
  for p in "${conc_pids[@]}"; do wait "$p" || true; done
  conc_refs="$(cat "$conc_out"/*.out 2>/dev/null | awk '{print $1}' | sort -u | wc -l)"
  [ "$conc_refs" = 6 ] && ok "6 concurrent checkpoints for the same card produce 6 distinct refs (no collision)" \
    || no "expected 6 distinct refs from 6 concurrent runs, got $conc_refs ($(cat "$conc_out"/*.out 2>/dev/null | awk '{print $1}' | sort | tr '\n' ' '))"
  rm -rf "$conc_out"

  # L1 leak case (QA 28269 / Cybersec 28270, card 6ff6d1dc fix round): a forced mid-run failure
  # must leave 0 temp index files in TMPDIR -- the EXIT trap's whole point over the old RETURN
  # trap, which a mutant reverting it back would silently break. Forced via commit-tree failing
  # on "no git identity anywhere" (rc=128): a dedicated fixture with NO [user] section at all --
  # not even its own bootstrap commit goes through `git commit` (which would need an identity) --
  # built with write-tree + commit-tree, author/committer supplied only as env for that one call,
  # never written to config. The worktree's own per-worktree identity (agent-worktree-marveen.sh
  # sets one) is unset too, and HOME/the author/committer env vars are isolated for the actual
  # call under test so no ambient identity can leak in and make the failure flaky.
  failmain="$tmp/failmain"
  git init -q -b develop "$failmain"
  echo base > "$failmain/notes.txt"
  git -C "$failmain" add notes.txt
  failtree0="$(git -C "$failmain" write-tree)"
  failbase="$(GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \
    git -C "$failmain" commit-tree "$failtree0" -m base)"
  git -C "$failmain" update-ref refs/heads/develop "$failbase"
  failorigin="$tmp/failorigin.git"
  git init -q --bare -b develop "$failorigin"
  git -C "$failmain" remote add origin "$failorigin"
  git -C "$failmain" push -q origin develop
  git -C "$failmain" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop

  failroot="$tmp/fail-worktrees"
  MARVEEN_MAIN="$failmain" MARVEEN_WORKTREES="$failroot" bash "$HERE/agent-worktree-marveen.sh" failagent >/dev/null
  failwt="$failroot/failagent"
  git -C "$failwt" config --worktree --unset user.name
  git -C "$failwt" config --worktree --unset user.email

  failtmpdir="$tmp/forced-fail-tmpdir"
  mkdir -p "$failtmpdir" "$tmp/emptyhome"
  if out="$(env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL \
      HOME="$tmp/emptyhome" TMPDIR="$failtmpdir" \
      MARVEEN_MAIN="$failmain" MARVEEN_WORKTREES="$failroot" bash "$0" failagent beefcafe03 2>&1)"; then
    no "expected the forced no-identity commit-tree failure to make the script exit non-zero, got success: $out"
  else
    leftover="$(find "$failtmpdir" -type f | wc -l)"
    [ "$leftover" = 0 ] && ok "forced mid-run failure (commit-tree, no identity, rc=128) leaves 0 temp index files in TMPDIR" \
      || no "expected 0 leaked temp index files in TMPDIR after a forced failure, found $leftover: $(find "$failtmpdir" -type f)"
  fi

  # M1 follow-up (Cybersec 28270): a PERSISTENT update-ref failure that is NOT "reference already
  # exists" (e.g. a read-only refs directory -- stands in for a full disk or bad permissions) must
  # exit promptly with git's own error, not spin retrying n forever in silence.
  run_wt roagent >/dev/null
  # Worktrees share the MAIN repo's refs dir (only HEAD/index are per-worktree) -- the read-only
  # bit has to go on $TEST_MAIN's .git/refs, not the worktree's. -R: earlier cases already created
  # refs/mikrob/ckpt/... under here, so the write permission that matters is on that subdirectory,
  # not just the top-level "refs" entry.
  chmod -R -w "$TEST_MAIN/.git/refs"
  ro_start="$(date +%s)"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" timeout 5 bash "$0" roagent facefeed04 2>"$tmp/ro.err")"; then
    chmod -R +w "$TEST_MAIN/.git/refs"
    no "expected a persistent update-ref failure (read-only refs dir) to exit non-zero, got success: $out"
  else
    ro_rc=$?
    chmod -R +w "$TEST_MAIN/.git/refs"
    ro_elapsed=$(( $(date +%s) - ro_start ))
    ro_err="$(cat "$tmp/ro.err")"
    if [ "$ro_rc" != 124 ] && [ -n "$ro_err" ] && [ "$ro_elapsed" -le 4 ]; then
      ok "persistent update-ref failure (read-only refs dir) exits non-zero promptly (${ro_elapsed}s), stderr non-empty"
    else
      no "expected a prompt (<=4s, not a 124 timeout) non-zero exit with stderr, got rc=$ro_rc elapsed=${ro_elapsed}s stderr=$ro_err"
    fi
  fi

  # --- forgery binding + DB write wiring (card 0c03aa06, RedHat finding on 295ae6a3) -------------
  ckptdb="$tmp/ckpt-claudeclaw.db"
  sqlite3 "$ckptdb" "
    CREATE TABLE kanban_cards (id TEXT, assignee TEXT);
    CREATE TABLE card_checkpoints (
      card_id TEXT NOT NULL, n INTEGER NOT NULL, sha TEXT NOT NULL, head_sha TEXT NOT NULL,
      agent TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (card_id, n)
    );
    INSERT INTO kanban_cards VALUES ('deadbeef11', 'owneragent');
  "
  run_wt owneragent >/dev/null
  owner_head="$(git -C "$TEST_ROOT/owneragent" rev-parse HEAD)"

  # The card's real owner succeeds, and the row actually lands with the right columns.
  if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" MARVEEN_DB="$ckptdb" \
      bash "$0" owneragent deadbeef11)"; then
    ok "the card's own owner can checkpoint it"
  else
    no "the card's own owner was refused: $out"
  fi
  row="$(sqlite3 "$ckptdb" "SELECT card_id, head_sha, agent FROM card_checkpoints WHERE card_id = 'deadbeef11'")"
  [ "$row" = "deadbeef11|$owner_head|owneragent" ] \
    && ok "the write actually lands in card_checkpoints, with the real HEAD and agent" \
    || no "expected deadbeef11|$owner_head|owneragent in card_checkpoints, got: $row"

  # An impostor (a different agent than the card's assignee) is refused, BEFORE anything is
  # created: no new git ref, no new row -- a refused forgery must leave no trace.
  run_wt impostoragent >/dev/null
  refs_before="$(git -C "$TEST_MAIN" for-each-ref 'refs/mikrob/ckpt/deadbeef11/' | wc -l)"
  rows_before="$(sqlite3 "$ckptdb" "SELECT COUNT(*) FROM card_checkpoints WHERE card_id = 'deadbeef11'")"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" MARVEEN_DB="$ckptdb" \
      bash "$0" impostoragent deadbeef11 2>&1)"; then
    no "an impostor agent was NOT refused: $out"
  else
    printf '%s' "$out" | grep -q "forgery binding" \
      && ok "an agent that is not the card's assignee is refused, with the forgery-binding message" \
      || no "refused, but not with the expected forgery-binding message: $out"
  fi
  refs_after="$(git -C "$TEST_MAIN" for-each-ref 'refs/mikrob/ckpt/deadbeef11/' | wc -l)"
  rows_after="$(sqlite3 "$ckptdb" "SELECT COUNT(*) FROM card_checkpoints WHERE card_id = 'deadbeef11'")"
  [ "$refs_before" = "$refs_after" ] && ok "a refused forgery creates no new checkpoint ref" \
    || no "refs/mikrob/ckpt/deadbeef11/ grew from $refs_before to $refs_after after a refused forgery"
  [ "$rows_before" = "$rows_after" ] && ok "a refused forgery writes no new row" \
    || no "card_checkpoints rows for deadbeef11 grew from $rows_before to $rows_after after a refused forgery"

  # Control: an UNKNOWN card (no kanban_cards row at all) is ambiguous, not provably forged, so the
  # fail-open posture lets it through -- same posture as _checkpoint_coverage's own count==0 case.
  if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" MARVEEN_DB="$ckptdb" \
      bash "$0" owneragent deadbeef09)"; then
    ok "a card with no kanban_cards row at all fails open (ambiguous, not refused)"
  else
    no "an unknown card should fail open, not be refused: $out"
  fi

  # --- sweep selftest (card 1778f6ac F1.1.2) ---
  sweep_db="$tmp/sweep.db"
  sqlite3 "$sweep_db" "
    CREATE TABLE kanban_cards (id TEXT, status TEXT, updated_at INTEGER);
    INSERT INTO kanban_cards VALUES ('oldcard01', 'done', $(( $(date +%s) - 2*86400 )));
    INSERT INTO kanban_cards VALUES ('opencard2', 'in_progress', $(( $(date +%s) )));
  "
  sweep_head="$(git -C "$TEST_MAIN" rev-parse HEAD)"
  git -C "$TEST_MAIN" update-ref "refs/mikrob/ckpt/oldcard01/1" "$sweep_head"
  git -C "$TEST_MAIN" update-ref "refs/mikrob/ckpt/opencard2/1" "$sweep_head"

  dry_out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_DB="$sweep_db" bash "$0" --sweep --dry-run --older-than-days 1 2>&1)"
  echo "$dry_out" | grep -q "oldcard01" \
    && ok "sweep --dry-run lists old card's ref" \
    || no "sweep --dry-run missing old card: $dry_out"
  echo "$dry_out" | grep -q "opencard2" \
    && no "sweep --dry-run listed open card's ref (should not): $dry_out" \
    || ok "sweep --dry-run skipped open card"

  # F2 (card 0c03aa06, Cybered 31713): a dry-run that ALSO deletes (e.g. a `git update-ref -d`
  # mutant dropped next to the "would delete:" echo) previously stayed green, since nothing
  # checked the ref still existed after a dry-run -- only the printed text was asserted.
  if git -C "$TEST_MAIN" rev-parse --verify "refs/mikrob/ckpt/oldcard01/1" >/dev/null 2>&1; then
    ok "sweep --dry-run did not actually delete the old card's ref"
  else
    no "sweep --dry-run deleted a ref it should have only listed"
  fi

  MARVEEN_MAIN="$TEST_MAIN" MARVEEN_DB="$sweep_db" bash "$0" --sweep --older-than-days 1 >/dev/null
  if git -C "$TEST_MAIN" rev-parse --verify "refs/mikrob/ckpt/oldcard01/1" >/dev/null 2>&1; then
    no "old card's ref still exists after sweep"
  else
    ok "old card's refs removed after sweep"
  fi
  if git -C "$TEST_MAIN" rev-parse --verify "refs/mikrob/ckpt/opencard2/1" >/dev/null 2>&1; then
    ok "open card's ref kept after sweep"
  else
    no "open card's ref was deleted (should not)"
  fi

  # Huge --older-than-days (card 0c03aa06, WhiteHat2 finding on 295ae6a3; Cybered 31713 F1 delta).
  # The OLD pin used 999999999: a cutoff built from it goes deeply NEGATIVE under plain 64-bit
  # arithmetic, so it behaved identically whether or not a cap existed (vacuous -- it could never
  # go red). Measured: values like 1000000000000000 and 213503982334601 DO make the pre-fix
  # (uncapped) formula wrap and delete a just-done card's refs. The fix is a hard cap (36500 days,
  # 100 years) rather than trusting the arithmetic to stay negative, so EVERY value past the cap is
  # now rejected outright -- including the old 999999999 pin itself.
  huge_db="$tmp/huge-sweep.db"
  sqlite3 "$huge_db" "
    CREATE TABLE kanban_cards (id TEXT, status TEXT, updated_at INTEGER);
    INSERT INTO kanban_cards VALUES ('donetoday1', 'done', $(date +%s));
  "
  git -C "$TEST_MAIN" update-ref "refs/mikrob/ckpt/donetoday1/1" "$sweep_head"

  # At the cap (accepted): still correctly deletes nothing of a card done today.
  if huge_out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_DB="$huge_db" bash "$0" --sweep --dry-run --older-than-days 36500 2>&1)"; then
    printf '%s' "$huge_out" | grep -q "donetoday1" \
      && no "--older-than-days 36500 (at cap) dry-run would delete a card done TODAY: $huge_out" \
      || ok "--older-than-days 36500 (at cap) deletes nothing of a card done today"
  else
    no "--older-than-days 36500 (at cap) should be ACCEPTED, got refused: $huge_out"
  fi
  if git -C "$TEST_MAIN" rev-parse --verify "refs/mikrob/ckpt/donetoday1/1" >/dev/null 2>&1; then
    ok "--older-than-days 36500 (at cap) dry-run did not actually delete the today card's ref"
  else
    no "--older-than-days 36500 (at cap) dry-run deleted a ref it should have only listed"
  fi

  # Past the cap (rejected outright): the old vacuous pin (999999999) plus the two values that
  # measurably delete today's refs on the uncapped base.
  # F1b (Cybered 31725): 9223372036854775808 (2^63) and 18446744073709551615 (2^64-1) both wrap
  # the OLD bare-arithmetic cap check to a small/negative number and sailed under it -- the
  # string-length bound above must reject them before any arithmetic runs.
  for _huge_days in 999999999 1000000000000000 213503982334601 9223372036854775808 18446744073709551615 18446744073709551616; do
    if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_DB="$huge_db" bash "$0" --sweep --dry-run --older-than-days "$_huge_days" 2>&1)"; then
      no "--older-than-days $_huge_days should have been rejected (cap 36500), got: $out"
    else
      printf '%s' "$out" | grep -q "too large" \
        && ok "--older-than-days $_huge_days is rejected (cap 36500)" \
        || no "--older-than-days $_huge_days refused, but not with the cap message: $out"
    fi
    if git -C "$TEST_MAIN" rev-parse --verify "refs/mikrob/ckpt/donetoday1/1" >/dev/null 2>&1; then
      ok "--older-than-days $_huge_days: today card's ref untouched after rejection"
    else
      no "--older-than-days $_huge_days: today card's ref is gone after a refused sweep"
    fi
  done

  # L3 (same card): a leading-zero value must not hit bash's octal arithmetic (base-10 pin).
  if MARVEEN_MAIN="$TEST_MAIN" MARVEEN_DB="$huge_db" bash "$0" --sweep --dry-run --older-than-days 08 >/dev/null 2>&1; then
    ok "--older-than-days 08 (leading zero) is accepted, not an octal arithmetic error"
  else
    no "--older-than-days 08 (leading zero) failed -- likely bash octal arithmetic"
  fi

  # --- LOW-2/LOW-1 (card f3dc1e58, CYBERED GO 40028 + CYBERED NO-GO 40327): the resolve step -----
  # --- now uses cd -P/pwd -P (shell builtins), not an external realpath binary -- so a hostile ---
  # --- PATH entry for realpath/cd/pwd must have ZERO effect, both on the refuse-on-missing path --
  # --- (still exit 3) and on a LYING stub that would have fooled the old realpath-based resolve. -
  fake_bin="$tmp/fake-coreutils-bin"
  mkdir -p "$fake_bin"
  run_wt rpagent >/dev/null
  rp_n=0
  for variant in realpath-exit1 realpath-exit127 realpath-lies cd-lies pwd-lies; do
    rp_n=$((rp_n + 1))
    rm -f "$fake_bin"/*
    case "$variant" in
      realpath-exit1)   printf '#!/bin/sh\nexit 1\n' > "$fake_bin/realpath" ;;
      realpath-exit127) printf '#!/bin/sh\nexit 127\n' > "$fake_bin/realpath" ;;
      # A LYING realpath that "succeeds" and echoes back an attacker-chosen path (the old TOCTOU
      # hole, 29/60 wrong-tree under this exact shape) -- must be dead code now, never invoked.
      realpath-lies)    printf '#!/bin/sh\necho "%s"\nexit 0\n' "$TEST_MAIN" > "$fake_bin/realpath" ;;
      # cd/pwd are shell BUILTINS: a same-named PATH executable is never reached by a bare `cd`/
      # `pwd` call (no `command`/absolute-path override anywhere in this script), so these two
      # "lying" binaries must have no effect at all -- proving the fix is structural, not a
      # naming convention that happens to not collide today.
      cd-lies)           printf '#!/bin/sh\necho "%s"\nexit 0\n' "$TEST_MAIN" > "$fake_bin/cd" ;;
      pwd-lies)          printf '#!/bin/sh\necho "%s"\nexit 0\n' "$TEST_MAIN" > "$fake_bin/pwd" ;;
    esac
    chmod +x "$fake_bin"/* 2>/dev/null || true
    # None of realpath/cd/pwd on PATH can affect the resolve any more (realpath is unused dead
    # code; cd/pwd are builtins the script invokes bare, never looked up on PATH) -- every variant
    # must succeed exactly as if the hostile binary were not there at all.
    if out="$(PATH="$fake_bin:$PATH" MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" rpagent "deadbeef0$rp_n" 2>&1)"; then
      ok "hostile PATH stub ($variant) has no effect, checkpoint succeeds against the real worktree: $out"
    else
      rc=$?
      no "hostile PATH stub ($variant) wrongly affected the resolve, expected success, got refused rc=$rc: $out"
    fi
  done
  rm -f "$fake_bin"/*

  # --- LOW-1, round 2 (card 553a2f05, CYBERED GO 40339): an EXPORTED BASH FUNCTION named cd/pwd,
  # not just a PATH binary, reopens the TOCTOU, since bash checks functions BEFORE builtins for a
  # bare (non-`command`) call -- cybered measured 30/60 wrong-tree with a lying exported `pwd`
  # function and the pre-`builtin`-keyword script. `builtin cd -P`/`builtin pwd -P` force bash
  # straight to the builtin, skipping any same-named function.
  run_wt funcagent >/dev/null
  FUNCWT="$TEST_ROOT/funcagent"
  echo func-marker > "$FUNCWT/func-marker.txt"
  git -C "$FUNCWT" add func-marker.txt
  func_fail=0
  func_card_n=0
  for func_variant in pwd cd; do
    func_card_n=$((func_card_n + 1))
    unset -f pwd cd 2>/dev/null || true
    if [ "$func_variant" = pwd ]; then
      # A lying pwd: always reports the SHARED CLONE's path, regardless of actual cwd. The value
      # is baked in NOW (unescaped $TEST_MAIN, resolved by this shell before eval runs) since the
      # function body is exported as text and the checkpoint script runs with `set -u` -- an
      # unexported variable referenced inside it would be an unbound-variable error, not a lie.
      eval "pwd() { echo '$TEST_MAIN'; }"
      export -f pwd
    else
      # A lying cd: claims success but never actually changes directory (no-op).
      eval "cd() { return 0; }"
      export -f cd
    fi
    if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" funcagent "deadbeef1$func_card_n" "$FUNCWT" 2>&1)"; then
      sha="$(echo "$out" | awk '{print $2}')"
      if git -C "$TEST_MAIN" cat-file -e "$sha:func-marker.txt" 2>/dev/null; then
        ok "exported $func_variant function: checkpoint correctly captures the WORKTREE (builtin wins, LOW-1 round 2 fixed)"
      else
        no "exported $func_variant function: checkpoint tree is WRONG (missing func-marker.txt -- TOCTOU reopened)"
        func_fail=1
      fi
    else
      no "exported $func_variant function: wrongly refused (expected success against a real worktree): $out"
      func_fail=1
    fi
    unset -f pwd cd 2>/dev/null || true
  done

  # --- LOW-2 (card 553a2f05, CYBERED GO 40339): a plain directory that EXISTS but has NO git ------
  # --- structure at all (not even a standalone repo) must refuse with exit 3 -- the ------------
  # --- git-rev-parse-fails branch specifically, distinct from the cd-P-fails branch above and ---
  # --- the shared-clone-identity-match branch below (mutant N13: this exit code was unpinned). --
  plain_non_git_dir="$tmp/plain-non-git-dir"
  mkdir -p "$plain_non_git_dir"
  if out="$(MARVEEN_MAIN="$TEST_MAIN" bash "$0" testagent deadbeef06 "$plain_non_git_dir" 2>&1)"; then
    no "plain non-git directory: expected refusal, got success: $out"
  else
    rc=$?
    if [ "$rc" = 3 ] && printf '%s' "$out" | grep -q "run agent-worktree-marveen.sh" \
      && ! printf '%s' "$out" | grep -q "cd -P failed"; then
      ok "plain non-git directory: refused with exit 3 via the git-rev-parse-fails branch (LOW-2, CYBERED GO 40339)"
    else
      no "plain non-git directory: expected exit 3 via the git-rev-parse-fails branch (not cd-P-fails), got rc=$rc out=$out"
    fi
  fi

  # --- ISMERETLEN (card 553a2f05, CYBERED GO 40339): git older than 2.31 does not support ---------
  # --- --path-format -- the script must FAIL CLOSED (not silently misbehave) when that flag is ---
  # --- rejected. Proves the EXISTING `if ! git_dir=... || ! git_common_dir=...` check already ----
  # --- catches this (both rev-parse calls fail the same way an unsupported flag would fail), -----
  # --- no code change needed -- this test exists to PIN that fact, not to fix a gap. -------------
  old_git_bin="$tmp/old-git-bin"
  mkdir -p "$old_git_bin"
  real_git_path="$(command -v git)"
  cat > "$old_git_bin/git" <<EOF
#!/bin/sh
for arg in "\$@"; do
  case "\$arg" in
    --path-format=*) echo "error: unknown option \`path-format='" >&2; exit 129 ;;
  esac
done
exec "$real_git_path" "\$@"
EOF
  chmod +x "$old_git_bin/git"
  if out="$(PATH="$old_git_bin:$PATH" MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" testagent deadbeef07 "$WT" 2>&1)"; then
    no "git without --path-format support (simulated pre-2.31): expected a fail-closed refusal, got success: $out"
  else
    rc=$?
    [ "$rc" = 3 ] \
      && ok "git without --path-format support (simulated pre-2.31): fails closed (exit 3), no silent misbehavior" \
      || no "git without --path-format support: expected exit 3, got rc=$rc: $out"
  fi

  # --- LOW-1 (card f3dc1e58, CYBERED GO 40028): TOCTOU -- a symlink repointed between the -------
  # --- identity check and the actual git operations must NEVER make the checkpoint actually ----
  # --- read through the shared clone, in either direction (never silent, never a wrong tree). --
  run_wt flipagent >/dev/null
  FLIPWT="$TEST_ROOT/flipagent"
  echo flipmarker > "$FLIPWT/flip-marker.txt"
  git -C "$FLIPWT" add flip-marker.txt
  flip_link="$tmp/flip-link"
  ln -sfn "$FLIPWT" "$flip_link"
  flip_stop="$tmp/flip-stop"
  rm -f "$flip_stop"
  (
    while [ ! -f "$flip_stop" ]; do
      ln -sfn "$TEST_MAIN" "$flip_link" 2>/dev/null
      ln -sfn "$FLIPWT" "$flip_link" 2>/dev/null
    done
  ) &
  flipper_pid=$!

  flip_wrong_tree=0
  flip_runs=60
  for i in $(seq 1 "$flip_runs"); do
    if out="$(MARVEEN_MAIN="$TEST_MAIN" MARVEEN_WORKTREES="$TEST_ROOT" bash "$0" flipagent deadbeef1234 "$flip_link" 2>/dev/null)"; then
      sha="$(echo "$out" | awk '{print $2}')"
      # A genuine checkpoint of the worktree ALWAYS contains flip-marker.txt (the shared clone
      # never does). If the TOCTOU bug ever let a run snapshot the shared clone through the
      # flipped link, this file would be missing from that commit's tree.
      git -C "$TEST_MAIN" cat-file -e "$sha:flip-marker.txt" 2>/dev/null || flip_wrong_tree=$((flip_wrong_tree + 1))
    fi
  done
  touch "$flip_stop"
  kill "$flipper_pid" 2>/dev/null || true
  wait "$flipper_pid" 2>/dev/null || true
  rm -f "$flip_link" 2>/dev/null || true

  [ "$flip_wrong_tree" = 0 ] \
    && ok "TOCTOU flip-loop: $flip_runs runs through a repointing symlink, 0 snapshotted the shared clone" \
    || no "TOCTOU flip-loop: $flip_wrong_tree/$flip_runs run(s) snapshotted the WRONG tree (shared clone, not the worktree)"

  if [ "$fail" -eq 0 ]; then echo "selftest: PASS"; else echo "selftest: FAIL"; fi
  exit "$fail"
fi

if [ "${1:-}" = "--sweep" ]; then
  shift
  sweep_checkpoints "$@"
  exit 0
fi

[ $# -eq 2 ] || [ $# -eq 3 ] || die 2 "usage: agent-checkpoint.sh <agent> <cardId> [worktreePath]  |  agent-checkpoint.sh --selftest  |  agent-checkpoint.sh --sweep [--dry-run] [--older-than-days N]"
agent_checkpoint "$1" "$2" "${3:-}"
