// Card 2c38b64e, CYBERSEC NO-GO 44801 F-2 (addendum to msg_id 31939, same cycle as QA2 FAIL 44796):
// the previous version of this test only checked AGGREGATE isolation -- any non-empty FAKE file, and
// the LIVE src/__tests__-worktree usage-log line count unchanged overall. It never pinned that
// morning-brief/summarize SPECIFICALLY land in the isolated ledger. Mutant M4 (the override narrowed
// for exactly those two task types) stayed fully green under that version: other tasks in the same
// selftest run still populate the fake files (so the aggregate non-empty self-checks still pass), and
// the live-log line count never moves either way, because this test's own worktree was never where a
// real leak would land anyway (see store/local-llm-state-dir.sh) -- CYBERSEC's J-1.
//
// Fix: the test now OWNS the isolation paths instead of trusting the script's own internal mktemp
// ones. store/local-llm-freellm-first.selftest.sh now honors a pre-set LOCAL_LLM_USAGE_LOG/
// LLM_LEDGER_DB (falls back to its own mktemp path only when unset -- additive, no behavior change
// for any existing caller), so this test can point it at a known path and query llm_ledger BY
// task_type directly, on BOTH the real script and a mutant.
//
// The M4 mutant is a text-patched copy of run_llm() (anchored to the real text, read fresh from the
// script every run -- not hand-copied, so a future edit to run_llm cannot drift silently from this
// mutant) that re-points LOCAL_LLM_USAGE_LOG/LLM_LEDGER_DB at a path with NO llm_ledger table for
// exactly task=morning-brief/summarize, restoring the test-provided isolated path for every other
// call. This is deliberately never a real `unset` (which would fall through to
// llm-ledger-append.py's hardcoded live DEFAULT_DB, /home/neon/marveen/store/claudeclaw.db) -- this
// test must never risk writing to that file for real, even to prove a mutant. Since
// llm-ledger-append.py is fail-open by design (a missing table/db never raises, see its own
// docstring), redirecting to a table-less path makes the row vanish exactly the way a narrowed
// override would make it vanish from the real isolated ledger, with zero risk to production.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, afterAll } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const STORE = join(REPO_ROOT, 'store')
const SELFTEST_SRC = join(STORE, 'local-llm-freellm-first.selftest.sh')
const FAKE_MODEL = 'nonexistent-freellm-first-selftest-model:latest'
const LIVE_LEDGER_DB = '/home/neon/marveen/store/claudeclaw.db'

const RUN_LLM_BASELINE = `run_llm() { # ENABLED_MODE TASK INPUT_TEXT FREELLM_STUB -> stdout+stderr combined
  local enabled_mode="$1" task="$2" input="$3" freellm_stub="$4"
  local settings_info port_pid settings_url
  read -r settings_url settings_pid < <(start_settings_stub "$enabled_mode")
  echo "$settings_pid" >> "$PIDFILE"
  OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \\
    LOCAL_LLM_FREELLM_CALL="$freellm_stub" LOCAL_LLM_SETTINGS_API="$settings_url" \\
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \\
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "$input" 2>&1
}`

const RUN_LLM_M4_NARROWED = `run_llm() { # ENABLED_MODE TASK INPUT_TEXT FREELLM_STUB -> stdout+stderr combined
  local enabled_mode="$1" task="$2" input="$3" freellm_stub="$4"
  local settings_info port_pid settings_url
  read -r settings_url settings_pid < <(start_settings_stub "$enabled_mode")
  echo "$settings_pid" >> "$PIDFILE"
  local narrow_env=()
  if [[ "$task" == "morning-brief" || "$task" == "summarize" ]]; then
    narrow_env=(LOCAL_LLM_USAGE_LOG="$TMPDIR/m4-narrowed-usage.log" LLM_LEDGER_DB="$TMPDIR/m4-narrowed-no-table.db")
  fi
  env "\${narrow_env[@]}" \\
    OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \\
    LOCAL_LLM_FREELLM_CALL="$freellm_stub" LOCAL_LLM_SETTINGS_API="$settings_url" \\
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \\
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "$input" 2>&1
}`

const CASE11_BASELINE = `  ERR="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \\
    LOCAL_LLM_FREELLM_CALL="$STUB" LOCAL_LLM_SETTINGS_API="$settings_url11" \\
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \\
    LOCAL_LLM_FREELLM_FIRST_TASKS="board-reconcile log-summary $task" \\
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "email: teszt" 2>&1)"`

const CASE11_M4_NARROWED = `  narrow_env11=()
  if [[ "$task" == "morning-brief" || "$task" == "summarize" ]]; then
    narrow_env11=(LOCAL_LLM_USAGE_LOG="$TMPDIR/m4-narrowed-usage.log" LLM_LEDGER_DB="$TMPDIR/m4-narrowed-no-table.db")
  fi
  ERR="$(env "\${narrow_env11[@]}" OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \\
    LOCAL_LLM_FREELLM_CALL="$STUB" LOCAL_LLM_SETTINGS_API="$settings_url11" \\
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \\
    LOCAL_LLM_FREELLM_FIRST_TASKS="board-reconcile log-summary $task" \\
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "email: teszt" 2>&1)"`

// Written INSIDE store/, next to local-llm.sh, not in an unrelated tmp dir: the script resolves
// HERE from its own BASH_SOURCE and derives $SCRIPT="$HERE/local-llm.sh" from it -- a copy placed
// elsewhere can never find local-llm.sh and every case fails with "No such file" (measured:
// mutant produced rc=127 "No such file" on every case except the two that need no subprocess,
// giving a false "all narrowed" result for the wrong reason). Removed again in afterAll.
function makeMutant(): string {
  const src = readFileSync(SELFTEST_SRC, 'utf-8')
  if (!src.includes(RUN_LLM_BASELINE) || !src.includes(CASE11_BASELINE)) {
    throw new Error(
      'store/local-llm-freellm-first.selftest.sh no longer matches the text this M4 mutant ' +
        'anchors to (run_llm() and/or case 11, the direct bash "$SCRIPT" call for morning-brief/' +
        'daily-log) -- update the BASELINE/M4_NARROWED pairs in this test before trusting its result.',
    )
  }
  const patched = src
    .replace(RUN_LLM_BASELINE, RUN_LLM_M4_NARROWED)
    .replace(CASE11_BASELINE, CASE11_M4_NARROWED)
  writeFileSync(MUTANT_PATH, patched)
  chmodSync(MUTANT_PATH, 0o755)
  return MUTANT_PATH
}

function countRows(dbPath: string, taskType: string): number {
  try {
    const out = execFileSync(
      'sqlite3',
      ['-readonly', dbPath, `SELECT COUNT(*) FROM llm_ledger WHERE task_type='${taskType}' AND model='${FAKE_MODEL}'`],
      { encoding: 'utf-8' },
    ).trim()
    return Number(out) || 0
  } catch {
    return 0 // db/table does not exist -- same as zero rows for this test's purposes
  }
}

function run(scriptPath: string, usageLog: string, ledgerDb: string): { code: number; out: string } {
  try {
    const out = execFileSync('bash', [scriptPath], {
      encoding: 'utf-8',
      timeout: 120_000,
      env: { ...process.env, LOCAL_LLM_USAGE_LOG: usageLog, LLM_LEDGER_DB: ledgerDb },
    })
    return { code: 0, out }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { code: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'local-llm-mb-sum-isolation-'))
const MUTANT_PATH = join(STORE, '.local-llm-freellm-first.selftest.m4.tmp.sh')
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(MUTANT_PATH, { force: true })
})

describe('morning-brief/summarize selftest traffic lands in the isolated ledger, not the live one (card 2c38b64e)', () => {
  it('REAL script: morning-brief and summarize rows land in the test-provided isolated ledger, exit code 0', () => {
    const usageLog = join(tmpRoot, 'real-usage.log')
    const ledgerDb = join(tmpRoot, 'real-ledger.db')
    const result = run(SELFTEST_SRC, usageLog, ledgerDb)

    expect(result.code).toBe(0)
    expect(countRows(ledgerDb, 'morning-brief')).toBeGreaterThan(0)
    expect(countRows(ledgerDb, 'summarize')).toBeGreaterThan(0)
  }, 30_000)

  it('REAL script: the live production ledger gains no morning-brief/summarize row from this run (read-only check)', () => {
    const usageLog = join(tmpRoot, 'real-usage-2.log')
    const ledgerDb = join(tmpRoot, 'real-ledger-2.db')
    const before = { mb: countRows(LIVE_LEDGER_DB, 'morning-brief'), sum: countRows(LIVE_LEDGER_DB, 'summarize') }
    run(SELFTEST_SRC, usageLog, ledgerDb)
    const after = { mb: countRows(LIVE_LEDGER_DB, 'morning-brief'), sum: countRows(LIVE_LEDGER_DB, 'summarize') }

    expect(after).toEqual(before)
  }, 30_000)

  it('MUTANT M4 (override narrowed to exactly morning-brief/summarize): those two rows go RED -- missing from the isolated ledger', () => {
    const mutantPath = makeMutant()
    const usageLog = join(tmpRoot, 'mutant-usage.log')
    const ledgerDb = join(tmpRoot, 'mutant-ledger.db')
    const result = run(mutantPath, usageLog, ledgerDb)

    // Non-vacuity: the mutant still ran all the other cases (board-reconcile etc. keep their rows),
    // proving the absence below is specific to the narrowed tasks, not a broken/empty run.
    expect(countRows(ledgerDb, 'board-reconcile')).toBeGreaterThan(0)

    // The defect this guard exists to catch: under M4, these are 0 where the REAL script's
    // equivalent assertion (first test above) is > 0.
    expect(countRows(ledgerDb, 'morning-brief')).toBe(0)
    expect(countRows(ledgerDb, 'summarize')).toBe(0)
    void result
  }, 30_000)
})
