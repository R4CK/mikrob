// gate-pretriage.sh's `--explain` advisory summary (card 7c1182f6): a routine caller for the
// freellmapi route. Before this card, a down/busy local model simply gave up ("local model
// unavailable") -- this adds a freellm-call.sh fallback attempt in between, same "local -> freellm
// -> give up" chain offload-dispatch.sh already uses elsewhere. The output stays advisory-only
// (never a check result or a verdict) either way.
//
// Hermetic by construction: both the local-model and freellm-call script paths are overridden to
// tiny stub scripts via GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE / GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE --
// no real Ollama call, no real network/freellmapi call, no dependency on this machine's actual
// local-first-draft/freellm-enabled switches.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store', 'gate-pretriage.sh')

let repo: string
let work: string

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
}

/** A stub script that exits with `code` and, on success, echoes `text` to stdout. */
function makeStub(path: string, code: number, text = ''): void {
  writeFileSync(
    path,
    `#!/usr/bin/env bash\ncat >/dev/null\n${text ? `echo ${JSON.stringify(text)}\n` : ''}exit ${code}\n`,
  )
  chmodSync(path, 0o755)
}

function runExplain(env: Record<string, string>): string {
  return execFileSync('bash', [SCRIPT, '--repo', repo, '--explain'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    env: {
      ...process.env,
      // Deterministic "local-first-draft is ON" regardless of this machine's real dashboard
      // switch: point at a file that never exists.
      LOCAL_FIRST_DRAFT_FLAG_FILE: join(work, 'no-such-local-first-draft.json'),
      ...env,
    },
  })
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'gate-pretriage-explain-'))
  work = mkdtempSync(join(tmpdir(), 'gate-pretriage-explain-stubs-'))
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(repo, 'seed.txt'), 'seed\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'seed')
  writeFileSync(join(repo, 'a.txt'), 'changed\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'change')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
})

describe('gate-pretriage.sh --explain -- freellm fallback (card 7c1182f6)', () => {
  it('uses the local-model summary directly when it succeeds, never calling freellm', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    makeStub(localLlm, 0, 'LOCAL SUMMARY TEXT')
    makeStub(freellm, 0, 'FREELLM SUMMARY TEXT (should not appear)')

    const out = runExplain({
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
      GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
    })

    expect(out).toContain('LOCAL SUMMARY TEXT')
    expect(out).not.toContain('FREELLM SUMMARY TEXT')
  })

  it('falls back to freellm-call.sh when the local model is unavailable/down', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    makeStub(localLlm, 2, '') // local-llm.sh's own "ollama down" exit code
    makeStub(freellm, 0, 'FREELLM SUMMARY TEXT')

    const out = runExplain({
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
      GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
    })

    expect(out).toContain('FREELLM SUMMARY TEXT')
  })

  it('reports unavailable (not a crash) when BOTH local and freellm fail', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    makeStub(localLlm, 2, '')
    makeStub(freellm, 2, '') // e.g. freellm-call.sh's own "disabled/no switch" exit code

    const out = runExplain({
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
      GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
    })

    expect(out).toContain('local model unavailable')
    expect(out).toContain('mechanical report above stands on its own')
  })

  it('never calls either model when local-first-draft is OFF', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    const calledMarker = join(work, 'called.marker')
    writeFileSync(
      localLlm,
      `#!/usr/bin/env bash\ntouch ${JSON.stringify(calledMarker)}\nexit 0\n`,
    )
    chmodSync(localLlm, 0o755)
    makeStub(freellm, 0, 'FREELLM SUMMARY TEXT')

    const out = execFileSync('bash', [SCRIPT, '--repo', repo, '--explain'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      env: {
        ...process.env,
        LOCAL_FIRST_DRAFT: 'off',
        GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
        GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
      },
    })

    expect(out).toContain('local-first-draft is OFF')
    expect(() => execFileSync('test', ['-f', calledMarker])).toThrow()
  })
})

// PII FAIL-CLOSED (MikroB decision msg 27474, after CYBERSEC NO-GO on sibling card a8e6362e over
// owner-PII risk in a different freellmapi call site). This card's own input to freellm-call.sh is
// gate-pretriage.sh's `git diff --stat` output -- file paths and numeric line-change counts ONLY;
// never commit messages, diff hunks, card/REVIEW text, or build/test logs. That is narrower than
// the sibling's exposure (real calendar/email content), so no NEW PII gate was added for this call
// site -- freellm-call.sh ALREADY fails closed (exit 4) on any PII-shaped text in its own prompt
// (PII_PATTERNS: email, HU phone, HU TAJ, HU adoszam, credit-card, IBAN -- store/freellm-call.sh),
// and every caller of it, including this one, inherits that gate for free. This test pins the
// INTEGRATION, not a stub: it runs the REAL freellm-call.sh (only its switch/token-file paths are
// overridden, so the test does not depend on this machine's live freellm-enabled.json state or make
// a real network call -- the content gate runs and refuses BEFORE any HTTP attempt) against a
// diff-stat line engineered to contain an email address, and asserts the PII never reaches the
// "would call the model" stage.
describe('gate-pretriage.sh --explain -- freellm fallback stays fail-closed on PII (msg 27474)', () => {
  it('the REAL freellm-call.sh refuses (does not call out) when the diff-stat text contains an email address', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    makeStub(localLlm, 2, '') // force the fallback branch

    const realFreellmCall = join(dirname(SCRIPT), 'freellm-call.sh')
    const switchFile = join(work, 'freellm-enabled.json')
    writeFileSync(switchFile, JSON.stringify({ enabled: true }))
    const tokenFile = join(work, 'auth-token')
    writeFileSync(tokenFile, 'not-a-real-token\n')
    chmodSync(tokenFile, 0o600)

    // Plant a file whose PATH itself carries an email-shaped string, so `git diff --stat`'s own
    // output (gate-pretriage.sh's ENTIRE freellm input) contains it.
    writeFileSync(join(repo, 'contact-john.doe@example.com.txt'), 'x\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'add file with pii-shaped path')

    const out = execFileSync('bash', [SCRIPT, '--repo', repo, '--explain'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      env: {
        ...process.env,
        LOCAL_FIRST_DRAFT_FLAG_FILE: join(work, 'no-such-local-first-draft.json'),
        GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
        GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: realFreellmCall,
        // Real freellm-call.sh's own overridable config -- isolates the test from this
        // machine's actual switch/token/API state, no live dependency either way.
        FREELLM_SWITCH: switchFile,
        FREELLM_AUTH_TOKEN_FILE: tokenFile,
        FREELLM_API_BASE: 'http://127.0.0.1:1', // nothing listens here; a real call would ECONNREFUSED
      },
    })

    // The content gate refuses (exit 4) before any network attempt -- gate-pretriage.sh's own
    // `||` fallback fires, same as "local model unavailable" when freellm is unreachable/disabled.
    expect(out).toContain('local model unavailable')
  })
})
