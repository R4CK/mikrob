import { defineConfig, configDefaults } from 'vitest/config'

// The Playwright smoke suite (tests/smoke/**) is driven by `npm run smoke`
// (playwright.config.ts), not by `vitest run`. Playwright's test() API throws
// when collected under vitest, which fails the unit gate. Keep all vitest
// defaults; only carve out the e2e directory.
//
// agents/** is gitignored, live-install-only runtime data: each role-agent's
// .claude-config symlinks into ~/.claude/external/claude-agent-sdk, so a bare
// `vitest run` on a live checkout collects the vendored SDK's example test
// suite once per agent (thousands of duplicate, unrunnable live.test.ts
// files with no DB/creds), drowning any real signal. Excluded so the suite
// stays meaningful if ever run outside the mandated worktree.
//
// store/adopted/**/evals/fixtures/** (card 931126b4): an adopted external
// skill set's eval fixtures, named *.test.js by that project's own
// convention -- not vitest tests. Collecting them fails file-level (no
// module scope, or no test suite found), noisy on any untargeted `vitest run`.
export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      // dist/** (card c2aeefa5, upstream re-decision, 2026-09-25): `tsc` compiles every
      // src/__tests__/*.test.ts into dist/__tests__/*.test.js, and vitest was collecting
      // those compiled copies too -- measured on THIS fork: dist/__tests__ already holds 785
      // compiled .test.js files from a prior build, so a bare `vitest run` here doubles the
      // suite and can read a stale compiled copy's failures as fresh ones. Upstream measured
      // the same defect on their side (888/10723 tests instead of 444/5633, 67 files RED with
      // zero real failures among them) and excluded it; adopted verbatim, same reasoning.
      'dist/**',
      'tests/smoke/**',
      'tests/browser/**',
      'agents/**',
      'store/adopted/**/evals/fixtures/**',
      // vendor/** (card 42938a74, B-wave): adopted from upstream, and the reason it was DECLINED
      // in the A-wave expired in the very merge that carries this line. That decision (card
      // 4b9688f6, comment 1877) read "the fork has no vendor/ directory (measured), so it is
      // inert here" and named this as the point to revisit if the fork ever vendored a tree.
      // The upstream merge vendors one: vendor/gmail-mcp-fork, with EIGHT *.test.ts files under
      // src/. Running a vendor's suite is a separate workflow with the vendor's own install,
      // never this one -- without this line fleet-test.sh would collect all eight.
      'vendor/**',
      // plugins/*/tests/** (Koteg 14, d7e1d611): a Claude Code mod's own tests import
      // 'claude-code/testing', which exists only under `claude plugin test` (the engine
      // supplies it); under vitest they cannot even load. This upstream merge itself adds
      // plugins/agent-state-observer/tests/observer.test.ts with exactly that import --
      // without this line fleet-test.sh would collect and fail to load it. Run instead with
      // `claude plugin test plugins/<mod>` (MODSTERMEK1005).
      'plugins/*/tests/**',
    ],
    // Runs ONCE, in the main process, before any worker starts -- unlike setupFiles below, which
    // vitest's default per-file isolation re-runs for every test file. assert-not-live-install.ts
    // reads this run's start timestamp from it to tell a marker THIS run's own suite left behind
    // mid-run from a genuinely pre-existing one (card 5dcde7d3).
    globalSetup: ['./src/__tests__/setup/record-run-start.ts'],
    // UPSTREAM-SYNC BATCH 4 (card 0b550d89): upstream's side of this hunk also carried
    // `testTimeout: 60000`, motivated by vitest 4 enforcing a 5s default that vitest 2 (this
    // fork's version, package.json "vitest": "^2.1.0") does not. NOT adopted: the two tests
    // the comment named (send-honesty-final, send-honesty-round2) already carry their own
    // explicit per-test `timeout: 60000`/`timeout: 20000` overrides (verified by grep), so the
    // motivating problem does not exist on this fork yet, and raising the GLOBAL default has a
    // real cost upstream's comment did not weigh: a genuinely hung/broken test elsewhere in the
    // suite would now wait 60s instead of vitest's shorter default before failing. Revisit if
    // this fork ever upgrades to vitest 4. Still declined in Koteg 14 (d7e1d611): same upstream
    // hunk reappeared unchanged, reasoning unchanged.
    // Hard gates, run in every worker before any test module is imported:
    //  - assert-not-live-install: refuse to run inside a live install (see that
    //    setup file's header for the 2026-07-27 incident it prevents).
    //  - assert-supported-node: refuse to run on a Node whose ABI the installed
    //    native modules were not built for, which otherwise reds out 40 files
    //    with errors that look like bugs in those files (2026-08-17).
    //  - isolate-local-llm-state: send the local-LLM scripts' state (notably the
    //    usage ledger) to a throwaway dir. assert-not-live-install keeps the suite
    //    out of the live checkout, but the state resolver deliberately points a
    //    WORKTREE back at the main install -- so without this the suite appended
    //    test rows to the production ledger (card 4c5c540c).
    //  - default-ssh-dir-seam (card 2564e877, ENROLL813 port, 2026-09-25): point
    //    MARVEEN_SSH_DIR at a scratch directory so no test can write the operator's
    //    REAL ~/.ssh/authorized_keys. Not covered by the live-install gate above:
    //    that one inspects the CHECKOUT, and ~/.ssh is HOME-scoped -- a clean
    //    worktree run leaked keys upstream (ENROLL813, 2026-09-15, upstream's own
    //    measurement: 62 real keys) and the same shape existed on this fork
    //    (bridge-enroll.test.ts JANKBRIDGE803 positive control). Declined during
    //    c2aeefa5's vitest.config.ts re-decision on purpose, to land together with
    //    the afterEach fix and the fail-closed guards below -- a seam alone is
    //    reach, not sufficiency (see the setup file's own header).
    setupFiles: [
      './src/__tests__/setup/assert-not-live-install.ts',
      './src/__tests__/setup/assert-supported-node.ts',
      './src/__tests__/setup/isolate-local-llm-state.ts',
      './src/__tests__/setup/default-ssh-dir-seam.ts',
      // CYBERSEC NO-GO 40858 F-1: decouple every egress-lock switch reader's DEFAULT switchPath
      // from the real host switch -- see the setup file's own header.
      './src/__tests__/setup/egress-lock-switch-seam.ts',
      // Card 1634bf55 (CYBERED NO-GO 37616, F-1/F-2): forces a dead KANBAN_COMMENT_API/
      // GATE_CHECK_API/journal path into every worker's process.env before any test
      // module imports, so an unstubbed land/gate selftest call site can no longer
      // reach the live dashboard or the live journal just by spreading process.env.
      './src/__tests__/setup/isolate-land-selftest-state.ts',
    ],
  },
})
