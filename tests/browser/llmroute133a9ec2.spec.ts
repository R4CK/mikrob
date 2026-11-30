// Card 133a9ec2 (items 3-4): the "LLM route" page and the merged "Call log and cost" page
// (llmLedger + tokenUsage, tabbed). Static web/ harness, every /api/* route mocked -- the real
// /api/llm/chain is never hit from here.
import { test, expect } from '@playwright/test'

type Stage = { stage: string; calls: number; ok: number; failReasons: Array<{ reason: string; count: number }>; avgLatencyMs: number | null; source: string }

function chainBody() {
  return {
    window: '24h',
    generatedAt: new Date().toISOString(),
    testTrafficIncluded: false,
    stages: [
      { stage: 'local', calls: 40, ok: 38, failReasons: [{ reason: 'timeout', count: 2 }], avgLatencyMs: 820, source: 'llm_ledger' },
      { stage: 'freellm', calls: 10, ok: 9, failReasons: [], avgLatencyMs: 1200, source: 'llm_ledger' },
      { stage: 'online', calls: 5, ok: 5, failReasons: [], avgLatencyMs: null, source: 'llm_ledger' },
    ] as Stage[],
    routing: { local: 50, online: 5, reasons: [{ reason: 'difficulty_low', count: 40 }, { reason: 'difficulty_high', count: 15 }], source: 'card_build_route_log' },
    draftReview: { available: true, verdicts: { ELFOGADVA: 30, RESZBEN: 0, ELUTASITVA: 8, FELESLEGES: 0 }, source: 'llm_ledger' },
    switches: { freellmEnabled: true, freellmFirstLive: true, source: 'config' },
    cost: { usd: 3.42, isEstimate: true, source: 'token_usage' },
  }
}

async function openPage(page: import('@playwright/test').Page) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  // The Cost tab's loadTokenUsage() (app-token-usage.js) expects arrays from every
  // /api/token-usage/* endpoint (it .sort()s/.length-checks the body directly) -- the
  // real backend always returns an array here, so this is a realistic mock, not a stub-only shape.
  await page.route('**/api/token-usage**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
  await page.route('**/api/llm/chain*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(chainBody()) }))
  await page.addInitScript(() => { try { localStorage.setItem('marveen.lang', 'en') } catch { /* ignore */ } })
  await page.goto('/index.html')
  return errors
}

test.describe('card 133a9ec2 -- LLM route page (item 3)', () => {
  test('renders stage table, routing reasons and Draft-Review verdicts from the chain endpoint', async ({ page }) => {
    const errors = await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmRoute'))
    await expect(page.locator('#llmRoutePage')).toBeVisible()
    await expect(page.locator('#llmRouteStagesTbody tr')).toHaveCount(3)
    await expect(page.locator('#llmRouteStagesTbody')).toContainText('timeout (2)')
    await expect(page.locator('#llmRouteReasonsTbody tr')).toHaveCount(2)
    await expect(page.locator('#llmRouteDraftWrap')).toBeVisible()
    await expect(page.locator('#llmRouteDraftEmpty')).toBeHidden()
    await expect(page.locator('#llmRouteCostLine')).toContainText('3.42')
    expect(errors).toEqual([])
  })

  test('shows the honest "not landed" state on a 404, not a blank or fabricated table', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    await page.route('**/api/token-usage**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
    await page.route('**/api/llm/chain*', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
    await page.addInitScript(() => { try { localStorage.setItem('marveen.lang', 'en') } catch { /* ignore */ } })
    await page.goto('/index.html')
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmRoute'))
    await expect(page.locator('#llmRouteError')).toBeVisible()
    await expect(page.locator('#llmRouteError')).toContainText('not available yet', { ignoreCase: true })
    expect(errors).toEqual([])
  })

  test('draft-review unavailable (available:false) shows the honest empty state, not zeros', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const body = chainBody()
    body.draftReview = { available: false, verdicts: null, source: 'llm_ledger' } as unknown as typeof body.draftReview
    await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
    await page.route('**/api/llm/chain*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
    await page.goto('/index.html')
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmRoute'))
    await expect(page.locator('#llmRouteDraftEmpty')).toBeVisible()
    await expect(page.locator('#llmRouteDraftWrap')).toBeHidden()
    expect(errors).toEqual([])
  })
})

test.describe('card 133a9ec2 -- merged "Call log and cost" page (item 4)', () => {
  test('llmLedger page shows both tabs, calls tab active by default, no console error', async ({ page }) => {
    const errors = await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmLedger'))
    await expect(page.locator('#llmLedgerPage')).toBeVisible()
    await expect(page.locator('#tabLedgerCalls')).toBeVisible()
    await expect(page.locator('#tokenUsagePage')).toBeHidden()
    expect(errors).toEqual([])
  })

  test('clicking the Cost tab shows the former Token Monitor content and hides the call log', async ({ page }) => {
    await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmLedger'))
    await page.locator('#llmLedgerTabNav .tab-btn[data-ledger-tab="cost"]').click()
    await expect(page.locator('#tokenUsagePage')).toBeVisible()
    await expect(page.locator('#tabLedgerCalls')).toBeHidden()
    await expect(page.locator('#tuCanvas')).toBeVisible()
  })

  test('the old "tokenUsage" deep-link/hash still works and lands on the Cost tab', async ({ page }) => {
    const errors = await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('tokenUsage'))
    await expect(page.locator('#llmLedgerPage')).toBeVisible()
    await expect(page.locator('#tokenUsagePage')).toBeVisible()
    await expect(page.locator('#tabLedgerCalls')).toBeHidden()
    expect(errors).toEqual([])
  })

  test('the Cost tab shows a labelled cost estimate from the chain endpoint, real traffic only', async ({ page }) => {
    await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmLedger'))
    await page.locator('#llmLedgerTabNav .tab-btn[data-ledger-tab="cost"]').click()
    await expect(page.locator('#llmLedgerCostEstimate')).toContainText('3.42')
    await expect(page.locator('#llmLedgerCostEstimate')).toContainText(/estimate/i)
  })

  test('removed sidebar nav link: no standalone "Token Monitor" entry any more', async ({ page }) => {
    await openPage(page)
    await expect(page.locator('.sb-link[data-page="tokenUsage"]')).toHaveCount(0)
    await expect(page.locator('.sb-link[data-page="llmRoute"]')).toHaveCount(1)
  })
})

test.describe('card 133a9ec2 -- rule 13: 44px touch targets at phone width', () => {
  test.use({ viewport: { width: 375, height: 800 } })

  test('llmRoute controls meet the 44px minimum', async ({ page }) => {
    await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmRoute'))
    const targets = [
      page.locator('#llmRouteWindow24h'),
      page.locator('#llmRouteWindow7d'),
      page.locator('label.llm-hint:has(#llmRouteIncludeTest)'),
      page.locator('#llmRouteRefreshBtn'),
    ]
    for (const [i, locator] of targets.entries()) {
      const box = await locator.boundingBox()
      expect(box, `target ${i} has no bounding box`).not.toBeNull()
      expect(box!.height, `target ${i} height`).toBeGreaterThanOrEqual(44)
    }
  })

  test('llmLedger tab buttons meet the 44px minimum', async ({ page }) => {
    await openPage(page)
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('llmLedger'))
    const tabs = page.locator('#llmLedgerTabNav .tab-btn')
    const count = await tabs.count()
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i++) {
      const box = await tabs.nth(i).boundingBox()
      expect(box, `tab ${i} has no bounding box`).not.toBeNull()
      expect(box!.height, `tab ${i} height`).toBeGreaterThanOrEqual(44)
    }
  })
})
