// fleet-test.sh's completion notifier must fire ONCE per real run, not once per NESTED invocation
// (card 39f52399). FLEET_TEST_CALLER_AGENT is an exported env var: a test file that shells out to
// fleet-test.sh to exercise ITS OWN locking/priority/queueing behaviour (several siblings of this
// file do exactly that, e.g. fleet-test-relative-tree-is-root.test.ts) inherits it from the real
// run's shell, and the notifier used to fire for that nested call too.
//
// MEASURED (card description): agent_messages has 48 rows from_agent=backend3 to_agent=backend3 in
// one window while backend3's one real run was still going, several in the same second with
// different pids/log paths. REPRODUCED LIVE 2026-12-11 during card 40cfee40's verification run of
// this very file: 10+ stray backend->backend PASS/FAIL self-messages arrived while the real
// single-file run was still queued behind the shared fleet lock, several pointing at empty
// "(no test run output -- exited before vitest started or printed anything)" placeholder logs, one
// claiming an unrelated 814-test full-suite FAIL that cannot belong to a single-file run.
//
// THE FIX: FLEET_TEST_ROOT_PID, set to $$ only if not already inherited (store/fleet-test.sh, near
// the top). The outermost invocation's own $$ matches it; a nested invocation inherits the OUTER
// pid, never its own, so the match at notify time fails and it skips notifying -- any arrangement
// of call sites, present or future, is covered without touching each one.
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(ROOT, 'store', 'fleet-test.sh')
const SOURCE = readFileSync(SCRIPT, 'utf-8')

const tmpDirs: string[] = []
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), '39f52399-notify-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

/** A PATH-stubbed curl (same technique as notify-delivery-honesty.test.ts): nothing leaves the
 * machine, no real/ephemeral network socket is involved (avoiding whatever this suite's own
 * sandbox does to outbound connections, measured to swallow even loopback POSTs silently when a
 * real listening server was used instead). Each invocation drops one file into `hitsDir`, so the
 * COUNT of calls -- not just whether curl exists -- is what gets asserted. */
function writeCurlStub(binDir: string, hitsDir: string): void {
  const stub = join(binDir, 'curl')
  writeFileSync(
    stub,
    '#!/bin/bash\n' + 'cat >/dev/null\n' + `mktemp "${hitsDir}/hit-XXXXXX" >/dev/null\n` + 'exit 0\n',
  )
  chmodSync(stub, 0o755)
}
function hitCount(hitsDir: string): number {
  return readdirSync(hitsDir).length
}

/** Runs `bash SCRIPT --path` against a given source text (written to a fresh temp copy when it
 * differs from the real script, so a mutation never touches the file under test), with curl
 * PATH-stubbed and a scratch FLEET_TEST_LOG_DIR. `--path` exits before any lock/tree/CPU-slot
 * machinery runs (same technique fleet-test-serialises-runs.test.ts and
 * fleet-test-land-priority-verified.test.ts already use for a hermetic, instant exit) -- but the
 * EXIT trap that drives the notifier is registered before argument parsing, so it still fires. */
function runPath(source: string, env: NodeJS.ProcessEnv): string {
  let script = SCRIPT
  if (source !== SOURCE) {
    const dir = freshDir()
    script = join(dir, 'fleet-test-mutant.sh')
    writeFileSync(script, source)
    chmodSync(script, 0o755)
    // fleet-test.sh sources env-compat-lib.sh relative to its OWN directory -- copy that one
    // sibling alongside the mutant so it still loads (the mutation here is only ever to the
    // notify-gating line, never to this early init block).
    execFileSync('/bin/cp', [join(ROOT, 'store', 'env-compat-lib.sh'), join(dir, 'env-compat-lib.sh')])
  }
  const logDir = freshDir()
  const binDir = freshDir()
  const hitsDir = freshDir()
  writeCurlStub(binDir, hitsDir)
  const tokenFile = join(freshDir(), 'token')
  writeFileSync(tokenFile, 'guardtest-token-not-a-real-secret\n')
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FLEET_TEST_LOG_DIR: logDir,
    FLEET_TEST_NOTIFY_TOKEN_FILE: tokenFile,
    ...env,
  }
  // QA FAIL (comment 44725, Gate-SHA de6db016f): {...process.env} above carries forward an
  // AMBIENT FLEET_TEST_ROOT_PID whenever this guard test itself runs as a child of a real
  // fleet-test.sh invocation (every sanctioned run, rule 17) -- the "top-level/unset" case below
  // never actually left it unset, it inherited the OUTER run's pid and got treated as nested.
  // `env` is this helper's own per-call override, not the ambient process.env, so a case that
  // doesn't mention the var in `env` means "simulate unset", not "inherit whatever happens to be
  // ambient" -- delete it from the merged object to make that true regardless of how this test
  // file itself was invoked.
  if (!('FLEET_TEST_ROOT_PID' in env)) delete mergedEnv.FLEET_TEST_ROOT_PID
  execFileSync('bash', [script, '--path'], { encoding: 'utf-8', env: mergedEnv })
  return hitsDir
}

describe('fleet-test.sh notifies ONCE per real run, never for a nested invocation (card 39f52399)', () => {
  it('a top-level invocation (FLEET_TEST_ROOT_PID unset) notifies', () => {
    const hitsDir = runPath(SOURCE, { FLEET_TEST_CALLER_AGENT: 'guardtest' })
    expect(hitCount(hitsDir), 'the real top-level run must still notify').toBe(1)
  })

  it('a NESTED invocation (FLEET_TEST_ROOT_PID inherited from a different pid) does not notify', () => {
    // FLEET_TEST_ROOT_PID set here simulates exactly what a real nested process sees: an
    // inherited value that is NOT its own $$. Setting it directly is the faithful simulation --
    // the script has no way to tell "inherited via env" apart from "inherited via a real fork",
    // it only ever compares the value to its own $$.
    const hitsDir = runPath(SOURCE, { FLEET_TEST_CALLER_AGENT: 'guardtest', FLEET_TEST_ROOT_PID: '999999999' })
    expect(hitCount(hitsDir), 'a nested invocation must not post its own completion message').toBe(0)
  })

  it('CONTROL: the same nested scenario DOES notify on the script as it was before this fix', () => {
    // Without this, "0 calls" above and "this check cannot detect anything" would look identical.
    // Reverts exactly the diff this card made to the notify-gating condition.
    const preFix = SOURCE.replace(
      'if [ -n "${FLEET_TEST_CALLER_AGENT:-}" ] && [ "$$" = "$FLEET_TEST_ROOT_PID" ]; then',
      'if [ -n "${FLEET_TEST_CALLER_AGENT:-}" ]; then',
    )
    expect(preFix, 'the mutation did not apply -- the notify-gating line was not found').not.toBe(SOURCE)
    const hitsDir = runPath(preFix, { FLEET_TEST_CALLER_AGENT: 'guardtest', FLEET_TEST_ROOT_PID: '999999999' })
    expect(hitCount(hitsDir), 'the pre-fix script notifies on every invocation, nested or not').toBe(1)
  })

  it('CONTROL: FLEET_TEST_ROOT_PID is genuinely read and set, not a dead knob', () => {
    // Without this, a script that ignored the variable entirely would pass the two tests above
    // for an unrelated reason (e.g. if notify were unconditionally skipped).
    expect(SOURCE).toContain('FLEET_TEST_ROOT_PID="${FLEET_TEST_ROOT_PID:-$$}"')
    expect(SOURCE).toContain('export FLEET_TEST_ROOT_PID')
  })
})
