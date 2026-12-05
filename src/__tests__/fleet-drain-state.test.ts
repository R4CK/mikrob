import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeDrainRow, type DrainStateRow } from '../web/fleet-drain-state.js'

// Card cbeccdfc R3: one row per agent, keyed by agent id, two states only (draining/parked --
// resumption is the row's ABSENCE, not a third state). writeDrainRow takes the path explicitly
// so this test never touches the real store/fleet-drain-state.json.

describe('fleet-drain-state: writeDrainRow (cbeccdfc R3)', () => {
  const dirs: string[] = []
  function tmpPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-drain-state-test-'))
    dirs.push(dir)
    return join(dir, 'fleet-drain-state.json')
  }
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  it('creates the file fresh when it does not exist, with the exact R3 row shape', () => {
    const path = tmpPath()
    const ok = writeDrainRow(path, 'backend', 'drain-abc', 600, 1_000)
    expect(ok).toBe(true)
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, DrainStateRow>
    expect(parsed.backend).toEqual({ agent: 'backend', drain_id: 'drain-abc', state: 'draining', started_at: 1_000, ttl_sec: 600 })
  })

  it('replaces (not appends) the row for the same agent, keeps other agents untouched', () => {
    const path = tmpPath()
    writeDrainRow(path, 'backend', 'drain-1', 600, 1_000)
    writeDrainRow(path, 'qa', 'drain-2', 600, 1_000)
    writeDrainRow(path, 'backend', 'drain-3', 300, 2_000)
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, DrainStateRow>
    expect(Object.keys(parsed).sort()).toEqual(['backend', 'qa'])
    expect(parsed.backend).toEqual({ agent: 'backend', drain_id: 'drain-3', state: 'draining', started_at: 2_000, ttl_sec: 300 })
    expect(parsed.qa.drain_id).toBe('drain-2')
  })

  it('refuses to write (fail-closed) when the existing file is present but unreadable JSON', () => {
    const path = tmpPath()
    writeFileSync(path, '{ not json')
    const ok = writeDrainRow(path, 'backend', 'drain-x', 600, 1_000)
    expect(ok).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('{ not json') // untouched, not clobbered
  })
})
