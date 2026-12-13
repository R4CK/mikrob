// Agent package installer: the disk phase (subtask 4 of card a7af3fe5).
//
// Base-creation seam (MIKROB-DONTES, kanban comment 45142, option b): upstream ports this step
// through writeAgentBase (src/web/agent-create.ts), an extraction out of routes/agents.ts. This
// fork has not made that extraction -- routes/agents.ts keeps the same 7-step sequence inline
// (POST /api/agents, src/web/routes/agents.ts:1417-1430). writeInstalledAgentBase below replicates
// that exact sequence for the package installer, calling the same already-exported functions
// routes/agents.ts calls; routes/agents.ts itself is unmodified. A future upstream sync on
// install.ts/agent-create.ts should re-check this seam against any change to writeAgentBase.
import { scaffoldAgentDir, writeAgentSettingsFromProfile } from '../agent-scaffold.js'
import { writeAgentModel, writeAgentCustomProvider, writeAgentSecurityProfile, writeAgentDisplayName } from '../agent-config.js'
import { loadProfileTemplate } from '../profiles.js'
import { seedContextGuardForNewAgent } from '../context-guard-store.js'

export interface InstalledAgentBase {
  model: string
  profileId: string
  customProvider: string | null
  displayName?: string
}

/**
 * Parity checklist against upstream writeAgentBase (MIKROB-DONTES condition 2), verified against
 * routes/agents.ts:1417-1430 (kanban comment 45144):
 *   1. scaffoldAgentDir(name)                                           -- same call
 *   2. writeAgentModel(name, base.model)                                -- same call
 *   3. if (base.customProvider) writeAgentCustomProvider(...)           -- same guard + call
 *   4. writeAgentSecurityProfile(name, base.profileId)                  -- same call
 *   5. writeAgentSettingsFromProfile(name, loadProfileTemplate(...))    -- same call
 *   6. seedContextGuardForNewAgent(name)                                -- same call, same ordering
 *   7. if (base.displayName && base.displayName !== name) writeAgentDisplayName(...) -- same guard + call
 * Not covered here (by design, matching upstream): personality generation (CLAUDE.md/SOUL.md) is a
 * separate step upstream's own caller performs after writeAgentBase; the package installer writes
 * its own CLAUDE.md/SOUL.md from the verified package content instead (step3bShell/step5Files).
 */
export function writeInstalledAgentBase(name: string, base: InstalledAgentBase): void {
  scaffoldAgentDir(name)
  writeAgentModel(name, base.model)
  if (base.customProvider) writeAgentCustomProvider(name, base.customProvider)
  writeAgentSecurityProfile(name, base.profileId)
  writeAgentSettingsFromProfile(name, loadProfileTemplate(base.profileId))
  seedContextGuardForNewAgent(name)
  if (base.displayName && base.displayName !== name) writeAgentDisplayName(name, base.displayName)
}
