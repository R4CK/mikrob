import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { SETTINGS_REGISTRY, getSettingDefinition, listSettingModules, validateSettingValue, validateUnitFloat } from '../config-registry.js'

describe('config-registry', () => {
  it('registers the kanban WIP keys as non-secret, hot-reloadable, module=kanban', () => {
    // Robust to later registry growth (system/heartbeat/ideabox modules etc.):
    // assert the kanban WIP subset's invariants, not the registry's exact size.
    const kanban = SETTINGS_REGISTRY.filter((s) => s.module === 'kanban')
    // the original v1 kanban WIP keys must all still be present
    expect(kanban.length).toBeGreaterThanOrEqual(9)
    // kanban WIP settings are user-tunable: never secret, hot-reloadable (no restart)
    expect(kanban.every((s) => s.secret === false)).toBe(true)
    expect(kanban.every((s) => s.requiresRestart === false)).toBe(true)
    // registry-wide invariant: the Settings UI must never surface a secret key
    expect(SETTINGS_REGISTRY.every((s) => s.secret === false)).toBe(true)
    expect(getSettingDefinition('KANBAN_WIP_PLANNED')?.module).toBe('kanban')
  })

  it('getSettingDefinition finds a known key and returns undefined for unknown', () => {
    expect(getSettingDefinition('KANBAN_WIP_PLANNED')?.type).toBe('int')
    expect(getSettingDefinition('NOT_A_REAL_KEY')).toBeUndefined()
  })

  it('listSettingModules returns the distinct modules present in the registry', () => {
    // Robust: derive the expected module set from the registry rather than
    // pinning a hard-coded list, so it survives new modules being added.
    const mods = listSettingModules()
    expect(new Set(mods).size).toBe(mods.length) // distinct, no duplicates
    expect(new Set(mods)).toEqual(new Set(SETTINGS_REGISTRY.map((s) => s.module)))
    expect(mods).toContain('kanban')
  })

  // Opt-in operator switches consumed as boot-time consts in src/config.ts.
  // Default must stay '0' (config.ts resolves an unset key to false), and the
  // UI must flag the restart, since the value is read once at module load.
  it.each(['SUBAGENT_INBOX_TEE', 'SUBAGENT_TELEGRAM_WAKE_ENABLED', 'VOICE_TRANSCRIBE_INBOUND', 'TELEGRAM_TOPICS_ENABLED'])(
    'registers %s as an off-by-default boolean that requires a restart',
    (key) => {
      const def = getSettingDefinition(key)
      expect(def).toBeDefined()
      expect(def!.type).toBe('boolean')
      expect(def!.default).toBe('0')
      expect(def!.module).toBe('channels')
      expect(def!.secret).toBe(false)
      expect(def!.requiresRestart).toBe(true)
      expect(def!.description.length).toBeGreaterThan(0)
      // the boolean validator persists canonical '1'/'0'
      expect(validateSettingValue(def!, true)).toEqual({ ok: true, value: '1' })
      expect(validateSettingValue(def!, 'false')).toEqual({ ok: true, value: '0' })
    },
  )

  // The canonical '1' the Settings page writes must be a value the consumer
  // accepts. Pin the parser in src/config.ts: if it ever stops accepting '1',
  // a switch saved as on would silently stay off.
  it.each(['SUBAGENT_INBOX_TEE', 'SUBAGENT_TELEGRAM_WAKE_ENABLED', 'VOICE_TRANSCRIBE_INBOUND'])(
    'src/config.ts parses %s so that the saved "1" means on',
    (key) => {
      const code = readFileSync(join(process.cwd(), 'src', 'config.ts'), 'utf-8')
      const parse = new RegExp(
        String.raw`export const ${key} =\s*\['1', 'true', 'yes', 'on'\]\.includes\(\(cfg\('${key}'\) \?\? ''\)\.trim\(\)\.toLowerCase\(\)\)`,
      )
      expect(code).toMatch(parse)
    },
  )

  it('registers each key at most once', () => {
    const keys = SETTINGS_REGISTRY.map((s) => s.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  // Card 70973ca7 (Peti döntés 2026-11-07, Telegram 13239): the knowledge graph must be ON by
  // default fleet-wide, not opt-in -- pin the registry defaults directly so a future revert
  // to '0' fails this test instead of silently shipping. KG_INJECT_ENABLED is pinned separately
  // below: card 0c9727f0 (Peti döntés 2026-12-01, Telegram 15014) retired the automatic
  // dispatch/pickup injection specifically (0 'used' events, 84% empty searches), superseding
  // 70973ca7 for THIS ONE key only -- the KG database and its main switch/capture stay on, only
  // the injection and the backfill heartbeat are turned off.
  it.each(['KG_ENABLED', 'KG_CAPTURE_ENABLED'])(
    'registers %s as on by default (card 70973ca7)',
    (key) => {
      const def = getSettingDefinition(key)
      expect(def).toBeDefined()
      expect(def!.type).toBe('boolean')
      expect(def!.default).toBe('1')
      expect(def!.module).toBe('knowledge-graph')
      // the explicit OFF path must still validate and coerce to canonical '0'
      expect(validateSettingValue(def!, false)).toEqual({ ok: true, value: '0' })
    },
  )

  // Card 0c9727f0 (Peti döntés 2026-12-01, Telegram 15014): the automatic for-card injection is
  // OFF by default -- a future revert back to '1' without a new decision fails this test instead
  // of silently re-enabling the retired loop.
  it('registers KG_INJECT_ENABLED as off by default (card 0c9727f0)', () => {
    const def = getSettingDefinition('KG_INJECT_ENABLED')
    expect(def).toBeDefined()
    expect(def!.type).toBe('boolean')
    expect(def!.default).toBe('0')
    expect(def!.module).toBe('knowledge-graph')
    // the explicit ON path must still validate and coerce to canonical '1' -- the mechanism
    // stays revivable, only the default flips
    expect(validateSettingValue(def!, true)).toEqual({ ok: true, value: '1' })
  })

  // QA2 24234 (card 34c2d2a2): KG_MIN_SCORE's validator had no unit test.
  describe('validateUnitFloat', () => {
    it('accepts 0', () => {
      expect(validateUnitFloat('0')).toBeNull()
    })

    it('accepts 1', () => {
      expect(validateUnitFloat('1')).toBeNull()
    })

    it('rejects below 0', () => {
      expect(validateUnitFloat('-0.1')).not.toBeNull()
    })

    it('rejects above 1', () => {
      expect(validateUnitFloat('1.1')).not.toBeNull()
    })

    it('rejects NaN', () => {
      expect(validateUnitFloat('NaN')).not.toBeNull()
    })
  })

  describe('validateSettingValue', () => {
    it('accepts a valid int within bounds', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      const result = validateSettingValue(def, '5')
      expect(result).toEqual({ ok: true, value: 5 })
    })

    it('rejects a non-integer', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      expect(validateSettingValue(def, 'abc').ok).toBe(false)
    })

    it('rejects below min', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      expect(validateSettingValue(def, -1).ok).toBe(false)
    })

    it('rejects 0 for WARN_PCT (min 1, meaningless at 0)', () => {
      const def = getSettingDefinition('KANBAN_WIP_WARN_PCT')!
      expect(validateSettingValue(def, 0).ok).toBe(false)
    })

    it('rejects WARN_PCT above 100', () => {
      const def = getSettingDefinition('KANBAN_WIP_WARN_PCT')!
      expect(validateSettingValue(def, 101).ok).toBe(false)
    })

    describe('opt-in table retention (0 = keep forever)', () => {
      const keys = [
        ['CONVERSATION_LOG_RETENTION_DAYS', 90],
        ['OTEL_SPAN_RETENTION_DAYS', 14],
        ['AGENT_MESSAGE_RETENTION_DAYS', 30],
        ['TOOL_CALL_LOG_RETENTION_DAYS', 30],
      ] as const

      it.each(keys)('%s defaults to 0, accepts 0 and its suggested window, rejects negatives', (key, suggested) => {
        const def = getSettingDefinition(key)!
        expect(def.default).toBe(0)
        expect(validateSettingValue(def, 0)).toEqual({ ok: true, value: 0 })
        expect(validateSettingValue(def, '0')).toEqual({ ok: true, value: 0 })
        expect(validateSettingValue(def, suggested)).toEqual({ ok: true, value: suggested })
        expect(validateSettingValue(def, -1).ok).toBe(false)
        // The dashboard shows this text; it has to explain the 0 and name the window.
        expect(def.description).toContain('0 = örökre megőrzi')
        expect(def.description).toContain(`${suggested} nap`)
      })
    })

    it('accepts a valid hex color', () => {
      const def = getSettingDefinition('KANBAN_WIP_OK_COLOR')!
      expect(validateSettingValue(def, '#123abc')).toEqual({ ok: true, value: '#123abc' })
    })

    it('rejects a malformed color', () => {
      const def = getSettingDefinition('KANBAN_WIP_OK_COLOR')!
      expect(validateSettingValue(def, 'red').ok).toBe(false)
      expect(validateSettingValue(def, '#fff').ok).toBe(false)
    })

    it('enforces an explicit valueSet over type-based validation', () => {
      const def = { key: 'X', type: 'string' as const, default: 'a', description: '', module: 'm', secret: false, requiresRestart: false, valueSet: ['a', 'b'] }
      expect(validateSettingValue(def, 'a').ok).toBe(true)
      expect(validateSettingValue(def, 'c').ok).toBe(false)
    })
  })
})
