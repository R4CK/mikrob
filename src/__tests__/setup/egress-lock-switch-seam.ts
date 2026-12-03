// GLOBAL SUITE SEAM (CYBERSEC NO-GO 40858, F-1): checkAllowlistTrust/readTrustedAllowlistFile
// (egress-allowlist-trust.ts), ownerAllowedDomains/quarantineReaderDomains (agent-scaffold.ts),
// readLastHistoryEntry/readHistoryEntryBytes/checkEgressAllowlistBaseline
// (egress-allowlist-baseline.ts) and the hook's loadRuntimeAllowlist (egress-gate.mjs) all
// default their switchPath parameter to this seam's value instead of the real production
// constant, UNLESS a caller passes its own switchPath explicitly -- same "scoped, not blanket"
// shape as default-ssh-dir-seam.ts below it in this directory. NOT process.env (B-2, CYBERED
// NO-GO 40728/40752, CYBERSEC NO-GO 40641/40648/40858): an agent cannot flip this by exporting a
// variable into its own environment, because nothing in production code ever reads it -- only
// the setter each module exports, called here and from egress-allowlist-os-lock-trust.test.ts's
// own beforeEach (which explicitly wants the REAL production default, not this seam, because
// pinning that real default's behavior is that file's whole job).
//
// Before this seam, 3 unrelated TS test files (egress-allowlist-selfedit,
// quarantine-allowlist-render, prompt-injection-defense) plus 1 wiring test called these readers
// only through their DEFAULT switchPath, with no override at all -- so whenever Peti's real
// apply puts the switch file at /etc/marveen/egress-lock-enabled, every one of those tests'
// non-root fixtures would start failing the trust check and going red (measured by cybersec2's
// NO-GO 40858: a simulated switch-present run turned 30 of 310 vitest tests red). A single
// global default, scoped like the ssh seam, closes all of them from one place instead of one
// override per call site.
//
// Imports ONLY the tiny, dependency-free state module (egress-lock-switch-seam-state.mjs), never
// egress-allowlist-trust.ts or egress-gate.mjs themselves -- see that state module's own header
// for the module-caching bug that forced the split (importing the real modules here would cache
// them with the REAL node:fs before egress-allowlist-os-lock-trust.test.ts's own
// vi.mock('node:fs', ...) could intercept that already-resolved module graph).
// @ts-expect-error -- plain .mjs state module, no types
import { __setDefaultEgressLockSwitchPathForTests } from '../../../scripts/hooks/egress-lock-switch-seam-state.mjs'

export const EGRESS_LOCK_SWITCH_SEAM_PATH = '/nonexistent/egress-lock-switch-test-seam'

__setDefaultEgressLockSwitchPathForTests(EGRESS_LOCK_SWITCH_SEAM_PATH)
