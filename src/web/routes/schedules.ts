import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  listPendingTaskRetries, deletePendingTaskRetryById, getPendingTaskRetryById, listTaskRunHistory,
} from '../../db.js'
import { MAIN_AGENT_ID, currentBotName } from '../../config.js'
import { runAgent } from '../../agent.js'
import { logger } from '../../logger.js'
import { toPendingRetryView } from '../../pending-retries.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { isValidCronShape } from '../cron.js'
import { readBody, json, RequestBodyTooLargeError } from '../http-helpers.js'
import { sanitizeScheduleName, safeJoin } from '../sanitize.js'
import { listAgentNames } from '../agent-config.js'
import { readFileOr, readJsonObjectForWrite } from '../agent-config.js'
import {
  SCHEDULED_TASKS_DIR, MAX_SCHEDULED_TASK_PROMPT_LEN,
  listScheduledTasks, writeScheduledTask, markDefaultTaskRemoved, readScheduledTask,
  type ScheduledTaskWritten, type ScheduledTask,
} from '../scheduled-tasks-io.js'
import {
  registerScheduledTask, unregisterScheduledTask, verifyScheduledTask, describeVerdict,
} from '../schedule-registry.js'
import { runScheduledTaskNow } from '../schedule-runner.js'
import { agentKeyToAgentId } from '../auth-device-keys.js'
import type { ChannelProviderType } from '../../channel-provider.js'
import type { RouteContext } from './types.js'

// Card a01d8a3d (shadow mode, before any enforce): POST/PUT /api/schedules take the agent whose
// session a task runs in from the request BODY (`data.agent`), with no comparison to the caller's
// own authenticated identity -- any caller that clears the generic bearer gate can self-schedule
// as ANY agent. Deriving identity from `ctx.auth` reuses the SAME agent-key/X-Agent-Id machinery
// 52114c2f measures; a plain shared-token or session caller (no agent claim at all) yields null
// and is never flagged -- that caller is the owner-equivalent path this card leaves untouched.
// Logs only; never refuses. Enforce (restricting writes to session/owner, or a caller scheduling
// only for itself) is a separate, later round gated on 52114c2f's own key rollout landing first
// (see the card's design-comment for the full reasoning).
function callerAgentIdentity(ctx: RouteContext): string | null {
  const auth = ctx.auth
  if (!auth) return null
  if (auth.kind === 'device') return agentKeyToAgentId(auth.device ?? null)
  if (auth.kind === 'token') return auth.agent ?? null
  return null
}

// F-B (CYBERSEC GO 35034 carry-in, comment 35035): declaredAgent comes straight from the request
// body and used to be logged as is -- unbounded length, control chars and all. Cap it to the same
// 64 chars MikroB's carry-in measured a 200090-byte log line against, and strip control chars, so
// the logged value can never grow or corrupt the log line itself. Comparison against
// callerIdentity still uses the RAW value -- only the logged copy is sanitized.
const MAX_LOGGED_AGENT_LEN = 64
// F-3 (CYBERSEC GO 42984 F-3 / CYBERED GO 42985 R-3): the stored `agent` field (task-config.json,
// read with no runtime type check) or a declared `targetSession` can be a non-string value on a
// hand-edited or corrupted file -- this used to reach `.replace` directly and throw, so the ONE
// path meant to fail closed on an identity problem (refuseIfDeviceAgentMismatch /
// refuseIfDeviceTargetSession) crashed into an uncaught 500 instead of refusing with 403/409.
function sanitizeForLog(value: unknown): string {
  if (typeof value !== 'string') return '[non-string]'
  return value.replace(/[\u0000-\u001f]/g, '').slice(0, MAX_LOGGED_AGENT_LEN)
}

// F-A (CYBERED carry-in on 42936's sibling finding, same shadow-mode design): a plain shared
// token with no X-Agent-Id resolves to a null callerIdentity in callerAgentIdentity() above, so
// warnIfAgentMismatch() never even looks at it -- this caller shape is invisible to the mismatch
// count. Without a separate counter, "0 mismatches this shadow window" is unfalsifiable: it reads
// the same whether every caller was honestly identified or every caller used this blind spot.
function logIfBlindSpotCaller(ctx: RouteContext, name: string): void {
  const auth = ctx.auth
  if (!auth || auth.kind !== 'token' || auth.agent) return
  logger.info(
    { name, path: ctx.path },
    'schedules: shared-token caller declared no agent identity (shadow blind spot, not counted in mismatch check)'
  )
}

function agentMismatch(
  ctx: RouteContext, declaredAgent: string | undefined
): { callerIdentity: string; declaredAgent: string } | null {
  const callerIdentity = callerAgentIdentity(ctx)
  if (!callerIdentity || !declaredAgent || declaredAgent === callerIdentity) return null
  return { callerIdentity, declaredAgent }
}

// F-C (MikroB decision, inter-agent msg 28712, DECISIONS.md 2026-12-05): ENFORCE (refuse) only for
// `device`-kind callers -- a device key is cryptographically bound to the caller (52114c2f), so a
// mismatch there is a real identity violation. A `token`-kind caller's identity is a self-declared
// X-Agent-Id header: a caller willing to lie in `data.agent` could lie in that header just as
// easily, so refusing on it buys no real security, only breaks a legitimate caller's honest
// mistake. That comparison stays warn-only PERMANENTLY, not as an interim step.
// CYBERSEC NO-GO 42981 (F-5/M7): the device early-return below is observationally inert at
// both current call sites -- each one calls refuseIfDeviceAgentMismatch() immediately before
// this, with an effective-agent value that already guarantees agentMismatch() returns null for
// any device caller reaching this line (either the refuse call already returned true and exited,
// or the declared value is falsy and agentMismatch's own !declaredAgent guard short-circuits).
// Kept as defense-in-depth against a future call site that skips the refuse check; a unit test
// pinning it would require exporting this function or restructuring purely for testability, which
// is not worth it for dead-code-equivalent behaviour. Stated gap, not silently glossed over.
function warnIfAgentMismatch(ctx: RouteContext, name: string, declaredAgent: string | undefined): void {
  logIfBlindSpotCaller(ctx, name)
  if (ctx.auth?.kind === 'device') return
  const mismatch = agentMismatch(ctx, declaredAgent)
  if (!mismatch) return
  logger.warn(
    { name, path: ctx.path, callerIdentity: mismatch.callerIdentity, declaredAgent: sanitizeForLog(mismatch.declaredAgent) },
    'schedules: caller identity does not match the declared agent field (shadow mode, not refused)'
  )
}

// Returns true (and writes the 403 response) when a `device`-kind caller's identity does not
// match the declared agent -- the only case F-C enforces. Call sites must check this BEFORE
// writing and return early when it is true.
function refuseIfDeviceAgentMismatch(
  res: RouteContext['res'], ctx: RouteContext, name: string, declaredAgent: string | undefined
): boolean {
  if (ctx.auth?.kind !== 'device') return false
  const mismatch = agentMismatch(ctx, declaredAgent)
  if (!mismatch) return false
  logger.warn(
    { name, path: ctx.path, callerIdentity: mismatch.callerIdentity, declaredAgent: sanitizeForLog(mismatch.declaredAgent) },
    'schedules: caller identity does not match the declared agent field (device caller, refused)'
  )
  json(res, { error: 'Caller identity does not match the declared agent', callerIdentity: mismatch.callerIdentity }, 403)
  return true
}

// F-5/R-2 (MikroB policy decision, card fe6668aa, scope addendum comment 42986), extended by
// CYBERSEC NO-GO 43000 (F-1/F-2): a device-key caller may not create a task of type `command`,
// change a task TO type `command`, set/change the raw `command` field itself, or set/change
// `preCheck`, `telegramChatId`, `channelProvider` or `sendDigestDirect` on any task, even its own
// -- all of these execute or route outside the agent's own session (a command task runs a raw
// shell command, preCheck runs a script, the other three redirect delivery to an arbitrary
// chat/channel). Only the owner via the shared token/dashboard path may touch these; prompt-type
// tasks and their other fields stay allowed.
function refuseIfDeviceRestrictedField(
  res: RouteContext['res'], ctx: RouteContext,
  data: { type?: string; command?: unknown; preCheck?: unknown; telegramChatId?: unknown; channelProvider?: unknown; sendDigestDirect?: unknown },
): boolean {
  if (ctx.auth?.kind !== 'device') return false
  if (
    data.type !== 'command' &&
    data.command === undefined &&
    data.preCheck === undefined &&
    data.telegramChatId === undefined &&
    data.channelProvider === undefined &&
    data.sendDigestDirect === undefined
  ) return false
  logger.warn(
    { path: ctx.path },
    'schedules: device caller attempted to set a restricted field (type:command, command, preCheck, telegramChatId, channelProvider, sendDigestDirect) (refused)'
  )
  json(res, { error: 'Device callers may not set type: command, command, preCheck, telegramChatId, channelProvider, or sendDigestDirect' }, 403)
  return true
}

// F-2 (CYBERSEC NO-GO 43000, MikroB decision): the field-by-field refusal above cannot enumerate
// every command-only knob (timeoutMs, failThreshold, preCheckTimeoutSeconds, and anything added
// later) -- all of them change what a command task executes or how it alerts. Rather than extend
// the list forever, a device caller may not PUT a command-type task AT ALL, regardless of which
// fields the body carries.
function refuseIfDeviceEditingCommandTask(res: RouteContext['res'], ctx: RouteContext, storedType: string | undefined): boolean {
  if (ctx.auth?.kind !== 'device') return false
  if (storedType !== 'command') return false
  logger.warn({ path: ctx.path }, 'schedules: device caller attempted to PUT a command-type task (refused)')
  json(res, { error: 'Device callers may not modify a command-type task' }, 403)
  return true
}

// N-3 (CYBERED NO-GO 42980): targetSession is a free-form override, used VERBATIM as the tmux
// session the prompt is written to (schedule-runner.ts resolveTaskTarget), AHEAD of the normal
// agent-derived session. Even a device caller honestly declaring its own agent could redirect
// delivery into an arbitrary session (e.g. the main orchestrator's channel session) through this
// field alone -- the agent-identity check above never looks at it. No device-kind caller has a
// legitimate reason to override it, so it is refused outright rather than validated.
function refuseIfDeviceTargetSession(res: RouteContext['res'], ctx: RouteContext, targetSession: string | undefined): boolean {
  if (ctx.auth?.kind !== 'device') return false
  if (!targetSession) return false
  logger.warn(
    { path: ctx.path, targetSession: sanitizeForLog(targetSession) },
    'schedules: device caller attempted to set targetSession (refused)'
  )
  json(res, { error: 'Device callers may not set targetSession' }, 403)
  return true
}

// Resolve a URL-supplied schedule name to an on-disk dir, blocking path
// traversal. sanitizeScheduleName strips everything outside [a-z0-9-] (so no
// "." or "/" survives), the empty check rejects a name that sanitized away
// (which would otherwise resolve to the tasks root and delete/overwrite it),
// and safeJoin is a belt-and-suspenders guard against escaping the base.
function resolveScheduleDir(rawName: string): { name: string; dir: string } | null {
  let decoded: string
  try { decoded = decodeURIComponent(rawName) } catch { return null }
  const name = sanitizeScheduleName(decoded)
  if (!name) return null
  try {
    return { name, dir: safeJoin(SCHEDULED_TASKS_DIR, name) }
  } catch { return null }
}

// HBSCHEDSZAM903: the hourly heartbeat digest's "enabled schedules" figure was
// the ONE number the agent computed itself (counting enabled:true in the raw
// /api/schedules array), and it drifted to a 13x error (376 reported vs 29
// real). Serve the counts pre-computed so the digest copies a number instead
// of deriving one. Pure and exported so the counting rule is unit-testable.
export function summarizeScheduledTasks(tasks: Array<{ enabled?: boolean }>): { total: number; enabled: number; disabled: number } {
  // The same rule the toggle route uses: a task is enabled unless enabled is
  // explicitly false (absent field = enabled).
  const enabled = tasks.filter(t => t.enabled !== false).length
  return { total: tasks.length, enabled, disabled: tasks.length - enabled }
}

// Scheduled-task registry: an in-place edit (PUT / toggle) rewrites the
// task starting from its CURRENT files and then registers the result. If those
// files were changed outside the API, re-registering would launder the foreign
// content (a toggle carries no prompt, a PUT rarely carries every config field),
// so the edit is refused until the operator reviews and re-registers the task
// (schedule-registry-cli) or deletes and re-creates it.
function refuseIfForeign(res: RouteContext['res'], name: string): boolean {
  const current = readScheduledTask(name)
  if (!current) return false
  const v = verifyScheduledTask(current)
  if (v.ok) return false
  json(res, {
    error: `Schedule files changed outside the dashboard API: ${describeVerdict(v)}. ` +
      `Review the files, then re-register (node dist/web/schedule-registry-cli.js register ${name}) or delete and re-create the task.`,
    registry: v.reason,
  }, 409)
  return true
}

// Record the just-written files as trusted: the bytes the route WROTE, not
// whatever is on disk a moment later (a concurrent writer in between makes the
// hashes differ and nothing is registered). A failure leaves a task on disk
// the runner will refuse (fail-closed), so the caller must hear about it.
// A create writes only SKILL.md and task-config.json into a dir that did not
// exist, so it also refuses any other file found there (noUnwrittenDirFiles).
function registerAfterWrite(
  res: RouteContext['res'], name: string, source: string, written: ScheduledTaskWritten | undefined,
  opts: { noUnwrittenDirFiles?: boolean } = {},
): boolean {
  try {
    if (registerScheduledTask(name, source, written, opts)) return true
  } catch (err) {
    logger.error({ err, name }, 'schedule-registry: registration after API write failed')
  }
  json(res, { error: 'Schedule written but NOT registered; the runner will not fire it until it is re-saved or re-registered' }, 500)
  return false
}

// The list form of a task: everything but the prompt, which is replaced by its length and
// sha256 (card 12b0f698).
export function withoutPrompt(task: ScheduledTask): Omit<ScheduledTask, 'prompt'> & { promptLength: number; promptSha256: string } {
  const { prompt, ...rest } = task
  return { ...rest, promptLength: prompt.length, promptSha256: createHash('sha256').update(prompt).digest('hex') }
}

export async function tryHandleSchedules(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/schedules/agents' && method === 'GET') {
    const agentNames = listAgentNames()
    const agents = [
      { name: MAIN_AGENT_ID, label: currentBotName(), avatar: '/api/marveen/avatar' },
      ...agentNames.map(n => ({ name: n, label: n, avatar: `/api/agents/${encodeURIComponent(n)}/avatar` }))
    ]
    json(res, agents)
    return true
  }

  if (path === '/api/schedules/expand-questions' && method === 'POST') {
    const body = await readBody(req)
    const { prompt, agent } = JSON.parse(body.toString()) as { prompt: string; agent?: string }
    if (!prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }

    const aiPrompt = `A felhasznalo egy utemezett feladatot akar letrehozni egy AI agensnek. A rovid leirasa:
"${prompt.trim()}"
${agent ? `Az agens neve: ${agent}` : ''}

Generalj 3-4 feleletvalasztos kerdest, amivel pontositani lehet a feladatot. Minden kerdeshez adj 2-4 valaszlehetoseget.

Valaszolj KIZAROLAG JSON formatumban, semmi mas:
[
  {"question": "Kerdes szovege?", "options": ["Opcio 1", "Opcio 2", "Opcio 3"]},
  {"question": "Masik kerdes?", "options": ["A", "B"]}
]`

    try {
      const { text } = await runAgent(aiPrompt)
      if (!text) throw new Error('No response')
      const jsonMatch = text.match(/\[[\s\S]*\]/)
      if (!jsonMatch) throw new Error('Invalid response format')
      const questions = JSON.parse(jsonMatch[0])
      json(res, questions)
    } catch (err) {
      logger.error({ err }, 'Failed to generate expand questions')
      json(res, { error: 'Failed to generate questions' }, 500)
    }
    return true
  }

  if (path === '/api/schedules/expand-prompt' && method === 'POST') {
    const body = await readBody(req)
    const { prompt, answers } = JSON.parse(body.toString()) as { prompt: string; answers: { question: string; answer: string }[] }
    if (!prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }

    const answersText = answers.map((a: { question: string; answer: string }) => `Kerdes: ${a.question}\nValasz: ${a.answer}`).join('\n\n')

    const aiPrompt = `Bovitsd ki ezt a rovid feladat-leirast egy reszletes, egyertelmu promptta amit egy AI asszisztens vegre tud hajtani.
A prompt legyen magyar nyelvu, konkret utasitasokkal.

Rovid leiras: "${prompt.trim()}"

A felhasznalo valaszai a pontosito kerdesekre:
${answersText}

Az eredmeny CSAK a kibovitett prompt szovege legyen, semmi mas. Ne hasznalj code fence-t.`

    try {
      const { text } = await runAgent(aiPrompt)
      if (!text) throw new Error('No response')
      let expanded = text.trim()
      if (expanded.startsWith('```')) expanded = expanded.replace(/^```\w*\n?/, '').replace(/\n?```$/, '')
      json(res, { prompt: expanded })
    } catch (err) {
      logger.error({ err }, 'Failed to expand prompt')
      json(res, { error: 'Failed to expand prompt' }, 500)
    }
    return true
  }

  // Card 12b0f698: the list leaves the prompts out unless asked (?include=prompt). About
  // 2338 tasks travel on every read, and most readers want a name, a cron or a flag; the
  // prompt's length and sha256 stay, so a changed prompt is still visible. The dashboard's
  // schedule editor asks for the prompts (web/app.js loadSchedules).
  if (path === '/api/schedules' && method === 'GET') {
    const include = ctx.url.searchParams.get('include')
    if (include !== null && include !== 'prompt') {
      json(res, { error: 'unknown include', include, accepted: ['prompt'] }, 400)
      return true
    }
    // `registry`: 'ok' when the runner would fire the task, else the reason it
    // will not ('unregistered', 'hash-mismatch', 'no-hash', 'registry-error'),
    // so an operator sees a skipped task without reading the log. Verified on
    // the full task, before the list form drops the prompt.
    json(res, listScheduledTasks().map(t => {
      const v = verifyScheduledTask(t)
      const registry = v.ok ? 'ok' : v.reason
      return include === 'prompt' ? { ...t, registry } : { ...withoutPrompt(t), registry }
    }))
    return true
  }

  if (path === '/api/schedules/summary' && method === 'GET') {
    json(res, summarizeScheduledTasks(listScheduledTasks()))
    return true
  }

  if (path === '/api/schedules' && method === 'POST') {
    let body: Buffer
    try {
      body = await readBody(req, { maxBytes: 256 * 1024 })
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        json(res, { error: `Request body too large (max ${err.limit} bytes)` }, 413)
        return true
      }
      throw err
    }
    const data = JSON.parse(body.toString()) as {
      name: string; description: string; prompt: string; schedule: string; agent?: string; type?: string; skipIfBusy?: boolean; forceSend?: boolean; targetSession?: string; once?: boolean
    }
    const name = sanitizeScheduleName(data.name || '')
    if (!name) { json(res, { error: 'Name is required' }, 400); return true }
    if (!data.prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }
    if (data.prompt.length > MAX_SCHEDULED_TASK_PROMPT_LEN) {
      json(res, {
        error: `Prompt too large (${data.prompt.length} chars, max ${MAX_SCHEDULED_TASK_PROMPT_LEN})`,
      }, 413)
      return true
    }
    if (!data.schedule?.trim()) { json(res, { error: 'Schedule is required' }, 400); return true }
    if (!isValidCronShape(data.schedule)) { json(res, { error: 'Invalid cron expression' }, 400); return true }
    if (data.once !== undefined && typeof data.once !== 'boolean') { json(res, { error: 'once must be true or false' }, 400); return true }
    // CYBERSEC NO-GO 42981 (P1b/P4b class): an explicit empty-string `agent` is rejected outright
    // rather than silently falling back to MAIN_AGENT_ID -- a fallback-on-falsy here would also
    // orphan the OWNER COMPARISON for every later write (an empty stored agent is itself
    // falsy, so agentMismatch's own !declaredAgent guard would then let ANY caller through).
    // F-1 (CYBERSEC GO 42984): `data.agent` is parsed JSON, not guaranteed a string -- `null` or a
    // number used to reach `.trim()` directly and throw (uncaught -> 500, nothing written but the
    // caller got a server error instead of a validation error). Check the type first.
    if (data.agent !== undefined && (typeof data.agent !== 'string' || !data.agent.trim())) {
      json(res, { error: 'agent, if provided, must be a non-empty string' }, 400); return true
    }

    const dir = join(SCHEDULED_TASKS_DIR, name)
    if (existsSync(dir)) { json(res, { error: 'Schedule already exists' }, 409); return true }

    if (refuseIfDeviceTargetSession(res, ctx, data.targetSession)) return true
    if (refuseIfDeviceRestrictedField(res, ctx, data)) return true
    // N-1 (CYBERED NO-GO 42980): the refuse check used to compare against the RAW (possibly
    // undefined) data.agent, so a device caller omitting `agent` entirely slipped through
    // (declaredAgent undefined -> agentMismatch short-circuits) and silently became owned by
    // MAIN_AGENT_ID below. Compare against the SAME value that ends up stored instead.
    const targetAgent = data.agent || MAIN_AGENT_ID
    if (refuseIfDeviceAgentMismatch(res, ctx, name, targetAgent)) return true
    warnIfAgentMismatch(ctx, name, data.agent)
    const written = writeScheduledTask(name, {
      description: data.description || '',
      prompt: data.prompt.trim(),
      schedule: data.schedule.trim(),
      agent: targetAgent,
      enabled: true,
      type: data.type || 'task',
      skipIfBusy: data.skipIfBusy === true,
      forceSend: data.forceSend === true,
      targetSession: data.targetSession || undefined,
      once: data.once,
    })
    if (!registerAfterWrite(res, name, 'api:create', written, { noUnwrittenDirFiles: true })) return true
    logger.info({ name, schedule: data.schedule, once: data.once === true }, 'Scheduled task created')
    json(res, { ok: true, name })
    return true
  }

  const scheduleUpdateMatch = path.match(/^\/api\/schedules\/([^/]+)$/)
  if (scheduleUpdateMatch && method === 'PUT') {
    const resolved = resolveScheduleDir(scheduleUpdateMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }

    let body: Buffer
    try {
      body = await readBody(req, { maxBytes: 256 * 1024 })
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        json(res, { error: `Request body too large (max ${err.limit} bytes)` }, 413)
        return true
      }
      throw err
    }
    const data = JSON.parse(body.toString()) as {
      description?: string; prompt?: string; schedule?: string; agent?: string; enabled?: boolean; type?: string; skipIfBusy?: boolean; forceSend?: boolean; targetSession?: string; once?: boolean; command?: string; preCheck?: string; telegramChatId?: string; channelProvider?: ChannelProviderType | null; sendDigestDirect?: boolean
    }
    if (data.once !== undefined && typeof data.once !== 'boolean') {
      json(res, { error: 'once must be true or false' }, 400)
      return true
    }
    // CYBERSEC NO-GO 42981 (P4b): see the matching check in POST -- an empty-string `agent`
    // must be rejected here too, or it silently reassigns the schedule to MAIN_AGENT_ID AND
    // orphans the owner comparison for every later write on this task.
    // F-1 (CYBERSEC GO 42984): see the matching check in POST -- type-check before .trim().
    if (data.agent !== undefined && (typeof data.agent !== 'string' || !data.agent.trim())) {
      json(res, { error: 'agent, if provided, must be a non-empty string' }, 400)
      return true
    }
    // The body goes to writeScheduledTask whole, so a preCheck of any JSON
    // type used to be stored as is. The runner and the registry hash treat a
    // non-string as no script (#2100), so storing one only leaves a config
    // that says something the runner ignores. null stays allowed: it clears it.
    if (data.preCheck != null && typeof data.preCheck !== 'string') {
      json(res, { error: 'preCheck must be a string (a script path) or null' }, 400)
      return true
    }
    if (data.prompt !== undefined && data.prompt.length > MAX_SCHEDULED_TASK_PROMPT_LEN) {
      json(res, {
        error: `Prompt too large (${data.prompt.length} chars, max ${MAX_SCHEDULED_TASK_PROMPT_LEN})`,
      }, 413)
      return true
    }
    if (data.schedule !== undefined && !isValidCronShape(data.schedule)) {
      json(res, { error: 'Invalid cron expression' }, 400)
      return true
    }
    if (refuseIfForeign(res, name)) return true
    if (refuseIfDeviceTargetSession(res, ctx, data.targetSession)) return true
    if (refuseIfDeviceRestrictedField(res, ctx, data)) return true
    // F-D (carry-in, comment 35035): data.agent is OPTIONAL on a partial update -- omitting it
    // used to skip the mismatch check entirely, so a caller could update a schedule it does not
    // own by simply not mentioning `agent` in the body. Fall back to the schedule's current
    // stored owner so the check still runs against who the task actually belongs to.
    const storedTask = readScheduledTask(name)
    const storedAgent = storedTask?.agent
    if (refuseIfDeviceEditingCommandTask(res, ctx, storedTask?.type)) return true
    // N-2 (CYBERED NO-GO 42980): F-D's fallback only ran when `agent` was OMITTED -- a device
    // caller that supplied its OWN agent in the body (so the fallback never triggered) passed
    // the check below even when the schedule is stored under a DIFFERENT agent, because nothing
    // ever compared against the CURRENT owner in that case. Check the stored owner on its own,
    // in addition to (not instead of) the target-owner check that follows.
    if (refuseIfDeviceAgentMismatch(res, ctx, name, storedAgent)) return true
    // CYBERSEC NO-GO 42981 (F-2/P4b): `?? ` only falls back on null/undefined, so an explicit
    // `agent: ''` in the body kept the empty string as the target owner instead of falling back
    // to the stored owner -- `agentMismatch()`'s own `!declaredAgent` guard then treated the
    // empty string as "nothing declared" and skipped the comparison entirely. Use the same
    // falsy-coalescing `||` the POST path uses so an empty string falls back exactly like a
    // missing field does.
    const effectiveAgent = data.agent || storedAgent
    if (refuseIfDeviceAgentMismatch(res, ctx, name, effectiveAgent)) return true
    warnIfAgentMismatch(ctx, name, effectiveAgent)
    const written = writeScheduledTask(name, data)
    if (!registerAfterWrite(res, name, 'api:update', written)) return true
    logger.info({ name }, 'Scheduled task updated')
    json(res, { ok: true })
    return true
  }

  if (scheduleUpdateMatch && method === 'DELETE') {
    const resolved = resolveScheduleDir(scheduleUpdateMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    // N-4 (CYBERED NO-GO 42980): DELETE had no identity check at all -- any device key could
    // delete another agent's schedule. Refuse unless the caller owns it.
    if (refuseIfDeviceAgentMismatch(res, ctx, name, readScheduledTask(name)?.agent)) return true
    // Scheduled-task registry: a deleted task leaves no trust behind -- a later plant with
    // the same name and bytes must not inherit the old registration. Unregister
    // FIRST and fail the request if that fails: answering 200 with the files gone
    // would leave a live registry entry behind a "deleted" task, and a re-plant of
    // the same bytes would fire. Nothing is deleted then; the caller can retry.
    try { unregisterScheduledTask(name) } catch (err) {
      logger.error({ err, name }, 'schedule-registry: unregister on delete failed; task NOT deleted')
      json(res, { error: 'Schedule NOT deleted: its registry entry could not be removed (retry, or check the dashboard DB)' }, 500)
      return true
    }
    rmSync(dir, { recursive: true, force: true })
    // #796: remember the removal so a shipped default is not re-seeded on the
    // next restart/update. Harmless for a user-authored task (the seeders only
    // ever revisit shipped names); a later re-create with this name clears it.
    markDefaultTaskRemoved(name)
    logger.info({ name }, 'Scheduled task deleted')
    json(res, { ok: true })
    return true
  }

  const scheduleToggleMatch = path.match(/^\/api\/schedules\/([^/]+)\/toggle$/)
  if (scheduleToggleMatch && method === 'POST') {
    const resolved = resolveScheduleDir(scheduleToggleMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    // N-4 (CYBERED NO-GO 42980): toggle had no identity check -- any device key could enable or
    // disable another agent's schedule. Refuse unless the caller owns it.
    if (refuseIfDeviceAgentMismatch(res, ctx, name, readScheduledTask(name)?.agent)) return true

    if (refuseIfForeign(res, name)) return true
    const configPath = join(dir, 'task-config.json')
    let config: Record<string, unknown> = {}
    // JSONCLOBBER926: a corrupt task-config.json is refused, not reset to {enabled}.
    config = readJsonObjectForWrite(configPath)
    const newEnabled = !(config.enabled !== false)
    config.enabled = newEnabled
    // The toggle writes only the config; the SKILL.md it registers along with
    // it is the one read here, right after the trust check above.
    let skillBytes: Buffer | null = null
    try { skillBytes = readFileSync(join(dir, 'SKILL.md')) } catch { /* command task: no SKILL.md */ }
    const configContent = JSON.stringify(config, null, 2)
    atomicWriteFileSync(configPath, configContent)
    if (!registerAfterWrite(res, name, 'api:toggle', { skill: skillBytes, config: configContent })) return true
    logger.info({ name, enabled: newEnabled }, 'Scheduled task toggled')
    json(res, { ok: true, enabled: newEnabled })
    return true
  }

  const scheduleRunMatch = path.match(/^\/api\/schedules\/([^/]+)\/run$/)
  if (scheduleRunMatch && method === 'POST') {
    const resolved = resolveScheduleDir(scheduleRunMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    // N-4 (CYBERED NO-GO 42980): run-now had no identity check -- any device key could fire
    // another agent's schedule on demand. Refuse unless the caller owns it.
    if (refuseIfDeviceAgentMismatch(res, ctx, name, readScheduledTask(name)?.agent)) return true
    const result = await runScheduledTaskNow(name)
    if (!result.ok) { json(res, { error: result.error }, 400); return true }
    logger.info({ name, result: result.result }, 'Scheduled task run-now fired')
    json(res, { ok: true, result: result.result })
    return true
  }

  if (path === '/api/schedules/pending' && method === 'GET') {
    const now = Date.now()
    const rows = listPendingTaskRetries().map(r => toPendingRetryView(r, now))
    json(res, rows)
    return true
  }

  const scheduleRunsMatch = path.match(/^\/api\/schedules\/([^/]+)\/runs$/)
  if (scheduleRunsMatch && method === 'GET') {
    const resolved = resolveScheduleDir(scheduleRunsMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    const runs = listTaskRunHistory(name, 10)
    json(res, runs)
    return true
  }

  const pendingCancelMatch = path.match(/^\/api\/schedules\/pending\/(\d+)$/)
  if (pendingCancelMatch && method === 'DELETE') {
    const id = parseInt(pendingCancelMatch[1], 10)
    if (!Number.isFinite(id)) { json(res, { error: 'Invalid id' }, 400); return true }
    const row = getPendingTaskRetryById(id)
    if (!row) { json(res, { error: 'Pending retry not found' }, 404); return true }
    // F-2/R-1 (CYBERSEC GO 42984 F-2, CYBERED GO 42985 R-1/comment 42986): a pending retry belongs
    // to the agent whose schedule is waiting to re-fire; a device key cancelling another agent's
    // queued retry is the same identity violation N-4 refused on DELETE/toggle/run-now. The row
    // already carries agent_name, so route it through the same effective-owner helper.
    if (refuseIfDeviceAgentMismatch(res, ctx, row.task_name, row.agent_name)) return true
    const removed = deletePendingTaskRetryById(id)
    if (!removed) { json(res, { error: 'Pending retry not found' }, 404); return true }
    logger.info({ id }, 'Pending scheduled-task retry cancelled via API')
    json(res, { ok: true })
    return true
  }

  return false
}
