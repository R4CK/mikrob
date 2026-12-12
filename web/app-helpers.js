// === Helpers: Toast, SVG icons, escapeHtml, STATUS_COMPONENT_LABELS ===
// app.js modularisation slice 41.
// Globals from app.js: t (window.t, i18n runtime)
// Globals from app-elements.js: toast (DOM ref -- used at call time, never parse time)
// Loaded after app-elements.js so that `toast` is already defined.
// Exposed globally: showToast(), pauseIcon(), playIcon(), trashIcon(),
//   escapeHtml(), STATUS_COMPONENT_LABELS

function showToast(msg, duration = 3000) {
  // Some callers pass a type word ('error') where the duration goes. The delay was then NaN, which setTimeout runs
  // at once: the toast was gone before it could be seen. Anything but a finite number means the default.
  if (typeof duration !== 'number' || !Number.isFinite(duration)) duration = 3000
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

// OWNERGATE2-1104: a strict owner gate refused and no dashboard login exists yet (setup_required: true). Signing in
// cannot help then, so the text says to CREATE the login first, and the create-login form is opened for it.
function ownerSessionText(body) {
  if (!body || body.code !== 'owner_session_required') return ''
  if (body.setup_required === true) {
    openCreateLoginSettings()
    return t('common.owner_login_setup_required')
  }
  return t('common.owner_session_required')
}

// OWNERGATE2-1104: opens the create-login form (renderCreateLoginForm), which lives only in the Dashboard login card on
// Settings, the Security tab: the same way the setup banner's button gets there. Open modals close through their own
// guard first (unsaved input asks; a modal kept open keeps the user where they are). The onboarding overlay is only
// hidden for this page load, never dismissed, so it comes back on the next load once the login exists.
let createLoginOpening = false
async function openCreateLoginSettings() {
  if (createLoginOpening) return
  createLoginOpening = true
  try {
    for (const ov of document.querySelectorAll('.modal-overlay.active')) {
      if (ov.id === 'onboardingOverlay') { ov.classList.remove('active'); ov.hidden = true; document.body.style.overflow = ''; continue }
      await requestOverlayClose(ov)
      if (ov.classList.contains('active')) return
    }
    try { localStorage.setItem(SETTINGS_ACTIVE_TAB_KEY, 'security') } catch { /* storage blocked */ }
    if (typeof switchPage === 'function') switchPage('settings')
    const link = document.querySelector('.sb-link[data-page="settings"]')
    if (link) { document.querySelectorAll('.sb-link').forEach((l) => l.classList.remove('active')); link.classList.add('active') }
  } finally {
    createLoginOpening = false
  }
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
