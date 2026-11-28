#!/usr/bin/env bash
# agent-worktree-marveen.sh -- give a fleet agent its OWN git worktree of the marveen repo itself
# (card dc185b52, MikroB's reversed decision komment 14285, after Cybersec's live-reproduced
# TOCTOU NO-GO on the branch-only attempt, komment 14284). Generalizes the ALREADY-PROVEN CleanCore
# pattern (store/agent-worktree.sh) to marveen's own self-hosted repo.
#
# WHY THE EARLIER BRANCH-ONLY FIX (store/agent-branch.sh / agent-branch-land.sh, now RETIRED) WAS
# NOT ENOUGH. That approach ran `git checkout` on the ONE shared working directory every agent's
# ordinary Read/Edit/Write tool calls also target. Its dirty-tree guard only refused when the tree
# was ALREADY dirty at the moment of the checkout call -- it could not see a DIFFERENT agent's
# in-flight Read-old-content -> (thinking) -> Write-new-content sequence, because that agent never
# calls agent-branch.sh at all; it just uses Read/Edit/Write like every agent does by default.
# Cybersec reproduced this live: a checkout landing in the ~1-second window between another agent's
# Read and Write silently swapped the file content under that agent's feet, with NO git error --
# the victim's next Write then overwrote a DIFFERENT branch's real, already-committed content with
# stale data, and a subsequent commit buried that loss with no conflict marker anywhere. A branch
# switch on a tree that other tools can write into at any moment cannot be made safe by a dirty
# check taken at one instant; the tree itself has to stop being shared.
#
# A WORKTREE CLOSES THIS STRUCTURALLY, not by discipline: each worktree has its OWN index AND its
# own checked-out files on disk. Nothing here ever runs `git checkout` against the path any OTHER
# agent's tools might be reading or writing -- there is no shared mutable ground left to race.
#
# HOOKS: deliberately NOT isolated per-worktree here (unlike CleanCore's agent-worktree.sh, which
# gives each worktree its own core.hooksPath). marveen's real git hooks are its pre-push guards
# (.git/hooks/pre-push.d/: no-force-push-protected, no-dashboard-token-in-push) -- security controls
# that must apply to EVERY agent's push uniformly. Worktrees share .git/hooks with the main clone by
# default, which is exactly what we want here; do not add per-worktree hooksPath isolation without
# re-checking that those guards still fire everywhere.
#
# marveen has no npm workspaces (flat single-package repo, checked via package.json) -- unlike
# CleanCore, only the root node_modules is involved, no per-package pass. That single entry used to
# be a directory symlink into the shared clone; card 0b23ec28 makes a REAL directory available
# instead (store/agent-worktree-deps.sh) and this script can create one directly with
# MARVEEN_WORKTREE_REAL_DEPS=1. See the node_modules block near the end for why the link is the
# enabler and why the switch is opt-in rather than a sweep.
#
# Usage:
#   agent-worktree-marveen.sh <agent>                    # create (or top up) the agent's worktree
#   agent-worktree-marveen.sh <agent> --path             # print the path and exit (for scripting)
#   agent-worktree-marveen.sh <agent> --card <cardId>              # per-CARD worktree (card F1,
#   agent-worktree-marveen.sh <agent> --card <cardId> --path       # cd3e577b): branch card/<cardId>
#                                                                   # off origin/<default>, own
#                                                                   # worktree keyed by card id, not
#                                                                   # by agent -- so a card's commits
#                                                                   # can never ride along in a
#                                                                   # DIFFERENT card's landing (the
#                                                                   # 1cdac111/c40385b1 class). <agent>
#                                                                   # is still required (attribution
#                                                                   # only, not part of the path).
#
# Env overrides (tests only -- production uses the real marveen checkout):
#   MARVEEN_MAIN         default /home/neon/marveen
#   MARVEEN_WORKTREES    default /home/neon/marveen-agent-worktrees
#
# Exit: 0 ok | 2 bad usage | 3 setup failed
set -euo pipefail

# shellcheck source=./worktree-on-create.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/worktree-on-create.sh"

MAIN="${MARVEEN_MAIN:-/home/neon/marveen}"
ROOT="${MARVEEN_WORKTREES:-/home/neon/marveen-agent-worktrees}"

die() { echo "agent-worktree-marveen.sh: $2" >&2; exit "$1"; }

AGENT="${1:-}"
[ -n "$AGENT" ] || die 2 "usage: agent-worktree-marveen.sh <agent> [--path | --card <cardId> [--path]]"
case "$AGENT" in
  # Same restriction as agent-worktree.sh / the retired agent-branch.sh, for the same reason: the
  # name becomes both a directory and a branch, and a case-only difference must never resolve two
  # agents to one tree on a filesystem that could be case-insensitive.
  *[!a-z0-9-]*|-*|'') die 2 "agent name must match [a-z0-9-]+ (got: $AGENT)" ;;
esac
shift

CARD=""
PATH_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --path) PATH_ONLY=1 ;;
    --card) shift; CARD="${1:-}"; [ -n "$CARD" ] || die 2 "--card needs a card id" ;;
    --card=*) CARD="${1#--card=}" ;;
    *) die 2 "unknown option: $1" ;;
  esac
  shift
done

if [ -n "$CARD" ]; then
  # Same shape self-advance-pickup.sh already validates card ids with -- kept identical on purpose
  # so the two tools never disagree about what a valid card id looks like.
  case "$CARD" in *[!0-9a-f]*|'') die 2 "card id must be hex (got: $CARD)" ;; esac
  [ "${#CARD}" -ge 6 ] || die 2 "card id too short (got: $CARD)"
  TREE="$ROOT/card/$CARD"
  BRANCH="card/$CARD"
else
  TREE="$ROOT/$AGENT"
  BRANCH="agent/${AGENT}/work"
fi

[ -d "$MAIN/.git" ] || die 3 "no marveen clone at $MAIN (set MARVEEN_MAIN)"

DEFAULT_BRANCH="$(git -C "$MAIN" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's@^origin/@@')"
[ -n "$DEFAULT_BRANCH" ] || DEFAULT_BRANCH="develop"

if [ "$PATH_ONLY" = "1" ]; then echo "$TREE"; exit 0; fi

git -C "$MAIN" fetch origin "$DEFAULT_BRANCH" --quiet || die 3 "could not fetch origin/$DEFAULT_BRANCH"

# RedHat NO-GO 16276, B2a (cd3e577b's own plan-grilling mitigation, never implemented until now):
# picking up a CARD worktree is also the moment the agent is moving off its shared agent/<agent>/
# work branch for this card -- if that branch has commits that never landed, they go quiet unless
# something says so here. Report-only (never blocks the new card-worktree, never touches the old
# branch): the agent/<agent>/work landing path is unchanged and still owns getting them in.
if [ -n "$CARD" ] && git -C "$MAIN" show-ref --verify --quiet "refs/heads/agent/$AGENT/work"; then
  orphan_log="$(git -C "$MAIN" log --no-merges --format='%h %s' "origin/$DEFAULT_BRANCH..agent/$AGENT/work" 2>/dev/null || true)"
  if [ -n "$orphan_log" ]; then
    echo "WARNING: agent/$AGENT/work has unlanded commit(s) not yet on origin/$DEFAULT_BRANCH:"
    echo "$orphan_log" | sed 's/^/  /'
    echo "  (land with: marveen-land.sh $AGENT -- this card-worktree pickup does not touch that branch)"
  fi
fi

mkdir -p "$ROOT" "$ROOT/.worktree-create-locks"

# F-2 + F-3 fix (card c16cd98e, F6.2 follow-up; F-2's shape corrected after CYBERSEC NO-GO 39444 /
# CYBERED NO-GO 39445 on be3b70680). Two bugs in the "already present?" check this block used to be:
#   F-2: `[ -e "$TREE/.git" ]` alone cannot tell "fully created, hook ran" apart from "git worktree
#   add succeeded, then this script got killed before project_worktree_on_create ever ran" -- the
#   NEXT call saw the same `.git` and treated it as done, so an interrupted hook was silently
#   accepted as present forever. worktree_on_create_is_complete now answers this with an
#   IN-PROGRESS SENTINEL rather than a completion marker (absent = complete, not absent =
#   incomplete) -- see worktree-on-create.sh's own header for why the first (marker) shape was
#   itself a live-data-loss regression, and the dirty-tree refusal just below for the other half
#   of the fix.
#   F-3: the whole create-or-reuse decision was a read (`[ -e ... ]`) followed much later by a
#   write (`git worktree add`), with no lock between them -- two concurrent callers for the same
#   brand-new $TREE both see "not present" and both race `git worktree add`, and whichever loses
#   gets a raw git fatal error instead of a clean create-or-reuse outcome.
# A flock scoped to this $BRANCH serializes the whole decision+create+hook sequence per tree: only
# one caller evaluates "present and complete?" and acts on the answer at a time, and the flock is
# held by the process, so a killed caller releases it automatically for the next one to recover.
LOCK_FILE="$ROOT/.worktree-create-locks/$(printf '%s' "$BRANCH" | tr '/' '_').lock"
exec 9>"$LOCK_FILE"
flock -w 120 9 || die 3 "could not acquire the worktree-create lock for $BRANCH within 120s"

if [ -e "$TREE/.git" ] && worktree_on_create_is_complete "$TREE"; then
  echo "worktree already present: $TREE ($(git -C "$TREE" rev-parse --abbrev-ref HEAD))"
else
  if [ -e "$TREE/.git" ]; then
    # F-2 recovery, CORRECTED (CYBERSEC NO-GO 39444 / CYBERED NO-GO 39445 on be3b70680): reaching
    # this branch now means worktree-on-create.sh's in-progress sentinel is still present -- the
    # hook machinery genuinely started and never reached a successful return. A tree this function
    # was never called for at all (every pre-this-card worktree) never had a sentinel and takes
    # the "already present" branch above instead, untouched.
    #
    # Even a genuine interruption is never force-removed while dirty: it may be sitting on real
    # uncommitted/untracked work from whoever last had it open, and guessing that is safe to
    # discard is exactly the failure both gates measured (176 live worktrees, 0 with the old
    # marker, 7 dirty -- that measurement predates this correction, but the same shape of mistake
    # applies to a genuinely-interrupted tree too). Refuse loudly instead of removing.
    # F-2 fix (CYBERSEC NO-GO 39450 on 26523bf9b, LOW): the previous shape read the git status
    # OUTPUT only -- a FAILED `git status --porcelain` (corrupt index, broken worktree metadata)
    # prints nothing on stdout, same as a genuinely clean tree, and `[ -n "" ]` is false either
    # way. Captured output and exit status separately: a nonzero rc is refused on its own, never
    # silently folded into "clean -> safe to auto-remove".
    status_rc=0
    status_out="$(git -C "$TREE" status --porcelain 2>/dev/null)" || status_rc=$?
    if [ "$status_rc" -ne 0 ]; then
      die 3 "worktree at $TREE has an interrupted on_create hook AND \`git status\` itself failed (rc=$status_rc -- corrupt index or broken worktree metadata); refusing to treat an unreadable status as clean, resolve by hand, then re-run"
    fi
    if [ -n "$status_out" ]; then
      die 3 "worktree at $TREE has an interrupted on_create hook AND uncommitted/untracked changes -- refusing to auto-remove; resolve by hand (commit/stash the work, or confirm nothing valuable remains and remove it yourself), then re-run"
    fi
    echo "worktree at $TREE exists but never completed its on_create hook (interrupted earlier run) -- recovering"
    git -C "$MAIN" worktree remove --force "$TREE" >/dev/null 2>&1 || true
  fi
  # NOT --force, no rm -rf: an occupied path fails loudly instead of silently deleting someone's work.
  # Try creating a NEW branch first (the common case); fall back to an existing local branch (a
  # worktree that was removed with `git worktree remove` but whose branch survived).
  # `set -e` is active (line 57), so every git check that may legitimately fail here goes through
  # an `if`/`||` list -- never a bare statement -- or its failure would abort the whole script
  # instead of reaching the fallback/rollback logic below.
  branch_preexisted=0
  if git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH"; then branch_preexisted=1; fi
  add_rc=0
  add_err="$(git -C "$MAIN" worktree add "$TREE" -b "$BRANCH" "origin/$DEFAULT_BRANCH" 2>&1)" || add_rc=$?
  if [ "$add_rc" -ne 0 ]; then
    # Card abd4970c (F4.2.1): `git worktree add -b` can create the BRANCH ref successfully and
    # still fail the worktree-population step right after it (measured: an occupied target
    # directory reproduces this every time -- git prints "branch 'X' set up to track..." THEN
    # "fatal: ... already exists", exit 128). A dangling branch left behind here is invisible
    # until the NEXT create attempt silently reuses it via the fallback below, as if it were the
    # legitimate "survived a worktree remove" case, carrying whatever half-initialized state this
    # failed attempt left on it. Only ever delete it when THIS call is what just created it
    # (branch_preexisted=0) -- a branch that already existed before this call is the real survivor
    # case the fallback exists for, and must never be touched.
    if [ "$branch_preexisted" = "0" ] && git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH"; then
      git -C "$MAIN" branch -D "$BRANCH" >/dev/null 2>&1 || true
    fi
    fallback_err="$(git -C "$MAIN" worktree add "$TREE" "$BRANCH" 2>&1)" \
      || die 3 "could not create the worktree at $TREE -- git said:"$'\n'"$add_err"$'\n'"$fallback_err"
    # Card 018c85d3 (F4.2.1 follow-up): the fallback above just re-attached a SURVIVOR branch (one
    # that already existed before this call -- branch_preexisted=1, the "worktree remove left the
    # branch behind" case). That branch's base can be arbitrarily old: origin/$DEFAULT_BRANCH may
    # have moved on since it was created, and the fallback has no reason to notice. Warn explicitly
    # instead of silently handing back a worktree built on a stale base -- this is informational
    # only (never blocks the pickup), since an actively-developed card is EXPECTED to be behind the
    # latest origin tip until it rebases.
    if [ "$branch_preexisted" = "1" ] && ! git -C "$MAIN" merge-base --is-ancestor "origin/$DEFAULT_BRANCH" "$BRANCH"; then
      echo "WARNING: $BRANCH is behind origin/$DEFAULT_BRANCH (branched from an older base) -- consider rebasing before building on it."
    fi
  fi
  echo "created $TREE on $BRANCH"

  # F6.2 (card 60e5a40e): run the project's configured on_create hook, fail-closed. Only reached
  # on a FRESH creation (this whole block is the "else" of the "worktree already present AND
  # complete" check above), never on a reuse of an already-complete worktree -- the card's own
  # acceptance criterion ("once per new worktree, not on reuse") is a structural consequence of
  # where this call sits, not a separate flag to maintain.
  if ! project_worktree_on_create "marveen" "$MAIN" "$TREE" "$branch_preexisted" "$BRANCH"; then
    die 3 "on_create hook failed for $TREE (see above) -- worktree removed"
  fi
fi

# GIT IDENTITY ISOLATION (card 3adca529, mirrors the hooksPath isolation above on the mopsion
# side (store/agent-worktree.sh, card 420ef7b4) -- same `extensions.worktreeConfig` + `git config
# --worktree` mechanism, applied to `user.name`/`user.email` instead of `core.hooksPath`). Without
# this, every worktree shared the ONE [user] section in $MAIN/.git/config: any agent's `git config
# user.name` call (or a stale/shared default) rewrote the author seen by every OTHER agent's NEXT
# commit in ANY worktree, because `git config` with no --worktree/--local/--global flag writes to
# the repository config, and worktrees share that file unless extensions.worktreeConfig splits it.
# Measured: the shared [user] held user.name=s (not even an agent name) with extensions.worktreeConfig
# unset, and landed commits on agent/backend/work and agent/fullstack/work carried author "s",
# "fleet-agent-unattributed", or "MikroB" instead of the owning agent -- see DECISIONS.md for the
# since-when measurement. Idempotent: re-running this on an existing worktree just re-asserts the
# same two keys, matching the top-up shape of every other block in this script.
#
# Card 64d9aa19: the identity-config writes below (`git config --worktree`) and the node_modules
# symlink check-and-create block right after them run unconditionally on EVERY call, including the
# "already present" reuse branch above -- they used to run AFTER the unlock, so two concurrent
# callers for the SAME card both raced `git config --worktree` on the SAME
# $TREE/.git/worktrees/<card>/config.worktree file (git's own config write takes a lock file next
# to it; the loser failed with "could not lock config file ...: File exists", set -e aborted the
# whole script, measured rc=255, 2/15 then 4/40 standalone runs) -- and, once that race is closed,
# both callers reach the node_modules block together and race its own check-then-act `ln -s`
# instead (TOCTOU: both see "not a symlink yet", the loser's `ln -s` gets "Already exists", QA
# gate finding on this card's first round, 2/185 runs). The REAL fix is keeping the lock held
# through BOTH blocks, not just the config writes -- moving the unlock up without covering
# node_modules only swaps which of the two races fires, exactly what the first round of this fix
# did by mistake (unlock was left at its original position, CYBERSEC NO-GO on this card). Same
# per-$BRANCH (per-card) lock extended over both blocks, no new lock needed.
git -C "$MAIN" config extensions.worktreeConfig true
git -C "$TREE" config --worktree user.name "$AGENT"
git -C "$TREE" config --worktree user.email "${AGENT}@marveen.local"

# node_modules (card 0b23ec28, extended to --card mode by card cf678d23). A directory symlink
# here is the enabler behind the 9dc0fba8 class: `cd $TREE/node_modules && rm -rf ../src` resolves
# `..` inside the MAIN clone, because cd lands the process in the resolved directory.
# store/agent-worktree-deps.sh replaces the link with a REAL directory, which is the only shape
# where `..` cannot leave the worktree -- per-entry symlinks only move the exit one level deeper
# (318 packages, 318 doors). agent-worktree-deps.sh now has a --card mode (cf678d23), so this
# applies identically to card worktrees.
#
# THE SLOW STEP LIVES THERE, NOT HERE, and the new shape is OPT-IN for now. This script is called
# idempotently from dispatch paths as a cheap "make sure the worktree exists"; a ~1GB copy inside it
# would change the latency of every agent bootstrap. And flipping 15 live worktrees at once is a
# sweep across other agents' in-flight work -- the rollout is meant to be deliberate, one tree at a
# time (plan-grilling verdict, card 0b23ec28). Set MARVEEN_WORKTREE_REAL_DEPS=1 to get the real
# directory at creation time.
if [ -L "$TREE/node_modules" ]; then
  if [ -n "$CARD" ]; then
    echo "node_modules: symlink -> $MAIN/node_modules (SHARED with every worktree; \`bash store/agent-worktree-deps.sh --card $CARD\` makes it real)"
  else
    echo "node_modules: symlink -> $MAIN/node_modules (SHARED with every worktree; \`bash store/agent-worktree-deps.sh $AGENT\` makes it real)"
  fi
elif [ -d "$TREE/node_modules" ]; then
  echo "node_modules: real directory -- no shared-ground symlink here"
elif [ "${MARVEEN_WORKTREE_REAL_DEPS:-0}" = "1" ]; then
  if [ -n "$CARD" ]; then
    bash "$MAIN/store/agent-worktree-deps.sh" --card "$CARD" || die 3 "could not populate node_modules"
  else
    bash "$MAIN/store/agent-worktree-deps.sh" "$AGENT" || die 3 "could not populate node_modules"
  fi
else
  ln -s "$MAIN/node_modules" "$TREE/node_modules"
  if [ -n "$CARD" ]; then
    echo "node_modules: linked from $MAIN/node_modules (shared; run \`bash store/agent-worktree-deps.sh --card $CARD\` to make it a real directory)"
  else
    echo "node_modules: linked from $MAIN/node_modules (shared; run \`bash store/agent-worktree-deps.sh $AGENT\` to make it a real directory)"
  fi
fi

flock -u 9

echo "path:   $TREE"
echo "branch: $(git -C "$TREE" rev-parse --abbrev-ref HEAD) @ $(git -C "$TREE" rev-parse --short HEAD)"
echo "index:  $(git -C "$TREE" rev-parse --git-dir)/index   (own index -- peer commits/checkouts cannot reach it)"
echo "identity: $(git -C "$TREE" config --worktree user.name) <$(git -C "$TREE" config --worktree user.email)>   (own worktree identity -- isolated from the shared [user] section)"
