import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

const scaffoldAgentDir = vi.fn()
const writeAgentModel = vi.fn()
const writeAgentCustomProvider = vi.fn()
const writeAgentSecurityProfile = vi.fn()
const writeAgentSettingsFromProfile = vi.fn()
const writeAgentDisplayName = vi.fn()
const seedContextGuardForNewAgent = vi.fn()
const loadProfileTemplate = vi.fn((id: string) => ({ id, template: `profile-${id}` }))

vi.mock('../web/agent-scaffold.js', () => ({
  scaffoldAgentDir: (...args: unknown[]) => scaffoldAgentDir(...args),
  writeAgentSettingsFromProfile: (...args: unknown[]) => writeAgentSettingsFromProfile(...args),
}))
vi.mock('../web/agent-config.js', () => ({
  writeAgentModel: (...args: unknown[]) => writeAgentModel(...args),
  writeAgentCustomProvider: (...args: unknown[]) => writeAgentCustomProvider(...args),
  writeAgentSecurityProfile: (...args: unknown[]) => writeAgentSecurityProfile(...args),
  writeAgentDisplayName: (...args: unknown[]) => writeAgentDisplayName(...args),
}))
vi.mock('../web/profiles.js', () => ({
  loadProfileTemplate: (...args: [string]) => loadProfileTemplate(...args),
}))
vi.mock('../web/context-guard-store.js', () => ({
  seedContextGuardForNewAgent: (...args: unknown[]) => seedContextGuardForNewAgent(...args),
}))

import { writeInstalledAgentBase } from '../web/agent-package/install.js'

describe('writeInstalledAgentBase', () => {
  const calls: string[] = []
  beforeEach(() => {
    calls.length = 0
    for (const fn of [scaffoldAgentDir, writeAgentModel, writeAgentCustomProvider, writeAgentSecurityProfile,
      writeAgentSettingsFromProfile, writeAgentDisplayName, seedContextGuardForNewAgent]) {
      fn.mockReset()
    }
    loadProfileTemplate.mockImplementation((id: string) => ({ id, template: `profile-${id}` }))
    scaffoldAgentDir.mockImplementation(() => calls.push('scaffoldAgentDir'))
    writeAgentModel.mockImplementation(() => calls.push('writeAgentModel'))
    writeAgentCustomProvider.mockImplementation(() => calls.push('writeAgentCustomProvider'))
    writeAgentSecurityProfile.mockImplementation(() => calls.push('writeAgentSecurityProfile'))
    writeAgentSettingsFromProfile.mockImplementation(() => calls.push('writeAgentSettingsFromProfile'))
    seedContextGuardForNewAgent.mockImplementation(() => calls.push('seedContextGuardForNewAgent'))
    writeAgentDisplayName.mockImplementation(() => calls.push('writeAgentDisplayName'))
  })
  afterEach(() => vi.restoreAllMocks())

  test('performs the 7 steps in the exact order routes/agents.ts uses for POST /api/agents', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null, displayName: 'Pkg Agent' })
    expect(calls).toEqual([
      'scaffoldAgentDir', 'writeAgentModel', 'writeAgentSecurityProfile', 'writeAgentSettingsFromProfile',
      'seedContextGuardForNewAgent', 'writeAgentDisplayName',
    ])
  })

  test('skips writeAgentCustomProvider when customProvider is null', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null })
    expect(writeAgentCustomProvider).not.toHaveBeenCalled()
  })

  test('calls writeAgentCustomProvider when customProvider is set', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: 'my-provider' })
    expect(writeAgentCustomProvider).toHaveBeenCalledWith('pkgagent', 'my-provider')
    expect(calls.indexOf('scaffoldAgentDir')).toBeLessThan(calls.indexOf('writeAgentCustomProvider'))
    expect(calls.indexOf('writeAgentCustomProvider')).toBeLessThan(calls.indexOf('writeAgentSecurityProfile'))
  })

  test('skips writeAgentDisplayName when displayName is absent', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null })
    expect(writeAgentDisplayName).not.toHaveBeenCalled()
  })

  test('skips writeAgentDisplayName when displayName equals the slug (same guard as routes/agents.ts)', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null, displayName: 'pkgagent' })
    expect(writeAgentDisplayName).not.toHaveBeenCalled()
  })

  test('calls writeAgentDisplayName when displayName differs from the slug', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null, displayName: 'Pkg Agent' })
    expect(writeAgentDisplayName).toHaveBeenCalledWith('pkgagent', 'Pkg Agent')
  })

  test('passes model and profileId through to writeAgentModel/writeAgentSecurityProfile/loadProfileTemplate', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-opus-5-5', profileId: 'restricted', customProvider: null })
    expect(writeAgentModel).toHaveBeenCalledWith('pkgagent', 'claude-opus-5-5')
    expect(writeAgentSecurityProfile).toHaveBeenCalledWith('pkgagent', 'restricted')
    expect(loadProfileTemplate).toHaveBeenCalledWith('restricted')
    expect(writeAgentSettingsFromProfile).toHaveBeenCalledWith('pkgagent', { id: 'restricted', template: 'profile-restricted' })
  })

  test('seedContextGuardForNewAgent runs before displayName write, same ordering as routes/agents.ts:1429-1430', () => {
    writeInstalledAgentBase('pkgagent', { model: 'claude-sonnet-5', profileId: 'default', customProvider: null, displayName: 'Pkg Agent' })
    expect(calls.indexOf('seedContextGuardForNewAgent')).toBeLessThan(calls.indexOf('writeAgentDisplayName'))
  })
})
