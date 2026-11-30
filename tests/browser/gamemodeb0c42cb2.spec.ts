// Card b0c42cb2 (pair-BE 77f70f8f) browser verification: the game-mode GPU-free toggle.
// Static web/ like the other specs here -- the API is answered by routes, never the real
// endpoint (POSTing it for real would stop Ollama on this host).
import { test, expect } from '@playwright/test'

type Measured = { vram: { present: boolean; usedMiB?: number; totalMiB?: number }; ollamaUp: boolean; loadedModels: string[] }
type Status = { active: boolean; setAt: number | null; by: string | null; reason: string | null; errors: Array<{ step: string; ok: false; detail: string }>; measured: Measured }

function status(active: boolean, extra: Partial<Status> = {}): Status {
  return {
    active,
    setAt: active ? 1795960000 : null,
    by: active ? 'session:peti' : null,
    reason: null,
    errors: [],
    measured: active
      ? { vram: { present: true, usedMiB: 512, totalMiB: 8192 }, ollamaUp: false, loadedModels: [] }
      : { vram: { present: true, usedMiB: 7372, totalMiB: 8192 }, ollamaUp: true, loadedModels: ['llama3.1:8b'] },
    ...extra,
  }
}

async function open(page: import('@playwright/test').Page, lang: 'hu' | 'en', initial: Status) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let current = initial
  const calls: Array<{ method: string; body: unknown }> = []
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/game-mode', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(current) }))
  await page.addInitScript((l) => { try { localStorage.setItem('marveen.lang', l) } catch { /* ignore */ } }, lang)
  await page.goto('/index.html')
  return { errors, calls, setCurrent: (s: Status) => { current = s } }
}

test.describe('card b0c42cb2 -- game mode GPU-free toggle', () => {
  test('OFF on load: panel shown, VRAM/Ollama/model-count sub text, 44px hit target', async ({ page }) => {
    const { errors } = await open(page, 'hu', status(false))
    const panel = page.locator('#gameModePanel')
    await expect(panel).toBeVisible()
    await expect(page.locator('#gameModeStateLabel')).toHaveText('Játék mód: KI')
    await expect(page.locator('#gameModeSub')).toContainText('7.2/8.0 GB')
    await expect(page.locator('#gameModeSub')).toContainText('1 betöltött modell')
    const btn = page.locator('#gameModeToggleBtn')
    await expect(btn).toHaveAttribute('aria-checked', 'false')
    const box = await btn.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(44)
    expect(box!.height).toBeGreaterThanOrEqual(44)
    expect(errors).toEqual([])
  })

  test('one tap turns it on and re-renders from the POST response, no reload', async ({ page }) => {
    const { errors } = await open(page, 'en', status(false))
    let posted: unknown = null
    await page.route('**/api/game-mode/on', async (r) => {
      posted = JSON.parse(r.request().postData() || '{}')
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, status: status(true), message: 'ok' }) })
    })
    await page.locator('#gameModeToggleBtn').click()
    await expect(page.locator('#gameModeStateLabel')).toHaveText('Game mode: ON')
    await expect(page.locator('#gameModeToggleBtn')).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('.toast, #toast').first()).toContainText('GPU freed')
    expect(posted).toEqual({})
    expect(errors).toEqual([])
  })

  test('partial failure (502): error row shows the step detail, toast carries the speaking message', async ({ page }) => {
    await open(page, 'en', status(false))
    const failing = status(false, { errors: [{ step: 'ollama_stop', ok: false, detail: 'Ollama did not stop within 10s' }] })
    await page.route('**/api/game-mode/on', (r) => r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ ok: false, status: failing, message: 'Could not stop Ollama in time.' }) }))
    await page.locator('#gameModeToggleBtn').click()
    await expect(page.locator('#gameModeError')).toBeVisible()
    await expect(page.locator('#gameModeError')).toContainText('Ollama did not stop within 10s')
    await expect(page.locator('.toast, #toast').first()).toContainText('Could not stop Ollama in time.')
  })

  test('403 (non-human caller): button stays in its current state, server message is shown', async ({ page }) => {
    await open(page, 'en', status(false))
    await page.route('**/api/game-mode/on', (r) => r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Sign in with a browser login to do this.' }) }))
    await page.locator('#gameModeToggleBtn').click()
    await expect(page.locator('.toast, #toast').first()).toContainText('Sign in with a browser login')
    await expect(page.locator('#gameModeToggleBtn')).toHaveAttribute('aria-checked', 'false')
  })

  test('contract not landed (404 on GET): panel stays hidden, no error thrown', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    await page.route('**/api/game-mode', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
    await page.goto('/index.html')
    await expect(page.locator('#gameModePanel')).toBeHidden()
    expect(errors).toEqual([])
  })

  test('phone width (375px): toggle still visible and at least 44px', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await open(page, 'hu', status(false))
    const btn = page.locator('#gameModeToggleBtn')
    await expect(btn).toBeVisible()
    const box = await btn.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(44)
    expect(box!.height).toBeGreaterThanOrEqual(44)
  })
})
