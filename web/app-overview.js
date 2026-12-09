// app-overview.js -- Overview page + live local-LLM utilization spectrum (slice 16).
// Loaded AFTER app.js in index.html; globals used from app.js:
//   t, escapeHtml, showToast, switchPage
// Self-initializes at bottom: loadOverview() (replaces the call in app.js Init).
// === Overview page ===
function formatRelative(ts) {
  const diff = Math.max(0, Date.now() - ts)
  const min = Math.floor(diff / 60000)
  if (min < 1) return t('common.time.now_abbr')
  if (min < 60) return t('common.time.min_abbr', { n: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return t('common.time.hour_abbr', { h: hr })
  const day = Math.floor(hr / 24)
  return t('common.time.day_abbr', { n: day })
}

// Forward-looking duration, reusing the same abbreviations formatRelative uses
// so the strip does not invent a second time vocabulary.
function formatDurationShort(sec) {
  if (sec < 60) return t('common.time.min_abbr', { n: 1 })
  const min = Math.floor(sec / 60)
  if (min < 60) return t('common.time.min_abbr', { n: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return t('common.time.hour_abbr', { h: hr })
  return t('common.time.day_abbr', { n: Math.floor(hr / 24) })
}

// Same thresholds as the status line's rl_pct(): >=80 danger, >=60 caution.
// The dashboard palette has no yellow token, so the accent stands in for it.
function quotaLevelClass(pct) {
  if (pct >= 80) return 'danger'
  if (pct >= 60) return 'warn'
  return ''
}

// Render the subscription quota strip from /api/overview's `quota` block.
//
// The rule this follows: a quota reading is only worth showing while it is
// fresh, and an absent strip must never look like a healthy one. So a missing
// file still renders the strip -- with one quiet line saying why there is no
// data -- and a stale or already-reset reading keeps its numbers but drops the
// colour, because a green bar from six hours ago reassures exactly as much as
// a green bar from six seconds ago.
// "measured N ago" -- except for a reading under a minute old, where the
// relative formatter says "now" and the sentence would read "measured now ago".
function quotaMeasuredText(ageSec) {
  if (ageSec < 60) return t('overview.quota.measured_now')
  return t('overview.quota.measured', { age: formatRelative(Date.now() - ageSec * 1000) })
}

function renderQuotaStrip(q, fable) {
  const strip = document.getElementById('quotaStrip')
  const bars = document.getElementById('quotaBars')
  const note = document.getElementById('quotaStripNote')
  const age = document.getElementById('quotaStripAge')
  if (!strip || !bars || !note || !age) return
  strip.hidden = false
  bars.innerHTML = ''
  note.hidden = true
  note.className = 'quota-strip-note'
  age.textContent = ''

  if (!q || q.status === 'missing') {
    const reason = q && q.reason ? q.reason : 'no-file'
    note.textContent = t('overview.quota.none.' + reason.replace(/-/g, '_'))
    note.hidden = false
    return
  }

  const stale = q.status === 'stale'
  const nowSec = Math.floor(Date.now() / 1000)
  const windows = [
    ['overview.quota.five_hour', q.fiveHour, stale, null],
    ['overview.quota.seven_day', q.sevenDay, stale, null],
  ]
  // Fable/Opus comes from a different collector with its own freshness --
  // muted independently of the statusLine-sourced `stale` above. Silently
  // omitted (like any other null window here) when there's simply no
  // reading yet -- non-tiered accounts never get one.
  if (fable && fable.window) {
    windows.push(['overview.quota.fable', fable.window, fable.status !== 'ok', fable.ageSec])
  }
  for (const [labelKey, w, muted0, ageSecForRow] of windows) {
    if (!w) continue
    const pct = Math.max(0, Math.min(100, Math.round(w.usedPercentage)))
    const muted = muted0 || w.expired
    const row = document.createElement('div')
    row.className = 'quota-bar' + (muted ? ' muted' : '')
    let tail = ''
    if (w.expired) {
      tail = ' · ' + t('overview.quota.expired')
    } else if (typeof w.resetsAt === 'number' && w.resetsAt > nowSec) {
      tail = ' · ' + t('overview.quota.resets_in', { d: formatDurationShort(w.resetsAt - nowSec) })
    }
    // This row's own collector age travels with it: the shared age line
    // below (q.ageSec) only covers the statusLine source, so it says nothing
    // about a row fed by a different collector -- without this a muted row
    // reads as "might be old" with no way to tell minutes from days.
    if (typeof ageSecForRow === 'number') {
      tail += ' · ' + quotaMeasuredText(ageSecForRow)
    }
    // QUOTAMOD1005: with the mod source each window names its own agent -- the
    // 5-hour and the weekly reading may come from different sessions.
    if (q.source === 'mod' && w.sourceAgent) {
      tail += ' · ' + w.sourceAgent
    }
    row.innerHTML = `
      <div class="quota-bar-label">${escapeHtml(t(labelKey))}</div>
      <div class="quota-bar-track"><div class="quota-bar-fill ${muted ? '' : quotaLevelClass(pct)}" style="width:${pct}%"></div></div>
      <div class="quota-bar-value">${pct}%<span class="quota-bar-reset">${escapeHtml(tail)}</span></div>
    `
    bars.appendChild(row)
  }

  if (typeof q.ageSec === 'number') {
    age.textContent = quotaMeasuredText(q.ageSec)
  }
  // QUOTAMOD1005: say where the numbers come from -- the statusLine block, or
  // the observer mod on a named agent (whose session's last API answer it is).
  if (q.source === 'mod') {
    const agents = Array.isArray(q.sourceAgents) ? q.sourceAgents : []
    const label = agents.length === 1
      ? t('overview.quota.source_mod', { agent: agents[0] })
      : t('overview.quota.source_mod_many', { n: agents.length })
    age.textContent += (age.textContent ? ' · ' : '') + label
  } else if (q.source === 'statusline') {
    age.textContent += (age.textContent ? ' · ' : '') + t('overview.quota.source_statusline')
  }
  if (stale) {
    // The warning names the source it is about: the status line, or the
    // observed sessions (whose numbers are their last API answer).
    note.textContent = q.source === 'mod'
      ? t(typeof q.ageSec === 'number' ? 'overview.quota.stale_mod' : 'overview.quota.stale_mod_unknown')
      : t('overview.quota.stale')
    note.className = 'quota-strip-note warn'
    note.hidden = false
  }
}

async function loadOverview() {
  try {
    const res = await fetch('/api/overview')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const d = await res.json()
    // Upstream-update banner (card 3c09ba6b / FÁZIS3): shown when our fork is behind the
    // upstream base. The action navigates to the existing Frissítések (updates) page.
    // Claude usage info widget (card a91c6039 redesign): load auto-sourced data.
    void loadWeeklyGauge()
    void loadWeeklyThresholds()
    void loadModelTierConfig()
    void loadLocalLlmInfo()
    void loadCostEstimatesWidget()
    void loadGeminiOverviewTile()
    void loadLlmTodayTile()
    // The spectrum + model-distribution widget starters used to run here; card f1e33cfb moved
    // them to switchPage('llmMonitor') -- both cards now live on the Live-load page, Overview no
    // longer shows them directly.
    const banner = document.getElementById('updateBanner')
    if (banner) {
      const u = d.upstreamUpdate
      if (u && u.ok && u.behind > 0) {
        document.getElementById('updateBannerText').textContent = t('overview.updateBanner.text', { n: u.behind })
        const action = document.getElementById('updateBannerAction')
        if (action) action.onclick = (e) => { e.preventDefault(); if (typeof switchPage === 'function') switchPage('updates') }
        banner.hidden = false
      } else {
        banner.hidden = true
      }
    }
    // Stats
    document.getElementById('statAgents').textContent = d.agents.running
    document.getElementById('statAgentsSub').textContent = t('overview.stat.agents_sub', { n: d.agents.total })
    document.getElementById('statTasks').textContent = d.tasksToday
    const taskDiff = d.tasksToday - d.tasksYesterday
    document.getElementById('statTasksSub').textContent = taskDiff === 0 ? t('overview.stat.same_as_yesterday') : (taskDiff > 0 ? '+' + taskDiff + ' ' + t('overview.stat.change', { n: '' }).trim() : taskDiff + ' ' + t('overview.stat.change', { n: '' }).trim())
    document.getElementById('statMemories').textContent = d.memories.count.toLocaleString('hu-HU').replace(/,/g, ' ')
    document.getElementById('statMemoriesSub').textContent = `${t('overview.stat.sub.memories')} · ${t('overview.stat.sub.categories', { n: d.memories.categories })}`
    document.getElementById('statSkills').textContent = d.skills.count
    document.getElementById('statSkillsSub').textContent = d.skills.today > 0 ? t('overview.stat.skills_today', { n: d.skills.today }) : ''
    renderQuotaStrip(d.quota, d.quotaFable)
    // Team: reuse the hierarchy graph renderer so the overview card shows
    // exactly what the Csapat page does (avatars + reports-to tree).
    try {
      const tg = await fetch('/api/team/graph')
      if (tg.ok) {
        const graph = await tg.json()
        renderTeamGraph(document.getElementById('overviewTeamGrid'), graph)
      }
    } catch {}
    // Activity
    const act = document.getElementById('overviewActivity')
    act.innerHTML = ''
    if (!d.activity || d.activity.length === 0) {
      act.innerHTML = '<div style="color:var(--text-muted);font-size:13px">' + t('overview.no_activity') + '</div>'
    } else {
      for (const a of d.activity) {
        const icon = a.icon === 'delegate'
          ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>'
          : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3C7.5 3 4 6.5 4 11v4l-2 3h4v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2h4l-2-3v-4c0-4.5-3.5-8-8-8z"/></svg>'
        const item = document.createElement('div')
        item.className = 'overview-activity-item'
        item.innerHTML = `
          <div class="overview-activity-icon">${icon}</div>
          <div class="overview-activity-body">
            <div class="overview-activity-title">${escapeHtml(a.text)}</div>
            <div class="overview-activity-time">${formatRelative(a.at)}</div>
          </div>
        `
        act.appendChild(item)
      }
    }
  } catch (err) {
    document.getElementById('overviewActivity').innerHTML = '<div style="color:var(--text-muted);font-size:13px">' + t('overview.error', { msg: escapeHtml(String(err.message || err)) }) + '</div>'
  }
}

// ============================================================
// === Overview: live local-LLM utilization spectrum (card cf61fcac, Peti kep-minta) ===
// ============================================================
// Continuously-scrolling waveform (canvas, decorative + aria-hidden) showing GPU util% over the
// last few minutes, gradient dark-teal -> blue -> purple -> orange -> red left to right, with
// vertical dashed segment dividers -- matches the reference image Peti sent on Telegram. The
// canvas is never the only place the data lives: a parallel <dl> readout carries the same values
// as real, screen-reader-readable text (aria-live), since the pixels alone would not be.
//
// Data source: prefers GET /api/local-llm/utilization-history (backend2, card b6b1493d) once it
// ships -- richer, since it is populated server-side even before this page is opened. Until then
// (or if it 404s), falls back to a client-side rolling buffer sampled from the existing
// /api/local-llm/status + /api/local-llm/queue endpoints, so the widget is functional today and
// upgrades itself silently the moment the real endpoint lands (no restart needed).
const OVW_SPECTRUM_WINDOW_MS = 5 * 60 * 1000
const OVW_SPECTRUM_POLL_MS = 5000
const OVW_SPECTRUM_COLORS = ['#0d3b3e', '#2f6fed', '#8b5cf6', '#f0883e', '#e5484d']
// LLM today (card f1e33cfb, MikroB msg 22311): the slim Overview tile that replaces the full
// GPU-spectrum canvas + model-distribution swimlane (both relocated onto the Live-load page
// only). One-shot snapshot, no own poll loop -- refreshed with the rest of Overview on
// loadOverview(). Built to be upgraded in place once R1 (954a6a93, /api/llm/chain) lands: the
// local-only call count becomes the chain's FreeLLM/local/online numbers, same card/ids.
async function loadLlmTodayTile() {
  const gpuEl = document.getElementById('ovwLlmTodayGpu')
  const callsEl = document.getElementById('ovwLlmTodayCalls')
  if (!gpuEl || !callsEl) return
  try {
    const [statusRes, usageRes] = await Promise.all([
      fetch('/api/local-llm/status'),
      fetch('/api/local-llm/usage'),
    ])
    if (!statusRes.ok) throw new Error('HTTP ' + statusRes.status)
    if (!usageRes.ok) throw new Error('HTTP ' + usageRes.status)
    const status = await statusRes.json()
    const usage = await usageRes.json()

    const gpu = status.gpu
    if (!gpu) {
      gpuEl.textContent = t('overview.llmToday.no_gpu')
    } else {
      const hasUtil = typeof gpu.util_pct === 'number'
      const busy = hasUtil && gpu.util_pct >= 10
      const label = t(busy ? 'overview.llmToday.gpu_busy' : 'overview.llmToday.gpu_idle')
      const util = hasUtil ? Math.round(gpu.util_pct) + '%' : '—'
      const vram = (typeof gpu.mem_used_mb === 'number' && typeof gpu.mem_total_mb === 'number' && gpu.mem_total_mb > 0)
        ? llmFmtVram(gpu.mem_used_mb) + ' / ' + llmFmtVram(gpu.mem_total_mb)
        : '—'
      gpuEl.textContent = t('overview.llmToday.gpu_line', { label, util, vram })
    }
    // Card 133a9ec2, item 5: once /api/llm/chain (954a6a93) is live, this tile shows the chain's
    // split instead of the local-only count -- the same real backend data, just the richer
    // number. Falls back to the existing local-only line (still real data, not a demo fallback)
    // when the endpoint is not live yet or returns nothing usable.
    // Card 9aeac76f: the split is local/freellm/online (three separate numbers, each with its own
    // ok/error count), not the old two-bucket local-vs-online -- freellm calls were being counted
    // as "local" and shown that way, hiding that FreeLLM (not the GPU) served them.
    let usedChain = false
    try {
      const chainRes = await llmChainFetch('24h')
      if (chainRes.ok) {
        const chainData = await chainRes.json()
        const bySource = llmChainBySource(chainData.stages)
        const total = bySource.local.calls + bySource.freellm.calls + bySource.online.calls
        if (total > 0) {
          callsEl.textContent = t('overview.llmToday.chain_calls', {
            local: bySource.local.calls, localOk: bySource.local.ok, localErr: bySource.local.error,
            freellm: bySource.freellm.calls, freellmOk: bySource.freellm.ok, freellmErr: bySource.freellm.error,
            online: bySource.online.calls, onlineOk: bySource.online.ok, onlineErr: bySource.online.error,
          })
          usedChain = true
        }
      }
    } catch { /* fall through to the local-only line below */ }
    if (!usedChain) callsEl.textContent = t('overview.llmToday.calls_today', { n: usage.today || 0 })
  } catch {
    // Rule 12: say the read failed, do not show a blank or fabricated line.
    gpuEl.textContent = t('overview.llmToday.error')
    callsEl.textContent = ''
  }
}

let _ovwSpectrumSamples = [] // {ts, util, memUsed, memTotal, tasks}
let _ovwSpectrumPollTimer = null
let _ovwSpectrumRafId = null
let _ovwSpectrumUsesServerHistory = false

function stopOvwSpectrum() {
  if (_ovwSpectrumPollTimer) { clearInterval(_ovwSpectrumPollTimer); _ovwSpectrumPollTimer = null }
  if (_ovwSpectrumRafId) { cancelAnimationFrame(_ovwSpectrumRafId); _ovwSpectrumRafId = null }
}

function ovwSpectrumSetState(state) {
  const empty = document.getElementById('ovwSpectrumEmpty')
  const error = document.getElementById('ovwSpectrumError')
  if (!empty || !error) return
  empty.hidden = state !== 'collecting' && state !== 'no_gpu'
  error.hidden = state !== 'error'
  if (state === 'collecting') empty.textContent = t('overview.spectrum.collecting')
  if (state === 'no_gpu') empty.textContent = t('overview.spectrum.no_gpu')
  if (state === 'error') error.textContent = t('overview.spectrum.error')
}

function ovwSpectrumUpdateReadout(sample) {
  const gpuEl = document.getElementById('ovwSpectrumGpu')
  const vramEl = document.getElementById('ovwSpectrumVram')
  const tasksEl = document.getElementById('ovwSpectrumTasks')
  if (!sample) return
  if (gpuEl) gpuEl.textContent = typeof sample.util === 'number' ? `${Math.round(sample.util)}%` : '—'
  if (vramEl) {
    vramEl.textContent = (typeof sample.memUsed === 'number' && typeof sample.memTotal === 'number' && sample.memTotal > 0)
      ? `${llmFmtVram(sample.memUsed)} / ${llmFmtVram(sample.memTotal)}`
      : '—'
  }
  if (tasksEl) tasksEl.textContent = typeof sample.tasks === 'number' ? String(sample.tasks) : '—'
}

async function ovwSpectrumPoll() {
  try {
    const res = await fetch('/api/local-llm/utilization-history')
    if (res.ok) {
      const data = await res.json()
      if (data && Array.isArray(data.samples)) {
        _ovwSpectrumUsesServerHistory = true
        // util_pct/mem_* are null when the GPU could not be read that tick (never 0 -- see
        // local-llm-utilization-history.ts's own rule: a zero would draw a false "idle" flat line).
        // Preserve the null so the draw step can render it as a real gap, not a fabricated reading.
        _ovwSpectrumSamples = data.samples.map((s) => ({
          ts: Number(s.ts) || 0,
          util: typeof s.util_pct === 'number' ? s.util_pct : null,
          memUsed: typeof s.mem_used_mb === 'number' ? s.mem_used_mb : null,
          memTotal: typeof s.mem_total_mb === 'number' ? s.mem_total_mb : null,
          tasks: typeof s.active_tasks === 'number' ? s.active_tasks : null,
        }))
        ovwSpectrumUpdateReadout(_ovwSpectrumSamples[_ovwSpectrumSamples.length - 1])
        ovwSpectrumSetState(_ovwSpectrumSamples.length >= 2 ? 'data' : 'collecting')
        return
      }
    }
  } catch {}
  // Server endpoint already established as the source of truth but hiccuped this one tick --
  // keep the last-good frame rather than mixing in a differently-sampled client buffer.
  if (_ovwSpectrumUsesServerHistory) return
  try {
    const [statusRes, queueRes] = await Promise.all([
      fetch('/api/local-llm/status'),
      fetch('/api/local-llm/queue'),
    ])
    if (!statusRes.ok) throw new Error('HTTP ' + statusRes.status)
    const d = await statusRes.json()
    if (!d.gpu) { ovwSpectrumSetState('no_gpu'); return }
    let tasks = null
    if (queueRes.ok) {
      const q = await queueRes.json()
      if (typeof q.running === 'number') tasks = q.running
    }
    // Same null-preserving rule as the server branch above (Cybered LOW, card bddd07e4): a
    // coerced 0 here would draw the same false "idle" flat line the server side deliberately
    // avoids -- this fallback path only runs when the server history hasn't answered yet, which
    // is exactly when nobody else is watching for a wrong reading.
    const sample = {
      ts: Date.now(),
      util: typeof d.gpu.util_pct === 'number' ? d.gpu.util_pct : null,
      memUsed: typeof d.gpu.mem_used_mb === 'number' ? d.gpu.mem_used_mb : null,
      memTotal: typeof d.gpu.mem_total_mb === 'number' ? d.gpu.mem_total_mb : null,
      tasks,
    }
    _ovwSpectrumSamples.push(sample)
    const cutoff = Date.now() - OVW_SPECTRUM_WINDOW_MS
    _ovwSpectrumSamples = _ovwSpectrumSamples.filter((s) => s.ts >= cutoff)
    ovwSpectrumUpdateReadout(sample)
    ovwSpectrumSetState(_ovwSpectrumSamples.length >= 2 ? 'data' : 'collecting')
  } catch {
    ovwSpectrumSetState('error')
  }
}

function ovwSpectrumDraw() {
  // Card f1e33cfb: relocated onto llmMonitorPage ("Live load"), not overviewPage any more.
  const page = document.getElementById('llmMonitorPage')
  if (!page || page.hidden) { _ovwSpectrumRafId = null; return }
  const canvas = document.getElementById('ovwSpectrumCanvas')
  if (canvas) {
    const dpr = window.devicePixelRatio || 1
    const rect = canvas.getBoundingClientRect()
    const w = Math.max(1, Math.round(rect.width))
    const h = Math.max(1, Math.round(rect.height)) || 120
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    const ctx = canvas.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    if (_ovwSpectrumSamples.length >= 2) {
      const now = Date.now()
      const gradient = ctx.createLinearGradient(0, 0, w, 0)
      gradient.addColorStop(0, OVW_SPECTRUM_COLORS[0])
      gradient.addColorStop(0.25, OVW_SPECTRUM_COLORS[1])
      gradient.addColorStop(0.5, OVW_SPECTRUM_COLORS[2])
      gradient.addColorStop(0.75, OVW_SPECTRUM_COLORS[3])
      gradient.addColorStop(1, OVW_SPECTRUM_COLORS[4])

      ctx.strokeStyle = 'rgba(128,128,128,0.25)'
      ctx.lineWidth = 1
      ctx.setLineDash([3, 4])
      const segments = Math.max(4, Math.round(w / 60))
      for (let i = 1; i < segments; i++) {
        const x = (w / segments) * i
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, h)
        ctx.stroke()
      }
      ctx.setLineDash([])

      // x = how long ago each sample was (scrolls left in real time between polls), y = util%.
      // A null util (GPU unreadable that tick) is NEVER drawn at 0 -- that would read as "idle",
      // a claim we did not measure (same rule the sampler itself states). It breaks the line into
      // a real gap instead, by splitting into contiguous non-null runs and drawing each separately.
      const raw = _ovwSpectrumSamples.map((s) => {
        const age = now - s.ts
        const x = w - (age / OVW_SPECTRUM_WINDOW_MS) * w
        if (typeof s.util !== 'number' || x < -20 || x > w + 20) return null
        const y = h - (Math.max(0, Math.min(100, s.util)) / 100) * (h - 8) - 4
        return [x, y]
      })
      const runs = []
      let cur = []
      for (const p of raw) {
        if (p === null) { if (cur.length) runs.push(cur); cur = [] }
        else cur.push(p)
      }
      if (cur.length) runs.push(cur)

      for (const points of runs) {
        if (points.length < 2) continue
        ctx.beginPath()
        ctx.moveTo(points[0][0], h)
        ctx.lineTo(points[0][0], points[0][1])
        for (let i = 1; i < points.length; i++) {
          const [px, py] = points[i - 1]
          const [cx, cy] = points[i]
          ctx.quadraticCurveTo(px, py, (px + cx) / 2, (py + cy) / 2)
        }
        ctx.lineTo(points[points.length - 1][0], points[points.length - 1][1])
        ctx.lineTo(points[points.length - 1][0], h)
        ctx.closePath()
        ctx.globalAlpha = 0.28
        ctx.fillStyle = gradient
        ctx.fill()
        ctx.globalAlpha = 1

        ctx.beginPath()
        ctx.moveTo(points[0][0], points[0][1])
        for (let i = 1; i < points.length; i++) {
          const [px, py] = points[i - 1]
          const [cx, cy] = points[i]
          ctx.quadraticCurveTo(px, py, (px + cx) / 2, (py + cy) / 2)
        }
        ctx.strokeStyle = gradient
        ctx.lineWidth = 2
        ctx.lineJoin = 'round'
        ctx.stroke()
      }
    }
  }

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  _ovwSpectrumRafId = reduceMotion ? null : requestAnimationFrame(ovwSpectrumDraw)
}

// Last-generation stats readout (card b21deb9a): prompt/output tokens, tokens/s and VRAM for the
// most recent COMPLETED real local-LLM call, from GET /api/local-llm/last-generation. Polled
// alongside the waveform (same interval) rather than folded into ovwSpectrumPoll() itself -- it is
// a different data source (the usage ledger + a live /api/ps lookup, not the rolling sampler) with
// its own independent "nothing yet" state, and keeping it separate avoids one endpoint's outage
// blanking the other's already-good reading.
async function ovwSpectrumPollLastGen() {
  const el = document.getElementById('ovwSpectrumLastGen')
  if (!el) return
  try {
    const res = await fetch('/api/local-llm/last-generation')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const d = await res.json()
    if (d.promptTokens == null || d.outputTokens == null) { el.textContent = '—'; return }
    const speed = typeof d.tokensPerSec === 'number' ? `${d.tokensPerSec.toFixed(2)} tok/s` : '—'
    const vram = typeof d.vramBytes === 'number' ? llmFmtVram(d.vramBytes / (1024 * 1024)) : null
    el.textContent = `${d.promptTokens}→${d.outputTokens} tok · ${speed}` + (vram ? ` · ${vram}` : '')
  } catch {
    el.textContent = '—'
  }
}

function startOvwSpectrum() {
  stopOvwSpectrum()
  // Only show the "collecting" empty state when there are no cached samples from a prior
  // visit -- if samples exist the canvas already has data and showing the overlay causes
  // a visible flash while the first poll round-trip completes.
  if (_ovwSpectrumSamples.length < 2) ovwSpectrumSetState('collecting')
  ovwSpectrumPoll()
  void ovwSpectrumPollLastGen()
  _ovwSpectrumPollTimer = setInterval(() => {
    // Card f1e33cfb: relocated onto llmMonitorPage ("Live load"), not overviewPage any more.
    if (document.getElementById('llmMonitorPage').hidden) { stopOvwSpectrum(); return }
    ovwSpectrumPoll()
    void ovwSpectrumPollLastGen()
    // Reduced-motion: no rAF loop running, so redraw once per poll tick instead.
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) ovwSpectrumDraw()
  }, OVW_SPECTRUM_POLL_MS)
  ovwSpectrumDraw()
}

// Editable weekly new-dev-stop thresholds (card f3248478). Cached module-level so
// barColor() (weekly row only) reflects whatever the sliders currently hold, not the
// CLAUDE.md defaults, once loaded.
let _weeklyThresholds = { gt3days: 90, lt2days: 92, lt1day: 95 }

// Claude Usage Info widget (card a91c6039 redesign). Read-only: renders 3 usage bars
// (weekly-all / session / fable) + optional promo from /api/costs/weekly. No manual input.
// Threshold colors (weekly row): < gt3days = success, gt3days..lt1day = accent, >= lt1day = danger.
// Session/fable rows are plain 5h-session metrics, unrelated to the weekly-threshold config -- kept
// at the original fixed 90/95 breakpoints.
async function loadWeeklyGauge() {
  const card = document.getElementById('quotaGaugeCard')
  if (!card) return
  const emptyEl = document.getElementById('quotaGaugeEmpty')
  const errEl = document.getElementById('usageInfoError')
  const sourceEl = document.getElementById('usageInfoSource')

  function barColor(pct) {
    return pct >= 95 ? 'var(--danger)' : pct >= 90 ? 'var(--accent)' : 'var(--success)'
  }

  function barColorWeekly(pct) {
    const { gt3days, lt1day } = _weeklyThresholds
    return pct >= lt1day ? 'var(--danger)' : pct >= gt3days ? 'var(--accent)' : 'var(--success)'
  }

  function renderBar(rowId, fillId, pctId, resetId, metric, colorFn) {
    const row = document.getElementById(rowId)
    if (!row) return
    if (!metric || typeof metric.pct !== 'number') { row.hidden = true; return }
    const pct = Math.max(0, Math.min(100, metric.pct))
    const fill = document.getElementById(fillId)
    const pctEl = document.getElementById(pctId)
    const resetEl = document.getElementById(resetId)
    if (fill) { fill.style.width = pct + '%'; fill.style.background = safeCssColor((colorFn || barColor)(pct), 'transparent') }
    if (pctEl) pctEl.textContent = pct + '%'
    if (resetEl) resetEl.textContent = metric.resetAt ? t('overview.quota.resets', { at: metric.resetAt }) : ''
    row.hidden = false
  }

  try {
    const res = await fetch('/api/costs/weekly')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const d = await res.json()
    if (emptyEl) emptyEl.hidden = true
    if (errEl) errEl.hidden = true

    if (d.available && typeof d.pct === 'number') {
      // Weekly All-models row (always shown when data is present)
      renderBar('usageRowWeekly', 'usageBarFillWeekly', 'usageBarPctWeekly', 'usageResetWeekly',
        { pct: d.pct, resetAt: d.resetAt }, barColorWeekly)

      // Session row (shown when snapshot includes session metric)
      renderBar('usageRowSession', 'usageBarFillSession', 'usageBarPctSession', 'usageResetSession', d.session)

      // Fable row (shown when snapshot includes fable metric)
      renderBar('usageRowFable', 'usageBarFillFable', 'usageBarPctFable', 'usageResetFable', d.fable)

      // Promo badge
      const promoEl = document.getElementById('usageInfoPromo')
      if (promoEl) { promoEl.textContent = d.promo || ''; promoEl.hidden = !d.promo }

      // Source badge (panel / oauth / manual)
      if (sourceEl && d.source) {
        const labels = { panel: t('overview.quota.source.panel'), oauth: t('overview.quota.source.oauth'), manual: t('overview.quota.source.manual') }
        sourceEl.textContent = labels[d.source] || d.source
        sourceEl.hidden = false
      }
    } else {
      // No snapshot recorded yet
      const weeklyRow = document.getElementById('usageRowWeekly')
      if (weeklyRow) weeklyRow.hidden = true
      if (emptyEl) emptyEl.hidden = false
      if (sourceEl) sourceEl.hidden = true
    }
  } catch (err) {
    if (errEl) { errEl.textContent = t('overview.quota.error'); errEl.hidden = false }
    if (emptyEl) emptyEl.hidden = true
    if (sourceEl) sourceEl.hidden = true
  }
}

// Card 52de847d (Cybersec): 100% is a valid slider value but means "never stop" -- it
// silently disables the weekly-limit protection. Make that visually distinct from 99%
// so an operator can't mistake it for an ordinary high setting.
function updateThresholdWarn(id, value) {
  const warn = document.getElementById(id + 'Warn')
  const val = document.getElementById(id + 'Val')
  const isMax = Number(value) >= 100
  if (warn) warn.hidden = !isMax
  if (val) val.classList.toggle('usage-threshold-val--warn', isMax)
}

// GET the editable weekly-threshold config and populate the 2-slider UI (cards e7a26045,
// 4da9ae0b). Fetched every time the gauge loads, so the sliders never show a stale value
// after another session/tab edits them.
async function loadWeeklyThresholds() {
  try {
    const res = await fetch('/api/costs/weekly-thresholds')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const cfg = await res.json()
    const map = { thrNewDevStop: cfg.newDevStop, thrTestStop: cfg.testStop }
    for (const [id, val] of Object.entries(map)) {
      const input = document.getElementById(id)
      const label = document.getElementById(id + 'Val')
      if (input) input.value = val
      if (label) label.textContent = val + '%'
      updateThresholdWarn(id, val)
    }
    // The sliders start disabled (HTML) so a save can never fire against the browser's raw
    // default range position before this fetch resolves -- only enable once real config is
    // actually in the DOM.
    const saveBtn = document.getElementById('thresholdSaveBtn')
    if (saveBtn) saveBtn.disabled = false
  } catch {
    // Keep the built-in defaults (already in the HTML value= attributes). Save stays
    // disabled (fail-closed): saving unknown default values would be worse than not saving.
  }
}

// Model-tier stepdown panel (card 5d2002b5 redesign, Peti 2026-08-01): enable toggle + two
// weekly-% sliders (editable) + a READ-ONLY per-agent state list. The editable model chain was
// removed -- the ladder is now the shared, dynamic model list (src/model-catalog.ts) and each
// agent steps from its OWN base, so there is nothing to hand-edit here. Thresholds save via
// POST /api/costs/model-fallback; the per-agent state is read from
// GET /api/costs/model-fallback/agents (base model, effective tier, current model, ramp target).

function renderModelTierState(state) {
  const list = document.getElementById('mtAgentState')
  if (!list) return
  list.innerHTML = ''
  const agents = state && Array.isArray(state.agents) ? state.agents : []
  if (agents.length === 0) {
    const li = document.createElement('li')
    li.className = 'usage-modeltier-state-empty'
    li.textContent = t('overview.quota.modeltier.stateEmpty')
    list.appendChild(li)
    return
  }
  for (const a of agents) {
    const li = document.createElement('li')
    li.className = 'usage-modeltier-state-item'

    const name = document.createElement('span')
    name.className = 'usage-modeltier-state-name'
    name.textContent = a.name

    const tier = document.createElement('span')
    tier.className = 'usage-modeltier-state-tier'
    tier.textContent = a.exempt
      ? t('overview.quota.modeltier.exemptTag')
      : t('overview.quota.modeltier.tierTag', { n: a.tier })

    // Base -> current model. When the two differ the agent has been stepped down; showing both
    // makes the ramp visible without a second click.
    const models = document.createElement('span')
    models.className = 'usage-modeltier-state-models'
    if (a.currentModel === a.baseModel) {
      models.textContent = a.currentLabel
    } else {
      models.textContent = a.baseLabel + ' → ' + a.currentLabel
    }
    models.title = t('overview.quota.modeltier.stateAria', {
      base: a.baseLabel, current: a.currentLabel, target: a.targetLabel,
    })

    li.append(name, tier, models)
    list.appendChild(li)
  }
}

async function loadModelTierConfig() {
  try {
    const res = await fetch('/api/costs/model-fallback')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const cfg = await res.json()
    const enabled = document.getElementById('mtEnabled')
    if (enabled) enabled.checked = cfg.weeklyTierEnabled === true
    const map = { mtTier1: cfg.weeklyTier1Percent, mtTier2: cfg.weeklyTier2Percent }
    for (const [id, val] of Object.entries(map)) {
      const input = document.getElementById(id)
      const label = document.getElementById(id + 'Val')
      if (input && Number.isFinite(Number(val))) input.value = val
      if (label && Number.isFinite(Number(val))) label.textContent = val + '%'
    }
    const saveBtn = document.getElementById('mtSaveBtn')
    if (saveBtn) saveBtn.disabled = false
  } catch {
    // Keep the HTML defaults; save stays disabled (fail-closed) so we never persist
    // guessed values over a real config we simply failed to read.
  }
  // The per-agent state comes from its own endpoint; a failure there leaves an honest
  // error row without blocking the (separately-loaded) threshold sliders.
  try {
    const res = await fetch('/api/costs/model-fallback/agents')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    renderModelTierState(await res.json())
  } catch {
    const list = document.getElementById('mtAgentState')
    if (list) {
      list.innerHTML = ''
      const li = document.createElement('li')
      li.className = 'usage-modeltier-state-empty'
      li.textContent = t('overview.quota.modeltier.stateError')
      list.appendChild(li)
    }
  }
}

// Local-LLM info row (card e7a26045, replaces the removed 3rd slider). All fields are real
// -- today/week counts, model name, and measured (not estimated) tokens-saved -- from the
// backend's d08b98f4 API additions to /api/local-llm/usage.
async function loadLocalLlmInfo() {
  const errEl = document.getElementById('llmInfoError')
  const modelEl = document.getElementById('llmInfoModel')
  const todayEl = document.getElementById('llmInfoToday')
  const weekEl = document.getElementById('llmInfoWeek')
  const tokensEl = document.getElementById('llmInfoTokensSaved')
  try {
    const res = await fetch('/api/local-llm/usage')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const d = await res.json()
    if (errEl) errEl.hidden = true
    if (todayEl) todayEl.textContent = t('overview.quota.llm.count', { n: d.today ?? 0 })
    if (weekEl) weekEl.textContent = t('overview.quota.llm.count', { n: d.last_7d ?? 0 })
    // Not yet in the API response (waiting on card d08b98f4) -- honest placeholder, not 0.
    if (modelEl) modelEl.textContent = d.model || t('overview.quota.llm.pending')
    if (tokensEl) {
      // card 87b2fef9: pinned to the weekly-reset boundary, not the all-time total -- resets
      // together with the weekly Claude-usage limit instead of only ever growing.
      tokensEl.textContent =
        typeof d.tokens_saved_since_weekly_reset === 'number'
          ? d.tokens_saved_since_weekly_reset.toLocaleString(window._lang === 'hu' ? 'hu-HU' : 'en-US')
          : t('overview.quota.llm.pending')
    }
  } catch {
    if (errEl) { errEl.textContent = t('overview.quota.llm.error'); errEl.hidden = false }
    if (modelEl) modelEl.textContent = '—'
    if (todayEl) todayEl.textContent = '—'
    if (weekEl) weekEl.textContent = '—'
    if (tokensEl) tokensEl.textContent = '—'
  }
}

// Token-cost overview widget (card 01b51197).
// Calls GET /api/costops/estimates (backend f597369b, aggregated from d2cfa818's per-day
// breakdown). Still hides gracefully on 404 -- a defensive fallback, not the expected path anymore.
async function loadCostEstimatesWidget() {
  const card = document.getElementById('ovwCostCard')
  const body = document.getElementById('ovwCostBody')
  const footer = document.getElementById('ovwCostFooter')
  const totalEl = document.getElementById('ovwCostTotal')
  const noteEl = document.getElementById('ovwCostNote')
  if (!card || !body) return
  const token = localStorage.getItem('marveen-dashboard-token') || ''
  try {
    const r = await fetch('/api/costops/estimates', {
      headers: { 'Authorization': 'Bearer ' + token },
    })
    if (r.status === 404) { card.hidden = true; return }
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const d = await r.json()
    const estimates = Array.isArray(d.estimates) ? d.estimates : []
    if (!estimates.length) {
      body.innerHTML = `<p class="ovw-cost-empty">${escapeHtml(t('overview.cost.empty'))}</p>`
      card.hidden = false
      return
    }
    const maxUsd = Math.max(...estimates.map((e) => e.estimatedUsd || 0), 0.0001)
    const rowsHtml = estimates.map((e) => {
      const pct = Math.round(((e.estimatedUsd || 0) / maxUsd) * 100)
      const inputK = ((e.inputTokens || 0) / 1000).toFixed(1)
      const outputK = ((e.outputTokens || 0) / 1000).toFixed(1)
      const usdStr = t('overview.cost.usd', { amount: (e.estimatedUsd || 0).toFixed(3) })
      const tpsStr = t('overview.cost.row_tps', { inputK, outputK })
      return `<div class="ovw-cost-row">
  <span class="ovw-cost-agent" title="${escapeHtml(e.agent || '')}">${escapeHtml(e.agent || '?')}</span>
  <div class="ovw-cost-bar-wrap"><div class="ovw-cost-bar" style="width:${pct}%"></div></div>
  <span class="ovw-cost-amount">${escapeHtml(usdStr)}</span>
  <span class="ovw-cost-tps">${escapeHtml(tpsStr)}</span>
</div>`
    }).join('')
    body.innerHTML = `<div class="ovw-cost-rows">${rowsHtml}</div>`
    if (totalEl) totalEl.textContent = t('overview.cost.usd', { amount: (d.totalEstimatedUsd || 0).toFixed(3) })
    if (footer) footer.hidden = false
    if (noteEl && d.note) { noteEl.textContent = t('overview.cost.note_disclaimer'); noteEl.hidden = false }
    card.hidden = false
  } catch {
    body.innerHTML = `<p class="ovw-cost-error">${escapeHtml(t('overview.cost.error'))}</p>`
    card.hidden = false
  }
}

// ============================================================
// === Overview: local-LLM model-distribution swimlane (card d6ecb003, pair-BE 2ffc0a96) ===
// ============================================================
// One lane per model with activity in the window PLUS one per installed/configured model that
// had none (card 21950f77 -- this REVERSES the original "no empty lane for an unused model"
// spec: with only busy lanes drawn, an idle model and a model that does not exist looked the
// same). Tasks render as blocks positioned by their REAL start-time and duration (not bucketed)
// and colored by task type, with a hover/focus tooltip and a legend. An idle lane draws one
// short muted row instead of a full-height track, so the roster costs the viewport almost
// nothing; a lane whose model is no longer installed is labelled as such, but ONLY when the
// roster was actually readable (see rosterAvailable).
// Design ref: store/design-refs/local-llm-swimlane-mockup-2026-09-03.jpg.
const OVW_LLMDIST_PALETTE = ['#4a9eff', '#34d399', '#a78bfa', '#f59e0b', '#f87171', '#22d3ee', '#fb7185', '#facc15']
let ovwLlmDistTaskColors = new Map()
let ovwLlmDistTooltipEl = null
// Card e5fc1fb4: the routing answer (GET /api/local-llm/routing, pair-BE ecf38e5a) for the tooltip's
// "why this model" row; null when the endpoint is absent or failed -- the row is then omitted, never
// guessed.
let ovwLlmDistRouting = null
// Peti 2026-09-11 (Telegram screenshot): the swimlane only fetched on page-enter and on manual
// range-slider change -- unlike the spectrum panel above it, it had no poll of its own, so the
// view silently froze at whatever time the operator last opened the Overview page. Same
// start/stop-on-page-leave pattern as startOvwSpectrum/stopOvwSpectrum.
const OVW_LLMDIST_POLL_MS = 15000
let _ovwLlmDistPollTimer = null

/** Card e5fc1fb4: a lane label click opens the Providers page on that model's row (card f1e33cfb:
 *  Local LLM merged into Providers; its tab is the default active one, no extra tab-switch needed). */
function ovwLlmDistOpenModel(name) {
  window._llmHighlightModel = name
  const link = document.querySelector('.sb-link[data-page="providers"]')
  if (link) link.click()
}

function ovwLlmDistColorFor(task) {
  if (!ovwLlmDistTaskColors.has(task)) {
    ovwLlmDistTaskColors.set(task, OVW_LLMDIST_PALETTE[ovwLlmDistTaskColors.size % OVW_LLMDIST_PALETTE.length])
  }
  return ovwLlmDistTaskColors.get(task)
}

function ovwLlmDistFormatMs(ms) {
  return ms >= 1000
    ? t('overview.llmDist.sec', { n: (ms / 1000).toFixed(1) })
    : t('overview.llmDist.ms', { n: Math.round(ms) })
}

// avgLatencyMs (empty window) and tokensPerSec (no row in the window/lane had a usable eval
// measurement) are `number | null` in the contract (card 2ffc0a96, backend comment 19021): null
// means "not measured", and must never render as "0" -- a real 0 there would read as an actual
// zero-latency/zero-throughput measurement instead of "nothing to show".
function ovwLlmDistFormatMsOrNa(ms) {
  return ms == null ? '—' : ovwLlmDistFormatMs(ms)
}
function ovwLlmDistFormatTpsOrNa(tps) {
  return tps == null ? '—' : t('overview.llmDist.tps', { n: Number(tps).toFixed(1) })
}

function ovwLlmDistStatusLabel(status) {
  if (status === 'err') return t('overview.llmDist.status.err')
  if (status === 'busy') return t('overview.llmDist.status.busy')
  return t('overview.llmDist.status.ok')
}

function ovwLlmDistKpiHtml(kpi) {
  const items = [
    ['active_models', String(kpi.activeModels ?? 0)],
    ['avg_latency', ovwLlmDistFormatMsOrNa(kpi.avgLatencyMs)],
    ['tokens_per_sec', ovwLlmDistFormatTpsOrNa(kpi.tokensPerSec)],
    ['total_requests', (kpi.totalRequests || 0).toLocaleString('hu-HU').replace(/,/g, ' ')],
    ['error_rate', (kpi.errorRatePct || 0).toFixed(1) + '%'],
  ]
  return items.map(([key, value]) => `
    <div class="ovw-llmdist-kpi">
      <p class="ovw-llmdist-kpi-label">${escapeHtml(t('overview.llmDist.kpi.' + key))}</p>
      <p class="ovw-llmdist-kpi-value">${escapeHtml(value)}</p>
    </div>`).join('')
}

function ovwLlmDistAxisHtml(rangeStartMs, rangeEndMs) {
  // One tick every two minutes, so roughly five land inside the ten-minute viewport at any zoom.
  // The old version spread six evenly-spaced labels over the whole range with flex; on a canvas
  // that is up to 24 viewports wide that puts a label every four screens, which reads as no axis
  // at all. Absolute positioning keeps every tick over the instant it names.
  const span = Math.max(1, rangeEndMs - rangeStartMs)
  const stepMs = 2 * 60 * 1000
  const out = []
  // Start on a whole two-minute boundary so the labels read 12:00, 12:02, ... not 12:01:37.
  const first = Math.ceil(rangeStartMs / stepMs) * stepMs
  for (let ts = first; ts <= rangeEndMs; ts += stepMs) {
    const leftPct = ((ts - rangeStartMs) / span) * 100
    const label = new Date(ts).toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' })
    out.push(`<span style="left:${leftPct.toFixed(3)}%">${escapeHtml(label)}</span>`)
  }
  return `<div class="ovw-llmdist-axis-track">${out.join('')}</div>`
}

// VIEWPORT (card b52c3c42). The slider decides how much data is LOADED (30min-4h); this decides
// how much of it is VISIBLE AT ONCE. The canvas is drawn `zoom` times wider than the scroll
// viewport, so exactly ten minutes are on screen and the operator drags back along the timeline.
// Two separate mechanisms on purpose -- Peti asked for both, and they answer different questions.
const OVW_LLMDIST_VIEWPORT_MIN = 10
// Label column (96px) + its gap (10px). The canvas is sized
// `106px + (100% - 106px) * zoom` so the TRACK area alone is what gets multiplied; without
// subtracting the label the visible slice would be short by the label's width and the "10 minutes"
// claim would be off by ~13% at typical widths.
const OVW_LLMDIST_LABEL_GUTTER_PX = 106

/** How many viewport-widths of canvas one loaded range needs. */
function ovwLlmDistZoom(hours) {
  const h = Number(hours)
  if (!Number.isFinite(h) || h <= 0) return 1
  return Math.max(1, (h * 60) / OVW_LLMDIST_VIEWPORT_MIN)
}

// Minimum rendered block width, in PERCENT of the track, and the clearance the packer keeps
// between two blocks on the same sub-row. Percent is the single source of truth on purpose:
// the CSS used to ALSO carry `min-width: 10px`, and with two different floors the packer could
// never know a block's real rendered width (0.6% of a ~700px track is ~4px, so the pixel floor
// silently won and inflated every short block past what the geometry said). Blocks cannot be
// packed without overlap unless one number decides their width.
// Percent of the VISIBLE VIEWPORT (converted to canvas percent by dividing by zoom below), so
// the floor means the same number of pixels whatever the loaded range is. Raised from 0.6% (~5px,
// a sliver with no room for text) to 2% (~16px on a 900px card): Peti asked for readable blocks,
// and a short call is only ever as wide as the floor makes it. Measured cost in sub-rows at this
// floor: 3 at the default 1h window, 8 at the 4h extreme -- 24px would have bought no extra rows
// at 4h but one more at 1h, which is the window actually in use.
const OVW_LLMDIST_MIN_W_PCT = 2.0
const OVW_LLMDIST_GAP_PCT = 0.25
// Above this many packed sub-rows the lane goes compact rather than tall. Raised from 4 once the
// zoom-scaled floor cut the real-data row count from 13 to 4 at 4h: compact is now the safety
// valve for a genuine burst, not the everyday view, which is what makes the taller blocks stick.
// 6, so the common 1h view (3 rows) keeps full-height readable blocks while the 4h extreme
// (8 rows) drops to thin rows instead of a ~650px card.
const OVW_LLMDIST_COMPACT_FROM_ROWS = 6

/** Greedy interval packing (first-fit) over RENDERED geometry.
 *
 *  Packing on raw start/end times would not fix what the operator sees. Measured on live data in
 *  a 4h window: 89% of blocks (66 of 74) are SHORTER than the min-width floor, so they render
 *  wider than their true duration and collide visually even when their intervals do not touch.
 *  There were also 40 genuine time-overlaps. Both classes are handled by packing the boxes that
 *  actually get drawn, left edge to right edge, rather than the intervals behind them.
 *
 *  Mutates each block with `row` and returns the number of sub-rows used.
 */
function ovwLlmDistPackRows(blocks, gapPct) {
  const gap = typeof gapPct === 'number' ? gapPct : OVW_LLMDIST_GAP_PCT
  const rowRightEdge = []
  // Left-to-right, with the original index as a stable tiebreak so two blocks starting at the
  // same instant keep a deterministic order (and therefore a deterministic row assignment).
  const order = blocks.map((b, i) => ({ b, i }))
    .sort((x, y) => (x.b.leftPct - y.b.leftPct) || (x.i - y.i))
  for (const { b } of order) {
    const right = b.leftPct + b.widthPct
    let row = rowRightEdge.findIndex((edge) => b.leftPct >= edge + gap)
    if (row === -1) {
      rowRightEdge.push(right)
      row = rowRightEdge.length - 1
    } else {
      rowRightEdge[row] = Math.max(rowRightEdge[row], right)
    }
    b.row = row
  }
  return rowRightEdge.length
}

function ovwLlmDistLanesHtml(models, rangeStartMs, rangeEndMs, zoom, rosterAvailable, disabledModels) {
  const span = Math.max(1, rangeEndMs - rangeStartMs)
  // Both geometry constants are percentages of the CANVAS, which is `zoom` times wider than the
  // viewport -- so dividing by zoom keeps the VISUAL minimum and the VISUAL gap exactly where they
  // were before the canvas grew. That is also what makes thicker blocks affordable: measured on
  // live data the packer needed 13 sub-rows at 4h with the unscaled floor and 4 with this one,
  // because 89% of blocks were only wide at all because of the floor.
  const z = Math.max(1, Number(zoom) || 1)
  const minW = OVW_LLMDIST_MIN_W_PCT / z
  const gap = OVW_LLMDIST_GAP_PCT / z
  return models.map((m) => {
    const tasks = Array.isArray(m.tasks) ? m.tasks : []
    // `installed: false` is only MEANINGFUL when the roster lookup succeeded. With ollama down
    // every lane comes back false, and badging them all "no longer installed" would be a claim
    // about state we could not read -- the same failure the /models endpoint refuses to make.
    const removed = rosterAvailable === true && m.installed === false
    // Card e5fc1fb4: a model the operator switched off (BE field `enabled` from the buckets answer,
    // or the /models flags fetched alongside) is badged in its lane, and the label is a button that
    // opens the Local LLM page on that model's row -- the same fact in both places, one source.
    const off = m.enabled === false || (disabledModels instanceof Set && disabledModels.has(m.model))
    const labelTitle = (m.model || '') + (removed ? ' -- ' + t('overview.llmDist.lane_uninstalled') : '') + (off ? ' -- ' + t('overview.llmDist.lane_disabled') : '') + ' -- ' + t('overview.llmDist.lane_open')
    const labelHtml = `<button type="button" class="ovw-llmdist-lane-label ovw-llmdist-lane-link${removed ? ' ovw-llmdist-lane-label--removed' : ''}${off ? ' ovw-llmdist-lane-label--disabled' : ''}"
        data-model="${escapeHtml(m.model || '')}" title="${escapeHtml(labelTitle)}"
      >${off ? `<span class="ovw-llmdist-lane-badge">${escapeHtml(t('overview.llmDist.lane_disabled'))}</span>` : ''}${escapeHtml(m.model || '?')}</button>`
    if (!tasks.length) {
      return `<div class="ovw-llmdist-lane ovw-llmdist-lane--idle">
      ${labelHtml}
      <div class="ovw-llmdist-lane-rows">
        <div class="ovw-llmdist-lane-track ovw-llmdist-lane-track--idle">
          <span class="ovw-llmdist-lane-idle-note">${escapeHtml(t('overview.llmDist.lane_idle'))}</span>
        </div>
      </div>
    </div>`
    }
    const blocks = tasks.map((task) => {
      const leftPct = Math.min(100, Math.max(0, ((Number(task.startMs) - rangeStartMs) / span) * 100))
      const widthPct = Math.min(100 - leftPct, Math.max(minW, (Number(task.durationMs) / span) * 100))
      return { task, leftPct, widthPct, row: 0 }
    })
    const rowCount = ovwLlmDistPackRows(blocks, gap)
    // DENSITY. Strict non-overlap is what was asked for, and on real data it is expensive: a
    // local call's logged duration INCLUDES its wait for the GPU lock, so queued calls genuinely
    // occupy overlapping wall-clock intervals. Measured live: 23 sub-rows over 30 minutes, 36
    // over 4 hours. At the original 30px row that is a 760-1190px tall lane for ONE model, which
    // trades an overlap the operator can squint past for a chart that no longer fits the page.
    // So past a handful of rows the lane switches to compact rows (the block text clips away,
    // colour + tooltip carry the meaning) and scrolls if it is still too tall.
    const compact = rowCount > OVW_LLMDIST_COMPACT_FROM_ROWS
    const rowsHtml = Array.from({ length: Math.max(1, rowCount) }, (_, r) => {
      const inRow = blocks.filter((b) => b.row === r).map(({ task, leftPct, widthPct }) => {
        const color = ovwLlmDistColorFor(task.task || '')
        return `<button type="button" class="ovw-llmdist-block" data-status="${escapeHtml(task.status || 'ok')}"
        style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;background:${color}"
        data-task="${escapeHtml(task.task || '')}" data-agent="${escapeHtml(task.agent || '')}"
        data-duration="${Number(task.durationMs) || 0}" data-tokens-in="${Number(task.tokensIn) || 0}"
        data-tokens-out="${Number(task.tokensOut) || 0}" data-tps-label="${escapeHtml(ovwLlmDistFormatTpsOrNa(task.tokensPerSec))}"
        data-status-label="${escapeHtml(ovwLlmDistStatusLabel(task.status))}"
      >${escapeHtml(task.task || '')}</button>`
      }).join('')
      return `<div class="ovw-llmdist-lane-track">${inRow}</div>`
    }).join('')
    return `<div class="ovw-llmdist-lane">
      ${labelHtml}
      <div class="ovw-llmdist-lane-rows${compact ? ' ovw-llmdist-lane-rows--compact' : ''}">${rowsHtml}</div>
    </div>`
  }).join('')
}

function ovwLlmDistLegendHtml() {
  if (!ovwLlmDistTaskColors.size) return ''
  const items = [...ovwLlmDistTaskColors.entries()].map(([task, color]) =>
    `<span class="ovw-llmdist-legend-item"><span class="ovw-llmdist-legend-swatch" style="background:${color}"></span>${escapeHtml(task)}</span>`
  ).join('')
  return `<div class="ovw-llmdist-legend" aria-label="${escapeHtml(t('overview.llmDist.legend_title'))}">${items}</div>`
}

function ovwLlmDistShowTooltip(target) {
  if (!ovwLlmDistTooltipEl) {
    ovwLlmDistTooltipEl = document.createElement('div')
    ovwLlmDistTooltipEl.className = 'ovw-llmdist-tooltip'
    ovwLlmDistTooltipEl.hidden = true
    document.body.appendChild(ovwLlmDistTooltipEl)
  }
  const task = target.dataset.task || ''
  const agent = target.dataset.agent || ''
  const duration = Number(target.dataset.duration) || 0
  const tokensIn = Number(target.dataset.tokensIn) || 0
  const tokensOut = Number(target.dataset.tokensOut) || 0
  const tpsLabel = target.dataset.tpsLabel || '—'
  const statusLabel = target.dataset.statusLabel || ''
  const el = ovwLlmDistTooltipEl
  el.innerHTML = `
    <div class="ovw-llmdist-tooltip-title">${escapeHtml(task)}</div>
    <div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.agent'))}</span><span>${escapeHtml(agent)}</span></div>
    <div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.duration'))}</span><span>${escapeHtml(ovwLlmDistFormatMs(duration))}</span></div>
    <div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.tokens'))}</span><span>${escapeHtml(t('overview.llmDist.tooltip.tokens_value', { total: tokensIn + tokensOut, in: tokensIn, out: tokensOut }))}</span></div>
    <div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.throughput'))}</span><span>${escapeHtml(tpsLabel)}</span></div>
    <div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.status'))}</span><span>${escapeHtml(statusLabel)}</span></div>
    ${ovwLlmDistRoutingRowHtml(task)}
  `
  el.hidden = false
  const rect = target.getBoundingClientRect()
  const top = Math.max(8, rect.top - el.offsetHeight - 8)
  const maxLeft = window.innerWidth - el.offsetWidth - 8
  const left = Math.max(8, Math.min(rect.left, maxLeft))
  el.style.top = top + 'px'
  el.style.left = left + 'px'
}

/** Card e5fc1fb4: why this task went to this model -- an override row or the default model. Omitted
 *  (empty string) when the routing answer is not available, never invented. */
function ovwLlmDistRoutingRowHtml(task) {
  if (!ovwLlmDistRouting) return ''
  const o = ovwLlmDistRouting.overrides && ovwLlmDistRouting.overrides[task]
  const text = typeof o === 'string' && o
    ? t('overview.llmDist.tooltip.routing_override', { model: o })
    : t('overview.llmDist.tooltip.routing_default', { model: ovwLlmDistRouting.defaultModel || '—' })
  return `<div class="ovw-llmdist-tooltip-row"><span>${escapeHtml(t('overview.llmDist.tooltip.routing'))}</span><span>${escapeHtml(text)}</span></div>`
}

function ovwLlmDistHideTooltip() {
  if (ovwLlmDistTooltipEl) ovwLlmDistTooltipEl.hidden = true
}

function ovwLlmDistWireTooltips(body) {
  body.querySelectorAll('.ovw-llmdist-block').forEach((el) => {
    el.addEventListener('mouseenter', () => ovwLlmDistShowTooltip(el))
    el.addEventListener('focus', () => ovwLlmDistShowTooltip(el))
    el.addEventListener('mouseleave', ovwLlmDistHideTooltip)
    el.addEventListener('blur', ovwLlmDistHideTooltip)
  })
}

// Swimlane time window (card 4c5c540c). Was hardcoded to 6h; Peti asked for 30 minutes to 4
// hours, which is the range you actually watch while work is flowing. The API's own bounds stay
// wide (0.5-168) -- this slider is a UI choice, not the contract.
const OVW_LLMDIST_HOURS_KEY = 'marveen-llmdist-hours'
const OVW_LLMDIST_MIN_H = 0.5
const OVW_LLMDIST_MAX_H = 4

function ovwLlmDistHours() {
  const el = document.getElementById('ovwLlmDistHours')
  const raw = el ? Number(el.value) : Number(localStorage.getItem(OVW_LLMDIST_HOURS_KEY))
  // Clamp rather than trust: a stored value survives a future range change, and a slider the
  // browser restored on reload can hold anything the previous build allowed.
  if (!Number.isFinite(raw) || raw <= 0) return 1
  return Math.min(OVW_LLMDIST_MAX_H, Math.max(OVW_LLMDIST_MIN_H, raw))
}

/** Human label for a fractional-hour window: "30 perc" / "1,5 óra" / "1.5 h".
 *  The decimal separator is locale-specific -- hardcoding the Hungarian comma would print
 *  "1,5 h" to an English operator -- so the number is formatted with the ACTIVE i18n language
 *  (window._lang, the same source t() reads), not with a fixed string replace. */
function ovwLlmDistHoursLabel(h) {
  if (h < 1) return t('overview.llmDist.range_minutes', { n: Math.round(h * 60) })
  const lang = (typeof window !== 'undefined' && window._lang) || 'hu'
  let n
  try { n = h.toLocaleString(lang) } catch { n = String(h) }
  return t('overview.llmDist.range_hours', { n })
}

function initLlmDistRange() {
  const el = document.getElementById('ovwLlmDistHours')
  if (!el || el.dataset.wired === '1') return
  let stored = Number(localStorage.getItem(OVW_LLMDIST_HOURS_KEY))
  if (!Number.isFinite(stored) || stored <= 0) stored = 1
  el.value = String(Math.min(OVW_LLMDIST_MAX_H, Math.max(OVW_LLMDIST_MIN_H, stored)))
  const out = document.getElementById('ovwLlmDistHoursOut')
  const paint = () => { if (out) out.textContent = ovwLlmDistHoursLabel(ovwLlmDistHours()) }
  paint()
  // `input` paints the label as it slides (no request per pixel); `change` fires once the
  // operator lets go, and only that refetches.
  el.addEventListener('input', paint)
  el.addEventListener('change', () => {
    try { localStorage.setItem(OVW_LLMDIST_HOURS_KEY, String(ovwLlmDistHours())) } catch { /* private mode */ }
    void loadLlmDistWidget()
  })
  el.dataset.wired = '1'
}

function stopOvwLlmDist() {
  if (_ovwLlmDistPollTimer) { clearInterval(_ovwLlmDistPollTimer); _ovwLlmDistPollTimer = null }
}

function startOvwLlmDist() {
  stopOvwLlmDist()
  void loadLlmDistWidget()
  _ovwLlmDistPollTimer = setInterval(() => {
    // Card f1e33cfb: relocated onto llmMonitorPage ("Live load"), not overviewPage any more.
    if (document.getElementById('llmMonitorPage').hidden) { stopOvwLlmDist(); return }
    void loadLlmDistWidget()
  }, OVW_LLMDIST_POLL_MS)
}

async function loadLlmDistWidget() {
  const card = document.getElementById('ovwLlmDistCard')
  const kpisEl = document.getElementById('ovwLlmDistKpis')
  const body = document.getElementById('ovwLlmDistBody')
  const metaEl = document.getElementById('ovwLlmDistMeta')
  if (!card || !body) return
  initLlmDistRange()
  const hours = ovwLlmDistHours()
  const token = localStorage.getItem('marveen-dashboard-token') || ''
  try {
    const r = await fetch(`/api/local-llm/model-usage-buckets?hours=${hours}`, {
      headers: { 'Authorization': 'Bearer ' + token },
    })
    if (r.status === 404) { card.hidden = true; return }
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const d = await r.json()
    // Card e5fc1fb4: the switch state and the routing table ride along; both tolerate absence
    // (no badge / no routing row) but never substitute a guess for a failed read.
    const [flagsRes, routingRes] = await Promise.all([
      fetch('/api/local-llm/models', { headers: { 'Authorization': 'Bearer ' + token } }).catch(() => null),
      fetch('/api/local-llm/routing', { headers: { 'Authorization': 'Bearer ' + token } }).catch(() => null),
    ])
    const disabledModels = new Set()
    if (flagsRes && flagsRes.ok) {
      const f = await flagsRes.json().catch(() => null)
      for (const m of (f && Array.isArray(f.models) ? f.models : [])) {
        if (m && typeof m.name === 'string' && m.enabled === false) disabledModels.add(m.name)
      }
    }
    ovwLlmDistRouting = routingRes && routingRes.ok ? await routingRes.json().catch(() => null) : null
    if (metaEl) metaEl.textContent = t('overview.llmDist.meta', { hours: ovwLlmDistHoursLabel(d.windowHours || hours) })
    if (kpisEl) kpisEl.innerHTML = ovwLlmDistKpiHtml(d.kpi || {})
    const models = Array.isArray(d.models) ? d.models : []
    if (!models.length) {
      body.innerHTML = `<p class="ovw-llmdist-empty">${escapeHtml(t('overview.llmDist.empty'))}</p>`
      card.hidden = false
      return
    }
    ovwLlmDistTaskColors = new Map()
    models.forEach((m) => (Array.isArray(m.tasks) ? m.tasks : []).forEach((task) => ovwLlmDistColorFor(task.task || '')))
    const rangeEndMs = d.generatedAtMs || Date.now()
    const rangeStartMs = rangeEndMs - (d.windowHours || hours) * 3600000
    const zoom = ovwLlmDistZoom(d.windowHours || hours)
    body.innerHTML = `
      <div class="ovw-llmdist-scroll" id="ovwLlmDistScroll" tabindex="0"
           role="group" aria-label="${escapeHtml(t('overview.llmDist.scroll_label'))}">
        <div class="ovw-llmdist-canvas" style="--llmdist-zoom:${zoom.toFixed(4)}">
          <div class="ovw-llmdist-lanes">${ovwLlmDistLanesHtml(models, rangeStartMs, rangeEndMs, zoom, d.rosterAvailable, disabledModels)}</div>
          <div class="ovw-llmdist-axis">${ovwLlmDistAxisHtml(rangeStartMs, rangeEndMs)}</div>
        </div>
      </div>
      <p class="ovw-llmdist-scroll-hint">${escapeHtml(t('overview.llmDist.scroll_hint'))}</p>
      ${ovwLlmDistLegendHtml()}
    `
    ovwLlmDistWireTooltips(body)
    body.querySelectorAll('.ovw-llmdist-lane-link').forEach((b) => b.addEventListener('click', () => ovwLlmDistOpenModel(b.dataset.model)))
    card.hidden = false
    // Open on NOW (the right edge) and drag back, which is the direction Peti asked for. Must run
    // after the card is un-hidden: a hidden element has no layout, so scrollWidth would be 0 and
    // the view would silently open at the oldest end instead.
    const scroller = document.getElementById('ovwLlmDistScroll')
    if (scroller) scroller.scrollLeft = scroller.scrollWidth
  } catch {
    body.innerHTML = `<p class="ovw-llmdist-error">${escapeHtml(t('overview.llmDist.error'))}</p>`
    card.hidden = false
  }
}

// Wiring for the Claude Limit panel's help modal + threshold sliders + local-LLM info
// help modal (cards f3248478, e7a26045). Runs once at script load -- the elements are
// static HTML, not re-created per navigation.
;(function wireQuotaThresholdControls() {
  const helpBtn = document.getElementById('quotaHelpBtn')
  const helpOverlay = document.getElementById('quotaHelpOverlay')
  const helpClose = document.getElementById('quotaHelpClose')
  if (helpBtn && helpOverlay) {
    helpBtn.addEventListener('click', () => openModal(helpOverlay))
  }
  if (helpClose && helpOverlay) {
    helpClose.addEventListener('click', () => closeModal(helpOverlay))
  }
  if (helpOverlay) {
    helpOverlay.addEventListener('click', (e) => { if (e.target === helpOverlay) closeModal(helpOverlay) })
  }

  const llmHelpBtn = document.getElementById('llmInfoHelpBtn')
  const llmHelpOverlay = document.getElementById('llmInfoHelpOverlay')
  const llmHelpClose = document.getElementById('llmInfoHelpClose')
  if (llmHelpBtn && llmHelpOverlay) {
    llmHelpBtn.addEventListener('click', () => openModal(llmHelpOverlay))
  }
  if (llmHelpClose && llmHelpOverlay) {
    llmHelpClose.addEventListener('click', () => closeModal(llmHelpOverlay))
  }
  if (llmHelpOverlay) {
    llmHelpOverlay.addEventListener('click', (e) => { if (e.target === llmHelpOverlay) closeModal(llmHelpOverlay) })
  }

  const toggle = document.getElementById('thresholdToggle')
  const body = document.getElementById('thresholdBody')
  if (toggle && body) {
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') === 'true'
      toggle.setAttribute('aria-expanded', String(!expanded))
      body.hidden = expanded
    })
  }

  // Card e7a26045 (+ d53c1e00's class of bug): redesigned from 3 day-dependent sliders to
  // 2 flat, day-independent levels (newDevStop <= testStop). Cascade the other slider on
  // drag so the pair can never be expressed out of order in the UI; the backend still
  // re-validates on save (defense in depth).
  const sliderIds = ['thrNewDevStop', 'thrTestStop']
  function enforceMonotonicSliders(changedId) {
    const els = {
      thrNewDevStop: document.getElementById('thrNewDevStop'),
      thrTestStop: document.getElementById('thrTestStop'),
    }
    if (!els.thrNewDevStop || !els.thrTestStop) return
    let n = Number(els.thrNewDevStop.value)
    let s = Number(els.thrTestStop.value)
    if (changedId === 'thrNewDevStop' && n > s) s = n
    if (changedId === 'thrTestStop' && s < n) n = s
    els.thrNewDevStop.value = n
    els.thrTestStop.value = s
    for (const id of sliderIds) {
      const label = document.getElementById(id + 'Val')
      if (label) label.textContent = els[id].value + '%'
      updateThresholdWarn(id, els[id].value)
    }
  }
  for (const id of sliderIds) {
    const input = document.getElementById(id)
    if (input) {
      input.addEventListener('input', () => enforceMonotonicSliders(id))
      updateThresholdWarn(id, input.value)
    }
  }

  const saveBtn = document.getElementById('thresholdSaveBtn')
  const statusEl = document.getElementById('thresholdStatus')
  // "Mentve." auto-dismisses after a few seconds so it reads as a transient toast, not a
  // permanent label sitting next to a still-active button (card bb5603cc); an error stays
  // until the user acts (rule 12).
  let statusHideTimer = null
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const newDevStop = Number(document.getElementById('thrNewDevStop')?.value)
      const testStop = Number(document.getElementById('thrTestStop')?.value)
      saveBtn.disabled = true
      if (statusHideTimer) { clearTimeout(statusHideTimer); statusHideTimer = null }
      if (statusEl) { statusEl.hidden = true; statusEl.classList.remove('success', 'error') }
      try {
        const res = await fetch('/api/costs/weekly-thresholds', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newDevStop, testStop }),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status))
        if (statusEl) {
          statusEl.textContent = t('overview.quota.threshold.saved')
          statusEl.classList.add('success')
          statusEl.hidden = false
          statusHideTimer = setTimeout(() => { statusEl.hidden = true }, 3000)
        }
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = String(err.message || err)
          statusEl.classList.add('error')
          statusEl.hidden = false
        }
      } finally {
        saveBtn.disabled = false
      }
    })
  }

  // Model-tier stepdown controls (card 5d2002b5 redesign): collapse toggle, live slider labels,
  // and save of the two %-thresholds (POST /api/costs/model-fallback). The model chain editor was
  // removed -- the ladder is the shared dynamic list and the per-agent state below is read-only.
  // The backend still re-validates (tier1 < tier2), so a bad pair returns a descriptive error.
  const mtToggle = document.getElementById('modelTierToggle')
  const mtBody = document.getElementById('modelTierBody')
  if (mtToggle && mtBody) {
    mtToggle.addEventListener('click', () => {
      const expanded = mtToggle.getAttribute('aria-expanded') === 'true'
      mtToggle.setAttribute('aria-expanded', String(!expanded))
      mtBody.hidden = expanded
    })
  }
  for (const id of ['mtTier1', 'mtTier2']) {
    const input = document.getElementById(id)
    if (input) {
      input.addEventListener('input', () => {
        const label = document.getElementById(id + 'Val')
        if (label) label.textContent = input.value + '%'
      })
    }
  }
  const mtSaveBtn = document.getElementById('mtSaveBtn')
  const mtStatus = document.getElementById('mtStatus')
  let mtStatusTimer = null
  if (mtSaveBtn) {
    mtSaveBtn.addEventListener('click', async () => {
      const enabled = !!document.getElementById('mtEnabled')?.checked
      const tier1 = Number(document.getElementById('mtTier1')?.value)
      const tier2 = Number(document.getElementById('mtTier2')?.value)
      mtSaveBtn.disabled = true
      if (mtStatusTimer) { clearTimeout(mtStatusTimer); mtStatusTimer = null }
      if (mtStatus) { mtStatus.hidden = true; mtStatus.classList.remove('success', 'error') }
      try {
        // Only the thresholds + enable flag are sent; the chain is no longer dashboard-editable,
        // so the config's banner chain is left untouched (the POST parser ignores absent fields).
        const res = await fetch('/api/costs/model-fallback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ weeklyTierEnabled: enabled, weeklyTier1Percent: tier1, weeklyTier2Percent: tier2 }),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status))
        if (mtStatus) {
          mtStatus.textContent = t('overview.quota.modeltier.saved')
          mtStatus.classList.add('success')
          mtStatus.hidden = false
          mtStatusTimer = setTimeout(() => { mtStatus.hidden = true }, 3000)
        }
        // A new threshold can change which tier the fleet is in -- refresh the read-only state.
        loadModelTierConfig()
      } catch (err) {
        if (mtStatus) {
          mtStatus.textContent = String(err.message || err)
          mtStatus.classList.add('error')
          mtStatus.hidden = false
        }
      } finally {
        mtSaveBtn.disabled = false
      }
    })
  }
})()

// Wire the "Részletek →" link in the cost widget footer to navigate to the costs page.
// The link uses data-page="costs" but is not a sidebar .sb-link, so it doesn't get
// the generic nav-link handler -- wire it explicitly here.
;(function wireCostDetailLink() {
  const link = document.querySelector('.ovw-cost-detail-link[data-page]')
  if (!link) return
  link.addEventListener('click', (e) => {
    e.preventDefault()
    const pageId = link.dataset.page
    if (pageId && typeof switchPage === 'function') switchPage(pageId)
  })
})()

// Same reasoning as wireCostDetailLink above, for the LLM-today overview tile (card f1e33cfb).
;(function wireLlmTodayDetailLink() {
  const link = document.querySelector('.ovw-llmtoday-detail-link[data-page]')
  if (!link) return
  link.addEventListener('click', (e) => {
    e.preventDefault()
    const pageId = link.dataset.page
    if (pageId && typeof switchPage === 'function') switchPage(pageId)
  })
})()

// Same reasoning as wireCostDetailLink above, for the Gemini-calls overview tile (card 57da740c).
;(function wireGeminiDetailLink() {
  const link = document.querySelector('.ovw-gemini-detail-link[data-page]')
  if (!link) return
  link.addEventListener('click', (e) => {
    e.preventDefault()
    const pageId = link.dataset.page
    if (pageId && typeof switchPage === 'function') switchPage(pageId)
    // Providers page (card f1e33cfb): land directly on the Gemini tab, not the default Local model one.
    const providerTab = link.dataset.providerTab
    if (providerTab && typeof _switchProviderTab === 'function') _switchProviderTab(providerTab)
  })
})()

// Brand mark + product-brand chrome: pull the configured brand from
// /api/marveen and apply it to the dashboard chrome (tab title, mobile topbar,
// sidebar name, updates subtitle). brandName is the product/system name and is
// distinct from the main agent's display name; the backend defaults brandName to
// BOT_NAME, so a brand-unaware install keeps showing the agent name. If the
// field is absent (legacy backend) the existing HTML default text is kept.
async function initSidebarBrand() {
  try {
    const img = document.createElement('img')
    img.src = '/api/marveen/avatar' + avatarBust()
    img.onload = () => {
      const mark = document.getElementById('sidebarBrandMark')
      if (mark) { mark.textContent = ''; mark.appendChild(img) }
    }
    const res = await fetch('/api/marveen')
    if (res.ok) {
      const m = await res.json()
      const brand = m.brandName || m.name
      // Publish the brand tokens so every t() call ({brand}/{bot}/{agentId})
      // renders the configured names, then re-apply the static i18n so any
      // label painted before this fetch resolved picks up the real brand.
      window._brandTokens = {
        brand: brand || 'Marveen',
        bot: m.name || brand || 'Marveen',
        agentId: m.agentId || 'marveen',
      }
      if (typeof renderStaticI18n === 'function') renderStaticI18n()
      if (brand) {
        document.title = brand
        const appleTitle = document.querySelector('meta[name="apple-mobile-web-app-title"]')
        if (appleTitle) appleTitle.setAttribute('content', brand)
        const topbar = document.getElementById('mobileTopbarTitle')
        if (topbar) topbar.textContent = brand
        const name = document.getElementById('sidebarBrandName')
        if (name) name.textContent = brand
        const subtitle = document.getElementById('updatesSubtitle')
        if (subtitle) subtitle.textContent = `${brand} ` + t('overview.updates_subtitle')
      }
    }
  } catch {}
}
initSidebarBrand()

// Sidebar version line (card 1bf4f8a4, Peti's correction: a bare commit hash says nothing on its
// own -- a real semver version is the point). /api/version reports what dist/.built-commit says
// is ACTUALLY running, not live git HEAD, which can be ahead of an un-rebuilt dist (the same
// stale-dist trap this fleet has hit before) -- see routes/version.ts for why that source was
// chosen. Refreshes automatically on the next page load after a service restart; no separate
// wiring needed since the sidebar re-runs its init on every load.
async function initSidebarVersion() {
  try {
    const res = await fetch('/api/version')
    if (!res.ok) return
    const v = await res.json()
    const el = document.getElementById('sidebarVersion')
    if (!el || !v.version) return
    let text = v.commitHash ? `v${v.version} (${v.commitHash})` : `v${v.version}`
    // newerBuildOnDisk (card 165350f1): dist on disk was rebuilt after this process started, so
    // what is actually answering requests is one landing behind what a restart would pick up.
    if (v.newerBuildOnDisk) {
      text += ' ⚠'
      el.title = t('overview.version_rebuild_pending')
    } else {
      el.title = ''
    }
    el.textContent = text
    el.hidden = false
  } catch {}
}
initSidebarVersion()

// In an installed (standalone) PWA, lock the zoom: iOS otherwise auto-zooms when
// a small-text input is focused and allows stray pinch-zoom, neither of which
// suits an app-like control panel. Left untouched in a normal browser tab so
// page zoom / accessibility still work there.
if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
  const vp = document.querySelector('meta[name="viewport"]')
  if (vp) vp.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover')
}


// Self-init: replaces the loadOverview() call in app.js Init section.
loadOverview()
