// fleet-test.sh must not run a full suite as a THIRD, uncoordinated CPU consumer alongside
// CleanCore's own suite-run semaphore (card 492a6d5c, backend3's measurement on card 779cd6a7).
//
// THE PROBLEM. store/cleancore-suite-run.sh already caps CleanCore's own full-suite runs to
// CLEANCORE_SUITE_SLOTS (default 2) concurrent, because a full suite starts one vitest worker per
// core and a CPU-starved main process misses the vitest worker-RPC's hardcoded 60s timeout --
// exit 1, zero test failures (the same false-red class fleet-test.sh's own machine-wide lock,
// cards 85faec1b/2f0c7d24, exists to prevent for marveen). Before this card, fleet-test.sh's lock
// only serialised fleet-test.sh runs against EACH OTHER: an agent landing on marveen (this script)
// while ALSO running a CleanCore suite in its own correctly-slotted 2/2 could still starve itself.
// Measured live: loadavg 10-24, cross-tenant-canary-callers.test.ts timing out with zero assertion
// failures, while the identical diff under identical load (loadavg 10.6) run alone was 9/9 green.
//
// THE FIX shares the exact same numbered lock files cleancore-suite-run.sh uses (same env var
// names, same default anchor), so a fleet-test.sh run and a CleanCore suite run draw from ONE pool
// instead of two uncoordinated ones -- backend3's proposal. It is a SEPARATE lock from the existing
// machine-wide tree mutex: that one answers "is it safe" (correctness, capped at 1); this one
// answers "is there room" (CPU, capped at CLEANCORE_SUITE_SLOTS), and it is acquired FIRST so a run
// never holds the tree lock uselessly while still queueing for CPU capacity.
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(ROOT, 'store', 'fleet-test.sh')
const text = readFileSync(SCRIPT, 'utf-8')

/** Full-line comments removed -- a guard that reads the whole source can be satisfied by a COMMENT
 * quoting the shape it wants (measured on this exact file's OWN tree-lock guard, card 2f0c7d24/
 * 43ecdbe6). A trailing comment after code is deliberately not stripped; see
 * fleet-test-serialises-runs.test.ts for the full reasoning, reused verbatim here. */
function code(txt: string): string {
  return txt
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
}

function problems(source: string): string[] {
  const t = code(source)
  const found: string[] = []
  const at = (needle: string | RegExp) => (typeof needle === 'string' ? t.indexOf(needle) : (t.match(needle)?.index ?? -1))

  const cpuAcquire = at('acquire_cpu_slot')
  const treeLock = at('flock -n 9')
  const vitest = at('npx vitest')

  if (cpuAcquire < 0) found.push('no shared CPU-slot acquisition at all')
  if (treeLock < 0 || vitest < 0) found.push('this test is looking at the wrong file')
  // The CPU-capacity wait must happen BEFORE the tree mutex, so a run never holds the tree lock
  // uselessly while still queueing for CPU (this file's own module doc, and cleancore-suite-run.sh's
  // WHY-A-SEMAPHORE reasoning: the tree lock is about correctness, this one is about cores).
  if (cpuAcquire >= 0 && treeLock >= 0 && cpuAcquire > treeLock) found.push('the CPU slot is acquired AFTER the tree mutex')

  // Must read the EXACT variables cleancore-suite-run.sh reads, not same-shaped new ones -- a fresh
  // variable name that happens to default to the same value today is how the two pools quietly
  // drift apart the next time either script's default changes.
  if (!/CLEANCORE_SUITE_SLOTS/.test(t)) found.push('does not read CLEANCORE_SUITE_SLOTS')

  // THE OTHER HALF OF THE CONTROL (card 7bb39672). Taking a slot bounds how many suites run at
  // once; it says nothing about how much CPU each one takes. vitest defaults maxWorkers to the core
  // count, so a run that takes a slot and then spawns nproc workers puts nproc*SLOTS workers on
  // nproc cores -- measured here as 12 + 6 on a 12-core box, load ~22, and three false-red landings
  // in one day on a test that shells out and never gets scheduled. cleancore-suite-run.sh has capped
  // this since it was written; this script took the slot and not the cap.
  const cap = at(/DEFAULT_MAX_WORKERS=/)
  if (cap < 0) found.push('no per-run worker cap -- the slot bounds RUNS, nothing bounds WORKERS')
  else {
    // Derived from the SAME slot count the pool is sized by. A hardcoded number (or a second,
    // same-shaped variable) is how the cap and the pool drift apart the next time either moves.
    if (!/DEFAULT_MAX_WORKERS=\$\(\(CORES \/ CPU_SLOTS\)\)/.test(t))
      found.push('the worker cap is not derived from CORES / CPU_SLOTS')
    // A cap computed and never passed to vitest is decoration -- and checking for it ANYWHERE near
    // the call site does not say that, because the computation block itself contains the flag. That
    // was measured, not reasoned about: the first version of this check windowed 600 chars around
    // `npx vitest` and survived a mutant that deleted the cap from BOTH invocations, because the
    // window still caught the declaration. The property is "every vitest invocation carries it", so
    // the assertion has to read the invocation LINES.
    const invocations = t.split('\n').filter((l) => /npx vitest run/.test(l))
    if (invocations.length === 0) found.push('no npx vitest invocation found at all')
    else if (!invocations.every((l) => /WORKER_ARGS/.test(l)))
      found.push('a vitest invocation does not carry the computed worker cap')
    // AND the cap must be a flag vitest ACCEPTS, not merely one we pass. vitest 2.1.9 rejects a
    // bare --maxWorkers in this repo -- "options.minThreads and options.maxThreads must not
    // conflict" -- which is why --minWorkers used to be paired with it; vitest 5.0.3 flips this,
    // rejecting --minWorkers outright ("CACError: Unknown option `--minWorkers`") while accepting
    // a bare --maxWorkers. A commit that hardcodes one answer can only ever be right for the
    // vitest version THAT SAME commit installs -- and the dual-gate (card 88a0a5e1/03cff5c1)
    // means a dependency-bump commit touching this file is tested by $MAIN's ALREADY-LANDED copy
    // against the merge result's REAL node_modules (card 466decff), so a hardcoded flip fails at
    // the OLD copy the moment it meets the NEW vitest it was never updated for. The fix (card
    // 2f05b3e3's own landing attempt) reads the vitest major ACTUALLY installed in $TEST_TREE and
    // branches on it, so this file no longer needs to change in lockstep with any one bump.
    // Anchored to the ASSIGNMENT lines, not to the file. Two earlier versions of this check were
    // vacuous for the same reason and both were found by mutation, not by reading: the flag name
    // also appears in the echo that reports the cap and in the comment above it, so a file-wide
    // regex stays green after the flag is deleted from the array that actually reaches vitest.
    const assign = t.split('\n').filter((l) => /WORKER_ARGS=\(/.test(l) && !/WORKER_ARGS=\(\)/.test(l))
    if (assign.length !== 2) found.push('expected exactly 2 WORKER_ARGS assignments (one per vitest major branch), found ' + assign.length)
    else {
      const maxOnly = assign.filter((l) => /--maxWorkers/.test(l) && !/--minWorkers/.test(l))
      const minAndMax = assign.filter((l) => /--minWorkers/.test(l) && /--maxWorkers/.test(l))
      if (maxOnly.length !== 1) found.push('no assignment branch with --maxWorkers alone (the vitest >=5 case)')
      if (minAndMax.length !== 1) found.push('no assignment branch pairing --minWorkers with --maxWorkers (the vitest <5 case)')
    }
    if (!/vitest_major/.test(t)) found.push('no runtime vitest-major detection -- the branch choice would be hardcoded again')
    // A caller who passed their own --maxWorkers has already made the CPU-budget decision; silently
    // overriding it would make this a policy rather than a default, unlike the CleanCore side.
    if (!/caller_set_max_workers/.test(t))
      found.push('a caller-supplied --maxWorkers is not honoured')
  }
  if (!/CLEANCORE_SUITE_LOCK_PREFIX/.test(t)) found.push('does not read CLEANCORE_SUITE_LOCK_PREFIX')
  // The prefix must resolve to the SAME anchor cleancore-suite-run.sh defaults to, or the two never
  // actually share a file even when neither env var is overridden.
  if (!/store\/\.cleancore-suite-slot/.test(t)) found.push('the default prefix does not match cleancore-suite-run.sh\'s own default')

  // A wait with no bound hangs a landing on one stuck holder forever; a wait that is not fatal on
  // timeout silently proceeds unsynchronised, which is the exact bug this card fixes.
  // Card b7d8ecc4 (round 3, N3 fix): the loop head gained a ticket-head check ahead of the
  // acquire call (`while ! { fleet_test_is_head ... && acquire_cpu_slot; }`), so the bare
  // `while ! acquire_cpu_slot` anchor no longer matches. Widened to find the call anywhere on
  // the loop-head line -- still a narrowing relative to matching it anywhere in the file, since
  // `while !` pins it to a loop condition specifically.
  const waitLoop = at(/while !.*acquire_cpu_slot/)
  if (waitLoop < 0) found.push('the CPU-slot wait is not a bounded retry loop')
  else if (!/CPU_WAIT_MAX_S/.test(t.slice(waitLoop, waitLoop + 400))) found.push('the CPU-slot wait has no bound')
  else {
    // ANCHORED TO THE TIMEOUT BRANCH, not to a character distance from the loop head (card
    // 492a6d5c's Cybersec delta). This used to read "a `die` appears within 400 chars of the loop",
    // and adding the PAUSED-SEMAPHORE notice -- legitimate work, and required by that NO-GO --
    // pushed the `die` to 435 and turned the guard red. The proximity number was never the
    // property; "the branch that detects the timeout is the branch that dies" is, and any `die`
    // inside that window used to satisfy the old reading whether or not it belonged to this branch.
    // So this is a narrowing, not a loosened window to let my own change through.
    const timeoutBranch = at(/-ge "\$CPU_WAIT_MAX_S"/)
    if (timeoutBranch < 0) found.push('the CPU-slot wait has no timeout branch')
    else if (!/\bdie\b/.test(t.slice(timeoutBranch, t.indexOf('\n  fi', timeoutBranch) + 1)))
      found.push('a CPU-slot wait timeout is not fatal')
  }

  return found
}

describe('fleet-test.sh shares CleanCore\'s CPU-capacity pool (card 492a6d5c)', () => {
  it('acquires a shared CPU slot, bounded and fatal on timeout, before the tree mutex', () => {
    expect(problems(text)).toEqual([])
  })

  it('CONTROL: the same reading REJECTS the script with the acquisition removed', () => {
    const preFix = text.replace(/\nacquire_cpu_slot\(\)[\s\S]*?\ndone\n/, '\n')
    expect(code(preFix), 'the mutation did not apply -- the block was not found').not.toMatch(/acquire_cpu_slot/)
    expect(problems(preFix)).toContain('no shared CPU-slot acquisition at all')
  })

  it('CONTROL: a NON-FATAL CPU-slot timeout is caught (the property, not the character distance)', () => {
    // Read on MUTATED TEXT, never by mutating the file and running it -- and that distinction is
    // not fastidiousness. Removing the `die` is exactly what lets a run fall THROUGH the CPU gate
    // into a real worktree checkout, build and full suite; done live it starts the runaway this
    // whole card exists to prevent (measured the hard way while writing this case). The guard is a
    // source reader, so the honest way to exercise it is to hand it the source.
    const nonFatal = text.replace('die 3 "no shared CPU slot after', 'echo 3 "no shared CPU slot after')
    expect(nonFatal, 'the mutation must actually change the text, or this case is vacuous').not.toBe(text)
    expect(problems(nonFatal)).toContain('a CPU-slot wait timeout is not fatal')
  })

  it('CONTROL: acquiring the CPU slot AFTER the tree mutex is caught, not just a missing one', () => {
    // Move the whole acquisition block (constants stay put) to just after the tree lock's `fi`.
    const block = text.match(/\nacquire_cpu_slot\(\)[\s\S]*?\ndone\n/)?.[0]
    expect(block, 'the mutation did not apply -- the block was not found').toBeTruthy()
    const late = text.replace(block!, '\n') + '\n' + block
    expect(problems(late)).toContain('the CPU slot is acquired AFTER the tree mutex')
  })

  it('CONTROL: reading a differently-named variable is caught (the drift this card exists to prevent)', () => {
    const drifted = text.replace(/CLEANCORE_SUITE_SLOTS/g, 'FLEET_CPU_SLOTS')
    expect(drifted, 'the mutation did not apply').not.toMatch(/CLEANCORE_SUITE_SLOTS/)
    expect(problems(drifted)).toContain('does not read CLEANCORE_SUITE_SLOTS')
  })

  // --- The resolved value and live behaviour, not the source text (card 43ecdbe6's lesson) -------

  it('THE PROPERTY: --cpu-slot-path resolves to the exact anchor cleancore-suite-run.sh defaults to', () => {
    const out = execFileSync('bash', [SCRIPT, '--cpu-slot-path'], { encoding: 'utf-8' }).trim()
    expect(out).toBe('/home/neon/marveen/store/.cleancore-suite-slot')
  })

  it('THE PROPERTY: MARVEEN_MAIN moves the CPU-slot path, the same way it moves cleancore-suite-run.sh\'s', () => {
    const out = execFileSync('bash', [SCRIPT, '--cpu-slot-path'], {
      encoding: 'utf-8',
      env: { ...process.env, MARVEEN_MAIN: '/tmp/not-the-real-anchor' },
    }).trim()
    expect(out).toBe('/tmp/not-the-real-anchor/store/.cleancore-suite-slot')
  })
})

describe('fleet-test.sh behaviourally contends with cleancore-suite-run.sh\'s own slot files', () => {
  const anchor = join(tmpdir(), `fleet-test-cpu-pool-selftest-${process.pid}`)
  const REAL_TREE_LOCK = '/home/neon/marveen-test.lock'
  const holders: ChildProcess[] = []

  afterEach(() => {
    for (const h of holders.splice(0)) h.kill('SIGKILL')
    rmSync(anchor, { recursive: true, force: true })
  })

  function holdSlot(n: number, seconds: number): ChildProcess {
    const f = `${anchor}/store/.cleancore-suite-slot-${n}.lock`
    const p = spawn('bash', ['-c', `exec 8>"${f}"; flock 8; sleep ${seconds}`])
    holders.push(p)
    return p
  }

  /** Holds the REAL fleet tree mutex so a run that gets PAST the CPU-slot stage dies quickly on the
   * next lock instead of falling through into an actual worktree checkout + build + vitest run.
   * Safe: fleet-test.sh itself opens this file with `>` (truncating) on every real invocation, so
   * briefly holding an flock on it is the same interaction a normal run already has, just shorter. */
  function holdRealTreeLock(seconds: number): ChildProcess {
    const p = spawn('bash', ['-c', `exec 8>"${REAL_TREE_LOCK}"; flock 8; sleep ${seconds}`])
    holders.push(p)
    return p
  }

  /** Runs fleet-test.sh with the real tree mutex pre-held (and a short FLEET_TEST_LOCK_WAIT), so
   * ANY invocation that gets past the CPU-slot stage dies quickly at the tree-lock stage instead of
   * ever reaching a real worktree checkout or build/vitest run. This isolates the CPU-slot stage's
   * behaviour (queues or not) without risking a real suite execution as a side effect of the test. */
  /** ASYNC twin of runPastCpuSlot, and the reason it has to exist: the fake dashboard below lives in
   *  THIS process, and execFileSync blocks this event loop -- so a child that POSTs a comment waits
   *  on a response that cannot be produced until the child exits. Measured: each comment burned its
   *  full `curl --max-time 10`, two of them, and the case died at 22s against a 20s budget. Running
   *  the child asynchronously keeps the loop free to serve it. */
  /** card 7a0aa34d: FLEET_TEST_AGENT / KANBAN_COMMENT_AGENT / KANBAN_COMMENT_API /
   *  KANBAN_COMMENT_TOKEN_FILE are stripped from the inherited env before any per-call `env` is
   *  applied on top. Without this, a vitest process itself running INSIDE a real marveen-land.sh
   *  invocation inherits the landing agent's real identity and the live dashboard's API/token --
   *  and `{...process.env, ...env}` alone would pass that straight through to this nested
   *  fleet-test.sh, which posts PAUSED-SEMAPHORE / GIVING-UP comments onto the landing agent's REAL
   *  in_progress card (measured 2026-10-31: 1291 such comments fleet-wide, 50 in 24h). Each case
   *  below either explicitly sets its own throwaway identity (the two withFakeDashboard cases) or
   *  wants no identity at all (the plain "gives up loudly" case) -- neither should ever see the
   *  live one. */
  function scrubbedBaseEnv(): NodeJS.ProcessEnv {
    const base = { ...process.env }
    delete base.FLEET_TEST_AGENT
    delete base.KANBAN_COMMENT_AGENT
    delete base.KANBAN_COMMENT_API
    delete base.KANBAN_COMMENT_TOKEN_FILE
    // Card 671a1101 follow-up: FLEET_TEST_PRIORITY=land inherited from a real land ancestor gets
    // VERIFIED as genuine by fleet_test_verify_land_priority (this process really does descend from
    // it), which since 671a1101's own fix means the nested run queues on LOCK_WAIT_SECONDS_LAND
    // (2400s) instead of this test's own FLEET_TEST_LOCK_WAIT -- a self-deadlock against the tree
    // lock its own ancestor already holds. Force normal priority for every nested spawn below.
    base.FLEET_TEST_PRIORITY = 'normal'
    return base
  }

  function runPastCpuSlotAsync(env: NodeJS.ProcessEnv): Promise<{ stderr: string }> {
    return new Promise((resolve) => {
      const p = spawn('bash', [SCRIPT, '--ref', 'HEAD'], {
        env: { ...scrubbedBaseEnv(), FLEET_TEST_LOCK_WAIT: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      p.stderr.on('data', (c) => (stderr += c))
      p.on('close', () => resolve({ stderr }))
    })
  }

  function runPastCpuSlot(env: NodeJS.ProcessEnv): { stderr: string } {
    let stderr = ''
    try {
      execFileSync('bash', [SCRIPT, '--ref', 'HEAD'], {
        encoding: 'utf-8',
        env: { ...scrubbedBaseEnv(), FLEET_TEST_LOCK_WAIT: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e: any) {
      stderr = String(e.stderr ?? '')
    }
    return { stderr }
  }

  it('queues, then gives up loudly, when all slots are held by cleancore-suite-run.sh-shaped locks', () => {
    mkdirSync(`${anchor}/store`, { recursive: true })
    holdSlot(1, 4)
    holdSlot(2, 4)
    holdSlot(3, 4)
    const { stderr } = runPastCpuSlot({
      MARVEEN_MAIN: anchor,
      CLEANCORE_SUITE_WAIT_MAX_S: '2',
      CLEANCORE_SUITE_POLL_S: '1',
    })
    expect(stderr).toMatch(/all 3 shared CPU slot\(s\) busy/)
    expect(stderr).toMatch(/no shared CPU slot after/)
    // Never reached the tree-lock stage: the CPU-slot stage itself was the one that gave up.
    expect(stderr).not.toMatch(/another suite run holds the fleet lock/)
  }, 15000)

  // --- Cybersec NO-GO on this card (comment 712a8349): a waiter must ANNOUNCE ITSELF ------------
  // The two cases below are behavioural, not source pins: a fake dashboard captures what the script
  // actually POSTs. The pair is the point -- a script that posted the notice unconditionally would
  // pass the first case and fail the second, and unconditional notices are exactly what trains
  // people to skip them.
  //
  // TWO RACES THIS HARNESS HAS TO SURVIVE, both measured rather than guessed -- the first version
  // failed BOTH cases, and in OPPOSITE directions, which is what said the harness and not the
  // script was wrong. Run by hand, the script posted both comments correctly.
  //   1. `runPastCpuSlot` is execFileSync: it BLOCKS this event loop, so the child's POSTs sit in
  //      the socket queue and Node cannot handle them until the run returns. Reading `seen`
  //      immediately therefore reads it too early. Hence waitFor below.
  //   2. `listen(0)` takes an ephemeral port, and a port freed by one case can be handed to the
  //      next -- so a late POST from the PREVIOUS case lands in THIS case's capture. That is what
  //      put a SEMAPHORE comment in the negative control. Each case now uses its own agent name and
  //      filters on it, so crosstalk cannot be mistaken for its own traffic.
  async function withFakeDashboard(
    agent: string,
    fn: (base: string, seen: string[]) => void | Promise<void>,
  ): Promise<void> {
    const { createServer } = await import('node:http')
    const seen: string[] = []
    const srv = createServer((req, res) => {
      if (req.url === '/api/kanban') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([{ id: `card-${agent}`, status: 'in_progress', assignee: agent }]))
        return
      }
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        seen.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
      })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as { port: number }).port
    try {
      await fn(`http://127.0.0.1:${port}`, seen)
    } finally {
      srv.close()
    }
  }

  /** Own traffic only: see race 2 above. */
  const mine = (seen: string[], agent: string) => seen.filter((b) => b.includes(`"${agent}"`))

  /** Polls until the predicate holds or the budget runs out, then returns what it saw either way --
   *  so a failure reports the ACTUAL captured traffic instead of an empty timeout message. */
  async function waitFor(
    seen: string[],
    agent: string,
    ok: (bodies: string) => boolean,
    ms = 4000,
  ): Promise<string> {
    const deadline = Date.now() + ms
    for (;;) {
      const bodies = mine(seen, agent).join('\n')
      if (ok(bodies) || Date.now() > deadline) return bodies
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  /** A THROWAWAY token, never the live one: the endpoint here is a test server, and a real token is
   *  only as safe as what it is sent to. */
  function throwawayToken(): string {
    const f = join(anchor, 'probe-token')
    mkdirSync(anchor, { recursive: true })
    writeFileSync(f, 'test-token-not-real\n')
    return f
  }

  // Card 671a1101 follow-up: a REAL land run exports FLEET_TEST_PRIORITY=land on its own process
  // (fleet-test.sh's own PRIORITY LANE comment), inherited by every vitest worker it runs -- same
  // inheritance path card 7a0aa34d already found and fixed for FLEET_TEST_AGENT/KANBAN_COMMENT_*,
  // just a variable that scrub missed. Left alone, a nested fleet-test.sh spawned by THIS suite
  // (while it is itself running nested inside a real land) inherits FLEET_TEST_PRIORITY=land, and
  // fleet_test_verify_land_priority VERIFIES it as genuine -- the nested process really is a
  // descendant of the real land, which really does hold the real develop lock. Since 671a1101's own
  // fix, a verified land priority overrides this test's FLEET_TEST_LOCK_WAIT=1 with
  // LOCK_WAIT_SECONDS_LAND (2400s): the nested call then queues for the SAME tree lock its own
  // ancestor already holds exclusively, for up to 40 minutes instead of 1 second -- a self-deadlock,
  // measured live on 671a1101's own retry land (pid 214716, stuck 26+ min, verified via
  // /proc/214716/environ showing FLEET_TEST_PRIORITY=land alongside FLEET_TEST_LOCK_WAIT=1).
  it('CONTROL: an inherited FLEET_TEST_PRIORITY=land from the parent process env never leaks into a nested fleet-test.sh spawn', () => {
    const prev = process.env.FLEET_TEST_PRIORITY
    process.env.FLEET_TEST_PRIORITY = 'land'
    try {
      expect(scrubbedBaseEnv().FLEET_TEST_PRIORITY).not.toBe('land')
    } finally {
      if (prev === undefined) delete process.env.FLEET_TEST_PRIORITY
      else process.env.FLEET_TEST_PRIORITY = prev
    }
  })

  it('a QUEUEING run posts PAUSED-SEMAPHORE to the waiting card, so the stuck-monitor does not take it away', async () => {
    await withFakeDashboard('probe-queue', async (base, seen) => {
      mkdirSync(`${anchor}/store`, { recursive: true })
      holdSlot(1, 5)
      holdSlot(2, 5)
      holdSlot(3, 5)
      await runPastCpuSlotAsync({
        MARVEEN_MAIN: anchor,
        CLEANCORE_SUITE_WAIT_MAX_S: '2',
        CLEANCORE_SUITE_POLL_S: '1',
        FLEET_TEST_AGENT: 'probe-queue',
        KANBAN_COMMENT_API: base,
        KANBAN_COMMENT_TOKEN_FILE: throwawayToken(),
      })
      const bodies = await waitFor(seen, 'probe-queue', (b) => /GIVING UP/.test(b))
      expect(bodies, 'the waiting card must be told it is queueing, not dead').toMatch(
        /PAUSED-SEMAPHORE/,
      )
      // Giving up must ALSO be said out loud, and must say it is not a test result -- otherwise a
      // run that never happened reads on the card exactly like one that passed.
      expect(bodies).toMatch(/GIVING UP/)
      expect(bodies).toMatch(/NEM teszt-eredmeny/)
    })
  }, 20000)

  // Card 7a0aa34d: reproduces the incident's actual trigger -- a REAL marveen-land.sh invocation
  // exports FLEET_TEST_AGENT/KANBAN_COMMENT_API onto ITS OWN process env, which vitest (and this
  // test file) then inherits. Simulated here by setting them directly on `process.env` (restored
  // after), standing in for "this suite happens to be running nested inside a real landing."
  it('CONTROL: an inherited FLEET_TEST_AGENT/KANBAN_COMMENT_* identity from the parent process env never leaks into a run given no explicit identity', async () => {
    await withFakeDashboard('probe-leak', async (base, seen) => {
      mkdirSync(`${anchor}/store`, { recursive: true })
      holdSlot(1, 4)
      holdSlot(2, 4)
      const prev = {
        FLEET_TEST_AGENT: process.env.FLEET_TEST_AGENT,
        KANBAN_COMMENT_API: process.env.KANBAN_COMMENT_API,
        KANBAN_COMMENT_TOKEN_FILE: process.env.KANBAN_COMMENT_TOKEN_FILE,
      }
      process.env.FLEET_TEST_AGENT = 'probe-leak'
      process.env.KANBAN_COMMENT_API = base
      process.env.KANBAN_COMMENT_TOKEN_FILE = throwawayToken()
      try {
        await runPastCpuSlotAsync({
          MARVEEN_MAIN: anchor,
          CLEANCORE_SUITE_WAIT_MAX_S: '2',
          CLEANCORE_SUITE_POLL_S: '1',
        })
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
          else process.env[k] = v
        }
      }
      const bodies = await waitFor(seen, 'probe-leak', () => false, 1200)
      expect(
        bodies,
        'a run given no explicit identity must never inherit one from the parent process env',
      ).toBe('')
    })
  }, 20000)

  it('CONTROL: a run that gets a slot IMMEDIATELY posts NOTHING -- the routine case stays quiet', async () => {
    await withFakeDashboard('probe-free', async (base, seen) => {
      mkdirSync(`${anchor}/store`, { recursive: true })
      holdRealTreeLock(3)
      await runPastCpuSlotAsync({
        MARVEEN_MAIN: anchor,
        FLEET_TEST_AGENT: 'probe-free',
        KANBAN_COMMENT_API: base,
        KANBAN_COMMENT_TOKEN_FILE: throwawayToken(),
      })
      // Give a comment every chance to ARRIVE before concluding none was sent: asserting emptiness
      // right after a blocking run would pass even if one were on its way.
      const bodies = await waitFor(seen, 'probe-free', () => false, 1200)
      expect(
        bodies,
        'a notice that fires on healthy traffic is one people learn to skip',
      ).toBe('')
    })
  }, 20000)

  it('CONTROL: with a free CPU pool, no queueing message appears, and the run reaches the tree-lock stage', () => {
    mkdirSync(`${anchor}/store`, { recursive: true })
    holdRealTreeLock(3)
    const { stderr } = runPastCpuSlot({ MARVEEN_MAIN: anchor })
    expect(stderr).not.toMatch(/shared CPU slot\(s\) busy/)
    // Proves it actually got PAST the CPU-slot stage, not just that nobody happened to log anything.
    expect(stderr).toMatch(/another suite run holds the fleet lock/)
  }, 10000)

  it('CLEANCORE_SUITE_SLOTS is honoured: a 3rd slot admits a run while 2 are held on the shared anchor', () => {
    mkdirSync(`${anchor}/store`, { recursive: true })
    holdSlot(1, 4)
    holdSlot(2, 4)
    holdRealTreeLock(3)
    const { stderr } = runPastCpuSlot({
      MARVEEN_MAIN: anchor,
      CLEANCORE_SUITE_SLOTS: '3',
      CLEANCORE_SUITE_WAIT_MAX_S: '2',
      CLEANCORE_SUITE_POLL_S: '1',
    })
    // Admitted -> proceeds past the CPU-slot stage silently and reaches the tree-lock stage.
    expect(stderr).not.toMatch(/shared CPU slot\(s\) busy/)
    expect(stderr).not.toMatch(/no shared CPU slot after/)
    expect(stderr).toMatch(/another suite run holds the fleet lock/)
  }, 10000)
})


// Card 7bb39672, Cybered's delta request -- and the gap that let the outage land.
//
// Everything above is a SOURCE contract: it proves the cap is composed and reaches the invocation
// lines. It cannot prove vitest ACCEPTS it, and that is precisely what went wrong: a bare
// --maxWorkers was valid on vitest 3.x (where cleancore-suite-run.sh's copy of this pattern ran for
// months) and was REJECTED on the 2.1.9 this repo originally pinned, because minThreads kept its
// core-count default and then exceeded maxThreads. The flag was passed, the runner refused it,
// every fleet-test run exited 1 having collected nothing, and the contract suite stayed green
// throughout. Cybered's own harness could not see it either -- it proved argument passing with a
// stub npx, and a stub accepts everything.
//
// vitest 5.0.3 inverts which flag the pool rejects relative to 2.1.9: a bare --maxWorkers now
// runs fine (matching vitest 3.x's behaviour), while --minWorkers has been removed from the CLI
// outright ("CACError: Unknown option `--minWorkers`"). fleet-test.sh (card 2f05b3e3's own
// landing attempt) no longer hardcodes one answer -- it reads the vitest major ACTUALLY
// installed in $TEST_TREE and picks the matching branch. This probe does the same against
// whichever vitest major is installed in THIS repo right now, so it stays meaningful across a
// bump either way instead of needing its own update in lockstep with one.
//
// So this case LAUNCHES THE REAL vitest with the flags the script actually composes, in a throwaway
// project with one trivial test. Deliberately NOT through fleet-test.sh: that would reset and
// rebuild a whole tree, take a shared CPU slot this very suite may already hold, and recurse. The
// conflict lives in vitest's own pool defaults, not in this repo's config -- measured: it
// reproduces in a bare temp project -- so a temp project is enough to catch it, and is seconds.
//
// The flags are READ OUT OF THE SCRIPT, never hardcoded here. A copy would pass while the script
// drifted, which is the same class of blindness this case exists to close.
describe('the composed worker cap is a flag vitest ACCEPTS, not merely one we pass (card 7bb39672)', () => {
  const installedVitestMajor = (): number => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'node_modules', 'vitest', 'package.json'), 'utf-8')) as { version: string }
    return Number(pkg.version.split('.')[0])
  }

  const flagsFromScript = (): string[] => {
    const assignments = readFileSync(SCRIPT, 'utf-8')
      .split('\n')
      .filter((l) => /WORKER_ARGS=\(/.test(l) && !/WORKER_ARGS=\(\)/.test(l))
    const major = installedVitestMajor()
    // Mirror the script's own branch choice: >=5 takes the --maxWorkers-only line, <5 takes the
    // one pairing --minWorkers with --maxWorkers -- same selection fleet-test.sh itself makes at
    // runtime from the vitest ACTUALLY present, not from which commit happens to be checked out.
    const line = major >= 5
      ? assignments.find((l) => /--maxWorkers/.test(l) && !/--minWorkers/.test(l))
      : assignments.find((l) => /--minWorkers/.test(l) && /--maxWorkers/.test(l))
    if (!line) throw new Error(`no matching WORKER_ARGS assignment in fleet-test.sh for installed vitest major ${major}`)
    const inner = line.slice(line.indexOf('(') + 1, line.lastIndexOf(')'))
    // $MAX_WORKERS is a shell expansion; any positive integer exercises the same pool check.
    return inner
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => tok.replace(/^"|"$/g, ''))
      .map((tok) => (tok.includes('$') ? '2' : tok))
  }

  const runVitestWith = (flags: string[]): { status: number; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-pool-probe-'))
    try {
      writeFileSync(join(dir, 'a.test.ts'), "import { it, expect } from 'vitest'\nit('t', () => expect(1).toBe(1))\n")
      const bin = join(ROOT, 'node_modules', '.bin', 'vitest')
      try {
        const out = execFileSync(bin, ['run', '--root', dir, ...flags], {
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: 120_000,
        })
        return { status: 0, out }
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string }
        return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("vitest starts its pool with the script's own flags", () => {
    const r = runVitestWith(flagsFromScript())
    expect(r.out).not.toMatch(/Unknown option/)
    expect(r.status).toBe(0)
  })

  it('NEGATIVE CONTROL: the OTHER major\'s flag shape is what the pool rejects, so this case can fail', () => {
    // Without this, the case above would pass just as happily against a vitest that accepts
    // anything -- and "the runner accepts everything" is exactly the assumption that hid the
    // outage. This pins that the probe can tell the two apart on THIS vitest: vitest 5.x refuses
    // a lone --minWorkers outright ("Unknown option"); vitest <5 refuses a bare --maxWorkers with
    // no --minWorkers ("must not conflict"). Picking the WRONG major's shape on purpose is the
    // negative control, mirrored from the branch fleet-test.sh did NOT take.
    const major = installedVitestMajor()
    const r = major >= 5 ? runVitestWith(['--minWorkers', '1']) : runVitestWith(['--maxWorkers', '2'])
    expect(r.out).toMatch(major >= 5 ? /Unknown option/ : /must not conflict/)
  })
})

// Card f1ababa4, Cybered's finding on 7bb39672's own gate (comments 2250/2252), not blocking so it
// got its own card. The case above launches a REAL vitest with `--root <temp>`, deliberately NOT
// through this repo's config, so it never loads vitest.config.ts. That is correct today because
// vitest.config.ts declares no pool/thread setting at all (two independent measurements, backend3
// and Cybered, both zero hits) -- so the probe's own vitest defaults are what it exercises, and
// those still match what a real fleet-test.sh run gets. The day this repo's config DOES declare
// one, the probe keeps silently testing a config nobody runs with. This is the tripwire: if it
// ever fires, the probe above needs to load the real config instead of --root <temp>, not just get
// a comment update.
describe('the pool-probe premise: vitest.config.ts declares no pool/thread setting (card f1ababa4)', () => {
  const CONFIG = join(ROOT, 'vitest.config.ts')
  const POOL_CONFIG_KEYS =
    /\bpool\s*:|\bpoolOptions\b|\bminThreads\b|\bmaxThreads\b|\bminForks\b|\bmaxForks\b|\bsingleThread\b/

  it('the repo vitest.config.ts has no pool/thread key the --root <temp> probe above would silently miss', () => {
    const src = readFileSync(CONFIG, 'utf-8')
    expect(src).not.toMatch(POOL_CONFIG_KEYS)
  })

  it('CONTROL: the same reading catches a pool key if one is ever added', () => {
    const src = readFileSync(CONFIG, 'utf-8')
    const withPool = src.replace('test: {', "test: {\n    pool: 'threads',")
    expect(withPool, 'the mutation did not apply').not.toBe(src)
    expect(withPool).toMatch(POOL_CONFIG_KEYS)
  })
})
