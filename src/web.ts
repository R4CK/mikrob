import http from 'node:http'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { runLsof } from './lsof.js'
import { PROJECT_ROOT, STORE_DIR, WEB_HOST, DASHBOARD_PUBLIC_URL, DASHBOARD_ALLOWED_ORIGINS, MAIN_AGENT_ID } from './config.js'
import { renderBootstrapNotice } from './web/bootstrap-notice.js'
import { watchEgressAllowlistBaseline, queueAllowlistReport } from './web/egress-allowlist-baseline.js'
import { loadOrCreateDashboardToken } from './web/dashboard-auth.js'
import { gateRequest, requiresAuth, type AuthResult } from './web/auth-gate.js'
import { createAgentTokenResolver } from './web/agent-tokens.js'
import { operatorGateDecision } from './web/operator-gate.js'
import { nightGateDecision } from './web/night-gate.js'
import { readOperatorAccess } from './web/operator-access.js'
import { tryHandleOperatorAccess } from './web/routes/operator-access.js'
import { tryHandleOperator } from './web/routes/operator.js'
import { sweepExpiredSessions } from './web/auth-sessions.js'
import { sweepExpiredDeviceKeys } from './web/auth-device-keys.js'
import { isBlockedCrossOriginWrite, originMatchesServedHost } from './web/csrf-origin.js'
import { CONTENT_SECURITY_POLICY } from './web/csp.js'
import { json } from './web/http-helpers.js'
import { detectLanIp } from './web/network-info.js'
import { AGENTS_BASE_DIR, listAgentNames, listAllAgentNames } from './web/agent-config.js'
import { forEachAgentIsolated } from './web/agent-seed-loop.js'
import { ensureRotationHeartbeatTask } from './web/claude-rotation-heartbeat.js'
import { ensureAgentHooks, ensureProjectRootInClaudeMd, ensureAgentStalenessHook, ensureAgentProvenanceHook, ensureEgressGate, ensureBashEgressDeny, ensureNpmProtectGuard, ensureDbWriteGuard, ensureLiveCheckoutWriteGuard, ensureBlastRadiusGuard, ensurePentestToolInstallGuard, ensureSymlinkedNodeModulesGuard, ensureAgentKeySecretGuard, ensureCdChainGuard, ensureBashEgressGuard, ensureOutgoingCopyGate, outgoingCopyGateEnabled, ensureNoisyCommandGuard, ensureGitProtectGuard, ensureTaskstateReplayMatcher, ensureGateSharedMemoryInjectAgentArg, ensureSharedMemoryInject, ensureGovernanceGateCommands, ensureDestructiveGate, ensureDbWriteGate, ensureMxdPathGate, ensureQuarantineReader, watchEgressAllowlistForReaderRender, ensureDefaultScheduledTasks, agentSettingsPath, ensureAutonomySection, ensureSkillsPathTrapSection, ensureSystemDirectiveAuthSection, ensureAgentIdHeaderSection, ensureMemorySearchLabelSection, ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection, ensureMessageCloseSection, ensureLanguageSection, ensureMemorySaveSection, ensureDailyLogSection, ensureWebSearchEnvelope, ensureExtraHookEntries, ensureBackgroundCheckpointSection, ensureApiHelperSection } from './web/agent-scaffold.js'
import { shouldRegisterHooks, shouldRunBackgroundServices, ALLOW_SECOND_INSTANCE_SERVICES_KEY, pruneStaleHooksFromSettingsFile } from './web/hook-registration-guard.js'
import { mainAgentConfigDirIfSeparate } from './web/agent-process.js'
import { refreshMarveenBotUsername } from './web/telegram.js'
import { startMessageRouter } from './web/message-router.js'
import { createAgentMessage } from './db.js'
import { setOwnerChatMissingSink, setOwnerRelayLang, setOwnerRelaySink } from './notify.js'
import { approvalTextLang } from './web/agent-text-lang.js'
import { startUpdateChecker, UPDATE_CHECK_INTERVAL_MS } from './web/update-checker.js'
import { refreshUserTurnIndex } from './web/user-turn-index.js'
import { startScheduleRunner, startHeartbeatGapGuard } from './web/schedule-runner.js'
import { startChannelPluginMonitor } from './web/channel-monitor.js'
import { startInboundProber } from './web/inbound-probe.js'
import { startChannelHealthMonitor } from './web/channel-health-monitor.js'
import { startUtilizationSampler } from './web/local-llm-utilization-history.js'
import { gpuInfo, isGpuLockHeld } from './web/routes/local-llm.js'
import { startChannelIntakeMonitor } from './web/channel-intake-monitor.js'
import { startTeamsCredentialMonitor } from './web/teams-credential-monitor.js'
import { startStuckInputWatcher } from './web/stuck-input-watcher.js'
import { startMessageSeenSweep } from './web/message-seen-sweep.js'
import { startMidTurnCommandWatcher } from './web/midturn-commands.js'
import { startInboxNudgeWatcher } from './web/inbox-nudge-watcher.js'
import { startScaffoldSectionSweeper } from './web/scaffold-section-sweeper.js'
import { startMessageBacklogWatcher } from './web/message-backlog-watcher.js'
import { startStuckToolCallWatcher } from './web/stuck-tool-call-watcher.js'
import { startReauthHealer } from './web/reauth-healer.js'
import { startAutoRestartRunner } from './web/auto-restart-runner.js'
import { startModelFallbackRunner } from './web/model-fallback-runner.js'
import { startContextGuardRunner } from './web/context-guard-runner.js'
import { startKanbanArchiveRunner } from './web/kanban-archive-runner.js'
import { startContextRestartGateRunner, setMainSweepHook } from './web/context-restart-gate-runner.js'
import { startEventLoopLagMonitor } from './web/event-loop-lag-monitor.js'
import { collectTokenUsage } from './web/token-usage.js'
import { checkAgentBudgets, collectTokenUsageAndCheckBudgets } from './web/agent-budget-alerts.js'
import { logger } from './logger.js'
import { tryHandleAuth } from './web/routes/auth.js'
import { tryHandleSecurity } from './web/routes/security.js'
import { tryHandleNamePatterns } from './web/routes/name-patterns.js'
import { tryHandleBridgeServicePorts } from './web/routes/bridge-service-ports.js'
import { tryHandleProfiles } from './web/routes/profiles.js'
import { tryHandleMessages } from './web/routes/messages.js'
import { tryHandleFederation } from './web/routes/federation.js'
import { startFederationPoller } from './web/federation/poller.js'
import { registerBuiltinCommands } from './web/builtin-commands.js'
import { registerTopicCommands } from './web/topic-commands.js'
import { telegramTopicsEnabled } from './web/telegram-topics.js'
import { tryHandleCommands } from './web/routes/commands.js'
import { initCustomCommands } from './web/custom-commands.js'
import { sweepModelHold, armHoldExpiryFromFile } from './web/main-model.js'
import { runPendingWrite } from './web/pending-write.js'
import { tryHandleCustomCommands } from './web/routes/custom-commands.js'
import { startCapabilitySummaryRunner } from './web/federation/capability-runner.js'
import { ensureFederationClaudeMdSection } from './web/federation/onboarding.js'
import { tryHandleAgentTerminal } from './web/routes/agent-terminal.js'
import { tryHandleAgentConversation } from './web/routes/agent-conversation.js'
import { tryHandleAgentTaskState } from './web/routes/agent-taskstate.js'
import { tryHandleAgentHud } from './web/routes/agent-hud.js'
import { tryHandleTaskEvents } from './web/routes/task-events.js'
import { sweepOrphanTaskStates } from './web/agent-taskstate.js'
import { tryHandleDailyLog } from './web/routes/daily-log.js'
import { tryHandleStuckIncidents } from './web/routes/stuck-incidents.js'
import { tryHandlePrLedger } from './web/routes/pr-ledger.js'
import { tryHandleOpensourceInventory } from './web/routes/opensource-inventory.js'
import { tryHandleCliInventory } from './web/routes/cli-inventory.js'
import { tryHandleHomoglyphs } from './web/routes/homoglyphs.js'
import { tryHandleMemories } from './web/routes/memories.js'
import { tryHandleKg } from './web/routes/kg.js'
import { tryHandleAgentPackages } from './web/routes/agent-packages.js'
import { tryHandleMigrate } from './web/routes/migrate.js'
import { tryHandleKanbanVerdicts } from './web/kanban-verdicts.js'
import { tryHandleKanban } from './web/routes/kanban.js'
import { trackSlowRequest } from './web/slow-request-log.js'
import { tryHandleKanbanProjects } from './web/routes/kanban-projects.js'
import { tryHandleCardLandings } from './web/routes/card-landings.js'
import { tryHandleHeartbeat } from './web/routes/heartbeat.js'
import { tryHandleHealthEffects } from './web/routes/health-effects.js'
import { tryHandleSchedules } from './web/routes/schedules.js'
import { tryHandleConnectors } from './web/routes/connectors.js'
import { tryHandleDocs } from './web/routes/docs.js'
import { tryHandleResearch } from './web/routes/research.js'
import { tryHandleConnectorsHu } from './web/routes/connectors-hu.js'
import { tryHandleAgentsSkills } from './web/routes/agents-skills.js'
import { tryHandleSkills } from './web/routes/skills.js'
import { tryHandleAgents } from './web/routes/agents.js'
import { tryHandleClaudePlans } from './web/routes/claude-plans.js'
import { tryHandleClaudePlansLogin } from './web/routes/claude-plans-login.js'
import { tryHandleMarveen } from './web/routes/marveen.js'
import { tryHandleRecall } from './web/routes/recall.js'
import { tryHandleBackgroundTasks, sweepOrphanedBackgroundTasks } from './web/routes/background-tasks.js'
import { tryHandleOverview } from './web/routes/overview.js'
import { tryHandleVersion } from './web/routes/version.js'
import { tryHandlePublicDigest } from './web/routes/public-digest.js'
import { tryHandleUpdates } from './web/routes/updates.js'
import { tryHandleOnboarding } from './web/routes/onboarding.js'
import { tryHandleStatus } from './web/routes/status.js'
import { tryHandleAutonomy } from './web/routes/autonomy.js'
import { tryHandleProjectPriority } from './web/routes/project-priority.js'
import { tryHandleApprovals, startApprovalTimeoutSweeper, startApprovalReactionSweeper } from './web/routes/approvals.js'
import { tryHandleTelegramOutbox } from './web/routes/telegram-outbox.js'
import { startTelegramOutboxDrain } from './web/telegram-outbox.js'
import { tryHandleDesktopLock, sweepExpiredDesktopLock } from './web/routes/desktop-lock.js'
import { tryHandleFleetFreeze } from './web/routes/fleet-freeze.js'
import { initGromzoConsentWatch, tryHandleGromzo } from './web/routes/gromzo.js'
import { tryHandleTokenUsage } from './web/routes/token-usage.js'
import { tryHandleLlmLedger } from './web/routes/llm-ledger.js'
import { tryHandleLlmChain } from './web/routes/llm-chain.js'
import { tryHandleGeminiCalls } from './web/routes/gemini-calls.js'
import { tryHandleCosts, startCostsSyncTask } from './web/routes/costs.js'
import { tryHandleIdeas } from './web/routes/ideas.js'
import { tryHandleNotes } from './web/routes/notes.js'
import { tryHandlePdfRender } from './web/routes/pdf-render.js'
import { tryHandleVideoReview } from './web/routes/video-review.js'
import { tryHandleToolLog } from './web/routes/tool-log.js'
import { tryHandleSpans } from './web/routes/spans.js'
import { tryHandleSkillUsage } from './web/routes/skill-usage.js'
import { tryHandleSettings } from './web/routes/settings.js'
import { tryHandleIntegrations } from './web/routes/integrations.js'
import { tryHandleAuditLog } from './web/routes/audit-log.js'
import { tryHandleFleetQ } from './web/routes/fleet-q.js'
import { tryHandleStatic } from './web/routes/static.js'
import { tryHandleVoice } from './web/routes/voice.js'
import { tryHandleVaultSsh } from './web/routes/vault-ssh.js'
import { tryHandleFleet } from './web/routes/fleet.js'
import { tryHandleVaultSshKeys } from './web/routes/vault-ssh-keys.js'
import { tryHandleFreellmKeys } from './web/routes/freellm-keys.js'
import { tryHandleFreellmStatus } from './web/routes/freellm-status.js'
import { tryHandleLocalLlm } from './web/routes/local-llm.js'
import { tryHandleGameMode } from './web/routes/game-mode.js'
import { tryHandleIntegratedRepos } from './web/routes/integrated-repos.js'
import type { RouteContext } from './web/routes/types.js'
import { isMalformedBodyError } from './web/malformed-body.js'

const WEB_DIR = join(PROJECT_ROOT, 'web')

function ensureDirs() {
  mkdirSync(AGENTS_BASE_DIR, { recursive: true })
}

export function startWebServer(port = 3420): http.Server {
  // SECURITY: Server binds to 127.0.0.1 (see server.listen below). The allowed
  // browser origins mirror that -- anything else is rejected to prevent CSRF
  // from malicious websites the user may visit while the dashboard is running.
  ensureDirs()

  const DASHBOARD_TOKEN = loadOrCreateDashboardToken()
  // Per-agent tokens (agent-tokens.ts): with no agents/<name>/.dashboard-token
  // on disk (AGENT_TOKENS off, the default) it never matches.
  const resolveAgentToken = createAgentTokenResolver()
  const allowedOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...( WEB_HOST !== 'localhost' && WEB_HOST !== '127.0.0.1' ? [`http://${WEB_HOST}:${port}`] : []),
    ...(DASHBOARD_PUBLIC_URL ? [DASHBOARD_PUBLIC_URL.replace(/\/$/, '')] : []),
    ...DASHBOARD_ALLOWED_ORIGINS.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
  ])

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const path = url.pathname
    const method = req.method || 'GET'
    // Card 12b0f698: every request slower than SLOW_REQUEST_MS leaves one line (method,
    // path without ids, query keys, status, size, time). Before anything can answer.
    trackSlowRequest(res, method, url)

    // Set on every response, before any route writes headers (card bac41395). See
    // src/web/csp.ts for the directive-by-directive reasoning.
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)

    const origin = req.headers.origin
    // Emit CORS headers for allowlisted origins AND for genuinely same-origin
    // requests reached via a reverse proxy (e.g. Tailscale Serve's ts.net host,
    // where the Origin host matches Host / X-Forwarded-Host). Without this, an
    // iOS Safari preflight for an Authorization-bearing /api/ fetch over the
    // proxy gets a 204 with no Access-Control-* headers and the browser blocks
    // the request -- the page shell loads but no data does. Authorization must be
    // in Allow-Headers or the preflight rejects the Bearer header.
    if (origin && (allowedOrigins.has(origin) ||
        originMatchesServedHost(origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined))) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    }
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    // Block state-changing requests from browsers running on foreign origins.
    // Same-origin fetches (Origin absent, allowlisted, or matching the host the
    // server was actually reached on -- e.g. a Tailscale Serve / reverse-proxy
    // hostname) are accepted; a foreign Origin is rejected (the CSRF defence).
    if (isBlockedCrossOriginWrite(method, origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined, allowedOrigins)) {
      logger.warn({ method, path, origin, host: req.headers.host, xForwardedHost: req.headers['x-forwarded-host'] }, 'CSRF: blocked write from foreign origin')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Origin not allowed' }))
      return
    }

    // Auth gate: resolve the request's principal once via the extracted gate
    // (bearer -> SSE ?token= -> endpoint-scoped federation token -> mv_session
    // cookie). Bearer stays highest precedence and byte-identical, so every
    // fleet curl call keeps working with users present or absent. requiresAuth()
    // decides whether a missing principal is a 401 (gated /api/* + fleet
    // manifest) or a public probe (auth status/login, avatars, AND our fork's
    // /api/public-digest fleet-health endpoint -- see auth-gate.ts requiresAuth).
    // gateRequest (auth-gate.ts) is the extracted gate -- resolveAuth, then the
    // 401 for a gated path with no principal -- plus, for a sub-agent's OWN
    // token only (AGENT_TOKENS), the allowlist scope and the identity binding
    // (403). The shared token passes through it unchanged.
    const auth: AuthResult | null = await gateRequest(req, res, url, path, method, {
      dashboardToken: DASHBOARD_TOKEN,
      resolveAgentToken,
      mainAgentId: MAIN_AGENT_ID,
    })
    if (auth === null) return
    // DASHOPERATOR1005: an operator-scoped key reaches /api/operator/* only,
    // decided here, before ANY handler (including network-info below) runs.
    if (requiresAuth(path, method)) {
      const operatorDenied = operatorGateDecision(auth, path, () => readOperatorAccess())
      if (operatorDenied) {
        logger.warn({ path, method, device: auth.kind === 'device' ? auth.device : undefined, reason: operatorDenied }, 'operator gate: denied')
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Forbidden for this credential', reason: operatorDenied }))
        return
      }
    }
    // Card 2ba008f2: same deny-by-default shape as the operator gate above, same chokepoint,
    // before any handler runs -- a 'night' scoped key reaches only its own 3-item allowlist.
    if (requiresAuth(path, method)) {
      const nightDenied = nightGateDecision(auth, path, method)
      if (nightDenied) {
        logger.warn({ path, method, device: auth.kind === 'device' ? auth.device : undefined, reason: nightDenied }, 'night gate: denied')
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Forbidden for this credential', reason: nightDenied }))
        return
      }
    }
    const fedPeerForCtx: string | null = auth.kind === 'federation' ? auth.peer : null
    const ctxAuth =
      auth.kind === 'token' ? { kind: 'token' as const, agent: auth.agent, ...(auth.tokenAgent ? { tokenAgent: auth.tokenAgent } : {}) }
      : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device, deviceId: auth.deviceId, scope: auth.scope }
      : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user }
      : auth.kind === 'federation' ? { kind: 'federation' as const, peer: auth.peer }
      : undefined

    // The mobile-login QR needs a URL the phone can actually reach. When the
    // desktop opens the dashboard on localhost, window.location.origin is
    // useless (the phone would hit its OWN localhost), so the client asks the
    // server for its LAN IP and builds the QR from that. Auth is already
    // enforced by the /api/* gate above.
    if (path === '/api/network-info' && method === 'GET') {
      return json(res, { lan_ip: detectLanIp(), port })
    }

    try {
      const routeCtx: RouteContext = { req, res, path, method, url, fedPeer: fedPeerForCtx, auth: ctxAuth }

      if (await tryHandleAuth(routeCtx)) return
      if (await tryHandleOperatorAccess(routeCtx)) return
      if (await tryHandleOperator(routeCtx, WEB_DIR)) return
      if (await tryHandleSecurity(routeCtx)) return
      if (await tryHandleNamePatterns(routeCtx)) return
      if (await tryHandleBridgeServicePorts(routeCtx)) return
      if (await tryHandleProfiles(routeCtx)) return
      if (await tryHandleMessages(routeCtx)) return
      if (await tryHandleFederation(routeCtx)) return
      if (await tryHandleDailyLog(routeCtx)) return
      if (await tryHandleStuckIncidents(routeCtx)) return
      if (await tryHandlePrLedger(routeCtx)) return
      if (await tryHandleOpensourceInventory(routeCtx)) return
      if (await tryHandleCliInventory(routeCtx)) return
      if (await tryHandleHomoglyphs(routeCtx)) return
      if (await tryHandleMemories(routeCtx)) return
      if (await tryHandleKg(routeCtx)) return
      if (await tryHandleAgentPackages(routeCtx)) return
      if (await tryHandleMigrate(routeCtx)) return
      if (await tryHandleKanbanVerdicts(routeCtx)) return
      if (await tryHandleKanban(routeCtx)) return
      if (await tryHandleKanbanProjects(routeCtx)) return
      if (await tryHandleCardLandings(routeCtx)) return
      if (await tryHandleHeartbeat(routeCtx)) return
      if (await tryHandleHealthEffects(routeCtx)) return
      if (await tryHandleSchedules(routeCtx)) return
      if (await tryHandleConnectorsHu(routeCtx)) return
      if (await tryHandleConnectors(routeCtx)) return
      if (await tryHandleDocs(routeCtx)) return
      if (await tryHandleResearch(routeCtx)) return
      if (await tryHandleAgentsSkills(routeCtx)) return
      if (await tryHandleSkills(routeCtx)) return
      if (await tryHandleAgentTerminal(routeCtx)) return
      if (await tryHandleAgentConversation(routeCtx)) return
      if (await tryHandleAgentTaskState(routeCtx)) return
      if (await tryHandleAgentHud(routeCtx)) return
      if (await tryHandleTaskEvents(routeCtx)) return
      if (await tryHandleAgents(routeCtx, WEB_DIR)) return
      if (await tryHandleClaudePlansLogin(routeCtx)) return
      if (await tryHandleClaudePlans(routeCtx)) return
      if (await tryHandleMarveen(routeCtx, WEB_DIR)) return
      if (await tryHandleBackgroundTasks(routeCtx)) return
      if (await tryHandleRecall(routeCtx)) return
      if (await tryHandlePublicDigest(routeCtx)) return
      if (await tryHandleOverview(routeCtx)) return
      if (await tryHandleVersion(routeCtx)) return
      if (await tryHandleUpdates(routeCtx)) return
      if (await tryHandleOnboarding(routeCtx)) return
      if (await tryHandleStatus(routeCtx)) return
      if (await tryHandleCommands(routeCtx)) return
      if (await tryHandleCustomCommands(routeCtx)) return
      if (await tryHandleAutonomy(routeCtx)) return
      if (await tryHandleProjectPriority(routeCtx)) return
      if (await tryHandleApprovals(routeCtx)) return
      if (await tryHandleTelegramOutbox(routeCtx)) return
      if (await tryHandleDesktopLock(routeCtx)) return
      if (await tryHandleFleetFreeze(routeCtx)) return
      if (await tryHandleGromzo(routeCtx)) return
      if (await tryHandleTokenUsage(routeCtx)) return
      if (await tryHandleLlmLedger(routeCtx)) return
      if (await tryHandleLlmChain(routeCtx)) return
      if (await tryHandleGeminiCalls(routeCtx)) return
      if (await tryHandleCosts(routeCtx)) return
      if (await tryHandleIdeas(routeCtx)) return
      if (await tryHandleNotes(routeCtx)) return
      if (await tryHandlePdfRender(routeCtx)) return
      if (await tryHandleVideoReview(routeCtx, WEB_DIR)) return
      if (await tryHandleSpans(routeCtx)) return
      if (await tryHandleToolLog(routeCtx)) return
      if (await tryHandleSkillUsage(routeCtx)) return
      if (await tryHandleSettings(routeCtx)) return
      if (await tryHandleIntegrations(routeCtx)) return
      if (await tryHandleVoice(routeCtx)) return
      if (await tryHandleVaultSshKeys(routeCtx)) return
      if (await tryHandleFreellmKeys(routeCtx)) return
      if (await tryHandleFreellmStatus(routeCtx)) return
      if (await tryHandleVaultSsh(routeCtx)) return
      if (await tryHandleLocalLlm(routeCtx)) return
      if (await tryHandleGameMode(routeCtx)) return
      if (await tryHandleIntegratedRepos(routeCtx)) return
      if (await tryHandleAuditLog(routeCtx)) return
      if (await tryHandleFleetQ(routeCtx)) return
      if (await tryHandleFleet(routeCtx)) return
      if (await tryHandleStatic(routeCtx, WEB_DIR)) return

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      // A malformed JSON body is the CALLER's mistake, and until 2026-09-04
      // this handler hid both that fact and its location: it logged `err`
      // alone (no route, no size) and answered 500, so a curl that lost a
      // write to an unescaped newline in `content` looked like a server
      // crash with nothing but a character offset to identify it. Two such
      // writes are in the log from that week -- one daily-log entry and one
      // kanban POST -- and neither caller had any way to notice. Name the
      // route, and answer 400 so `curl -f` and every HTTP-status check see a
      // client error instead of a server one.
      const isBadJson = isMalformedBodyError(err)
      if (isBadJson) {
        logger.warn(
          { method, path, bytes: req.headers['content-length'] ?? '?', reason: (err as Error).message },
          'Hibas JSON torzs -- a keres NEM hajtodott vegre',
        )
        json(res, {
          error: 'Hibas JSON torzs, a keres nem hajtodott vegre. Sortores es idezojel a szoveges mezokben escape-elve kell legyen.',
        }, 400)
        return
      }
      logger.error({ err, method, path }, 'Web szerver hiba')
      json(res, { error: 'Szerver hiba' }, 500)
    }
  })

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Try to reclaim the port only if the listener is another node/dashboard
      // process owned by us. Blind `lsof -ti | xargs kill -9` would take down
      // whatever happens to be on the port (e.g. an unrelated dev server),
      // and under launchd it also race-kills the not-yet-dead predecessor.
      logger.warn({ port }, 'Web port foglalt, probalok felszabaditani...')
      try {
        const pidsRaw = (runLsof(['-ti', `:${port}`], 3000) ?? '').trim()
        const pids = pidsRaw.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n > 0)
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        const victims: number[] = []
        for (const pid of pids) {
          if (pid === process.pid) continue
          let cmd = ''
          try {
            cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim()
          } catch { continue }
          if (uid !== null) {
            try {
              const ownerUid = parseInt(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim(), 10)
              if (Number.isFinite(ownerUid) && ownerUid !== uid) continue
            } catch { continue }
          }
          if (!/node|tsx/i.test(cmd)) {
            logger.warn({ port, pid, cmd }, 'Port held by non-node process -- refusing to kill')
            continue
          }
          victims.push(pid)
        }
        for (const pid of victims) {
          try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
        }
        if (victims.length) {
          setTimeout(() => {
            for (const pid of victims) {
              try {
                process.kill(pid, 0)
                try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
              } catch { /* gone */ }
            }
            server.listen(port, WEB_HOST, () => {
              logger.info({ port }, `Web dashboard: re-listen bound after port reclaim`)
            })
          }, 1500)
        } else {
          logger.error({ port }, 'Port foglalt de nem talaltunk felszabadithato node processt -- kilepes')
          process.exit(1)
        }
      } catch (e) {
        logger.error({ err: e }, 'Port-reclaim failed')
      }
    } else {
      logger.error({ err }, 'Web szerver hiba')
    }
  })

  server.listen(port, WEB_HOST, () => {
    logger.info({ port }, `Web dashboard: http://localhost:${port}`)
    // UPSTREAM-SYNC BATCH 4 (card 0b550d89): upstream's version of this hunk still prints the
    // raw bearer token into a URL, gated on process.stderr.isTTY -- a real improvement over the
    // PRE-renderBootstrapNotice history both sides independently measured (same 2026-09-01
    // dated incident: a service-manager-captured stderr persisting the token to a log file),
    // but still weaker than what this fork already landed afterward (card 62631948): NOT
    // adopted, because renderBootstrapNotice() never prints the token at all, under any stream
    // -- interactive or not. A TTY check narrows which CAPTURE PIPELINES see it, but does not
    // close the class: terminal scrollback, tmux pane capture, and session-recording tools all
    // read an interactive stdout/stderr the same way a log collector reads a redirected one, and
    // this fork's own bootstrap-notice.ts explicitly rejected a partial mitigation (redaction/
    // truncation) on exactly that reasoning -- not printing the secret at all is the only version
    // with no exposure surface left to enumerate. Keeping the fork's stronger fix.
    process.stderr.write(renderBootstrapNotice(port, join(STORE_DIR, '.dashboard-token')))
  })

  // Self-heal a SILENT listener failure. Under launchd, a `kickstart -k` can
  // race the dying predecessor's lingering socket: the EADDRINUSE reclaim +
  // re-listen path can leave this process ALIVE but not actually listening, with
  // no error (observed 2026-06-27 -- the success log above fired yet nothing was
  // bound, and the background loops started below kept running, so the dashboard
  // was deaf until a manual restart, which bound cleanly). A clean restart binds
  // reliably, so if the listener is not up we exit(1) and let launchd restart us
  // fresh rather than linger un-servable. Runs regardless of WEB_ONLY -- it is
  // about the HTTP listener, not the background services.
  //
  // The grace must comfortably exceed a SLOW-but-valid bind: restarting OVER a
  // wedged predecessor, the EADDRINUSE reclaim retries every ~1500ms until the
  // old socket finally releases -- observed up to ~5 MINUTES (2026-06-27). An
  // 8s grace would exit MID-bind and loop, so wait STARTUP_GRACE first. After
  // that, poll periodically so a mid-life listener drop is caught too, not just
  // a startup failure.
  const STARTUP_GRACE_MS = 7 * 60 * 1000
  const RELISTEN_POLL_MS = 60 * 1000
  setTimeout(() => {
    setInterval(() => {
      if (!server.listening) {
        logger.error({ port }, 'Web server not listening -- exiting(1) for a clean launchd restart')
        process.exit(1)
      }
    }, RELISTEN_POLL_MS).unref()
  }, STARTUP_GRACE_MS).unref()

  // WEB_ONLY=true disables all background services (scheduler, pollers, monitors).
  // Used for staging preview instances that must not conflict with the live fleet
  // (duplicate schedule execution, Telegram 409, tmux manipulation, etc.).
  const webOnly = process.env['WEB_ONLY'] === 'true'
  if (webOnly) {
    logger.info('[staging] WEB_ONLY mode: background services disabled')
  }
  // A second instance (worktree checkout, temp-dir clone) is off as if WEB_ONLY were set, unless it is
  // started with the opt-in (Samu 64702): its schedule runner would fire the live fleet's global tasks.
  // Both switches come from the process environment only (Samu 64709): a .env line sets neither.
  const services = shouldRunBackgroundServices({
    projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir(),
    allowSecondInstance: process.env[ALLOW_SECOND_INSTANCE_SERVICES_KEY] === '1',
  })
  const servicesOff = !services.run
  if (servicesOff && !webOnly) logger.warn({ reason: services.reason }, 'Second instance: background services disabled (start it with ' + ALLOW_SECOND_INSTANCE_SERVICES_KEY + '=1 in the environment to run them)')
  if (services.override) logger.warn({ reason: services.reason }, 'Second instance with ' + ALLOW_SECOND_INSTANCE_SERVICES_KEY + '=1: background services RUN (schedule runner included)')

  // GROMZOBRIDGEWIZARD1107 D1: a pending Gromzo approval comes back after a restart; the server checks it on its own only
  // with the background services on (finishing a switch restarts a live session).
  initGromzoConsentWatch({ watch: !servicesOff })

  const routerInterval = servicesOff ? undefined : startMessageRouter()
  if (!servicesOff) logger.info('Agent message router started (5s poll)')
  // Card 3ed09d25: an alert whose owner chat cannot be resolved reaches the main
  // agent's inbox (once an hour) instead of vanishing; the log line fires every time.
  if (!servicesOff) setOwnerChatMissingSink((text) => { createAgentMessage('system', MAIN_AGENT_ID, text) })
  // GROMZONOPROVIDER1108: on a gromzo install every owner alert goes to the main agent, which relays it over Gromzo.
  if (!servicesOff) setOwnerRelaySink((text) => { createAgentMessage('system', MAIN_AGENT_ID, text) })
  setOwnerRelayLang(() => approvalTextLang())
  // GROMZONOPROVIDER1108: update.sh's provider migration leaves a marker; the owner hears it once, through the main
  // agent (the install now talks through Gromzo). The marker is renamed after the notice, so it is said once.
  if (!servicesOff) {
    const marker = join(STORE_DIR, 'gromzo-provider-migrated.json')
    if (existsSync(marker)) {
      try {
        createAgentMessage('system', MAIN_AGENT_ID, approvalTextLang() === 'en'
          ? '[owner-notice] Tell the owner over Gromzo, in one sentence: Marveen\'s channel is Gromzo from now on (it was a ' +
            'Telegram setting with no token, so the main session kept restarting). To undo: CHANNEL_PROVIDER_PREV in the install settings.'
          : '[owner-notice] Tájékoztasd a tulajdonost a Gromzón, egy mondatban: a Marveen csatornája mostantól a Gromzo ' +
            '(korábban egy Telegram-beállítás volt token nélkül, ezért a fő munkamenet újra és újra elindult). ' +
            'Visszaállítás: CHANNEL_PROVIDER_PREV a telepítés beállításaiban.')
        renameSync(marker, `${marker}.notified`)
      } catch (err) {
        logger.warn({ err }, 'gromzo provider migration notice could not be queued')
      }
    }
  }

  const scheduleInterval = servicesOff ? undefined : startScheduleRunner()
  if (!servicesOff) logger.info('Schedule runner started (60s poll)')
  // Card ea3e7316: default OFF (MIKROB_TG_OUTBOX!=1), itself checks the flag and returns
  // undefined -- startTelegramOutboxDrain() is always safe to call unconditionally.
  const telegramOutboxInterval = servicesOff ? undefined : startTelegramOutboxDrain()
  if (!servicesOff && telegramOutboxInterval) logger.info('Telegram outbox drain started (10s poll)')
  // HBFABRIC1003 (B): a missing heartbeat digest is reported, whatever its route.
  const heartbeatGapInterval = servicesOff ? undefined : startHeartbeatGapGuard()

  // Pre-start the interactive agent worker (subscription backend) so the first
  // heartbeat / scheduled generation after boot does not pay the cold-boot
  // latency. runViaWorker still lazy-starts + restarts it on demand, so this is
  // a warm-up, not a hard dependency. Skipped on the SDK rollback backend.
  if (!servicesOff && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/agent-worker.js')
      .then(m => { m.startWorkerSession(); logger.info('Interactive agent worker pre-started') })
      .catch(err => logger.warn({ err }, 'Failed to pre-start agent worker (will lazy-start on first use)'))
  }

  // WORKERBOOT1: nothing watched the worker sessions, so a death left no trace
  // and the cause stayed unknowable. This only notices and logs -- it does not
  // restart (the next request already re-creates the session) and does not try
  // to explain the death; that is what the log is for.
  let workerLivenessInterval: NodeJS.Timeout | undefined
  // The handle is assigned inside an async .then(), so a shutdown that runs
  // BEFORE the dynamic import resolves would clear an undefined and then the
  // import would start an interval nobody owns. A live setInterval keeps the
  // event loop alive, so that is not just a leak: the process would never exit.
  // The other monitors are synchronous calls and cannot hit this.
  let workerLivenessCancelled = false
  if (!servicesOff && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/worker-liveness.js')
      .then(m => {
        if (workerLivenessCancelled) return
        workerLivenessInterval = m.startWorkerLivenessMonitor()
        logger.info('Worker liveness monitor started (60s poll)')
      })
      .catch(err => logger.warn({ err }, 'Failed to start the worker liveness monitor'))
  }

  const pluginMonitorInterval = servicesOff ? undefined : startChannelPluginMonitor()
  if (!servicesOff) logger.info('Channel plugin health monitor started (60s poll)')

  // Userbot inbound-probe (gold-standard deafness detector). Safe no-op until
  // the prober session file + allowlist are configured. Wrapped so a failure
  // never crashes server startup.
  if (!servicesOff) {
    try {
      startInboundProber()
    } catch (err) {
      logger.warn({ err }, 'Inbound prober failed to start')
    }
  }

  const channelHealthInterval = servicesOff ? undefined : startChannelHealthMonitor()
  if (!servicesOff) logger.info('Channel MCP health monitor started (60s poll, 45s offset)')

  // Local-LLM utilization waveform (card b6b1493d): a short in-memory rolling window that
  // GET /api/local-llm/utilization-history serves. The readers are INJECTED here rather than
  // imported by the history module, because routes/local-llm.ts imports that module for the
  // endpoint and a two-way import would be a cycle.
  //
  // `gpuInfo()` can take up to 15s on a host with no GPU (three nvidia-smi candidates, 5s timeout
  // each); the sampler has its own overlap guard and probe backoff for exactly that, which is why
  // the expensive reader can be handed over as-is.
  //
  // readActiveTasks: card a265e48c -- what the "Aktív feladat" widget needs is whether the GPU
  // flock is ACTUALLY held right now (0 or 1), not the queue's `status='running'` row count, which
  // can sit above 1 under a parallel-dispatch burst (rows register before they acquire the lock, by
  // design -- card 5dcd9bc8). isGpuLockHeld() probes that same flock non-blocking.
  const utilizationSamplerInterval = servicesOff
    ? undefined
    : startUtilizationSampler({
        readGpu: () => gpuInfo(),
        readActiveTasks: () => isGpuLockHeld().then((held) => (held ? 1 : 0)),
      })
  if (!servicesOff) logger.info('Local-LLM utilization sampler started (3s poll, 10min window)')
  // The pane-grep above only sees a channel that SAYS it failed. This one asks
  // Telegram whether anyone is still fetching the agent's updates, which is the
  // only signal a silently deaf poller leaves behind.
  const channelIntakeInterval = servicesOff ? undefined : startChannelIntakeMonitor(PROJECT_ROOT)
  if (!servicesOff) logger.info('Channel intake monitor started (5min poll, 100s offset)')
  const teamsCredentialInterval = servicesOff ? undefined : startTeamsCredentialMonitor()
  if (!servicesOff) logger.info('Teams credential monitor started (daily, 5min offset)')

  // CostOps: reflect the local config's fixed costs into the ledger once at boot + every
  // 10 minutes. Deliberately NOT done inside the GET /api/costs/summary handler -- a read
  // endpoint must not write (was flagged in review); this is the one place that does.
  const costsSyncInterval = servicesOff ? undefined : startCostsSyncTask()
  if (!servicesOff) logger.info('CostOps fixed-cost sync started (10min poll + startup)')

  const stuckInputInterval = servicesOff ? undefined : startStuckInputWatcher()
  if (!servicesOff) logger.info('Stuck-input watcher started (15s poll, 20s offset)')

  const messageSeenInterval = servicesOff ? undefined : startMessageSeenSweep()
  if (!servicesOff) logger.info('Message-seen sweep started (60s poll)')

  const midTurnCommandInterval = servicesOff ? undefined : startMidTurnCommandWatcher()
  if (!servicesOff) logger.info('Mid-turn command watcher started (3s poll)')

  const stuckToolCallInterval = servicesOff ? undefined : startStuckToolCallWatcher()
  if (!servicesOff) logger.info('Stuck-tool-call watcher started (30s poll, 35s offset)')

  const inboxNudgeInterval = servicesOff ? undefined : startInboxNudgeWatcher()
  if (!servicesOff) logger.info('Inbox nudge watcher started (20s poll, 55s offset)')

  // Card 75a6fbe6: the generated CLAUDE.md sections are written at agent START only, so a
  // long-lived agent keeps whatever it was given that day -- measured at 6 of 15 agents
  // carrying the system-directive verification recipe. servicesOff-guarded like every other
  // writer above: a staging copy must never rewrite the fleet's persona files.
  const scaffoldSweepInterval = servicesOff ? undefined : startScaffoldSectionSweeper()
  // Card 1e7ba5c1: nothing watched GET /api/messages/backlog, so an agent could hold undelivered
  // messages for hours with no signal anywhere (measured: 27 messages, oldest 325 minutes, session
  // running). servicesOff-gated like its neighbour -- a dashboard-only process has no router to report on.
  const messageBacklogInterval = servicesOff ? undefined : startMessageBacklogWatcher()
  if (!servicesOff) logger.info('Self-advance clear watcher started (20s poll)')
  if (!servicesOff) logger.info('Message-backlog watcher started (5m poll)')

  const reauthHealerInterval = servicesOff ? undefined : startReauthHealer()
  if (!servicesOff && reauthHealerInterval) logger.info('Reauth healer started (3min poll, 90s offset)')

  const autoRestartInterval = servicesOff ? undefined : startAutoRestartRunner()
  if (!servicesOff) logger.info('Auto-restart runner started (60s poll, 40s offset)')

  const modelFallbackInterval = servicesOff ? undefined : startModelFallbackRunner()
  if (!servicesOff) logger.info('Model-fallback runner started (60s poll, 50s offset)')

  const contextGuardInterval = servicesOff ? undefined : startContextGuardRunner()
  if (!servicesOff) logger.info('Context-guard runner started (5min poll, 4.5min initial delay)')

  if (!servicesOff) {
    startContextRestartGateRunner()
    logger.info('Context-restart gate runner started (per-agent poll, 3min initial delay)')
  }

  // Event-loop-lag monitor: detects a blocked event loop from ANY source (a sync
  // shell-out, a runaway loop, a giant parse) and logs a WARN, so a wedge surfaces in
  // seconds instead of when a human notices the dashboard is unresponsive. Runs on a
  // web-only instance too: the loop it watches is the web server's.
  const eventLoopLag = startEventLoopLagMonitor()
  logger.info(`Event-loop-lag monitor started (${eventLoopLag.sampleMs / 1000}s window, WARN past ${eventLoopLag.warnMs}ms block)`)

  const updateCheckerInterval = servicesOff ? undefined : startUpdateChecker()
  if (!servicesOff) {
    // Derived, never restated (card 06bed89a): this line said '15min poll' for months after the
    // interval became 6 hours, so the one place an operator looks when updates seem stale was
    // the one place actively lying about the cadence.
    logger.info(`Update checker started (${UPDATE_CHECK_INTERVAL_MS / 3_600_000}h poll)`)
  }

  // Card ba0d218f: build the user-turn index in the BACKGROUND at boot. It is incremental, so only
  // the very first pass is expensive (measured: ~10s over 1.5 GB of transcripts, once); doing it here
  // means no operator ever pays for it inside a GET /api/overview request. Fire-and-forget on purpose:
  // a failure only costs the next request one rebuild, and must never block startup.
  setTimeout(() => {
    try {
      const { stats } = refreshUserTurnIndex()
      logger.info(
        { filesSeen: stats.filesSeen, filesRead: stats.filesRead, mb: +(stats.bytesRead / 1048576).toFixed(1) },
        'User-turn index warmed',
      )
    } catch (err) {
      logger.warn({ err }, 'User-turn index warm-up failed (the next overview request will rebuild it)')
    }
  }, 2000).unref()

  const federationPollerInterval = servicesOff ? undefined : startFederationPoller()
  if (!servicesOff) logger.info('Federation manifest poller started (10min poll, 25s offset)')

  const capabilityRunnerInterval = servicesOff ? undefined : startCapabilitySummaryRunner()
  if (!servicesOff) logger.info('Capability summary runner started (5min poll, 65s offset; idle while federation is off)')

  // Card 965b0b2b: moves the kanban auto-archive sweep off the read path (listKanbanCards() used
  // to run it inline) onto this clock instead -- see kanban-archive-runner.ts for why.
  const kanbanArchiveInterval = servicesOff ? undefined : startKanbanArchiveRunner()

  // Collect token usage from JSONL transcripts every hour so the run-history
  // token estimates stay fresh without requiring a manual dashboard visit.
  // Sweep timed-out pending approvals every minute
  const approvalTimeoutInterval = startApprovalTimeoutSweeper()
  const approvalReactionInterval = startApprovalReactionSweeper()
// Desktop-lock TTL sweeper. Independent of the schedule gate on purpose: an
// abandoned lock must expire (and be reported) even on a day when no
// desktop-driving round happens to be due.
setInterval(() => { try { sweepExpiredDesktopLock() } catch { /* never kill the loop */ } }, 60_000).unref?.()

  // Hourly sweep of expired browser-login sessions (7d idle / 30d absolute).
  // Runs regardless of WEB_ONLY -- it is a cheap indexed delete on the shared DB
  // and keeps auth_sessions from growing unboundedly on any instance.
  const authSessionSweepInterval = setInterval(() => {
    try {
      const swept = sweepExpiredSessions()
      if (swept > 0) logger.info({ swept }, 'Expired auth sessions swept')
      const sweptKeys = sweepExpiredDeviceKeys()
      if (sweptKeys > 0) logger.info({ swept: sweptKeys }, 'Expired device keys swept')
    } catch (err) {
      logger.warn({ err }, 'Auth session sweep failed')
    }
  }, 60 * 60 * 1000)

  const tokenCollectInterval = servicesOff ? undefined : setInterval(() => {
    collectTokenUsageAndCheckBudgets(collectTokenUsage, checkAgentBudgets)
      .catch(err => logger.warn({ err }, 'Periodic token usage collection failed'))
  }, 60 * 60 * 1000)
  if (!servicesOff) {
    collectTokenUsageAndCheckBudgets(collectTokenUsage, checkAgentBudgets)
      .catch(err => logger.warn({ err }, 'Startup token usage collection failed'))
    logger.info('Token usage auto-collect started (1h poll + startup)')
  }

  // NOTE: startMcpListChecker() is intentionally NOT called here.
  //
  // Root cause: calling `claude mcp list` at boot time (30s delay) spawns the
  // Telegram plugin for a health check. The plugin claims the bot-token poller
  // slot, which 409-kills the live session-bridge process that already holds
  // the same token. On every deploy this caused the Telegram channel to go
  // offline within 33s of startup (3/3 observed deploys, 2026-06-04).
  //
  // The Connectors page already has a manual "Refresh" button that calls
  // refreshMcpListCache() on demand. The cache starts empty; users see their
  // connectors after the first manual refresh.
  //
  // Related: PR #269 fixed a DIFFERENT 409 source (runtime poller-flapping /
  // channel-coordinator 409 cooldown hysteresis). That fix and this one are
  // complementary -- both 409 vectors must be addressed.

  // Warm the Marveen bot username cache so /api/marveen returns @username on
  // the first dashboard load. Re-fetched lazily otherwise.
  refreshMarveenBotUsername().catch(() => {})

  // Reconcile the federation onboarding block in the main agent's CLAUDE.md
  // EARLY (before the channels session may read the file) and only on live
  // instances: a WEB_ONLY staging copy must never rewrite the persona file
  // (do NOT copy the hook backfill's ungated placement). The ensure heals
  // the two known loss vectors: update.sh --regen-claudemd and a stale
  // dashboard-editor buffer PUT.
  if (!servicesOff) {
    ensureFederationClaudeMdSection()
    ensureAutonomySection(MAIN_AGENT_ID)
    ensureSkillsPathTrapSection(MAIN_AGENT_ID)
    // The MAIN agent needs the directive-verification recipe MORE than a sub-agent, not less: it is
    // the one the context-restart gate and channel-monitor send authenticated directives TO. The
    // per-agent call lives in startAgentProcess, which the main agent never goes through -- it comes
    // up via channels.sh -- so without this line its CLAUDE.md is the one that never gets the
    // section. Adopted from upstream with the sibling section-writers it belongs next to (card
    // f27c999b, B-wave).
    ensureSystemDirectiveAuthSection(MAIN_AGENT_ID)
    ensureAgentIdHeaderSection(MAIN_AGENT_ID)
    ensureMemorySearchLabelSection(MAIN_AGENT_ID)
    ensureFleetAuthSection(MAIN_AGENT_ID)
    ensureEvidenceSection(MAIN_AGENT_ID)
    ensureMcpListChannelSection(MAIN_AGENT_ID)
    ensureMessageCloseSection(MAIN_AGENT_ID)
    ensureLanguageSection(MAIN_AGENT_ID)
    ensureMemorySaveSection(MAIN_AGENT_ID)
    ensureDailyLogSection(MAIN_AGENT_ID)
    // VOICETOKENLEAK1101 PR-A2 (Samu 65192, Marveen 65196): the helper recipes as a marker block only; the body is untouched.
    ensureApiHelperSection(MAIN_AGENT_ID)
    ensureBackgroundCheckpointSection(MAIN_AGENT_ID)
  }

  // Owner slash commands (CMD920, spec D-4): the registry the main session's
  // UserPromptSubmit hook (scripts/hooks/marveen-commands.py) dispatches into
  // through POST /api/commands/dispatch, answered without a main-session turn.
  registerBuiltinCommands()
  // /topic exists only with the topics switch on (topic-commands.ts header).
  if (telegramTopicsEnabled()) registerTopicCommands()
  if (!servicesOff) {
    initCustomCommands()
    // The /model hold revert: a one-shot timer at the exact expiry (re-armed
    // here from a hold that survived a restart), with the gate's main sweep as
    // the fallback for a busy session at expiry.
    armHoldExpiryFromFile()
    setMainSweepHook(async (nowMs) => { await sweepModelHold(nowMs); await runPendingWrite(nowMs) })
  }

  // Backfill the PreCompact hook into existing agents' settings.json so the
  // auto-skill / auto-memory flow runs on context compaction. No-op if the
  // agent already has its own hooks block.
  //
  // Guarded: a worktree checkout or a WEB_ONLY staging instance must NEVER
  // register hooks -- its PROJECT_ROOT is temporary, and baking it into the
  // user-global ~/.claude/settings.json leaves stale absolute paths behind
  // once the worktree is deleted. A failing (exit 2) UserPromptSubmit hook
  // then BLOCKS every prompt and deafens the main agent (2026-07-11 incident).
  const hookDecision = shouldRegisterHooks({ projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir() })
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason, projectRoot: PROJECT_ROOT }, 'Hook registration skipped')
  } else {
    try {
      const patched: string[] = []
      const stalePatched: string[] = []
      const provPatched: string[] = []
      const egressPatched: string[] = []
      const bashEgressPatched: string[] = []
      const bashEgressUncovered: string[] = []
      const govPatched: string[] = []
      const npmGuardPatched: string[] = []
      const dbWriteGuardPatched: string[] = []
      const liveCheckoutWriteGuardPatched: string[] = []
      const blastGuardPatched: string[] = []
      const pentestGuardPatched: string[] = []
      const symlinkNmGuardPatched: string[] = []
      const agentKeySecretGuardPatched: string[] = []
      const cdChainGuardPatched: string[] = []
      const bashEgressGuardPatched: string[] = []
      const outgoingCopyGatePatched: string[] = []
      const noisyGuardPatched: string[] = []
      const gitGuardPatched: string[] = []
      const taskstateMatcherPatched: string[] = []
      const sharedMemoryGateArgPatched: string[] = []
      const sharedMemoryInjectPatched: string[] = []
      const rootPatched: string[] = []
      const destructiveGatePatched: string[] = []
      const dbWriteGatePatched: string[] = []
      const mxdPathGatePatched: string[] = []
      const envelopePatched: string[] = []
      const extraHooksPatched: string[] = []
      const pruned: string[] = []
      // Include the main agent (MAIN_AGENT_ID) so the voice hook is also seeded
      // into ~/.claude/settings.json alongside existing hooks (e.g. telegram_progress.py).
      // listAllAgentNames, not listAgentNames (HBGATEWIRE826): the
      // .hidden-from-dashboard sentinel is a UI concern, but this loop used it
      // to skip hook-seeding too -- the heartbeat agent therefore ran with
      // ZERO dashboard-side hooks (its kanban-write-gate and
      // digest-provenance-gate included), and heartbeat-worker froze at the
      // partial set from its last pre-hiding seed. Hidden technical workers
      // need the guard hooks MORE than visible agents, not less.
      forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {
        // Self-heal FIRST: drop entries this app previously wrote whose script
        // file no longer exists (e.g. a deleted worktree instance's paths), so
        // the re-registration below lands on a clean, unblocked settings file.
        pruned.push(...pruneStaleHooksFromSettingsFile(agentSettingsPath(agentName)))
        if (ensureAgentHooks(agentName)) patched.push(agentName)
        // HOSTMOVE923: same guard as the hook writes -- a worktree instance must
        // not re-anchor the live fleet's CLAUDE.md onto ITS root.
        if (ensureProjectRootInClaudeMd(agentName)) rootPatched.push(agentName)
        if (ensureAgentStalenessHook(agentName)) stalePatched.push(agentName)
        if (ensureAgentProvenanceHook(agentName)) provPatched.push(agentName)
        if (ensureEgressGate(agentName)) egressPatched.push(agentName)
        // The Bash egress deny needs the main agent's OWN config dir: its nominal settings path is
        // the shared ~/.claude, which is also the operator's own interactive shell, and the owner
        // stays out of the rule while the fleet stays in it. Null -> no separate scope exists on
        // this install, so nothing is written and it is REPORTED rather than decided quietly.
        const bashDenyDir = agentName === MAIN_AGENT_ID ? mainAgentConfigDirIfSeparate() : null
        if (agentName === MAIN_AGENT_ID && !bashDenyDir) bashEgressUncovered.push(agentName)
        else if (ensureBashEgressDeny(agentName, bashDenyDir)) bashEgressPatched.push(agentName)
        if (ensureNpmProtectGuard(agentName)) npmGuardPatched.push(agentName)
        if (ensureDbWriteGuard(agentName)) dbWriteGuardPatched.push(agentName)
        if (ensureLiveCheckoutWriteGuard(agentName)) liveCheckoutWriteGuardPatched.push(agentName)
        if (ensureBlastRadiusGuard(agentName)) blastGuardPatched.push(agentName)
        if (ensurePentestToolInstallGuard(agentName)) pentestGuardPatched.push(agentName)
        if (ensureSymlinkedNodeModulesGuard(agentName)) symlinkNmGuardPatched.push(agentName)
        if (ensureAgentKeySecretGuard(agentName)) agentKeySecretGuardPatched.push(agentName)
        if (ensureCdChainGuard(agentName)) cdChainGuardPatched.push(agentName)
        if (ensureBashEgressGuard(agentName)) bashEgressGuardPatched.push(agentName)
        if (ensureOutgoingCopyGate(agentName)) outgoingCopyGatePatched.push(agentName)
        if (ensureNoisyCommandGuard(agentName)) noisyGuardPatched.push(agentName)
        if (ensureGitProtectGuard(agentName)) gitGuardPatched.push(agentName)
        if (ensureTaskstateReplayMatcher(agentName)) taskstateMatcherPatched.push(agentName)
        if (ensureGateSharedMemoryInjectAgentArg(agentName)) sharedMemoryGateArgPatched.push(agentName)
        if (ensureSharedMemoryInject(agentName)) sharedMemoryInjectPatched.push(agentName)
        // Upstream batch 8's boot-time migration for the second Bash egress hook (EGRESSPARSER923)
        // is not adopted here either --
        // same reasoning as agent-scaffold.ts's injection call site.
        if (ensureGovernanceGateCommands(agentName)) govPatched.push(agentName)
        if (ensureDestructiveGate(agentName)) destructiveGatePatched.push(agentName)
        if (ensureDbWriteGate(agentName)) dbWriteGatePatched.push(agentName)
        if (ensureMxdPathGate(agentName)) mxdPathGatePatched.push(agentName)
        if (ensureWebSearchEnvelope(agentName)) envelopePatched.push(agentName)
        // Install-local extras (store/extra-hooks.json) LAST: after every
        // built-in backfill above, so they stay behind the built-in gates.
        if (ensureExtraHookEntries(agentName)) extraHooksPatched.push(agentName)
        ensureQuarantineReader(agentName)
      }, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed for one agent; the others continue (ROSTERALIAS1026)'))
      // EGRESSRENDER824: a grant added to store/egress-allowlist.json must
      // reach the reader PROMPT copies without waiting for the next boot --
      // the egress-gate hook reads the JSON live, the prompt copies do not.
      // DELIBERATELY inside the hookDecision.register branch: a worktree /
      // sandbox instance must not start re-rendering the shared agent
      // definitions any more than it may register hooks -- the same isolation
      // rule that guards the settings writes above guards this watcher.
      watchEgressAllowlistForReaderRender(listAgentNames, (agents) =>
        logger.info({ agents }, 'quarantine-reader definitions re-rendered after egress-allowlist.json change'))
      // EGRESSSELFEDIT824: hash baseline + a report of every change to the allowlist, by any
      // route. Same placement as the re-render watcher: only the instance that owns the hooks
      // watches the shared store, a worktree / sandbox instance does not.
      watchEgressAllowlistBaseline(STORE_DIR, queueAllowlistReport)
      if (pruned.length) logger.info({ pruned }, 'Stale hook entries pruned from agent settings.json')
      if (rootPatched.length) logger.info({ patched: rootPatched }, 'CLAUDE.md install-anchored paths re-anchored on the current PROJECT_ROOT (HOSTMOVE923)')
      if (npmGuardPatched.length) logger.info({ patched: npmGuardPatched }, 'npm-protect guard backfilled into agent settings.json')
      if (dbWriteGuardPatched.length) logger.info({ patched: dbWriteGuardPatched }, 'db-write guard backfilled into agent settings.json')
      if (liveCheckoutWriteGuardPatched.length) logger.info({ patched: liveCheckoutWriteGuardPatched }, 'live-checkout-write guard backfilled into agent settings.json')
      if (blastGuardPatched.length) logger.info({ patched: blastGuardPatched }, 'blast-radius guard backfilled into agent settings.json')
      if (pentestGuardPatched.length) logger.info({ patched: pentestGuardPatched }, 'pentest-tool-install guard backfilled into agent settings.json')
      if (symlinkNmGuardPatched.length) logger.info({ patched: symlinkNmGuardPatched }, 'symlinked-node-modules guard backfilled into agent settings.json')
      if (agentKeySecretGuardPatched.length) logger.info({ patched: agentKeySecretGuardPatched }, 'agent-key-secret guard backfilled into agent settings.json')
      if (cdChainGuardPatched.length) logger.info({ patched: cdChainGuardPatched }, 'cd-chain guard backfilled into agent settings.json')
      if (bashEgressGuardPatched.length) logger.info({ patched: bashEgressGuardPatched }, 'bash-egress guard backfilled into agent settings.json (log-only until BASH_EGRESS_GUARD=enforce)')
      // Card 74181db2: this one logs a CHANGE, not an arming -- the same call removes the
      // entry when the operator switches the gate back off, and a silent removal would be
      // indistinguishable from never having been wired.
      if (outgoingCopyGatePatched.length) logger.info({ patched: outgoingCopyGatePatched, enabled: outgoingCopyGateEnabled() }, 'outgoing-copy-gate wiring changed in agent settings.json')
      if (noisyGuardPatched.length) logger.info({ patched: noisyGuardPatched }, 'noisy-command guard backfilled into agent settings.json')
      if (gitGuardPatched.length) logger.info({ patched: gitGuardPatched }, 'git-protect guard backfilled into agent settings.json')
      if (taskstateMatcherPatched.length) logger.info({ patched: taskstateMatcherPatched }, 'taskstate-replay SessionStart matcher widened in agent settings.json')
      if (sharedMemoryGateArgPatched.length) logger.info({ patched: sharedMemoryGateArgPatched }, 'shared-memory-inject --agent backfilled for gate agents in agent settings.json (card 7b12182a)')
      if (sharedMemoryInjectPatched.length) logger.info({ patched: sharedMemoryInjectPatched }, 'shared-memory-inject hook backfilled for enabled non-gate agents missing it entirely (card 86d5de34 F3)')
      if (patched.length) logger.info({ patched }, 'PreCompact hook backfilled into agent settings.json')
      if (stalePatched.length) logger.info({ patched: stalePatched }, 'staleness-guard UserPromptSubmit hook backfilled into agent settings.json')
      if (provPatched.length) logger.info({ patched: provPatched }, 'provenance-gate UserPromptSubmit hook backfilled into agent settings.json')
      if (egressPatched.length) logger.info({ patched: egressPatched }, 'egress-gate WebFetch hook backfilled into agent settings.json')
      if (bashEgressPatched.length) logger.info({ patched: bashEgressPatched }, 'Bash egress deny rules backfilled into agent settings.json (permissions.deny)')
      if (bashEgressUncovered.length) logger.warn({ agents: bashEgressUncovered },
        'Bash egress deny NOT applied to the main agent: it runs on the shared user config root, which is also the operator\'s own shell. Give it a config dir of its own (MAIN_AGENT_ISOLATED_CONFIG / MAIN_AGENT_CONFIG_DIR) to cover it without covering the operator.')
      if (govPatched.length) logger.info({ patched: govPatched }, 'governance gate hook commands upgraded to absolute node path in agent settings.json')
      if (destructiveGatePatched.length) logger.info({ patched: destructiveGatePatched }, 'destructive gate backfilled into agent settings.json')
      if (dbWriteGatePatched.length) logger.info({ patched: dbWriteGatePatched }, 'db-write gate backfilled into agent settings.json')
      if (mxdPathGatePatched.length) logger.info({ patched: mxdPathGatePatched }, 'mxd-path gate backfilled into agent settings.json')
      if (envelopePatched.length) logger.info({ patched: envelopePatched }, 'WebSearch untrusted-content envelope wired as PostToolUse in agent settings.json (MARVEENGAPS1020)')
      if (extraHooksPatched.length) logger.info({ patched: extraHooksPatched }, 'install-local extra hook entries (store/extra-hooks.json) synced into agent settings.json')
    } catch (err) {
      logger.warn({ err }, 'Agent hook backfill skipped')
    }
  }

  // A second instance (a worktree checkout, a temp root, WEB_ONLY staging) never seeds the user-global scheduled
  // tasks dir: it reads the "removed default" tombstones from its OWN store, so it could write back a default the
  // owner deleted, and every task it writes is the live fleet's (Ábel 64492, Dani 64510; measured 2026-11-01 15:23 on
  // a worktree instance). The same decision as the hook registration above.
  // The rotation heartbeat task below is the same class (Dani 64715): it writes the global dir too, its tombstone
  // and its switch (CLAUDE_ROTATION_ENABLED) are the instance's own.
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason }, 'Default scheduled tasks not seeded (second instance)')
  } else {
    try {
      ensureDefaultScheduledTasks()
      logger.info('Default scheduled tasks seeded')
    } catch (err) {
      logger.warn({ err }, 'Scheduled tasks seed skipped')
    }

    // Claude plan rotation needs its heartbeat task; installs that turned
    // rotation on before this was automatic (or updated into it) get it here.
    // Never overwrites an existing task, and honors an operator's deletion.
    try {
      const seeded = ensureRotationHeartbeatTask({ respectRemoval: true })
      if (seeded === 'created') logger.info('Claude rotation heartbeat task created')
    } catch (err) {
      logger.warn({ err }, 'Claude rotation heartbeat seed skipped')
    }
  }

  // The orphan sweep kills a background task's tmux session past its time limit; a second instance reads a copied
  // database, so it could stop a LIVE fleet session on the shared tmux server (Dani 64963, Samu 64966).
  if (!servicesOff) {
    sweepOrphanedBackgroundTasks().catch(err => logger.warn({ err }, 'Background task sweep skipped'))
  }

  try {
    const swept = sweepOrphanTaskStates(Date.now())
    if (swept > 0) logger.info({ swept }, 'Orphan agent task-state records swept')
  } catch (err) {
    logger.warn({ err }, 'Task-state orphan sweep skipped')
  }

  const origClose = server.close.bind(server)
  server.close = (cb?: (err?: Error) => void) => {
    clearInterval(routerInterval)
    clearInterval(scheduleInterval)
    if (telegramOutboxInterval) clearInterval(telegramOutboxInterval)
    clearInterval(heartbeatGapInterval)
    if (pluginMonitorInterval) clearInterval(pluginMonitorInterval)
    workerLivenessCancelled = true
    if (workerLivenessInterval) clearInterval(workerLivenessInterval)
    clearInterval(channelHealthInterval)
    if (utilizationSamplerInterval) clearInterval(utilizationSamplerInterval)
    if (channelIntakeInterval) clearInterval(channelIntakeInterval)
    if (teamsCredentialInterval) clearInterval(teamsCredentialInterval)
    if (costsSyncInterval) clearInterval(costsSyncInterval)
    clearInterval(stuckInputInterval)
    if (messageSeenInterval) clearInterval(messageSeenInterval)
    if (midTurnCommandInterval) clearInterval(midTurnCommandInterval)
    clearInterval(stuckToolCallInterval)
    if (inboxNudgeInterval) clearInterval(inboxNudgeInterval)
    if (scaffoldSweepInterval) clearInterval(scaffoldSweepInterval)
    if (messageBacklogInterval) clearInterval(messageBacklogInterval)
    if (reauthHealerInterval) clearInterval(reauthHealerInterval)
    clearInterval(autoRestartInterval)
    clearInterval(modelFallbackInterval)
    clearInterval(contextGuardInterval)
    clearInterval(approvalTimeoutInterval)
    clearInterval(approvalReactionInterval)
    clearInterval(authSessionSweepInterval)
    eventLoopLag.stop()
    clearInterval(updateCheckerInterval)
    if (federationPollerInterval) clearInterval(federationPollerInterval)
    if (capabilityRunnerInterval) clearInterval(capabilityRunnerInterval)
    if (kanbanArchiveInterval) clearInterval(kanbanArchiveInterval)
    clearInterval(tokenCollectInterval)
    return origClose(cb)
  }

  return server
}
