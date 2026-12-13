// Dashboard API for "Jatek mod" (game mode) GPU free/restore -- card 77f70f8f.
//
// GET  /api/game-mode       -> measured status (VRAM, Ollama up/down, loaded models), any auth.
// POST /api/game-mode/on    -> free the GPU (master switch off, models unloaded, calls stopped,
//                               Ollama + down-guard stopped).
// POST /api/game-mode/off   -> restore (Ollama + down-guard started, master switch restored).
//
// Both writes are human-credential-only (owner session, or a device key that is NOT one of the
// `agent:<id>` keys issued to fleet agents), same posture and same exclusion convention as
// POST /api/local-llm/first-draft-enabled's re-enable direction (local-llm.ts) -- unlike that
// switch, BOTH directions here execute real service control (systemctl stop/start, process
// kill), so there is no "safe direction" to leave open to the shared fleet token; a forged ON
// would stop infrastructure out from under running agents, a forged OFF would restart a service
// an owner deliberately stopped.
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { agentKeyToAgentId } from '../auth-device-keys.js'
import { getGameModeStatus, setGameMode } from '../../game-mode.js'
import type { RouteContext } from './types.js'

function isHumanCaller(ctx: RouteContext): boolean {
  if (ctx.auth?.kind === 'session') return true
  return ctx.auth?.kind === 'device' && agentKeyToAgentId(ctx.auth.device) === null
}

function callerLabel(ctx: RouteContext): string {
  if (ctx.auth?.kind === 'session') return `session:${ctx.auth.user ?? 'unknown'}`
  if (ctx.auth?.kind === 'device') return `device:${ctx.auth.device ?? 'unknown'}`
  return ctx.auth?.kind ?? 'none'
}

export async function tryHandleGameMode(ctx: RouteContext): Promise<boolean> {
  const { path, method, res } = ctx

  if (path === '/api/game-mode' && method === 'GET') {
    try {
      json(res, await getGameModeStatus())
    } catch (err) {
      logger.error({ err }, 'game-mode: status read failed')
      json(res, { error: 'status_failed', message: 'Az allapot lekerese nem sikerult, probald ujra.' }, 500)
    }
    return true
  }

  if ((path === '/api/game-mode/on' || path === '/api/game-mode/off') && method === 'POST') {
    if (!isHumanCaller(ctx)) {
      logger.warn({ authKind: ctx.auth?.kind ?? 'none' }, 'game-mode: write rejected for non-human credential')
      json(res, {
        error: 'A jatek mod csak a tulajdonos bejelentkezett munkamenetebol vagy sajat eszkozkulcsaval kapcsolhato, a megosztott flotta-tokennel nem. Ha ez a bongesz csak a megosztott tokent ismeri, kerj egy sajat eszkozkulcsot (dashboard-user device-key:mint) a backendtol.',
      }, 403)
      return true
    }
    const action = path === '/api/game-mode/on' ? 'on' : 'off'
    let reason = ''
    if (action === 'on') {
      const bodyText = (await readBody(ctx.req)).toString()
      try {
        const parsed = bodyText.trim() ? JSON.parse(bodyText) : {}
        if (typeof parsed.reason === 'string') reason = parsed.reason.trim().slice(0, 500)
      } catch {
        // No body or invalid JSON is fine here -- the reason is optional context, not a required field.
      }
    }
    try {
      const result = await setGameMode(action, callerLabel(ctx), reason)
      json(res, result, result.ok ? 200 : 502)
    } catch (err) {
      logger.error({ err, action }, 'game-mode: transition failed')
      json(res, {
        error: 'transition_failed',
        message: action === 'on'
          ? 'A jatek mod bekapcsolasa nem sikerult (a script nem futott le) -- probald ujra, es nezd meg a /status-t.'
          : 'A jatek mod kikapcsolasa nem sikerult (a script nem futott le) -- probald ujra, es nezd meg a /status-t.',
      }, 500)
    }
    return true
  }

  return false
}
