import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Card d0e35731: `dashboard-user device-key:mint/:revoke` -- the missing CLI path to mint a
// personal (non-agent) device key, which isHumanCaller (game-mode.ts and siblings) already
// treats as human. Same isolated-DB pattern as dashboard-user-agent-key-cli.test.ts (card
// 0244910e), never the real store/claudeclaw.db.

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const SCRIPT = join(ROOT, 'scripts', 'dashboard-user.ts')

let dir: string
let dbPath: string

function extractKeyLine(stdout: string): string {
  const candidates = stdout.split('\n').filter((l) => /^mvdk_[A-Za-z0-9_-]{20,}$/.test(l))
  expect(candidates.length).toBe(1)
  return candidates[0]!
}

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX, [SCRIPT, ...args], {
      encoding: 'utf-8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DASHBOARD_USER_DB_OVERRIDE: dbPath },
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-user-device-key-cli-'))
  dbPath = join(dir, 'isolated.db')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('dashboard-user device-key:mint / device-key:revoke CLI (d0e35731)', () => {
  it('mint: happy path prints a key-shaped line on stdout', () => {
    const r = run(['device-key:mint', 'Peti'])
    expect(r.status).toBe(0)
    extractKeyLine(r.stdout)
  })

  it('mint: a name starting with the reserved agent: prefix is refused -- it would read as non-human', () => {
    const r = run(['device-key:mint', 'agent:peti'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('reserved for fleet agent identity keys')
  })

  it('mint: an invalid name (semicolon) is rejected', () => {
    const r = run(['device-key:mint', 'semi;colon'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Invalid name')
  })

  it('mint: --expires-days must be a positive number', () => {
    const r = run(['device-key:mint', 'Peti', '--expires-days=0'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Invalid --expires-days')
  })

  it('mint: two different names each mint their own independent key', () => {
    const a = run(['device-key:mint', 'Peti-phone'])
    const b = run(['device-key:mint', 'Peti-laptop'])
    expect(extractKeyLine(a.stdout)).not.toBe(extractKeyLine(b.stdout))
  })

  it('revoke: happy path revokes exactly the minted key', () => {
    run(['device-key:mint', 'Peti'])
    const r = run(['device-key:revoke', 'Peti'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Revoked 1 key')
  })

  it('revoke: a never-minted name reports 0 revoked and a non-zero exit', () => {
    const r = run(['device-key:revoke', 'never-minted-xyz'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('No device key found')
  })
})
