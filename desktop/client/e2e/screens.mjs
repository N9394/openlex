// Screenshots of the desktop client and the Word pane at the UI audit's
// window sizes (English light, German, dark; pane widths 320–500 px), with
// a small layout report (sideways scroll, targets under 24 px, clipped
// text, page/console errors, failed steps).
//   node e2e/screens.mjs OUTPUT_FOLDER [--quick] [--platform=darwin|win32|linux]
// Needs a built client and the engine's dependencies; uses the fake model.
//
// Hardened 2026-12-13 (UI audit fixes): a fresh fake-model stack per pass,
// each pass wrapped so one failure cannot abort the rest (the Word pane
// always runs), a closed page is recreated and the chat reset, the answer
// step dismisses the redaction dialog before waiting (15 s, clear failure
// instead of 60 s), and page/console errors are recorded per pass.
// --quick cuts the size matrix for CI (en 1366+800, de 800, en-dark 1366,
// Word 350). --platform emulates navigator.platform/userAgent for the
// darwin/win32 renderer branches. Exits 1 when any step failed; the
// layout report is always written.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { startStack, BRIDGE, WEB_PORT, ENGINE_PORT, ROOT } from './stack.mjs'
import { platformContextOptions, platformInitScript, CHECK_JS, collectPageErrors, resetChat } from './audit-lib.mjs'

const argv = process.argv.slice(2)
const QUICK = argv.includes('--quick')
const platformArg = argv.find((a) => a.startsWith('--platform='))
const PLATFORM = platformArg ? platformArg.split('=')[1] : null
if (PLATFORM && !['darwin', 'win32', 'linux'].includes(PLATFORM)) {
  console.log(`✗ unknown --platform=${PLATFORM} (want darwin|win32|linux)`); process.exit(2)
}
const OUT = path.resolve(argv.find((a) => !a.startsWith('--')) || 'e2e-screens')
fs.mkdirSync(OUT, { recursive: true })
const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')
const report = {}
const failures = []
const ANSWER_TIMEOUT_MS = Number(process.env.E2E_ANSWER_TIMEOUT_MS || 15000)

function flatten(r) {
  return {
    hScroll: r.hScroll,
    tiny: r.tiny.map((t) => `${t.label} ${t.w}×${t.h}`),
    primaryTiny: r.tiny.filter((t) => t.kind === 'primary').map((t) => `${t.label} ${t.w}×${t.h}`),
    inlineTiny: r.tiny.filter((t) => t.kind === 'inline').map((t) => `${t.label} ${t.w}×${t.h}`),
    clipped: r.clipped.map((c) => `${c.label} dx=${c.dx} dy=${c.dy}`),
  }
}

const OFFICE = `
window.Office = { HostType: { Word: 'Word' }, EventType: { DocumentSelectionChanged: 'sel', OfficeThemeChanged: 'theme' }, CoercionType: { Text: 'text' }, AsyncResultStatus: { Succeeded: 'succeeded' },
  context: { officeTheme: null, requirements: { isSetSupported: () => true }, document: { addHandlerAsync: () => {}, getSelectedDataAsync: (t, cb) => cb && cb({ status: 'succeeded', value: '' }) } },
  onReady: (cb) => { setTimeout(() => cb({ host: 'Word' }), 50); return Promise.resolve({ host: 'Word' }) } }
window.Word = { run: async (fn) => fn({ document: { body: { text: 'SERVICE AGREEMENT', load() {}, paragraphs: { items: [{ text: 'SERVICE AGREEMENT', styleBuiltIn: 'Title', load() {} }], load() {} } } }, sync: async () => {} }) }`

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
try {
  const passes = QUICK
    ? [
        ['app-en-light', 'en', 'light', [[1366, 768], [800, 900]]],
        ['app-de-light', 'de', 'light', [[800, 900]]],
        ['app-en-dark', 'en', 'dark', [[1366, 768]]],
      ]
    : [
        ['app-en-light', 'en', 'light', [[1280, 800], [1366, 768], [1024, 768], [800, 900], [1920, 1080]]],
        ['app-de-light', 'de', 'light', [[1024, 768], [800, 900]]],
        ['app-en-dark', 'en', 'dark', [[1366, 768], [800, 900]]],
      ]
  for (const [tag, lang, theme, sizes] of passes) {
    const dir = path.join(OUT, tag); fs.mkdirSync(dir, { recursive: true })
    const errors = []
    let ctx
    let st = null
    try {
      st = await startStack()
      ctx = await browser.newContext({ viewport: { width: sizes[0][0], height: sizes[0][1] }, ...(PLATFORM ? platformContextOptions(PLATFORM) : {}) })
      if (PLATFORM) await ctx.addInitScript(platformInitScript(PLATFORM))
      await ctx.addInitScript(BRIDGE(st.ids.a))
      await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', '${lang}'); localStorage.setItem('theme', '${theme}') } catch {}`)
      let page = await ctx.newPage()
      collectPageErrors(page, errors)
      const ensurePage = async () => {
        if (!page.isClosed()) return
        failures.push(`${tag}: page closed mid-pass; recreated`)
        console.log('FAIL', tag, 'page closed; recreated')
        page = await ctx.newPage()
        collectPageErrors(page, errors)
        await resetChat(page, WEB_PORT).catch(() => {})
      }
      const go = async (to) => { await ensurePage(); await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')) }, to); await page.waitForTimeout(700) }
      const snap = async (name, before) => {
        for (const [w, h] of sizes) {
          await ensurePage()
          await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(350)
          if (before) await before()
          const file = `${name}__${w}x${h}.png`
          await page.screenshot({ path: path.join(dir, file) })
          report[`${tag}/${file}`] = flatten(await page.evaluate(CHECK_JS))
        }
        console.log('[screens]', tag, name)
      }
      const step = async (name, fn) => {
        try { await fn() } catch (e) {
          const msg = `${tag}/${name}: ${String(e.message).split('\n')[0]}`
          failures.push(msg); console.log('FAIL', msg)
          await ensurePage()
          await page.keyboard.press('Escape').catch(() => {})
        }
      }
      await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
      await page.waitForSelector('[data-testid=question]', { timeout: 30000 }); await page.waitForTimeout(1000)
      await step('empty', () => snap('01-chat-empty'))
      await step('answer', async () => {
        await page.fill('[data-testid=question]', 'Is a two-year non-compete enforceable?'); await page.keyboard.press('Enter')
        const dialog = page.locator('[data-testid=redaction-check]')
        if (await dialog.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
          await snap('02-redaction')
          await page.click('[data-testid=redaction-send]', { timeout: 5000 })
        }
        try {
          await page.waitForSelector('.prose-custom table', { timeout: ANSWER_TIMEOUT_MS })
        } catch {
          throw new Error(`answer table did not appear within ${ANSWER_TIMEOUT_MS}ms`)
        }
        await page.waitForTimeout(1200)
        await snap('04-chat-answer')
      })
      await step('palette', async () => {
        await resetChat(page, WEB_PORT).catch(() => {})
        await page.keyboard.press('Meta+k')
        if (!(await page.locator('[data-testid=palette]').waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false))) await page.keyboard.press('Control+k')
        await page.waitForSelector('[data-testid=palette]', { timeout: 5000 }); await page.fill('[data-testid=palette-input]', '/'); await page.waitForTimeout(800); await snap('03-cmd-k'); await page.keyboard.press('Escape')
      })
      await step('matter', async () => {
        await resetChat(page, WEB_PORT).catch(() => {})
        await snap('21-matter-picker', async () => {
          await page.keyboard.press('Escape'); await page.waitForTimeout(200)
          if (!(await page.locator('[data-testid=matter-button]').isVisible())) await page.locator('[data-testid=app-sidebar] button').first().click()
          await page.click('[data-testid=matter-button]'); await page.waitForTimeout(500)
        })
        await page.keyboard.press('Escape'); await page.waitForTimeout(200)
        if (await page.locator('[data-testid=app-sidebar].shadow-2xl').count()) await page.mouse.click(page.viewportSize().width - 20, 300)
      })
      await step('data', async () => {
        await resetChat(page, WEB_PORT).catch(() => {})
        await page.fill('[data-testid=question]', '/data'); await page.waitForTimeout(300); await page.keyboard.press('Enter'); await page.waitForSelector('[data-testid=data-rule]'); await page.waitForTimeout(500); await snap('14-data-dialog'); await page.keyboard.press('Escape')
      })
      await step('law', async () => {
        await resetChat(page, WEB_PORT).catch(() => {})
        await page.fill('[data-testid=question]', '/law'); await page.waitForTimeout(300); await page.keyboard.press('Enter'); await page.waitForSelector('[data-testid=law-sections]', { timeout: 15000 }); await page.waitForTimeout(500); await snap('15-law-dialog'); await page.keyboard.press('Escape')
      })
      await step('settings', async () => { await go('/settings'); await snap('30-settings') })
      await step('settings-ai', async () => { await page.click('[data-testid=settings-ai]'); await page.waitForTimeout(1200); await snap('31-settings-ai'); await page.keyboard.press('Escape') })
      await step('settings-language', async () => { await page.click('[data-testid=settings-language]'); await page.waitForTimeout(600); await snap('32-settings-language'); await page.keyboard.press('Escape') })
      await step('setup', async () => { await go('/setup'); await page.click('[data-testid=setup-key]'); await page.waitForTimeout(800); await snap('35-setup') })
      await step('more', async () => { await go('/more'); await snap('40-more-tools') })
      await step('help', async () => { await go('/help'); await snap('45-help') })
      await step('hub', async () => { await go('/hub'); await snap('46-hub') })
    } catch (e) {
      const msg = `${tag}: pass crashed: ${String(e.message).split('\n')[0]}`
      failures.push(msg); console.log('FAIL', msg)
    } finally {
      report[`${tag}/__errors`] = errors
      if (errors.length) failures.push(`${tag}: page/console errors: ${errors.slice(0, 3).join(' | ')}`)
      if (ctx) await ctx.close().catch(() => {})
      if (st) await st.stop().catch(() => {})
    }
  }

  // The Word pane, served by the engine, with a stand-in office.js.
  // Always reached: each theme is its own pass on its own fresh stack.
  for (const [tag, theme, widths] of QUICK
    ? [['word-light', 'light', [350]], ['word-dark', 'dark', [350]]]
    : [['word-light', 'light', [320, 350, 500]], ['word-dark', 'dark', [350]]]) {
    const dir = path.join(OUT, tag); fs.mkdirSync(dir, { recursive: true })
    const errors = []
    let ctx
    let st = null
    try {
      st = await startStack()
      ctx = await browser.newContext({ viewport: { width: widths[0], height: 800 }, ...(PLATFORM ? platformContextOptions(PLATFORM) : {}) })
      if (PLATFORM) await ctx.addInitScript(platformInitScript(PLATFORM))
      await ctx.route('**/office.js', (r) => r.fulfill({ contentType: 'text/javascript', body: OFFICE }))
      await ctx.addInitScript(`try { localStorage.setItem('openlex-theme', '${theme}') } catch {}`)
      const page = await ctx.newPage()
      collectPageErrors(page, errors)
      const snap = async (name) => { for (const w of widths) { await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(300); const file = `${name}__${w}x800.png`; await page.screenshot({ path: path.join(dir, file) }); report[`${tag}/${file}`] = flatten(await page.evaluate(CHECK_JS)) } console.log('[screens]', tag, name) }
      await page.goto(`http://127.0.0.1:${ENGINE_PORT}/taskpane.html`); await page.waitForTimeout(2500)
      await page.fill('#input', 'Is a two-year non-compete enforceable?'); await page.click('#send')
      const sendBtn = page.getByRole('button', { name: /Send with these hidden|Mit diesen Verdeckungen senden/ })
      if (await sendBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)) {
        await snap('w01-redaction')
        await sendBtn.click()
      }
      try {
        await page.waitForSelector('.md table', { timeout: ANSWER_TIMEOUT_MS })
      } catch {
        throw new Error(`Word answer table did not appear within ${ANSWER_TIMEOUT_MS}ms`)
      }
      await page.waitForTimeout(1000)
      await snap('w02-answer')
      await page.click('#menuBtn'); await page.waitForTimeout(300); await page.fill('#menuSearch', 'settings'); await page.keyboard.press('Enter'); await page.waitForTimeout(1200)
      await snap('w08-settings')
      report[`${tag}/settingsHeight`] = await page.evaluate(() => document.querySelector('#view-settings')?.scrollHeight || 0)
    } catch (e) {
      const msg = `${tag}: ${String(e.message).split('\n')[0]}`
      failures.push(msg); console.log('FAIL', msg)
    } finally {
      report[`${tag}/__errors`] = errors
      if (errors.length) failures.push(`${tag}: page/console errors: ${errors.slice(0, 3).join(' | ')}`)
      if (ctx) await ctx.close().catch(() => {})
      if (st) await st.stop().catch(() => {})
    }
  }
} finally {
  report.__failures = failures
  report.__meta = { quick: QUICK, platform: PLATFORM, answerTimeoutMs: ANSWER_TIMEOUT_MS }
  fs.writeFileSync(path.join(OUT, 'layout-report.json'), JSON.stringify(report, null, 1))
  await browser.close().catch(() => {})
}
if (failures.length) { console.log(`\n${failures.length} screenshot step(s) failed (see layout-report.json __failures).`); process.exit(1) }
console.log('[screens] done, no failures')
