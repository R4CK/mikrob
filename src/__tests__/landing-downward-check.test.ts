// The two landers' --selftest modes, actually run (card dfff9b37).
//
// WHY THIS FILE EXISTS. Both store/cleancore-land.sh and store/marveen-land.sh have carried a
// --selftest mode for a long time, and NOTHING ran it: no vitest suite invoked either one, so the
// cases only executed when a human typed the command. A selftest nobody runs is documentation, not
// a regression guard -- the same shape as an automation whose scheduler entry is unversioned. Card
// dfff9b37 added 24 cases to that mode (via the shared store/landing-downward-check.sh), which
// would have inherited exactly the same fate.
//
// The case COUNT is asserted, not just the PASS line. A suite that only fails when the script exits
// non-zero still passes after somebody deletes half the cases -- and deletion is the failure mode
// that matters here, because these cases exist to stop a landing, and a landing that stops nothing
// looks identical to a landing with nothing to stop.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEAD_LAND_SELFTEST_ENV as DEAD_SELFTEST_ENV } from './setup/isolate-land-selftest-state.js'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// Card 1634bf55 (CYBERED NO-GO 37616 F-3): without this, the subprocess below inherits this
// process's OWN env as-is, and kanban-comment-lib.sh's live default (http://localhost:3420)
// plus its git-common-dir token fallback can reach the real dashboard with the real token even
// from this worktree -- confirmed live (a +3-byte write to the real store/land-runs.jsonl, three
// real /api/messages posts, during a concurrent fleet-test, msg 23386 + MikroB comment 37609).
// DEAD_SELFTEST_ENV is the SAME object the global `isolate-land-selftest-state.ts` setup file
// forces into process.env for every worker; spreading it again here, unconditionally, is
// explicit defense-in-depth for this file's own nested selftest cases.

function selftest(script: string): { status: number; out: string } {
  try {
    // stderr is folded in deliberately: a sourcing failure (a missing shared lib) prints there and
    // would otherwise be invisible, leaving an empty-but-passing assertion.
    const out = execFileSync('bash', [join(REPO, 'store', script), '--selftest'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      cwd: REPO,
      env: { ...process.env, ...DEAD_SELFTEST_ENV },
    })
    return { status: 0, out }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? -1, out: String(err.stdout ?? '') + String(err.stderr ?? '') }
  }
}

const caseCount = (out: string) => Number(/selftest: (\d+) case\(s\)/.exec(out)?.[1] ?? -1)

describe.each([
  // The floors are the counts measured when this file landed, minus nothing: they are a ratchet, so
  // adding cases is free and removing one fails here. cleancore carries 23 of its own + 26 shared;
  // marveen carries 3 of its own + 26 shared.
  ['cleancore-land.sh', 42],
  ['marveen-land.sh', 29],
  // Card e3cf26d0 (WhiteHat LOW-3 on d5638d28): mopsi-land.sh has carried a --selftest mode since
  // card 7feb477b, same as the two above, and nothing ran it either -- gate agents were invoking
  // it by hand each round instead. Floor measured directly: `bash store/mopsi-land.sh --selftest`.
  ['mopsi-land.sh', 75],
])('%s --selftest', (script, floor) => {
  it('passes', { timeout: 30_000 }, () => {
    const r = selftest(script)
    expect(r.out).toContain('PASS')
    expect(r.out).not.toContain('FAIL')
    expect(r.status).toBe(0)
  })

  it(`still runs at least ${floor} cases -- deleting cases is a failure, not a cleanup`, { timeout: 30_000 }, () => {
    expect(caseCount(selftest(script).out)).toBeGreaterThanOrEqual(floor)
  })
})

// Card 46194693 F1 (Cybered NO-GO 29382): --selftest-land-lock-release existed but nothing ran it
// in vitest, so WhiteHat's three named mutants (dead-branch false&&, name-in-comment) stayed green
// in every automated run. This case makes the hook part of the suite and verifies the count so
// that removing one of its cases fails here, not silently.
describe('marveen-land.sh --selftest-land-lock-release', () => {
  it('passes all 3 cases and reports the count', { timeout: 60_000 }, () => {
    let status = 0
    let out = ''
    try {
      out = execFileSync('bash', [join(REPO, 'store', 'marveen-land.sh'), '--selftest-land-lock-release'], {
        encoding: 'utf-8',
        stdio: 'pipe',
        cwd: REPO,
        timeout: 50_000,
        env: { ...process.env, ...DEAD_SELFTEST_ENV, MARVEEN_LAND_DEVELOP_LOCK_WAIT_MAX_S: '5' },
      })
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      status = err.status ?? -1
      out = String(err.stdout ?? '') + String(err.stderr ?? '')
    }
    expect(status).toBe(0)
    expect(out).toContain('PASS')
    expect(out).not.toContain('FAIL')
    // Floor on the case count: a mutant that removes a case leaves rc=0 but drops the number.
    const m = /selftest-land-lock-release: (\d+) case\(s\)/.exec(out)
    expect(m).not.toBeNull()
    expect(Number(m?.[1] ?? 0)).toBeGreaterThanOrEqual(3)
  })
})

// Card 6ec8e9d8 delta (WhiteHat2 NO-GO 30647, M3): --selftest-land-batch existed but, same as
// --selftest-land-lock-release before card 46194693, nothing ran it in vitest -- a mutant could
// delete or break one of its 9 cases (H1/M1-M4/L1-L2/A2-A5 pins, several of them real-git-fixture
// and real-signal regression tests) and no automated run would notice. Runs real git fixtures,
// a tiny stub HTTP server and a genuine SIGTERM to a child process, so it is slower than the other
// selftest hooks here -- the timeout is generous on purpose.
describe('marveen-land.sh --selftest-land-batch', () => {
  it('passes all cases and reports a floor count', { timeout: 180_000 }, () => {
    let status = 0
    let out = ''
    try {
      out = execFileSync('bash', [join(REPO, 'store', 'marveen-land.sh'), '--selftest-land-batch'], {
        encoding: 'utf-8',
        stdio: 'pipe',
        cwd: REPO,
        timeout: 170_000,
        env: { ...process.env, ...DEAD_SELFTEST_ENV },
      })
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      status = err.status ?? -1
      out = String(err.stdout ?? '') + String(err.stderr ?? '')
    }
    expect(status).toBe(0)
    expect(out).toContain('PASS')
    // A bare `not.toContain('FAIL')` would false-positive on this file's own case descriptions
    // (e.g. case G's "g3 (FAILING)" prose) -- a reported failure always starts its own line with
    // the two-space-indented "  FAIL " marker, so anchor on that instead.
    expect(out).not.toMatch(/^ {2}FAIL /m)
    // Floor on the case count: a mutant that deletes a case leaves rc=0 but drops the number.
    const m = /selftest-land-batch: (\d+) case\(s\)/.exec(out)
    expect(m).not.toBeNull()
    expect(Number(m?.[1] ?? 0)).toBeGreaterThanOrEqual(9)
  })
})

describe('the shared downward-check cases run from BOTH landers, not just one', () => {
  // The point of putting them in store/landing-downward-check.sh was that the two landers cannot
  // end up testing different things about the same code. If one lander stops sourcing the lib, its
  // count drops back to its own cases and this notices -- the count floors above would not, on
  // their own, prove the SHARED block ran in each.
  it('both counts include the shared block', { timeout: 300_000 }, () => {
    // Card 3731c807, RedHat 16619 N2: runs BOTH landers' full --selftest in sequence, and under
    // concurrent-suite load that measured 5988ms once -- over vitest's 5000ms default -- while
    // logically still green (the --selftest runs themselves exited 0 well under 60s). A timing
    // flake on a correctness assertion is strictly worse than a slow test: it looks like a real
    // regression under exactly the CPU-contention conditions rule 17 already documents.
    //
    // Card b50fc883: 30_000 itself started timing out (1171s concurrent fleet-test run,
    // landing-downward-check.test.ts the only failure, 1 failed / 57309 passed) -- the case
    // count for each lander's --selftest has grown since 30s was set (card 3731c807), and this
    // test runs BOTH in sequence. The sibling --selftest-land-batch test below (line 111) budgets
    // 180_000 for ONE such run; measured here, alone but under REAL incidental concurrent load
    // (two other agents' own fleet-test.sh/marveen-land.sh runs were active on the same box at
    // measurement time -- confirmed via `ps aux`), this test itself already took 170.26s, leaving
    // under 10s of margin against a 180_000 budget for a TWO-lander run -- not safe. Raised to
    // 300_000 instead, giving real headroom over the measured 170s rather than matching the
    // one-lander sibling's number by assumption. The `selftest()` helper above sets no execSync
    // timeout of its own (unbounded subprocess), so this outer vitest timeout was always the only
    // limit in play -- there is no smaller inner timeout to also raise.
    const cc = caseCount(selftest('cleancore-land.sh').out)
    const mv = caseCount(selftest('marveen-land.sh').out)
    // 49 since card 22835648 round 4 (Cybered NO-GO 28967) added 4 more selftest cases (the
    // --cache-path/--worktree-path MIKROB_LAND_CACHE/CLEANCORE_LAND_CACHE and MOPSION_WORKTREES/
    // CLEANCORE_WORKTREES precedence pins) -- again mopsion-land.sh's own env-compat reads, not
    // part of the shared downward-check lib.
    // 45 since card 22835648 B2 added 4 new selftest cases (the --main-path MOPSION_MAIN/
    // CLEANCORE_MAIN precedence pin) -- mopsion-land.sh's own env-compat read, not part of the
    // shared downward-check lib, so it does not touch marveen-land.sh's own count.
    // 41 since card d8207630 added 4 new selftest cases (vacuum + mopsion-land.sh own-block);
    // 37 before that since card 79311937 added two migration_number_check cases (a real-git-fixture regression
    // test for the deleted-migration false-collision bug) to cleancore-land.sh's own block -- a
    // mopsion-only concept (migration numbering), not part of the shared downward-check lib, so it
    // does not touch marveen-land.sh's own count. It was 35 after card 5136cf80's nine bundle-guard
    // cases (F-1/F-2), 27 after 3bfb133e's four fmt_bad_files cases, 23 before that after
    // edf9c837's seven pick_branch cases. This constant tracks ONE lander's own block, so it moves
    // whenever that block does -- the assertion it feeds is about the SHARED block being identical
    // in both, and lowering it to make an edit fit would delete exactly that guarantee.
    //
    // marveen-land.sh's own-case constant moved 34 -> 36 AND cc's floor moved 49 -> 51 with card
    // 2ba008f2 round 3 (WhiteHat2 probe on origin/develop: the --actor mikrob land-guard bypass
    // still worked during a session outage): the SAME two new cases (bypass refused while the
    // outage marker is active, and an OFF switch still lands normally during an outage) were
    // added to BOTH marveen-land.sh's own block AND mopsion-land.sh's own block (cleancore-land.sh
    // is the symlink to it) -- unlike every other bump in this history, this one touches both
    // landers' own blocks symmetrically, since the fix itself is duplicated (not shared-lib) code.
    //
    // marveen-land.sh's own-case constant moved 3 -> 7 with card cd3e577b (F1 per-card
    // worktree/branch: card_designated_gates_agree + --card/--all gate-requirement cases), then
    // 7 -> 10 with card 3731c807 (cd3e577b follow-up: the acquire_land_lock call-site pin, the
    // behavioral flock-release case, and the Designated: unknown-sentinel case), then
    // 10 -> 14 with card 5d9731cd (FIFO ticket queue for the develop lock: atomic parallel
    // ticket-sequencing, ordering-follows-ticket-order + mutation check, and the land_one
    // call-site pin on the new wait-loop condition), then 14 -> 20 with card 81c6fbb5
    // (5d9731cd follow-up: recycled-pid/pid-0 reaping red-then-green pairs, the seq-reset floor
    // red-then-green pair, and the two T1 ticket-cleanup pins + two T1 reap-call mutation
    // checks), then 20 -> 25 with the same card's re-gate round (CYBERSEC NO-GO 28862: the N1
    // stray-file floor-scan crash, the N2 zero-padded-pid and N3 legacy-ticket reaping pairs,
    // the Q3 fd-close call-site pin, and the N4 independent-field-parse pin), then 25 -> 27 with
    // card 1ce1059a (81c6fbb5 round 2 residual, Q1b: the land_lock_take_ticket write-before-
    // release ordering pin plus its reorder-mutant-caught case) -- all touch marveen-land.sh's
    // own --selftest block only, not the shared lib or cleancore-land.sh's own. Then 27 -> 33
    // with card 07f1fe6e (9d1ee327 follow-up: the six HUP/INT group-kill parity cases) --
    // marveen-only own-block cases again, cleancore-land.sh untouched.
    //
    // cc's floor moves 41 -> 45 with card 22835648 B2 (the --main-path MOPSION_MAIN/
    // CLEANCORE_MAIN precedence pin, 4 cases) -- mopsion-land.sh's own env-compat read, not part
    // of the shared downward-check lib, so it does not touch marveen-land.sh's own count. Then
    // 45 -> 49 with card 22835648 round 4 (Cybered NO-GO 28967 fix: Mopsi bridge precedence +
    // Python env reads, 4 more cases) -- same category, mopsion-land.sh's own block only.
    //
    // mv's own-case constant moved 33 -> 34 with card 78339a8a (the LANDING_DOWNWARD_CHECK leak
    // fix: one new case in marveen-land-run-fg-killable.selftest.sh, folded into marveen-land.sh's
    // own --selftest total the same way the HUP/INT cases above were) -- marveen-only own-block,
    // cleancore-land.sh untouched, same category as every other bump in this comment history.
    // cc 51 -> 54 and mv 36 -> 39 with card 2ba008f2 round 4 (CYBERSEC NO-GO 32558 F1:
    // _session_outage_active's python3 crash polarity): the SAME 3 new cases (outage-check
    // python3 crashing with exit 1/137/139 must refuse the --actor mikrob bypass) were added to
    // BOTH marveen-land.sh's own block AND mopsion-land.sh's own block, same symmetric-duplicated-
    // code pattern round 3 established two bumps above.
    //
    // mv's own-case constant moves 39 -> 40 with card 8ca1f91d (Cybered NO-GO LOW, comment
    // 33127, mutants L10/L11): one new grep-pin case ("both downward_check call sites export
    // DOWNWARD_CHECK_REPO") asserting on marveen-land.sh's own source text, not a stubbed
    // function call. Lives in marveen-land.sh's own block, not the shared lib, because only it
    // wires DOWNWARD_CHECK_REPO at all -- cleancore/mopsion/mopsi have no Szotasz/marveen
    // upstream remote to confirm ancestry against, same asymmetric-by-design reasoning
    // _upstream_ancestor_commits_only's own header gives. cc's own-case constant is untouched by
    // this card (cleancore-land.sh not in its diff) -- only the shared lib (+17 cases: the
    // 404-card-ref fold-in mechanism, its CYBERSEC2/CYBERED hardening rounds, and the real-git
    // ancestry/shadow-ref cases) and marveen's own block (+1, above) moved.
    //
    // mv's own-case constant moves 40 -> 41 with card 44a0c98e (orphaned 07f1fe6e delta: M1 rfk
    // exit-capture, L1 KILL comment fix, L2 group-HUP pin): one new selftest case
    // (run_orphan_probe_group) in marveen-land-run-fg-killable.selftest.sh, folded into
    // marveen-land.sh's own --selftest total the same way as every other bump above --
    // marveen-only own-block, cleancore-land.sh untouched.
    //
    // mv's own-case constant moves 41 -> 43 with card 0589b2d6 (land-priority fleet-lock wait
    // 900s -> 1800s, name the lock holder on timeout): two new selftest cases pinning
    // fleet_test_refusal_label()'s LOCK-TIMEOUT labelling (rc=3 case, rc=1 no-op case) --
    // marveen-only own-block (this function only exists in marveen-land.sh, it names
    // fleet-test.sh's own precondition-refusal exit code in the land notice), cleancore-land.sh
    // untouched.
    expect(cc).toBeGreaterThan(54) // 54 = cleancore-land.sh's own cases
    expect(mv).toBeGreaterThan(43) // 43 = marveen-land.sh's own cases
    expect(cc - 54).toBe(mv - 43) // the same shared block, in both
  })
})
