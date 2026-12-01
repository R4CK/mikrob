// Pure in-process state for the egress-lock switch-path test seam (CYBERSEC NO-GO 40858, F-1).
//
// Deliberately has NO node:fs import and no other dependency. The global setupFile
// (src/__tests__/setup/egress-lock-switch-seam.ts) calls the setter here WITHOUT ever importing
// egress-allowlist-trust.ts or egress-gate.mjs themselves -- importing either of those directly
// from a setupFile would cache them with the REAL (unmocked) node:fs bound in, before any
// individual test file's own vi.mock('node:fs', ...) can retroactively intercept that
// already-resolved module graph (vi.mock only redirects resolution for imports that happen AFTER
// it is registered; it cannot rewrite an already-executed module instance).
//
// Measured the naive way first (this module did not exist; the setupFile imported
// egress-allowlist-trust.ts and egress-gate.mjs directly to call their own setters): it broke
// exactly the 3 call-shape-pin tests in egress-allowlist-os-lock-trust.test.ts that rely on
// node:fs being mocked -- fstatSync kept returning the REAL uid (1000, this host's own), not the
// mocked uid 0, because trust.ts/egress-gate.mjs had already bound the real fstatSync by the
// time that test file's vi.mock('node:fs', ...) ran.
let override

export function getEgressLockSwitchPathOverrideForTests() {
  return override
}

export function __setDefaultEgressLockSwitchPathForTests(path) {
  override = path
}
