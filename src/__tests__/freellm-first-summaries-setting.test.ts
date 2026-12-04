/**
 * Card a8e6362e rescope (MikroB decision 41232, F-4): the freellm-first attempt in local-llm.sh
 * must be OFF by default behind a REGISTERED platform setting (not a bare file flag), and turning
 * it ON must be treated as a security-loosening change (so the shared fleet token cannot enable
 * its own outbound-data path -- only an owner session or a full-scope device key may).
 */
import { describe, expect, it } from 'vitest'
import { getSettingDefinition, validateSettingValue } from '../config-registry.js'

describe('FREELLM_FIRST_SUMMARIES_ENABLED setting', () => {
  it('is registered as an off-by-default, non-secret, hot-reloadable boolean', () => {
    const def = getSettingDefinition('FREELLM_FIRST_SUMMARIES_ENABLED')
    expect(def).toBeDefined()
    expect(def!.type).toBe('boolean')
    expect(def!.default).toBe('0')
    expect(def!.module).toBe('local-llm')
    expect(def!.secret).toBe(false)
    expect(def!.description.length).toBeGreaterThan(0)
  })

  it('the boolean validator persists canonical "1"/"0"', () => {
    const def = getSettingDefinition('FREELLM_FIRST_SUMMARIES_ENABLED')!
    expect(validateSettingValue(def, true)).toEqual({ ok: true, value: '1' })
    expect(validateSettingValue(def, 'false')).toEqual({ ok: true, value: '0' })
  })

  it('turning it ON (0 -> 1) loosens; turning it OFF, or leaving it either way, does not', () => {
    const def = getSettingDefinition('FREELLM_FIRST_SUMMARIES_ENABLED')!
    expect(def.loosens).toBeDefined()
    expect(def.loosens!('0', '1')).toBe(true)
    expect(def.loosens!('1', '0')).toBe(false)
    expect(def.loosens!('0', '0')).toBe(false)
    expect(def.loosens!('1', '1')).toBe(false)
  })
})
