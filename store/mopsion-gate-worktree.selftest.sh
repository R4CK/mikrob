#!/usr/bin/env bash
# Self-test for store/mopsion-gate-worktree.sh's COLLISION and OWNERSHIP rules (card a7da80d6).
#
# Run: bash store/mopsion-gate-worktree.selftest.sh
# Exit: 0 = all pass, 1 = a failure.
#
# THE DEFECT: the worktree path was card+sha only, so two gates reviewing the same card at the same
# sha -- the normal case, since QA and Cybersec/Cybered gate together -- got the SAME directory, and
# `--remove` by whichever finished first killed every process whose cwd was inside and deleted the
# tree. The victim saw no error: just a suite that stopped and a checkout that was gone.
#
# HERMETIC: CLEANCORE_MAIN points at a throwaway git repo and CC_GATE_ROOT at a temp dir, so no real
# worktree, process or clone is touched. The one case that must not be faked is the kill: it uses a
# REAL sleeping process with its cwd inside the target, because "the refusal happens BEFORE the kill
# loop" is an ordering claim, and only a live process can prove ordering.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$HERE/mopsion-gate-worktree.sh"
pass=0; fail=0
ok()  { printf '  [ok ] %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  [FAIL] %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

TMP="$(mktemp -d)"
HOLDER=""
cleanup() { [ -n "$HOLDER" ] && kill -9 "$HOLDER" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT

# A throwaway "main clone" with one commit, so rev-parse --short resolves. A node_modules dir is
# required (card 45016da5): the script now refuses to link from a MAIN that has none at all.
git init -q "$TMP/main" 2>/dev/null
mkdir -p "$TMP/main/node_modules"
git -C "$TMP/main" -c user.email=t@t -c user.name=t commit -q --allow-empty -m seed 2>/dev/null
SHA="$(git -C "$TMP/main" rev-parse HEAD)"
SHORT="$(git -C "$TMP/main" rev-parse --short HEAD)"
mkdir -p "$TMP/gates"
run() { CLEANCORE_MAIN="$TMP/main" CC_GATE_ROOT="$TMP/gates" bash "$RUN" "$@"; }

# --- 1. the agent is REQUIRED -------------------------------------------------------------------
out="$(run --path card1 "$SHA" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q 'agent name is REQUIRED'; then
  ok "no agent -> exit 2, and the message names the fix"
else
  bad "a missing agent was not refused (rc=$rc)" "$out"
fi

# --- 2. TWO GATES ON THE SAME CARD+SHA GET DIFFERENT PATHS -- the whole card -------------------
a="$(run --agent qa --path card1 "$SHA" 2>&1)"
b="$(run --agent cybered --path card1 "$SHA" 2>&1)"
if [ -n "$a" ] && [ "$a" != "$b" ]; then
  ok "same card + same sha, two agents -> two different worktrees ($(basename "$a") vs $(basename "$b"))"
else
  bad "two gates still collide on one path" "qa=$a cybered=$b"
fi
# ...and the same agent asking twice gets the SAME path, or "create or top up" would break.
[ "$a" = "$(run --agent qa --path card1 "$SHA" 2>&1)" ] \
  && ok "the same agent gets a STABLE path (idempotent create/top-up still works)" \
  || bad "the path is not stable for one agent"
# The agent must actually be IN the path -- otherwise case 2 could pass by accident.
echo "$a" | grep -q -- "-qa-$SHORT" && ok "the agent segment is in the path, between card and sha" \
  || bad "the path does not carry the agent segment" "$a"

# --- 3. CC_GATE_AGENT works too, so a gate can set it once per session --------------------------
env_path="$(CLEANCORE_MAIN="$TMP/main" CC_GATE_ROOT="$TMP/gates" CC_GATE_AGENT=qa bash "$RUN" --path card1 "$SHA" 2>&1)"
[ "$env_path" = "$a" ] && ok "CC_GATE_AGENT is equivalent to --agent" || bad "env var path differs" "$env_path vs $a"

# --- 4. THE ORDERING CLAIM: a foreign tree is refused BEFORE anything is killed -----------------
victim="$TMP/gates/cc-gate-card1-cybered-$SHORT"
mkdir -p "$victim"
( cd "$victim" && exec sleep 300 ) & HOLDER=$!
sleep 0.5
out="$(run --agent qa --remove "$victim" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "not qa's worktree"; then
  ok "removing a PEER's worktree is refused (exit 2)"
else
  bad "a peer's worktree was not refused (rc=$rc)" "$out"
fi
kill -0 "$HOLDER" 2>/dev/null && ok "the peer's running process is STILL ALIVE -- the refusal precedes the kill" \
  || bad "the peer's process was killed despite the refusal"
[ -d "$victim" ] && ok "the peer's worktree still exists" || bad "the peer's worktree was deleted"

# --- 5. your OWN tree is still removable, and its strays still get stopped ----------------------
# The kill loop is a WANTED feature (orphan vite holding a port); this proves the fix narrowed it to
# your own tree rather than disabling it.
mine="$TMP/gates/cc-gate-card1-qa-$SHORT"
mkdir -p "$mine"
( cd "$mine" && exec sleep 300 ) & own=$!
sleep 0.5
out="$(run --agent qa --remove "$mine" 2>&1)"; rc=$?
[[ $rc -eq 0 ]] && ok "your own worktree is removed (exit 0)" || bad "own removal failed (rc=$rc)" "$out"
sleep 0.3
kill -0 "$own" 2>/dev/null && { bad "your own stray was NOT stopped -- the cleanup feature was lost"; kill -9 "$own" 2>/dev/null; } \
  || ok "your own stray process IS still stopped -- the orphan-vite cleanup survives"
[ -d "$mine" ] && bad "own worktree still present" || ok "your own worktree is gone"

# --- 6. --force is the deliberate escape hatch, and it is NOT the default -----------------------
other="$TMP/gates/cc-gate-card1-cybered-$SHORT"
run --agent qa --force --remove "$other" >/dev/null 2>&1; rc=$?
[[ $rc -eq 0 ]] && ok "--force removes a foreign tree deliberately" || bad "--force did not work (rc=$rc)"

# --- 7. F-1: a SUBSTRING of the path is not ownership (Cybered, card 5e4e629f) -------------------
# The layout is cc-gate-<card>-<agent>-<short>, so this tree is owned by qa. It happens to contain
# "-cybered-" as the CARD-adjacent segment, and the old `*"-$AGENT-"*` substring test handed it to
# cybered, which deleted it. Reproduced in a sandbox before the fix; this pins the refusal.
victim2="$TMP/gates/cc-gate-63f098ce-cybered-qa-deadbee"
mkdir -p "$victim2"; echo "qa's work" > "$victim2/evidence.txt"
run --agent cybered --remove "$victim2" >/dev/null 2>&1; rc=$?
[[ $rc -ne 0 ]] && ok "F-1: a peer whose NAME appears mid-path cannot remove the tree" \
  || bad "F-1: cybered removed qa's tree via the substring match"
[ -f "$victim2/evidence.txt" ] && ok "F-1: the victim's contents survived" || bad "F-1: victim contents gone"
# ...and the control that keeps that rule honest: the real owner must still be able to remove it,
# or the fix would be "refuse everything", which passes the case above while breaking the tool.
run --agent qa --remove "$victim2" >/dev/null 2>&1; rc=$?
[[ $rc -eq 0 ]] && ok "F-1 control: the real owner still removes its own legacy tree" \
  || bad "F-1 control: the owner can no longer remove its own tree (rc=$rc)"

# --- 8. the OWNER MARKER outranks the path, in both directions -----------------------------------
# The marker is the authority; the path is not. Both directions are asserted because a fix that
# only ever refuses would pass the first half.
m1="$TMP/gates/cc-gate-card9-qa-$SHORT"
mkdir -p "$m1"; echo cybered > "$m1/.cc-gate-owner"; echo x > "$m1/evidence.txt"
run --agent qa --remove "$m1" >/dev/null 2>&1; rc=$?
[[ $rc -ne 0 ]] && ok "marker beats the path: qa refused on a tree marked cybered" \
  || bad "marker ignored: qa removed a tree marked cybered"
[ -f "$m1/evidence.txt" ] && ok "marker-protected contents survived" || bad "marker-protected contents gone"
m2="$TMP/gates/cc-gate-card9-cybered-$SHORT"
mkdir -p "$m2"; echo qa > "$m2/.cc-gate-owner"
run --agent qa --remove "$m2" >/dev/null 2>&1; rc=$?
[[ $rc -eq 0 ]] && ok "marker beats the path: qa removes a tree MARKED qa despite the path" \
  || bad "marker not honoured in the permitting direction (rc=$rc)"

# --- 9. F-2: `..` cannot walk out of the gate root ------------------------------------------------
# The old containment test was a glob, and a glob's `*` spans `/`, so "$GATE_ROOT/cc-gate-x/../.."
# matched and `rm -rf` ran outside. THE TARGET IS BUILT TO PASS THE OWNERSHIP CHECK TOO -- the first
# attempt at this case did not reproduce the bug, because ownership refused it first and the
# containment hole never came into play. An escape probe has to survive every OTHER guard on the way.
outside="$TMP/outside/cc-gate-zzz-qa-dead"
mkdir -p "$outside"; echo "not a gate tree" > "$outside/important.txt"
mkdir -p "$TMP/gates/cc-gate-x"
# NOTE ON MUTATION COVERAGE, measured: this escape is caught by EITHER the resolved-root test or
# the nested test below it, so reverting only one of them leaves these two cases green and they
# read as vacuous. Reverting BOTH turns them red. The nested case further down is the one held by
# a single guard.
run --agent qa --remove "$TMP/gates/cc-gate-x/../../outside/cc-gate-zzz-qa-dead" >/dev/null 2>&1; rc=$?
[[ $rc -ne 0 ]] && ok "F-2: a .. escape is refused" || bad "F-2: rm -rf escaped the gate root"
[ -f "$outside/important.txt" ] && ok "F-2: the file outside the gate root survived" \
  || bad "F-2: a file outside the gate root was deleted"
# A NESTED path inside the gate root is refused too -- only a direct child may be removed.
mkdir -p "$TMP/gates/cc-gate-p-qa-$SHORT/inner-qa-$SHORT"
run --agent qa --remove "$TMP/gates/cc-gate-p-qa-$SHORT/inner-qa-$SHORT" >/dev/null 2>&1; rc=$?
[[ $rc -ne 0 ]] && ok "F-2: a nested path under the gate root is refused" || bad "F-2: nested path removed"

# --- 10. REAL CREATION, because every case above takes the --path branch ------------------------
# This file's cases exit before a worktree is ever built, which is exactly why it stayed green while
# the first version of the marker broke creation outright: writing the marker BEFORE
# `git worktree add` left the target non-empty and git refused. The suite caught it in a different
# file; a selftest that never creates anything cannot vouch for a script whose main job is creating.
made="card0"
out="$(run --agent testagent "$made" "$SHA" 2>&1)"; rc=$?
tree="$TMP/gates/cc-gate-$made-testagent-$SHORT"
[[ $rc -eq 0 ]] && ok "a worktree is actually CREATED (exit 0)" || bad "creation failed (rc=$rc)" "$out"
[ -e "$tree/.git" ] && ok "the created tree is a real git worktree" || bad "no .git in the created tree"
[ "$(cat "$tree/.cc-gate-owner" 2>/dev/null)" = "testagent" ] \
  && ok "creation writes the owner marker" || bad "creation did not write the owner marker"
# ...and the top-up path writes it too, which is what retires the legacy fallback without a migration.
rm -f "$tree/.cc-gate-owner"
run --agent testagent "$made" "$SHA" >/dev/null 2>&1
[ "$(cat "$tree/.cc-gate-owner" 2>/dev/null)" = "testagent" ] \
  && ok "an idempotent top-up restores the owner marker" || bad "top-up did not write the marker"

# --- 11. MAIN resolution has NO hardcoded fallback (card 45016da5) ------------------------------
# qa2's report (msg 28487): with neither env var set, the script used to fall back to a hardcoded
# path belonging to an unrelated project and silently link node_modules from the wrong repo.
run_noenv_in() { # $1 = cwd to run from, then the script's own args
  local dir="$1"; shift
  ( cd "$dir" && env -u MOPSION_MAIN -u CLEANCORE_MAIN CC_GATE_ROOT="$TMP/gates" bash "$RUN" "$@" ) 2>&1
}

# 11a. Neither env var set, and $PWD is not inside a git repo -> refuse, naming the fix. No silent
# fallback to any path, hardcoded or otherwise.
out="$(run_noenv_in "$TMP" --agent noenv --path cardnoenv "$SHA")"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q 'cannot determine MAIN'; then
  ok "no env var + not in a repo -> refuses instead of a hardcoded fallback"
else
  bad "missing MAIN was not refused as expected (rc=$rc)" "$out"
fi

# 11b. Neither env var set, but $PWD IS inside the (node_modules-having) repo -> MAIN resolves via
# --show-toplevel and a real worktree gets a full link, same as the explicit-env path (req 1: the
# invoking clone's own toplevel is a legitimate MAIN source, not just "a default to disallow").
out="$(run_noenv_in "$TMP/main" --agent cwdagent cwdcard "$SHA")"; rc=$?
cwdtree="$TMP/gates/cc-gate-cwdcard-cwdagent-$SHORT"
if [[ $rc -eq 0 ]] && [ -e "$cwdtree/.git" ]; then
  ok "no env var, cwd inside the repo -> cwd-derived MAIN creates the worktree"
else
  bad "cwd-derived MAIN did not create the worktree (rc=$rc)" "$out"
fi

# --- 12. MAIN with no node_modules at all is refused, not silently linked near-empty ------------
empty_main="$TMP/empty-main"
git init -q "$empty_main" 2>/dev/null
git -C "$empty_main" -c user.email=t@t -c user.name=t commit -q --allow-empty -m seed 2>/dev/null
empty_sha="$(git -C "$empty_main" rev-parse HEAD)"
out="$(CLEANCORE_MAIN="$empty_main" CC_GATE_ROOT="$TMP/gates" bash "$RUN" --agent qa emptycard "$empty_sha" 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no node_modules found'; then
  ok "MAIN with no node_modules anywhere is refused before linking"
else
  bad "a node_modules-less MAIN was not refused (rc=$rc)" "$out"
fi

# --- 13. a TOP-UP refuses if MAIN's identity has drifted since creation (no shared root commit) --
# Simulates qa2's actual incident (msg 28487): the worktree was fine, only a LATER top-up run
# resolved a different MAIN and would have relinked node_modules from the wrong repository.
echo "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" >"$tree/.cc-gate-main-root"
out="$(run --agent testagent "$made" "$SHA" 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no longer matches the repository'; then
  ok "a drifted MAIN-root marker refuses the top-up instead of relinking"
else
  bad "a drifted MAIN-root marker was not refused (rc=$rc)" "$out"
fi
# ...and the control: the correct, unchanged root commit still tops up cleanly.
git -C "$TMP/main" rev-list --max-parents=0 HEAD | tail -n1 >"$tree/.cc-gate-main-root"
out="$(run --agent testagent "$made" "$SHA" 2>&1)"; rc=$?
[[ $rc -eq 0 ]] && ok "control: a matching MAIN-root marker tops up without complaint" \
  || bad "control: a correct marker was wrongly refused (rc=$rc)" "$out"

echo
echo "cc-gate-worktree.selftest: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
