#!/usr/bin/env bash
# skill-dispatch-hint.selftest.sh -- direct unit coverage for skill_dispatch_hint() (card 2f5caa6f).
# Uses a SYNTHETIC CLAUDE.md fixture, not a real agent's, so the test pins the matching behaviour
# itself rather than today's roster -- the same reasoning card-decompose-templates.selftest.sh
# gives for testing its pure function directly instead of only through a wrapper.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./skill-dispatch-hint.sh
. "$HERE/skill-dispatch-hint.sh"

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

PASS=0
FAIL=0
check() {
  local desc="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    PASS=$((PASS+1))
  else
    FAIL=$((FAIL+1))
    echo "FAIL: $desc"
    echo "  want: $want"
    echo "  got:  $got"
  fi
}

mkdir -p "$TMPDIR/agents/fixture-agent"
cat > "$TMPDIR/agents/fixture-agent/CLAUDE.md" <<'EOF'
# Fixture Agent

## Szerep
Prose that must NOT be scanned as a skill entry.

## Core skilljeid (MikroB altal hozzarendelve)

- `engineering-standards` -- a nem-alkudhato mernoki baseline minden prod kodhoz
- `tenant-pure-domain` -- pure domain modul injektalt portokkal es tenant-scope invarians
- `threat-modeling` -- STRIDE a designra, mielott epitesz
- `karpathy-guidelines` -- KOTELEZO minden kodolasi kartyanal

## Masik szekcio
- `not-a-core-skill` -- ez a szekcion kivul all, nem szamit
EOF

hint_for() {
  MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "fixture-agent" "$1" | paste -sd, -
}

# --- a card whose text overlaps exactly one skill's description picks that one -------------------
check "matches tenant-pure-domain on 'tenant-scope' + 'domain'" \
  "$(hint_for 'Uj tenant-scope domain modul kell egy uj endpointhoz.')" \
  "tenant-pure-domain"

# --- a card matching two skills returns both, higher-overlap first -------------------------------
check "matches both threat-modeling and engineering-standards, ordered by overlap" \
  "$(hint_for 'Design STRIDE elemzes mielott epitesz, mernoki baseline is kell.')" \
  "threat-modeling,engineering-standards"

# --- unrelated prose matches nothing -------------------------------------------------------------
check "no match on unrelated prose returns nothing" \
  "$(hint_for 'Ez egy sima Telegram szoveg a reggeli napindtorohoz, semmi kozos szo.')" \
  ""

# --- a skill listed OUTSIDE the Core skilljeid section is never a candidate ----------------------
check "a skill outside the section is ignored even on a perfect keyword match" \
  "$(hint_for 'not-a-core-skill szekcion kivul all nem szamit')" \
  ""

# --- unknown agent (no CLAUDE.md) -> empty, not an error ------------------------------------------
check "unknown agent with no CLAUDE.md returns nothing, does not error" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "no-such-agent" "anything" | paste -sd, -)" \
  ""

# --- card 03d48dab (WhiteHat2 N1): path-traversal agent id must be rejected fail-closed, BEFORE
# _skill_dispatch_claude_md ever builds a path from it. A fixture OUTSIDE agents/ proves the
# traversal target exists and would have matched had the old, unvalidated code run.
mkdir -p "$TMPDIR/secret-outside"
cat > "$TMPDIR/secret-outside/CLAUDE.md" <<'EOF'
## Core skilljeid

- `tenant-pure-domain` -- pure domain modul injektalt portokkal es tenant-scope invarians
EOF
check "traversal agent id '../secret-outside' is rejected, not read" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "../secret-outside" "Uj tenant-scope domain modul kell." | paste -sd, -)" \
  ""
mkdir -p "$TMPDIR/agents/foo"
check "traversal agent id with embedded dotdot segment is rejected" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "foo/../../secret-outside" "Uj tenant-scope domain modul kell." | paste -sd, -)" \
  ""
check "uppercase/space/slash agent id is rejected (only [a-z0-9-] accepted)" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "Fixture Agent" "anything" | paste -sd, -)" \
  ""
check "legitimate hyphenated agent id is still accepted (regression)" \
  "$(hint_for 'Uj tenant-scope domain modul kell egy uj endpointhoz.')" \
  "tenant-pure-domain"

# --- card 4f47f8bb (03d48dab CYBERSEC GO F1 follow-up): the two traversal cases above both pass
# even against a mutant regex that loosens the charset -- '../secret-outside' and
# 'foo/../../secret-outside' still contain the slash, which M7 (^[a-z0-9.-]+$, dot allowed) still
# rejects; neither contains the digits/letters-only charset M8 (^[a-z0-9/-]+$, slash allowed) would
# need isolated. These two pin each character on its own, with a real target the mutant WOULD read
# if it let the agent id through -- matching the exact scenario cybersec measured: "a '..' agent
# reads the root CLAUDE.md".
cat > "$TMPDIR/CLAUDE.md" <<'EOF'
## Core skilljeid

- `tenant-pure-domain` -- pure domain modul injektalt portokkal es tenant-scope invarians
EOF
check "bare '..' agent id is rejected, not read as the root CLAUDE.md (M7 mutant: dot allowed)" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint ".." "Uj tenant-scope domain modul kell." | paste -sd, -)" \
  ""
mkdir -p "$TMPDIR/agents/a/b"
cat > "$TMPDIR/agents/a/b/CLAUDE.md" <<'EOF'
## Core skilljeid

- `tenant-pure-domain` -- pure domain modul injektalt portokkal es tenant-scope invarians
EOF
check "'a/b' agent id is rejected, not read as a nested path (M8 mutant: slash allowed)" \
  "$(MARVEEN_MAIN="$TMPDIR" skill_dispatch_hint "a/b" "Uj tenant-scope domain modul kell." | paste -sd, -)" \
  ""

# --- same input twice -> same output (determinism, the whole point of the design) -----------------
first="$(hint_for 'Design STRIDE elemzes mielott epitesz, mernoki baseline is kell.')"
second="$(hint_for 'Design STRIDE elemzes mielott epitesz, mernoki baseline is kell.')"
check "identical input yields identical output on repeat calls" "$first" "$second"

echo "skill-dispatch-hint.selftest: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
