// === Helpers: Toast, SVG icons, escapeHtml, STATUS_COMPONENT_LABELS ===
// app.js modularisation slice 41.
// Globals from app.js: t (window.t, i18n runtime)
// Globals from app-elements.js: toast (DOM ref -- used at call time, never parse time)
// Loaded after app-elements.js so that `toast` is already defined.
// Exposed globally: showToast(), pauseIcon(), playIcon(), trashIcon(),
//   escapeHtml(), STATUS_COMPONENT_LABELS

function showToast(msg, duration = 3000) {
  toast.textContent = msg
  toast.classList.add('visible')
  setTimeout(() => toast.classList.remove('visible'), toastDuration(msg, duration))
}

// A long message (a refusal with its reason and the steps to fix it) needs more
// than the default 3 s to be read: about 60 ms per character, at most 15 s. Never
// shorter than the duration the caller asked for.
function toastDuration(msg, duration) {
  return Math.max(duration, Math.min(15000, String(msg ?? '').length * 60))
}

// The server's answer decides what an action toast says (#2424-#2427): a refused
// request is never shown as done. readActionReply() keeps the status and the JSON
// body (an empty object when there is none). refusalReason() is the text for a
// refusal: the owner-session refusal in the page language (the server's English
// text is written for API callers), otherwise the server's own reason, otherwise
// the HTTP status.
async function readActionReply(res) {
  const body = await res.json().catch(() => null)
  return { ok: res.ok, status: res.status, body: body && typeof body === 'object' ? body : {} }
}

function ownerSessionText(body) {
  return body && body.code === 'owner_session_required' ? t('common.owner_session_required') : ''
}

function refusalReason(res, body) {
  return ownerSessionText(body) || (body && typeof body.error === 'string' && body.error) || ('HTTP ' + res.status)
}

function pauseIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
}
function playIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>'
}
function trashIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>'
}

function escapeHtml(str) {
  const d = document.createElement('div')
  d.textContent = str
  // textContent->innerHTML escapes & < > but NOT quotes. Encode quotes too so
  // the result is safe in ATTRIBUTE contexts as well as text nodes -- several
  // renderers interpolate escapeHtml() output into data-*/title/value="..."
  // attributes, where a surviving " would allow an attribute breakout.
  return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// Statuspage component status -> short label for non-operational states.
const STATUS_COMPONENT_LABELS = {
  operational: () => t('status.comp.operational'),
  degraded_performance: () => t('status.comp.degraded'),
  partial_outage: () => t('status.comp.partial_outage'),
  major_outage: () => t('status.comp.major_outage'),
  under_maintenance: () => t('status.comp.maintenance'),
}

// esc() -- compact HTML-escape for inline use in template literals.
// Quote-safe like escapeHtml: esc() output also lands in attributes (data-cat,
// style), where a bare " would break out of the attribute. Upstream, adopted
// 2026-10-24 during Koteg 19 (card 26a4198b7, #1875): several call sites in the
// modularized slices (e.g. app-recall.js's `data-cat="${esc(cat)}"`) interpolate
// esc() output into an attribute, so the previous text-node-only variant left
// those sinks open to an attribute-breakout. Moved here from app.js (slice 44).
// Exposed globally: esc()
function esc(s) {
  if (!s) return ''
  return escapeHtml(String(s))
}
