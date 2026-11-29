// web/app-llm-route.js -- "LLM route" page (card 133a9ec2 item 3): per-stage counts for the
// local -> freellm -> online chain, routing reasons, and Draft-Review verdict rates, from
// GET /api/llm/chain (Pair-BE 954a6a93, contract confirmed in comment 37945).
// Globals resolved at call time: t(), escapeHtml()
// Exposes: loadLlmRoutePage() (called from switchPage in app-page-switch.js)

let _llmRouteWindow = '24h'
let _llmRouteIncludeTest = false
let _llmRouteBound = false

function llmRouteFmt(n) {
  if (n == null || isNaN(n)) return '—'
  return Number(n).toLocaleString()
}

function llmRoutePct(ok, total) {
  if (!total) return '—'
  return Math.round((ok / total) * 100) + '%'
}

function llmRouteLatency(ms) {
  if (ms == null || isNaN(ms)) return '—'
  if (ms < 1000) return Math.round(ms) + ' ms'
  return (ms / 1000).toFixed(1) + ' s'
}

function llmRouteStageLabel(stage) {
  return t('llmRoute.stage.' + stage) === 'llmRoute.stage.' + stage ? stage : t('llmRoute.stage.' + stage)
}

function llmRouteSetLoading(on) {
  const el = document.getElementById('llmRouteLoading')
  if (el) el.hidden = !on
}

function llmRouteSetError(msg) {
  const el = document.getElementById('llmRouteError')
  if (!el) return
  if (msg) { el.hidden = false; el.textContent = msg } else { el.hidden = true; el.textContent = '' }
}

function llmRouteRenderStages(stages) {
  const tbody = document.getElementById('llmRouteStagesTbody')
  if (!tbody) return
  const list = Array.isArray(stages) ? stages : []
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="llm-ledger-no-data">${escapeHtml(t('llmLedger.table.no_data'))}</td></tr>`
    return
  }
  tbody.innerHTML = list.map((s) => {
    const reasons = Array.isArray(s.failReasons) ? s.failReasons : []
    const reasonsText = reasons.length
      ? reasons.map((r) => `${escapeHtml(r.reason)} (${escapeHtml(llmRouteFmt(r.count))})`).join(', ')
      : '—'
    return `
      <tr>
        <td class="llm-ledger-provider-name">${escapeHtml(llmRouteStageLabel(s.stage))}</td>
        <td class="llm-ledger-num">${escapeHtml(llmRouteFmt(s.calls))}</td>
        <td class="llm-ledger-num">${llmRoutePct(s.ok, s.calls)}</td>
        <td class="llm-ledger-num">${llmRouteLatency(s.avgLatencyMs)}</td>
        <td>${reasonsText}</td>
      </tr>
    `
  }).join('')
}

function llmRouteRenderReasons(routing) {
  const tbody = document.getElementById('llmRouteReasonsTbody')
  if (!tbody) return
  const reasons = routing && Array.isArray(routing.reasons) ? routing.reasons : []
  if (reasons.length === 0) {
    tbody.innerHTML = `<tr><td colspan="2" class="llm-ledger-no-data">${escapeHtml(t('llmLedger.table.no_data'))}</td></tr>`
    return
  }
  tbody.innerHTML = reasons.map((r) => `
    <tr>
      <td>${escapeHtml(r.reason)}</td>
      <td class="llm-ledger-num">${escapeHtml(llmRouteFmt(r.count))}</td>
    </tr>
  `).join('')
}

function llmRouteRenderDraft(draftReview) {
  const empty = document.getElementById('llmRouteDraftEmpty')
  const wrap = document.getElementById('llmRouteDraftWrap')
  const tbody = document.getElementById('llmRouteDraftTbody')
  if (!empty || !wrap || !tbody) return
  if (!draftReview || !draftReview.available || !draftReview.verdicts) {
    empty.hidden = false
    wrap.hidden = true
    return
  }
  empty.hidden = true
  wrap.hidden = false
  tbody.innerHTML = Object.entries(draftReview.verdicts).map(([verdict, count]) => `
    <tr><td>${escapeHtml(verdict)}</td><td class="llm-ledger-num">${escapeHtml(llmRouteFmt(count))}</td></tr>
  `).join('')
}

function llmRouteRenderTotals(stages) {
  const el = document.getElementById('llmRouteTotals')
  if (!el) return
  const { local, online } = llmChainTotals(stages)
  const total = local + online
  if (total === 0) { el.hidden = true; return }
  el.hidden = false
  el.innerHTML = `
    <span class="llm-ledger-total-item">
      <span class="llm-ledger-total-label">${escapeHtml(t('llmLedger.totals.calls'))}</span>
      <span class="llm-ledger-total-value">${escapeHtml(llmRouteFmt(total))}</span>
    </span>
    <span class="llm-ledger-total-item">
      <span class="llm-ledger-total-label">${escapeHtml(llmRouteStageLabel('local'))}</span>
      <span class="llm-ledger-total-value">${escapeHtml(llmRouteFmt(local))}</span>
    </span>
    <span class="llm-ledger-total-item">
      <span class="llm-ledger-total-label">${escapeHtml(llmRouteStageLabel('online'))}</span>
      <span class="llm-ledger-total-value">${escapeHtml(llmRouteFmt(online))}</span>
    </span>
  `
}

async function loadLlmRoutePage() {
  llmRouteSetLoading(true)
  llmRouteSetError('')
  try {
    const params = new URLSearchParams()
    params.set('window', _llmRouteWindow)
    params.set('includeTest', String(_llmRouteIncludeTest))
    const res = await fetch('/api/llm/chain?' + params.toString())
    if (res.status === 404) {
      llmRouteSetLoading(false)
      llmRouteSetError(t('llmRoute.not_landed'))
      return
    }
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    llmRouteRenderTotals(data.stages)
    llmRouteRenderStages(data.stages)
    llmRouteRenderReasons(data.routing)
    llmRouteRenderDraft(data.draftReview)
    const costEl = document.getElementById('llmRouteCostLine')
    if (costEl) {
      if (data.cost && typeof data.cost.usd === 'number') {
        costEl.hidden = false
        costEl.textContent = t('llmRoute.cost_line', { usd: data.cost.usd.toFixed(2) })
      } else {
        costEl.hidden = true
      }
    }
  } catch {
    // Rule 12: name the failed step, never show a blank or fabricated table.
    llmRouteSetError(t('llmRoute.load_error'))
  } finally {
    llmRouteSetLoading(false)
  }
}

function _llmRouteSetWindow(win) {
  _llmRouteWindow = win
  document.getElementById('llmRouteWindow24h')?.classList.toggle('active', win === '24h')
  document.getElementById('llmRouteWindow7d')?.classList.toggle('active', win === '7d')
  void loadLlmRoutePage()
}

;(function wireLlmRoutePage() {
  if (_llmRouteBound) return
  _llmRouteBound = true
  document.getElementById('llmRouteWindow24h')?.addEventListener('click', () => _llmRouteSetWindow('24h'))
  document.getElementById('llmRouteWindow7d')?.addEventListener('click', () => _llmRouteSetWindow('7d'))
  document.getElementById('llmRouteRefreshBtn')?.addEventListener('click', () => void loadLlmRoutePage())
  document.getElementById('llmRouteIncludeTest')?.addEventListener('change', (e) => {
    _llmRouteIncludeTest = !!e.target.checked
    void loadLlmRoutePage()
  })
})()

window.loadLlmRoutePage = loadLlmRoutePage
