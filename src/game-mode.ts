// "Jatek mod" (game mode) GPU free/restore -- card 77f70f8f, Peti Telegram 14912/14914.
//
// Single source of truth for the ON/OFF transition, shared by the dashboard API
// (web/routes/game-mode.ts) and the owner Telegram commands (/gpu-free, /gpu-back,
// registered in builtin-commands.ts) -- one caller, one behavior, never two implementations
// of the same service-control action drifting apart.
//
// The actual logic (master switch, model unload, in-flight kill, service stop/start, state
// persistence) lives in store/game-mode.sh, which this module shells out to -- the SAME split
// every other dashboard<->shell integration in this codebase uses (vault-ssh-keys.ts ->
// ssh-keygen, background-tasks.ts -> tmux), so the shell side stays independently testable
// (store/game-mode.sh --selftest) and reusable from a Telegram command, a scheduled task, or a
// human at a terminal, without going through HTTP at all.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { PROJECT_ROOT } from './config.js'
import { logger } from './logger.js'

const execFileAsync = promisify(execFile)

const GAME_MODE_SCRIPT = join(PROJECT_ROOT, 'store', 'game-mode.sh')

export interface GameModeStep {
  step: string
  ok: boolean
  detail: string
}

export interface GameModeStatus {
  active: boolean
  setAt: number | null
  by: string | null
  reason: string | null
  errors: GameModeStep[]
  // F-3 (card 77f70f8f fix round, CYBERSEC NO-GO 40290): whether the last recorded ON/OFF
  // transition finished (false) or was left mid-run, e.g. killed by the route's 60s execFile
  // timeout (true) -- so a status read after a killed transition reports what is actually known
  // instead of looking identical to a clean finish. Optional: an older state file (written before
  // this fix) simply omits it, which getGameModeStatus() must not treat as an error.
  inProgress?: boolean
  action?: 'on' | 'off' | null
  measured: {
    vram: { present: boolean; usedMiB?: number; totalMiB?: number; error?: string }
    ollamaUp: boolean
    loadedModels: string[]
  }
}

export interface GameModeResult {
  ok: boolean
  status: GameModeStatus
  message: string
}

// Beszedes hibauzenet (rule 12): names which step(s) failed, in plain language, rather than a
// bare "failed" -- the owner reading this on a phone needs to know whether the GPU actually
// freed up or not, not just that "something went wrong".
//
// L-2 (CYBERSEC NO-GO 40290/40342): this used to decide purely from status.errors, so the one
// failure shape that leaves errors empty -- write_state() itself failing (F-4, an unwritable
// state dir) -- fell through to the CLEAN SUCCESS text even though the script's own exit code
// said the run failed. Both the dashboard route and the Telegram handlers (/gpufree, /gpuback)
// display ONLY this message, never status.ok/inProgress/action directly, so the dishonesty was
// never visible to the owner. `ok` and `status.inProgress` are now checked FIRST, before errors.
function speakingMessage(action: 'on' | 'off', status: GameModeStatus, ok: boolean): string {
  if (!ok && status.errors.length === 0) {
    return action === 'on'
      ? 'Jatek mod BE: a lepesek talan lefutottak, de az allapot MENTESE nem sikerult (irhatatlan state-dir?) -- nezd meg a /status-t, nem biztos hogy a GPU valoban szabad.'
      : 'Jatek mod KI: a lepesek talan lefutottak, de az allapot MENTESE nem sikerult (irhatatlan state-dir?) -- nezd meg a /status-t, nem biztos hogy tenyleg visszaallt.'
  }
  if (status.inProgress) {
    return action === 'on'
      ? 'Jatek mod BE: FELBESZAKADT futas (csak reszben keszult el) -- nezd meg a /status-t, es probald ujra a /gpufree-t.'
      : 'Jatek mod KI: FELBESZAKADT futas (csak reszben keszult el) -- nezd meg a /status-t, es probald ujra a /gpuback-ot.'
  }
  if (status.errors.length === 0) {
    return action === 'on'
      ? 'Jatek mod BE: a helyi LLM kikapcsolva, a betoltott modellek lepakolva, az Ollama leallitva.'
      : 'Jatek mod KI: az Ollama es az orzo-timer visszainditva, a helyi LLM kapcsolo visszaallitva.'
  }
  const steps = status.errors.map(e => `${e.step} (${e.detail.slice(0, 200)})`).join('; ')
  return action === 'on'
    ? `Jatek mod BE: NEM MINDEN lepes sikerult -- ${steps}. A GPU lehet, hogy csak reszben szabadult fel, nezd meg a /status-t.`
    : `Jatek mod KI: NEM MINDEN lepes sikerult -- ${steps}. Az Ollama/orzo allapota nem biztos, hogy helyreallt, nezd meg a /status-t.`
}

async function runScript(args: string[]): Promise<{ stdout: string; ok: boolean }> {
  try {
    const { stdout } = await execFileAsync('bash', [GAME_MODE_SCRIPT, ...args], { timeout: 60_000, encoding: 'utf-8' })
    return { stdout, ok: true }
  } catch (err: unknown) {
    // The script exits 1 when one or more steps failed, but still prints the full status JSON on
    // stdout (never throws away what it measured just because a step errored) -- node's execFile
    // treats any non-zero exit as a rejection, so stdout has to be recovered from the error object.
    const e = err as { stdout?: string; code?: number }
    if (typeof e.stdout === 'string' && e.stdout.trim()) {
      return { stdout: e.stdout, ok: false }
    }
    logger.error({ err }, 'game-mode.sh invocation failed with no usable stdout')
    throw err
  }
}

export async function getGameModeStatus(): Promise<GameModeStatus> {
  const { stdout } = await runScript(['status'])
  return JSON.parse(stdout) as GameModeStatus
}

export async function setGameMode(action: 'on' | 'off', by: string, reason?: string): Promise<GameModeResult> {
  const args = action === 'on' ? ['on', '--by', by, '--reason', reason ?? ''] : ['off', '--by', by]
  const { stdout, ok } = await runScript(args)
  const status = JSON.parse(stdout) as GameModeStatus
  return { ok, status, message: speakingMessage(action, status, ok) }
}
