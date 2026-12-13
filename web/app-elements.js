// === Elements: Agents + Modal helpers + Avatar Gallery ===
// Globals from app.js: (none needed at parse time)
// Globals from app-wizard.js: resetWizard (called from addBtn listener at runtime)
// Globals from app-skills-detail.js: skillModalScope (assigned in closeModal at runtime)
// Exposed globally: agentsGrid, addBtn, agentWizardOverlay, agentDetailOverlay,
//   skillModalOverlay, llmQueueDetailOverlay, agentName, agentDesc, agentModel, toast,
//   AVATARS, selectedAvatar, selectedAvatarFile, agents, currentAgent, agentApiName,
//   wizardStep, generatedClaudeMd, generatedSoulMd, wizardCreatedName, wizardPersonalityPending,
//   openModal(), closeModal(), populateAvatarGrid()
const agentsGrid = document.getElementById('agentsGrid')
const addBtn = document.getElementById('addAgentBtn')
const agentWizardOverlay = document.getElementById('agentWizardOverlay')
const agentDetailOverlay = document.getElementById('agentDetailOverlay')
const skillModalOverlay = document.getElementById('skillModalOverlay')
const llmQueueDetailOverlay = document.getElementById('llmQueueDetailOverlay')
const agentName = document.getElementById('agentName')
const agentDesc = document.getElementById('agentDesc')
const agentModel = document.getElementById('agentModel')
const toast = document.getElementById('toast')

const AVATARS = [
  '01_robot.png', '02_wizard_girl.png', '03_knight.png', '04_ninja.png',
  '05_pirate.png', '06_scientist_girl.png', '07_astronaut.png', '08_viking.png',
  '09_cowgirl.png', '10_detective.png', '11_chef.png', '12_witch.png',
  '13_samurai.png', '14_fairy_girl.png', '15_firefighter.png', '16_punk_girl.png',
  '17_explorer.png', '18_dj.png', '19_princess.png', '20_alien.png'
]

let selectedAvatar = null
let selectedAvatarFile = null // custom upload chosen in the create wizard (deferred until the agent exists)
let agents = []
let currentAgent = null
// API-safe agent id for the currently open detail modal. Sub-agents key off
// their name; the main agent's detail object carries name:'marveen' for legacy
// UI checks but its real agent-dir id is agentId (MAIN_AGENT_ID, e.g.
// 'gorcsevivan') -- the /api/agents/<id>/skills endpoints need that real id.
function agentApiName() {
  return currentAgent ? (currentAgent.agentId || currentAgent.name) : ''
}
let wizardStep = 1
let generatedClaudeMd = ''
let generatedSoulMd = ''
let wizardCreatedName = ''
// Set from the POST /api/agents response when the backend fell back to a template
// because personality generation failed. It answers 200 in that case (the agent
// EXISTS and works), so `res.ok` alone cannot tell the operator anything -- without
// reading this field the wizard would look exactly like a full success.
let wizardPersonalityPending = null

// === Modal helpers ===
function openModal(overlay) {
  overlay.classList.add('active')
  document.body.style.overflow = 'hidden'
}
function closeModal(overlay) {
  overlay.classList.remove('active')
  document.body.style.overflow = ''
  // Skill modal is used by two distinct callers (Agent detail + Skills
  // page). Reset the scope on every close path -- explicit button,
  // click-outside, Esc, programmatic -- so the next opener cannot
  // inherit a stale 'global' flag from an earlier Skills-page open.
  if (overlay && overlay.id === 'skillModalOverlay') skillModalScope = null
}

// OWNERGATE2-1104: creating an agent (POST /api/agents, then the PUT of its CLAUDE.md/SOUL.md) needs the owner. The
// public status says whether this window can act as the owner: no login set up yet (the token is the owner then), a
// browser login, or the owner's session cookie beside the token or the Bridge key. An unknown answer opens the
// wizard anyway; the server's own gate still decides.
async function canActAsOwnerNow() {
  try {
    const r = await fetch('/api/auth/status', { cache: 'no-store' })
    if (!r.ok) return true
    const s = await r.json()
    return Boolean(s && (s.setup_required || s.method === 'session' || s.owner_session === true))
  } catch {
    return true
  }
}

// Wizard open: without the owner, the login comes first, so no create starts that the server would refuse halfway.
addBtn.addEventListener('click', async () => {
  if (!(await canActAsOwnerNow())) {
    showToast(t('common.owner_session_required'))
    if (typeof window.mvShowLogin === 'function') window.mvShowLogin({ cancellable: true })
    return
  }
  resetWizard()
  openModal(agentWizardOverlay)
  setTimeout(() => agentName.focus(), 200)
})

// Close buttons
document.getElementById('wizardClose').addEventListener('click', () => requestOverlayClose(agentWizardOverlay))
document.getElementById('agentDetailClose').addEventListener('click', () => requestOverlayClose(agentDetailOverlay))
document.getElementById('skillModalClose').addEventListener('click', () => requestOverlayClose(skillModalOverlay))
document.getElementById('llmQueueDetailClose').addEventListener('click', () => closeModal(llmQueueDetailOverlay))

// Click-outside-to-close
attachOverlayCloseGuard(agentWizardOverlay)
attachOverlayCloseGuard(agentDetailOverlay)
attachOverlayCloseGuard(skillModalOverlay)
llmQueueDetailOverlay.addEventListener('click', (e) => { if (e.target === llmQueueDetailOverlay) closeModal(llmQueueDetailOverlay) })

// Close all modals on Escape. A confirmDialog on top answers its own Escape as a "no", so the modal
// under it stays open (closing it too would drop the input the dialog was protecting). A guarded
// modal asks first, as its backdrop and close button do.
document.addEventListener('keydown', async (e) => {
  if (e.key !== 'Escape') return
  if (document.querySelector('.confirm-dialog')) return
  for (const o of document.querySelectorAll('.modal-overlay.active')) await requestOverlayClose(o)
})

// === Avatar Gallery ===
function populateAvatarGrid() {
  const grid = document.getElementById('avatarGrid')
  grid.innerHTML = ''
  for (const avatar of AVATARS) {
    const item = document.createElement('div')
    item.className = 'avatar-grid-item'
    item.dataset.avatar = avatar
    item.innerHTML = `<img src="/avatars/${avatar}" alt="${avatar.replace(/^\d+_/, '').replace('.png', '')}">`
    item.addEventListener('click', () => {
      grid.querySelectorAll('.avatar-grid-item').forEach(i => i.classList.remove('selected'))
      item.classList.add('selected')
      selectedAvatar = avatar
      // Gallery pick and custom upload are mutually exclusive.
      selectedAvatarFile = null
      resetCreateAvatarUpload()
    })
    grid.appendChild(item)
  }
}

// init-time call: moved here from app.js (slice 38 fix -- app-elements.js loads after app.js,
// so calling populateAvatarGrid() in app.js was a ReferenceError at page load).
populateAvatarGrid()

// === Avatar cache-busting epoch (slice 44, moved from top of app.js) ===
// Avatar URLs are stable (server sends max-age + ETag) until an avatar changes in
// THIS session, which bumps the epoch and re-busts every avatar URL rendered afterwards.
// Exposed globally: _avatarEpoch, bumpAvatarEpoch(), avatarBust()
let _avatarEpoch = 0
function bumpAvatarEpoch() { _avatarEpoch = Date.now() }
function avatarBust() { return _avatarEpoch ? `?t=${_avatarEpoch}` : '' }

