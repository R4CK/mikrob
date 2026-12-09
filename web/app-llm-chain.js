// Card 133a9ec2 (MikroB dispatch msg 23788, rule 8b: BE+FE parallel) -- contract-first client for
// GET /api/llm/chain (Pair-BE 954a6a93, now `done`, response shape confirmed in comment 37945).
// Feeds: the offload-slider chain summary (below), the overview "LLM today" tile swap
// (app-overview.js), the merged Call-log-and-cost page's cost strip (below), and the standalone
// LLM route page (app-llm-route.js, item 3). Still degrades honestly (hidden, never a fabricated
// number) on a transient fetch failure -- not because the endpoint might not exist any more.
//
// Response shape (confirmed, 954a6a93 comment 37945):
//   GET /api/llm/chain?window=24h|7d&includeTest=false
//   -> { window, generatedAt, testTrafficIncluded,
//        stages: [{ stage: 'local'|'freellm'|'online', calls, ok, failReasons, avgLatencyMs, source }],
//        routing: { local, online, reasons, source },
//        draftReview: { available, verdicts, source },
//        switches: { freellmEnabled, freellmFirstLive, source },
//        cost: { usd, isEstimate, source } }

// Pure, testable: sums the per-stage call counts into the two buckets views 3/5 need -- "local"
// covers both the local model and FreeLLM (both are NOT the paid online path), "online" is the
// online/Claude stage. A stage missing from the array (e.g. before freellm-first lands) just
// contributes 0, it is never treated as an error.
function llmChainTotals(stages) {
  const list = Array.isArray(stages) ? stages : []
  let local = 0, online = 0
  for (const s of list) {
    const calls = Number.isFinite(s.calls) ? s.calls : 0
    if (s.stage === 'online') online += calls
    else local += calls // 'local' and 'freellm' both count as the LOCAL side of the slider's split
  }
  return { local, online }
}

async function llmChainFetch(window) {
  const params = new URLSearchParams()
  params.set('window', window || '24h')
  return fetch('/api/llm/chain?' + params.toString())
}

// Renders the "measured LOCAL-vs-ONLINE count beside the slider" the offload-section comment in
// index.html has been pointing at since f1e33cfb. Hidden (not an error banner) while the endpoint
// does not exist yet -- this is a bonus metric next to an already-functional slider, not a
// primary feature whose absence needs explaining to the operator (rule 12 applies to primary
// data, not to a progressive enhancement quietly waiting on its backend).
async function loadLlmOffloadChainSummary() {
  const el = document.getElementById('llmOffloadChainSummary')
  if (!el) return
  try {
    const res = await llmChainFetch('24h')
    if (!res.ok) { el.hidden = true; return }
    const data = await res.json()
    const { local, online } = llmChainTotals(data.stages)
    if (local + online === 0) { el.hidden = true; return }
    el.hidden = false
    el.textContent = t('localLlm.offload.chain_summary', { local, online, window: data.window || '24h' })
  } catch {
    el.hidden = true
  }
}

// Card 133a9ec2 item 4: a small, honestly-labelled cost-estimate strip for the merged
// "Call log and cost" page's Cost tab -- real traffic only (default excludeTest), the chain
// endpoint's own cost.usd (already an estimate per the BE contract, comment 37945 point 4).
// Hidden, not an error banner, while the endpoint has nothing to say (progressive enhancement
// next to the pre-existing Token Monitor content, same idiom as loadLlmOffloadChainSummary).
async function loadLlmLedgerCostEstimate() {
  const el = document.getElementById('llmLedgerCostEstimate')
  if (!el) return
  try {
    const res = await llmChainFetch('24h')
    if (!res.ok) { el.hidden = true; return }
    const data = await res.json()
    if (!data || !data.cost || typeof data.cost.usd !== 'number') { el.hidden = true; return }
    el.hidden = false
    el.textContent = t('llmLedger.cost_estimate', { usd: data.cost.usd.toFixed(2) })
  } catch {
    el.hidden = true
  }
}

// Card 9aeac76f: llmChainTotals above merges 'local' and 'freellm' into one "local" bucket --
// correct for the offload-slider's local-vs-paid split (its own comment explains why), but wrong
// for the Dashboard "LLM today" tile, which must show local, freellm and the paid online API as
// three separate numbers, each with its own ok/error count. Reads each stage by name instead of
// summing, so a stage missing from the array (same case llmChainTotals already handles) is an
// honest zero, not an error.
function llmChainBySource(stages) {
  const list = Array.isArray(stages) ? stages : []
  const bucket = (stageName) => {
    const row = list.find((s) => s && s.stage === stageName) || {}
    const calls = Number.isFinite(row.calls) ? row.calls : 0
    const ok = Number.isFinite(row.ok) ? row.ok : 0
    return { calls, ok, error: Math.max(0, calls - ok) }
  }
  return { local: bucket('local'), freellm: bucket('freellm'), online: bucket('online') }
}

window.llmChainTotals = llmChainTotals
window.llmChainBySource = llmChainBySource
window.llmChainFetch = llmChainFetch
window.loadLlmOffloadChainSummary = loadLlmOffloadChainSummary
window.loadLlmLedgerCostEstimate = loadLlmLedgerCostEstimate
