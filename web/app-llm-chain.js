// Card 133a9ec2 (MikroB dispatch msg 23788, rule 8b: BE+FE parallel) -- contract-first client for
// the not-yet-live GET /api/llm/chain (Pair-BE 954a6a93, still `planned`). The proposed response
// shape is posted as a CONTRACT-PROPOSAL comment on 954a6a93 (comment 37917); this file degrades
// honestly (hidden/fallback, never fabricated numbers) until the real endpoint exists, and should
// start working the moment it lands with NO code change here (classic-script-modularisation
// pattern, same as every other /api/kg/* consumer on this page before its backend landed).
//
// Proposed shape (see 954a6a93 comment 37917 for the full contract + open questions):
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

window.llmChainTotals = llmChainTotals
window.llmChainFetch = llmChainFetch
window.loadLlmOffloadChainSummary = loadLlmOffloadChainSummary
