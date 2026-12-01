// web/app-game-mode.js -- Global "Jatek mod" (game mode) GPU-free toggle (card b0c42cb2,
// pair-BE 77f70f8f). Globals from app.js: t. Globals from app-helpers.js: showToast.
//
// Contract (kanban comment 40271 on 77f70f8f, contract-first-codev):
//   GET  /api/game-mode       -> 200 any auth, body is the status shape below
//   POST /api/game-mode/on    { reason? }  -> 200/502, { ok, status, message }, 403 non-human
//   POST /api/game-mode/off   {}           -> 200/502, { ok, status, message }, 403 non-human
// status shape: { active, setAt, by, reason, errors: [{step, ok:false, detail}], measured:
//   { vram: {present, usedMiB?, totalMiB?, error?}, ollamaUp, loadedModels: string[] } }
//
// Global widget, like #sideEffectHealthPanel -- visible on every page, not page-scoped, so
// freeing the GPU before a game never needs an extra navigation (user-flow-menu-design: this
// beats tucking it inside the Local LLM page, since the whole point is reachability from
// wherever the owner currently is). Re-renders straight from the POST response's own `status`
// (no extra GET) so the state updates without a reload, per the card's Kész-ha.
const GAME_MODE_POLL_MS = 20000
let _gameModeTimer = null
let _gameModeBusy = false

function gameModeFmtVram(measured) {
  if (!measured || !measured.vram || !measured.vram.present) return null
  const used = measured.vram.usedMiB
  const total = measured.vram.totalMiB
  if (typeof used !== 'number' || typeof total !== 'number') return null
  return (used / 1024).toFixed(1) + '/' + (total / 1024).toFixed(1) + ' GB'
}

function gameModeRenderSub(status) {
  const parts = []
  const vram = gameModeFmtVram(status.measured)
  if (vram) parts.push(t('gameMode.sub.vram', { vram }))
  parts.push(status.measured && status.measured.ollamaUp ? t('gameMode.sub.ollama_up') : t('gameMode.sub.ollama_down'))
  const models = (status.measured && status.measured.loadedModels) || []
  parts.push(t('gameMode.sub.models', { n: models.length }))
  return parts.join(' · ')
}

function gameModeRender(status) {
  const btn = document.getElementById('gameModeToggleBtn')
  const label = document.getElementById('gameModeStateLabel')
  const sub = document.getElementById('gameModeSub')
  const hint = document.getElementById('gameModeHint')
  const errEl = document.getElementById('gameModeError')
  if (!btn || !label || !sub || !hint || !errEl) return
  const active = !!status.active
  btn.setAttribute('aria-checked', String(active))
  btn.classList.toggle('is-on', active)
  // Tapping while ON turns it off (and vice versa) -- the hint/aria describe what the NEXT
  // tap will do, not the current state (which is what .state.* already says).
  btn.setAttribute('aria-label', active ? t('gameMode.aria.on') : t('gameMode.aria.off'))
  label.textContent = active ? t('gameMode.state.on') : t('gameMode.state.off')
  sub.textContent = gameModeRenderSub(status)
  hint.textContent = active ? t('gameMode.hint.on') : t('gameMode.hint.off')
  const errors = Array.isArray(status.errors) ? status.errors : []
  if (errors.length > 0) {
    errEl.textContent = errors.map((e) => e.detail || e.step).filter(Boolean).join(' · ')
    errEl.hidden = false
  } else {
    errEl.hidden = true
    errEl.textContent = ''
  }
}

async function loadGameModeStatus() {
  const panel = document.getElementById('gameModePanel')
  if (!panel) return
  try {
    const res = await fetch('/api/game-mode')
    if (res.status === 404) { panel.hidden = true; return } // pair-BE not yet landed
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const status = await res.json()
    gameModeRender(status)
    panel.hidden = false
  } catch {
    // A failed STATUS READ is not evidence the service itself is down -- keep showing the
    // last known state rather than flashing an error banner for our own fetch hiccup (same
    // idiom as loadSideEffectHealth in app-health-panel.js).
  }
}

async function toggleGameMode() {
  if (_gameModeBusy) return
  const btn = document.getElementById('gameModeToggleBtn')
  const panel = document.getElementById('gameModePanel')
  if (!btn || !panel) return
  const turningOn = btn.getAttribute('aria-checked') !== 'true'
  _gameModeBusy = true
  btn.disabled = true
  panel.classList.add('is-busy')
  try {
    const res = await fetch('/api/game-mode/' + (turningOn ? 'on' : 'off'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    if (res.status === 403) {
      const body = await res.json().catch(() => null)
      showToast((body && body.error) || t('gameMode.toast.forbidden'))
      return
    }
    const body = await res.json().catch(() => null)
    if (!body || !body.status) throw new Error('HTTP ' + res.status)
    gameModeRender(body.status)
    // Rule 12: a partial failure speaks the failed step(s) via body.message, already in human
    // language -- surface it instead of a generic toast.
    showToast(body.ok ? (turningOn ? t('gameMode.toast.on') : t('gameMode.toast.off')) : (body.message || t('gameMode.toast.partial_fail')))
  } catch {
    showToast(t('gameMode.toast.network_error'))
  } finally {
    _gameModeBusy = false
    btn.disabled = false
    panel.classList.remove('is-busy')
  }
}

function startGameModePoll() {
  stopGameModePoll()
  void loadGameModeStatus()
  _gameModeTimer = setInterval(() => void loadGameModeStatus(), GAME_MODE_POLL_MS)
}
function stopGameModePoll() {
  if (_gameModeTimer) { clearInterval(_gameModeTimer); _gameModeTimer = null }
}

document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('gameModeToggleBtn')
  if (btn) btn.addEventListener('click', () => void toggleGameMode())
})

// Global, not tied to any single page's switchPage lifecycle -- starts once at load and keeps
// polling regardless of which page is active (same pattern as app-health-panel.js).
startGameModePoll()
