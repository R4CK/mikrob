// gate-pretriage-card.sh's opt-in advisory-summary append (card 7c1182f6): the routine,
// unattended ~30-minute gate-reconciler caller is the "routine caller" this card wires freellmapi
// usage into. OFF by default (no switch file) so every pre-existing test/behaviour in
// gate-pretriage-card.test.ts stays byte-identical; this file only covers the NEW, opt-in path.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store', 'gate-pretriage-card.sh')

let repo: string
let work: string

const git = (...args: string[]): void => {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
}

function makeStub(path: string, code: number, text = ''): void {
  writeFileSync(
    path,
    `#!/usr/bin/env bash\ncat >/dev/null\n${text ? `echo ${JSON.stringify(text)}\n` : ''}exit ${code}\n`,
  )
  chmodSync(path, 0o755)
}

function run(env: Record<string, string>): string {
  git('add', '-A')
  git('commit', '-q', '-m', 'change')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim()
  return execFileSync('bash', [SCRIPT, '--repo', repo, '--sha', sha, '--dry-run'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    env: {
      ...process.env,
      LOCAL_FIRST_DRAFT_FLAG_FILE: join(work, 'no-such-local-first-draft.json'),
      ...env,
    },
  })
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'gpt-card-explain-'))
  work = mkdtempSync(join(tmpdir(), 'gpt-card-explain-stubs-'))
  git('init', '-q')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 'Tester')
  writeFileSync(join(repo, 'seed.md'), '# seed\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'seed')
  writeFileSync(join(repo, 'src.ts'), 'export const x = 1\n')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
})

describe('gate-pretriage-card.sh advisory summary -- opt-in switch (card 7c1182f6)', () => {
  it('appends nothing when the switch file is absent (default, unchanged behaviour)', () => {
    const localLlm = join(work, 'local-llm-stub.sh')
    makeStub(localLlm, 0, 'SHOULD NOT APPEAR')
    const body = run({
      GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE: join(work, 'no-such-switch.json'),
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
    })
    expect(body).not.toContain('ADVISORY local-model summary')
    expect(body).not.toContain('SHOULD NOT APPEAR')
  })

  it('appends nothing when the switch file says {"enabled": false}', () => {
    const switchFile = join(work, 'switch.json')
    writeFileSync(switchFile, JSON.stringify({ enabled: false }))
    const localLlm = join(work, 'local-llm-stub.sh')
    makeStub(localLlm, 0, 'SHOULD NOT APPEAR')
    const body = run({
      GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE: switchFile,
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
    })
    expect(body).not.toContain('ADVISORY local-model summary')
  })

  it('appends the local-model summary when the switch is on and the local model succeeds', () => {
    const switchFile = join(work, 'switch.json')
    writeFileSync(switchFile, JSON.stringify({ enabled: true }))
    const localLlm = join(work, 'local-llm-stub.sh')
    makeStub(localLlm, 0, 'LOCAL SUMMARY TEXT')
    const body = run({
      GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE: switchFile,
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
    })
    expect(body).toContain('ADVISORY local-model summary')
    expect(body).toContain('LOCAL SUMMARY TEXT')
    // still never a verdict word, even with the advisory block appended
    expect(body).not.toMatch(/\b(PASS|FAIL|GO|NO-GO)\b/i)
  })

  it('falls back to freellm and appends ITS summary when the local model is down', () => {
    const switchFile = join(work, 'switch.json')
    writeFileSync(switchFile, JSON.stringify({ enabled: true }))
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    makeStub(localLlm, 2, '')
    makeStub(freellm, 0, 'FREELLM SUMMARY TEXT')
    const body = run({
      GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE: switchFile,
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
      GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
    })
    expect(body).toContain('FREELLM SUMMARY TEXT')
  })

  it('never crashes when both local and freellm fail -- reports unavailable, not a verdict', () => {
    const switchFile = join(work, 'switch.json')
    writeFileSync(switchFile, JSON.stringify({ enabled: true }))
    const localLlm = join(work, 'local-llm-stub.sh')
    const freellm = join(work, 'freellm-stub.sh')
    makeStub(localLlm, 2, '')
    makeStub(freellm, 2, '')
    const body = run({
      GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE: switchFile,
      GATE_PRETRIAGE_LOCAL_LLM_OVERRIDE: localLlm,
      GATE_PRETRIAGE_FREELLM_CALL_OVERRIDE: freellm,
    })
    expect(body).toContain('GATE PRE-TRIAGE (mechanikus, verdict:null)')
    expect(body).toContain('local model unavailable')
    expect(body).not.toMatch(/\b(PASS|FAIL|GO|NO-GO)\b/i)
  })
})
