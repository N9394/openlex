// Palette command entry and draft destination, in a plain browser against
// the real engine with a fake model: Ctrl+K -> Write a draft fills the
// composer (no auto-send), empty /draft shows the localized hint and makes
// no draft request, a real instruction creates a draft whose card names the
// matter destination and folder, and Open folder calls workspace/reveal.
// Needs a built client (npm run build) and the engine's dependencies.
//   node e2e/palette-draft.mjs [--shots <dir>]
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { startStack, BRIDGE, WEB_PORT, ROOT } from './stack.mjs'

const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')
const shots = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null
if (shots) fs.mkdirSync(shots, { recursive: true })

const st = await startStack({
  answer: (prompt) => prompt.includes('WHAT TO DRAFT')
    ? '# Short NDA\n\n## 1 Confidential information\nEach party keeps the other party\'s information confidential.\n\n## 2 Term\nThis agreement runs for two years.'
    : 'ok',
})
const failures = []
const fail = (m) => { failures.push(m); console.log(`✗ ${m}`) }
const ok = (m) => console.log(`✓ ${m}`)
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})

async function newPage(lang) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
  await ctx.addInitScript(BRIDGE(st.ids.a))
  await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', '${lang}'); localStorage.setItem('theme', 'light') } catch {}`)
  const page = await ctx.newPage()
  const requests = []
  page.on('request', (r) => {
    if (r.url().includes('/api/draft') || r.url().includes('/api/workspace/reveal')) requests.push({ method: r.method(), url: r.url(), body: r.postData() || '' })
  })
  page.on('pageerror', (e) => fail(`${lang}: pageerror ${e.message}`))
  await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
  await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
  await page.waitForTimeout(500)
  return { ctx, page, requests }
}

try {
  // DE first: palette prefill + the empty-/draft hint, with no engine draft call.
  {
    const { ctx, page, requests } = await newPage('de')
    await page.keyboard.press('Control+k')
    await page.waitForSelector('[data-testid=palette]', { timeout: 5000 })
    await page.locator('[data-testid=palette-item]').filter({ hasText: 'Einen Entwurf schreiben' }).first().click()
    await page.waitForFunction(() => document.querySelector('[data-testid=question]')?.value === '/draft ', null, { timeout: 5000 })
      .catch(() => fail('de: palette did not fill the composer with /draft '))
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
    if (focused !== 'question') fail(`de: composer not focused after palette (${focused})`)
    await page.waitForTimeout(800)
    if (requests.some((r) => r.method === 'POST' && r.url.includes('/api/draft'))) fail('de: palette auto-sent a draft request')
    else ok('de: palette fills /draft and sends nothing')
    if (await page.locator('[data-testid=draft-card]').count()) fail('de: a draft card appeared from the palette')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.body.innerText.includes('Was soll ich entwerfen?'), null, { timeout: 5000 })
      .catch(() => fail('de: empty /draft did not show the German hint'))
    const value = await page.inputValue('[data-testid=question]')
    if (value !== '/draft ') fail(`de: composer changed after empty /draft (${JSON.stringify(value)})`)
    await page.waitForTimeout(800)
    if (requests.some((r) => r.method === 'POST' && r.url.includes('/api/draft'))) fail('de: empty /draft still called the engine')
    else ok('de: empty /draft shows the hint and makes no draft request')
    const body = await page.evaluate(() => document.body.innerText)
    if (/Error invoking remote method|lexvault:engine/.test(body)) fail('de: raw IPC text is visible')
    if (shots) await page.screenshot({ path: path.join(shots, 'palette-draft-de.png') })
    await ctx.close()
  }

  // EN: a real instruction creates the draft; the card names the destination.
  {
    const { ctx, page, requests } = await newPage('en')
    await page.keyboard.press('Control+k')
    await page.waitForSelector('[data-testid=palette]', { timeout: 5000 })
    await page.locator('[data-testid=palette-item]').filter({ hasText: 'Write a draft' }).first().click()
    await page.waitForFunction(() => document.querySelector('[data-testid=question]')?.value === '/draft ', null, { timeout: 5000 })
      .catch(() => fail('en: palette did not fill the composer with /draft '))
    if (shots) await page.screenshot({ path: path.join(shots, 'palette-prefill-en.png') })
    await page.fill('[data-testid=question]', '/draft a short non-disclosure agreement')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-testid=draft-card]', { timeout: 30000 })
      .catch(() => fail('en: draft card did not appear'))
    await page.waitForSelector('[data-testid=draft-destination]', { timeout: 5000 })
      .catch(() => fail('en: draft destination line is missing'))
    const dest = (await page.locator('[data-testid=draft-destination]').textContent().catch(() => '')) || ''
    if (!dest.includes('Stored in this matter')) fail(`en: destination label missing (${dest.trim()})`)
    if (!dest.includes('2026-014_Alpine_share_deal')) fail(`en: destination folder missing (${dest.trim()})`)
    else ok(`en: destination visible — ${dest.trim()}`)
    await page.locator('[data-testid=draft-open-folder]').click()
    await page.waitForTimeout(800)
    const reveal = requests.find((r) => r.method === 'POST' && r.url.includes('/api/workspace/reveal'))
    if (!reveal) fail('en: Open folder did not call workspace/reveal')
    else if (!String(reveal.body).includes('2026-014_Alpine_share_deal')) fail(`en: reveal targeted the wrong folder (${reveal.body})`)
    else ok('en: Open folder calls workspace/reveal for the matter folder')
    // The folder exists after Open folder (created by the reveal, even before any export).
    const folderOnDisk = path.join(st.DATA, 'workspace', '2026-014_Alpine_share_deal')
    if (!fs.existsSync(folderOnDisk)) fail(`en: matter folder was not created by Open folder (${folderOnDisk})`)
    else ok('en: matter folder exists on disk after Open folder')
    const body = await page.evaluate(() => document.body.innerText)
    if (/Error invoking remote method|lexvault:engine/.test(body)) fail('en: raw IPC text is visible')
    if (shots) await page.screenshot({ path: path.join(shots, 'draft-destination-en.png') })
    await ctx.close()
  }
} finally {
  await browser.close()
  await st.stop()
}
if (failures.length) { console.log(`\n${failures.length} failure(s)`); process.exitCode = 1 }
else console.log('\npalette-draft: all checks passed')
