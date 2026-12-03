// store/i18n-draft.sh: fall back to freellm-call.sh when local-llm.sh is down/busy (card 61873916,
// part of ec34da99). Before this card, i18n-draft.sh only ever called local-llm.sh -- a key whose
// call failed (ollama down, model missing, gpu lock busy, local-first-draft off, etc.) was simply
// skipped, with no retry through any other route.
//
// END TO END, not source-level, same pattern as local-llm-vram-choke-point.test.ts: the script
// (plus the two helpers it unconditionally sources/reads: local-first-draft-check.sh, and its own
// freellm-call.sh/local-llm.sh call targets) is copied into a sandbox so $SCRIPT_DIR is isolated,
// and local-llm.sh / freellm-call.sh are replaced with controllable fakes -- no real Ollama, GPU
// or freellmapi needed.
import { describe, it, expect, beforeEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, copyFileSync, chmodSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let sandbox: string
let msgDir: string

function fakeScript(path: string, body: string) {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'i18n-draft-freellm-'))
  copyFileSync(join(ROOT, 'store', 'i18n-draft.sh'), join(sandbox, 'i18n-draft.sh'))
  chmodSync(join(sandbox, 'i18n-draft.sh'), 0o755)
  copyFileSync(join(ROOT, 'store', 'local-first-draft-check.sh'), join(sandbox, 'local-first-draft-check.sh'))
  // VRAM_GUARD default path ($SCRIPT_DIR/vram-guard-check.sh) deliberately left absent: the real
  // script only runs that check `if [[ -f "$VRAM_GUARD" ]]`, so omitting it skips the check
  // cleanly, same as the vram-choke-point test's own sandbox for the paths it does not exercise.

  msgDir = mkdtempSync(join(tmpdir(), 'i18n-draft-messages-'))
  writeFileSync(join(msgDir, 'en.json'), JSON.stringify({ greeting: { hello: 'Hello' } }))
  writeFileSync(join(msgDir, 'de.json'), JSON.stringify({}))
})

function run(extraEnv: Record<string, string> = {}) {
  return spawnSync(
    'bash',
    [join(sandbox, 'i18n-draft.sh'), '--messages-dir', msgDir, '--lang', 'de'],
    {
      encoding: 'utf-8',
      timeout: 15_000,
      env: { ...process.env, LOCAL_FIRST_DRAFT: 'on', ...extraEnv },
    },
  )
}

function draftJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(msgDir, 'de.draft.json'), 'utf-8'))
}

describe('i18n-draft.sh: freellm-call.sh fallback when local-llm.sh is down/busy (card 61873916)', () => {
  it('local-llm.sh succeeds: drafts from it, never touches freellm-call.sh', () => {
    fakeScript(join(sandbox, 'local-llm.sh'), 'echo "LOCAL-TRANSLATION"\nexit 0')
    fakeScript(join(sandbox, 'freellm-call.sh'), 'echo "SHOULD-NOT-RUN" >&2\nexit 1')

    const r = run()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('via_freellm=0')
    expect(draftJson()).toEqual({ greeting: { hello: 'LOCAL-TRANSLATION' } })
  })

  it('local-llm.sh exits non-zero (e.g. ollama down, rc=2): falls back to freellm-call.sh for that key', () => {
    fakeScript(join(sandbox, 'local-llm.sh'), 'echo "local-llm: ollama down" >&2\nexit 2')
    fakeScript(join(sandbox, 'freellm-call.sh'), 'cat >/dev/null\necho "FREELLM-TRANSLATION"\nexit 0')

    const r = run()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('via_freellm=1')
    expect(draftJson()).toEqual({ greeting: { hello: 'FREELLM-TRANSLATION' } })
  })

  it('local-llm.sh busy (rc=6) also triggers the fallback -- the check is "non-zero", not a fixed code', () => {
    fakeScript(join(sandbox, 'local-llm.sh'), 'exit 6')
    fakeScript(join(sandbox, 'freellm-call.sh'), 'cat >/dev/null\necho "FREELLM-TRANSLATION"\nexit 0')

    const r = run()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('via_freellm=1')
    expect(draftJson()).toEqual({ greeting: { hello: 'FREELLM-TRANSLATION' } })
  })

  it('both local-llm.sh and freellm-call.sh fail: the key is skipped, exactly as before this card', () => {
    fakeScript(join(sandbox, 'local-llm.sh'), 'exit 2')
    fakeScript(join(sandbox, 'freellm-call.sh'), 'cat >/dev/null\nexit 2')

    const r = run()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('via_freellm=0')
    expect(r.stdout).toContain('drafted=0')
    expect(draftJson()).toEqual({})
  })

  it('freellm-call.sh missing entirely: no crash, key skipped (optional fallback, not a hard dependency)', () => {
    fakeScript(join(sandbox, 'local-llm.sh'), 'exit 2')
    // no freellm-call.sh written at all

    const r = run()
    expect(r.status).toBe(0)
    expect(existsSync(join(sandbox, 'freellm-call.sh'))).toBe(false)
    expect(r.stdout).toContain('via_freellm=0')
    expect(draftJson()).toEqual({})
  })
})
