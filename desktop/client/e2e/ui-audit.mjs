// Gated UI audit for the desktop client + Word pane (2026-12-13):
// at 800/1024/1366/1920 px, EN/DE, light/dark, no sideways scroll, no
// clipped text in controls, no primary target under 24 px (dense inline
// text links are reported, not failed), dialogs close on Escape, the
// suggestion chip shows a focus-visible ring when tabbed to, and the
// darwin/win32 renderer branches (⌘K vs Ctrl+K hint, Windows drag strip)
// follow navigator.platform. Page errors and console errors fail the run.
//
//   node e2e/ui-audit.mjs [--quick] [--shots DIR] [--out FILE]
// --quick (CI): EN light at 1366+800, DE light at 1366, EN dark at 1366,
// darwin+win32 platform branches at 1366, Word light at 350 px.
// Full: EN/DE in light and dark at all four widths (dialogs at
// 1366/800, plus 1920 in light), Word at
// 320/350/500 (light) and 350 (dark). One fresh fake-model stack per pass.
// Exits 1 with every failure listed; writes a JSON report next to the
// screenshots (or ./ui-audit-report.json). Needs a built client and the
// engine's dependencies. No paid calls, no real keys (fake model stack).
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { startStack, BRIDGE, WEB_PORT, ENGINE_PORT, ROOT } from './stack.mjs'
import { PLATFORMS, platformContextOptions, platformInitScript, CHECK_JS, collectPageErrors, resetChat } from './audit-lib.mjs'

const args = process.argv.slice(2)
const QUICK = args.includes('--quick')
const shotsDir = args.includes('--shots') ? path.resolve(args[args.indexOf('--shots') + 1]) : null
const outFile = args.includes('--out') ? path.resolve(args[args.indexOf('--out') + 1]) : path.join(shotsDir || '.', 'ui-audit-report.json')
const ANSWER_TIMEOUT_MS = Number(process.env.E2E_ANSWER_TIMEOUT_MS || 15000)
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true })

const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')

const failures = []
const report = { quick: QUICK, answerTimeoutMs: ANSWER_TIMEOUT_MS, passes: {}, failures }
const fail = (where, what) => { failures.push(`${where}: ${what}`); console.log(`✗ ${where}: ${what}`) }
const ok = (where, what) => console.log(`✓ ${where}: ${what}`)

async function checkAt(page, where) {
  const r = await page.evaluate(CHECK_JS)
  report.passes[where] = r
  if (r.hScroll) fail(where, 'page scrolls sideways')
  for (const t of r.tiny.filter((x) => x.kind === 'primary')) fail(where, `primary target under 24px: ${t.label} ${t.w}×${t.h}`)
  for (const c of r.clipped) fail(where, `clipped text: ${c.label} dx=${c.dx} dy=${c.dy}`)
  return r
}

async function shot(page, dir, name) {
  if (!shotsDir) return
  await page.screenshot({ path: path.join(shotsDir, dir, `${name}__${page.viewportSize()?.width}x${page.viewportSize()?.height}.png`) })
}

const mkdirShots = (dir) => { if (shotsDir) fs.mkdirSync(path.join(shotsDir, dir), { recursive: true }) }

async function openPalette(page) {
  await page.keyboard.press('Meta+k')
  const visible = await page.locator('[data-testid=palette]').waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
  if (!visible) await page.keyboard.press('Control+k')
  await page.waitForSelector('[data-testid=palette]', { timeout: 5000 })
}

async function runAppPass(browser, { tag, lang, theme, sizes, dialogSizes }) {
  mkdirShots(tag)
  const errors = []
  let ctx
  let st = null
  try {
    st = await startStack()
    ctx = await browser.newContext({ viewport: { width: sizes[0][0], height: sizes[0][1] } })
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', '${lang}'); localStorage.setItem('theme', '${theme}') } catch {}`)
    const page = await ctx.newPage()
    collectPageErrors(page, errors)
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(800)

    // Empty chat at every size.
    for (const [w, h] of sizes) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(350)
      await checkAt(page, `${tag}/empty ${w}x${h}`)
      if (w === sizes[0][0]) await shot(page, tag, '01-chat-empty')
    }

    // Focus-visible: tab to the first suggestion chip, read its indicator.
    {
      await page.setViewportSize({ width: 1366, height: 768 }); await page.waitForTimeout(300)
      let found = false
      for (let i = 0; i < 60 && !found; i++) {
        await page.keyboard.press('Tab')
        found = await page.evaluate(() => (document.activeElement?.textContent || '').trim().startsWith('›'))
      }
      if (!found) fail(`${tag}/focus`, 'never tabbed to a suggestion chip')
      else {
        const style = await page.evaluate(() => {
          const cs = getComputedStyle(document.activeElement)
          return { outline: `${cs.outlineStyle} ${cs.outlineWidth}`, shadow: cs.boxShadow }
        })
        if (!/solid|double/.test(style.outline) && style.shadow === 'none') fail(`${tag}/focus`, `suggestion chip shows no focus-visible indicator (outline=${style.outline}, boxShadow=${style.shadow})`)
        else ok(`${tag}/focus`, `chip focus indicator: outline=${style.outline} shadow=${style.shadow.slice(0, 40)}`)
      }
    }

    // Focus-visible on a sidebar nav link too (its old focus:outline-none
    // cancelled the global ring): tab to the first anchor in tab order.
    {
      await resetChat(page, WEB_PORT).catch(() => {})
      await page.setViewportSize({ width: 1366, height: 768 }); await page.waitForTimeout(300)
      let navStyle = null
      for (let i = 0; i < 25 && !navStyle; i++) {
        await page.keyboard.press('Tab')
        navStyle = await page.evaluate(() => {
          const el = document.activeElement
          if (!el || el.tagName !== 'A') return null
          const cs = getComputedStyle(el)
          return { outline: `${cs.outlineStyle} ${cs.outlineWidth}`, shadow: cs.boxShadow, text: (el.textContent || '').trim().slice(0, 30) }
        })
      }
      if (!navStyle) fail(`${tag}/focus`, 'never tabbed to a sidebar nav link')
      else if (!/solid|double/.test(navStyle.outline) && navStyle.shadow === 'none') fail(`${tag}/focus`, `nav link "${navStyle.text}" shows no focus-visible indicator (outline=${navStyle.outline}, boxShadow=${navStyle.shadow})`)
      else ok(`${tag}/focus`, `nav link focus indicator: outline=${navStyle.outline}`)
    }

    // Answer + redaction dialog: Escape cancels, second send goes through.
    await page.setViewportSize({ width: 1366, height: 768 })
    await resetChat(page, WEB_PORT).catch(() => {})
    await page.fill('[data-testid=question]', 'Is a two-year non-compete enforceable?')
    await page.keyboard.press('Enter')
    const redaction = page.locator('[data-testid=redaction-check]')
    const redAppeared = await redaction.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
    if (redAppeared) {
      await checkAt(page, `${tag}/redaction`)
      await shot(page, tag, '02-redaction')
      await page.keyboard.press('Escape')
      const gone = await redaction.waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
      if (!gone) fail(`${tag}/redaction`, 'Escape did not close the redaction dialog')
      else ok(`${tag}/redaction`, 'Escape closes the dialog')
      await page.fill('[data-testid=question]', 'Is a two-year non-compete enforceable?')
      await page.keyboard.press('Enter')
      const again = await redaction.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
      if (again) await page.click('[data-testid=redaction-send]', { timeout: 5000 })
    } else {
      fail(`${tag}/redaction`, 'redaction dialog did not appear within 5s (the fake cloud-model stack should show it)')
    }
    try {
      await page.waitForSelector('.prose-custom table', { timeout: ANSWER_TIMEOUT_MS })
      await page.waitForTimeout(600)
      await checkAt(page, `${tag}/answer`)
      await shot(page, tag, '04-chat-answer')
    } catch {
      fail(`${tag}/answer`, `answer table did not appear within ${ANSWER_TIMEOUT_MS}ms`)
    }

    // Cmd-K palette + Escape, at each dialog size.
    for (const [w, h] of dialogSizes) {
      const where = `${tag}/palette ${w}x${h}`
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(300)
      await resetChat(page, WEB_PORT).catch(() => fail(where, 'resetChat failed'))
      await openPalette(page)
      await page.waitForTimeout(500)
      // P1-1 palette a11y: footer hint, polite count live region, non-colour
      // selected-row bar; ArrowDown moves the selection.
      const pal = await page.evaluate(() => {
        const live = document.querySelector('[data-testid=palette-count]')
        const sel = document.querySelector('[data-testid=palette-item][data-selected]')
        const footer = live ? live.nextElementSibling : null
        return {
          liveText: live ? live.textContent.trim() : null,
          livePolite: live ? live.getAttribute('aria-live') : null,
          footerText: footer ? footer.textContent.trim() : null,
          selBarPx: sel ? parseFloat(getComputedStyle(sel).borderLeftWidth) : 0,
          selIndex: sel ? sel.getAttribute('data-index') : null,
        }
      })
      if (!pal.livePolite || pal.livePolite !== 'polite') fail(where, `palette live region missing/not polite: ${pal.livePolite}`)
      if (!pal.liveText || !/results|Ergebnisse|No results|Keine/.test(pal.liveText)) fail(where, `palette count not announced: ${pal.liveText}`)
      if (!pal.footerText || !/Esc/.test(pal.footerText)) fail(where, `palette footer hint missing: ${pal.footerText}`)
      if (!(pal.selBarPx >= 3)) fail(where, `selected palette row has no non-colour bar (border-left ${pal.selBarPx}px)`)
      await page.keyboard.press('ArrowDown')
      await page.waitForTimeout(200)
      const sel2 = await page.evaluate(() => document.querySelector('[data-testid=palette-item][data-selected]')?.getAttribute('data-index'))
      if (sel2 === null || sel2 === undefined) fail(where, 'ArrowDown left no palette row selected')
      else if (pal.selIndex !== null && sel2 === pal.selIndex) fail(where, `ArrowDown did not move palette selection (still ${sel2})`)
      await checkAt(page, where)
      if (w === dialogSizes[0][0]) await shot(page, tag, '03-cmd-k')
      await page.keyboard.press('Escape')
      const gone = await page.locator('[data-testid=palette]').waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
      if (!gone) fail(where, 'Escape did not close the palette')
    }

    // /data and /law dialogs + Escape; data dialog must scroll its last
    // line fully into view (no mid-line clipping at the dialog edge).
    for (const [cmd, testid, name] of [['/data', 'data-rule', '14-data-dialog'], ['/law', 'law-sections', '15-law-dialog']]) {
      for (const [w, h] of dialogSizes) {
        const where = `${tag}${cmd} ${w}x${h}`
        await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(300)
        await resetChat(page, WEB_PORT).catch(() => fail(where, 'resetChat failed'))
        await page.fill('[data-testid=question]', cmd); await page.keyboard.press('Enter')
        const opened = await page.waitForSelector(`[data-testid=${testid}]`, { timeout: 15000 }).then(() => true).catch(() => { fail(where, `${cmd} dialog did not open`); return false })
        await page.waitForTimeout(600)
        await checkAt(page, where)
        if (w === dialogSizes[0][0] || w === 800) await shot(page, tag, `${name}`)
        // P1-2 settings a11y: labelled fieldsets, named controls, helper-text
        // contrast (R4 cream-dark), and a keyboard-completed data-rule change.
        if (cmd === '/data') {
          const a11y = await page.evaluate(() => {
            const named = (el) => !!(el.getAttribute('aria-label') || el.closest('label') || (el.id && document.querySelector(`label[for="${el.id}"]`)))
            const root = document.querySelector('[data-testid=data-rule]')
            const fss = root ? [...root.querySelectorAll('fieldset')] : []
            const inputs = root ? [...root.querySelectorAll('input,select,textarea')] : []
            const lum = (r, g, b) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
            const parse = (str) => { const m = str.match(/[\d.]+/g); return m && m.length >= 3 ? [+m[0], +m[1], +m[2]] : null }
            const bgOf = (el) => { let e = el; while (e) { const bg = getComputedStyle(e).backgroundColor; if (!/^rgba\(0, 0, 0, 0\)$/.test(bg)) { const c = parse(bg); if (c) return c } e = e.parentElement } return [255, 255, 255] }
            const ratio = (a, b) => { const x = lum(...a), y = lum(...b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
            const helpers = root ? [...root.querySelectorAll('p, span')].filter((e) => (e.textContent || '').trim().length > 25 && e.getBoundingClientRect().height > 0) : []
            let minRatio = Infinity, worstText = ''
            for (const h of helpers) { const c = parse(getComputedStyle(h).color); if (c) { const r = ratio(c, bgOf(h)); if (r < minRatio) { minRatio = r; worstText = (h.textContent || '').trim().slice(0, 40) } } }
            return { fieldsets: fss.length, legendsOk: fss.filter((f) => f.querySelector('legend')?.textContent.trim()).length, unnamed: inputs.filter((i) => !named(i)).length, minRatio: isFinite(minRatio) ? Math.round(minRatio * 100) / 100 : null, worstText }
          })
          if (a11y.fieldsets < 3) fail(where, `data-rule fieldsets: ${a11y.fieldsets} < 3`)
          if (a11y.legendsOk < a11y.fieldsets) fail(where, `data-rule fieldsets without legend text: ${a11y.legendsOk}/${a11y.fieldsets}`)
          if (a11y.unnamed) fail(where, `data-rule controls without accessible name: ${a11y.unnamed}`)
          if (a11y.minRatio !== null && a11y.minRatio < 6.5) fail(where, `data-rule helper text contrast ${a11y.minRatio} < 6.5 (R4 cream-dark): "${a11y.worstText}"`)
          const modeIdx = () => page.evaluate(() => { const rs = [...document.querySelectorAll('[data-testid=data-rule] input[name=data-mode]')]; return rs.findIndex((r) => r.checked) })
          const beforeIdx = await modeIdx()
          await page.evaluate(() => { document.querySelector('[data-testid=data-rule] input[name=data-mode]:checked')?.focus() })
          await page.keyboard.press('ArrowDown')
          await page.waitForTimeout(1200)
          const afterIdx = await modeIdx()
          if (beforeIdx < 0 || afterIdx < 0 || afterIdx === beforeIdx) fail(where, `keyboard ArrowDown did not change data mode (before=${beforeIdx} after=${afterIdx})`)
        }
        if (cmd === '/law') {
          const unnamedLaw = await page.evaluate(() => {
            const named = (el) => !!(el.getAttribute('aria-label') || el.closest('label') || (el.id && document.querySelector(`label[for="${el.id}"]`)))
            const root = document.querySelector('[data-testid=law-sections]')
            if (!root) return -1
            return [...root.querySelectorAll('input,select,textarea')].filter((e) => e.getBoundingClientRect().height > 0 && !named(e)).length
          })
          if (unnamedLaw > 0) fail(where, `law dialog controls without accessible name: ${unnamedLaw}`)
        }
        if (cmd === '/data') {
          const tail = await page.evaluate(() => {
            const dialog = document.querySelector('[role=dialog]')
            const scroller = dialog && [...dialog.querySelectorAll('*')].find((e) => e.scrollHeight > e.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(e).overflowY))
            if (!dialog || !scroller) return { scrollable: false }
            scroller.scrollTop = scroller.scrollHeight
            const last = [...scroller.querySelectorAll('p,label,div')].filter((e) => e.getBoundingClientRect().height > 0).pop()
            const sr = scroller.getBoundingClientRect(), lr = last?.getBoundingClientRect()
            return { scrollable: true, lastInside: !!lr && lr.bottom <= sr.bottom + 1 && lr.top >= sr.top - 1, lastText: (last?.textContent || '').trim().slice(0, 40) }
          })
          if (tail.scrollable && !tail.lastInside) fail(where, `data dialog last line clipped at the edge: "${tail.lastText}"`)
        }
        if (opened) {
          await page.keyboard.press('Escape')
          const gone = await page.locator('[data-testid=data-rule], [data-testid=law-sections]').waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
          if (!gone) fail(where, `Escape did not close the ${cmd} dialog`)
        }
      }
    }

    // Matter picker dialog at 800 px + Escape (SmallDialog close button).
    {
      const where = `${tag}/matter 800x900`
      await page.setViewportSize({ width: 800, height: 900 }); await page.waitForTimeout(300)
      await resetChat(page, WEB_PORT).catch(() => fail(where, 'resetChat failed'))
      try {
        if (!(await page.locator('[data-testid=matter-button]').isVisible())) await page.locator('[data-testid=app-sidebar] button').first().click()
        await page.click('[data-testid=matter-button]')
        await page.waitForSelector('[role="dialog"]', { timeout: 8000 })
        await page.waitForTimeout(500)
        await checkAt(page, where)
        await shot(page, tag, '21-matter-picker')
        await page.keyboard.press('Escape')
        const gone = await page.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
        if (!gone) fail(where, 'Escape did not close the matter picker')
      } catch (e) { fail(where, `matter picker step failed: ${String(e.message).split('\n')[0]}`) }
    }

    // Settings / More / Help must not scroll sideways (first size only here;
    // layout-check.mjs covers every size).
    for (const route of ['/settings', '/more', '/help']) {
      await page.evaluate((to) => { history.pushState({}, '', to); dispatchEvent(new PopStateEvent('popstate')) }, route)
      await page.waitForTimeout(600)
      const r = await page.evaluate(CHECK_JS)
      report.passes[`${tag}${route}`] = r
      if (r.hScroll) fail(`${tag}${route}`, 'page scrolls sideways')
      for (const t of r.tiny.filter((x) => x.kind === 'primary')) fail(`${tag}${route}`, `primary target under 24px: ${t.label} ${t.w}×${t.h}`)
      if (route === '/settings') {
        await shot(page, tag, '30-settings')
        for (const row of ['settings-language', 'settings-appearance']) {
          const clicked = await page.evaluate((id) => { const el = document.querySelector(`[data-testid=${id}]`); if (!el) return false; el.click(); return true }, row)
          if (!clicked) fail(`${tag}${route}`, `settings row ${row} missing`)
          await page.waitForTimeout(500)
          const labelledGroups = await page.evaluate(() => [...document.querySelectorAll('[role=group][aria-labelledby]')].filter((g) => { const id = g.getAttribute('aria-labelledby'); return id && document.getElementById(id)?.textContent.trim() }).length)
          if (!(labelledGroups >= 2)) fail(`${tag}${route}`, `settings panel ${row}: labelled groups ${labelledGroups} < 2`)
          await page.keyboard.press('Escape')
          await page.waitForTimeout(400)
        }
      }
    }
    if (errors.length) fail(tag, `page/console errors: ${errors.slice(0, 3).join(' | ')}`)
    report.passes[`${tag}/__errors`] = errors
  } catch (e) {
    fail(tag, `pass crashed: ${String(e.message).split('\n')[0]}`)
  } finally {
    if (ctx) await ctx.close().catch(() => {})
    if (st) await st.stop().catch(() => {})
  }
}

async function runPlatformPass(browser, st, platformId) {
  const tag = `platform-${platformId}`
  mkdirShots(tag)
  const errors = []
  let ctx
  try {
    ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, ...platformContextOptions(platformId) })
    await ctx.addInitScript(platformInitScript(platformId))
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'en'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    collectPageErrors(page, errors)
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(800)
    const plat = await page.evaluate(() => navigator.platform || '')
    const expectMac = PLATFORMS[platformId].platform.startsWith('Mac')
    if (expectMac ? !/Mac/i.test(plat) : !new RegExp(platformId === 'win32' ? 'Win' : 'Linux').test(plat)) fail(tag, `navigator.platform is "${plat}", emulation did not pin it`)
    const chatText = await page.evaluate(() => document.body.innerText)
    if (expectMac ? !chatText.includes('⌘K') : !chatText.includes('Ctrl+K')) fail(tag, `chat hint does not show ${expectMac ? '⌘K' : 'Ctrl+K'} for ${platformId}`)
    else ok(tag, `chat ⌘/Ctrl hint follows platform (${plat})`)
    await page.evaluate(() => { history.pushState({}, '', '/help'); dispatchEvent(new PopStateEvent('popstate')) })
    await page.waitForTimeout(700)
    const text = await page.evaluate(() => document.body.innerText)
    if (expectMac ? !text.includes('⌘K') : !text.includes('Ctrl+K')) fail(tag, `help hint does not show ${expectMac ? '⌘K' : 'Ctrl+K'} for ${platformId}`)
    else ok(tag, `⌘/Ctrl hint follows platform (${plat})`)
    await page.evaluate(() => { history.pushState({}, '', '/research'); dispatchEvent(new PopStateEvent('popstate')) })
    await page.waitForSelector('[data-testid=question]', { timeout: 15000 })
    await page.waitForTimeout(500)
    const dragOnChat = await page.evaluate(() => [...document.querySelectorAll('*')].some((e) => (e.style && e.style.webkitAppRegion === 'drag')))
    if (platformId === 'win32' && !dragOnChat) fail(tag, 'Windows title-bar drag strip missing on win32 emulation')
    if (platformId !== 'win32' && dragOnChat) fail(tag, `drag strip present on ${platformId} emulation (win32 only)`)
    if (platformId === 'win32' && dragOnChat) ok(tag, 'Windows drag strip present')
    if (platformId === 'darwin' && !dragOnChat) ok(tag, 'no drag strip on darwin (hiddenInset is Electron-side, manual checklist)')
    await checkAt(page, `${tag}/chat`)
    await shot(page, tag, 'platform-chat')
    if (errors.length) fail(tag, `page/console errors: ${errors.slice(0, 3).join(' | ')}`)
  } catch (e) {
    fail(tag, `pass crashed: ${String(e.message).split('\n')[0]}`)
  } finally {
    if (ctx) await ctx.close().catch(() => {})
  }
}

// The Word pane, served by the engine, with the stand-in office.js from
// screens.mjs. Runs on its own fresh stack, always (even if an app pass
// failed): the answer step dismisses the redaction card by its button text.
const OFFICE = `
window.Office = { HostType: { Word: 'Word' }, EventType: { DocumentSelectionChanged: 'sel', OfficeThemeChanged: 'theme' }, CoercionType: { Text: 'text' }, AsyncResultStatus: { Succeeded: 'succeeded' },
  context: { officeTheme: null, requirements: { isSetSupported: () => true }, document: { addHandlerAsync: () => {}, getSelectedDataAsync: (t, cb) => cb && cb({ status: 'succeeded', value: '' }) } },
  onReady: (cb) => { setTimeout(() => cb({ host: 'Word' }), 50); return Promise.resolve({ host: 'Word' }) } }
window.Word = { run: async (fn) => fn({ document: { body: { text: 'SERVICE AGREEMENT', load() {}, paragraphs: { items: [{ text: 'SERVICE AGREEMENT', styleBuiltIn: 'Title', load() {} }], load() {} } } }, sync: async () => {} }) }`

async function runWordPass(browser) {
  let st = null
  const errors = []
  try {
    st = await startStack()
    for (const [tag, theme, widths] of [['word-light', 'light', QUICK ? [350] : [320, 350, 500]], ['word-dark', 'dark', [350]]]) {
      mkdirShots(tag)
      let ctx
      try {
        ctx = await browser.newContext({ viewport: { width: widths[0], height: 800 }, ...platformContextOptions(process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux') })
        await ctx.route('**/office.js', (r) => r.fulfill({ contentType: 'text/javascript', body: OFFICE }))
        await ctx.addInitScript(platformInitScript(process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux'))
        await ctx.addInitScript(`try { localStorage.setItem('openlex-theme', '${theme}') } catch {}`)
        const page = await ctx.newPage()
        collectPageErrors(page, errors)
        await page.goto(`http://127.0.0.1:${ENGINE_PORT}/taskpane.html`)
        await page.waitForTimeout(2500)
        const cmdHint = await page.evaluate(() => document.querySelector('#cmdHint')?.textContent || '')
        const wantHint = process.platform === 'darwin' ? '⌘K' : 'Ctrl+K'
        if (!cmdHint.includes(wantHint)) fail(`${tag}/platform`, `Word pane cmd hint "${cmdHint}" does not show ${wantHint} on ${process.platform}`)
        await page.fill('#input', 'Is a two-year non-compete enforceable?')
        await page.click('#send')
        const sendBtn = page.getByRole('button', { name: /Send with these hidden|Mit diesen Verdeckungen senden/ })
        if (await sendBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)) {
          await checkAt(page, `${tag}/redaction-card`)
          await sendBtn.click()
        }
        try {
          await page.waitForSelector('.md table', { timeout: ANSWER_TIMEOUT_MS })
        } catch {
          fail(`${tag}/answer`, `Word answer table did not appear within ${ANSWER_TIMEOUT_MS}ms`)
        }
        await page.waitForTimeout(800)
        for (const w of widths) {
          await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(350)
          await checkAt(page, `${tag}/answer ${w}x800`)
          await shot(page, tag, 'w02-answer')
        }
        await page.click('#menuBtn'); await page.waitForTimeout(400)
        await page.fill('#menuSearch', 'settings'); await page.keyboard.press('Enter'); await page.waitForTimeout(1200)
        await checkAt(page, `${tag}/settings`)
        await shot(page, tag, 'w08-settings')
        report.passes[`${tag}/settingsHeight`] = await page.evaluate(() => document.querySelector('#view-settings')?.scrollHeight || 0)
        await page.keyboard.press('Escape'); await page.waitForTimeout(300)
      } catch (e) {
        fail(tag, `pass crashed: ${String(e.message).split('\n')[0]}`)
      } finally {
        if (ctx) await ctx.close().catch(() => {})
      }
    }
    if (errors.length) fail('word', `page/console errors: ${errors.slice(0, 3).join(' | ')}`)
  } catch (e) {
    fail('word', `stack start failed: ${String(e.message).split('\n')[0]}`)
  } finally {
    if (st) await st.stop().catch(() => {})
  }
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
try {
  const ALL = [[1366, 768], [1024, 768], [800, 900], [1920, 1080]]
  const passes = QUICK
    ? [
        { tag: 'app-en-light', lang: 'en', theme: 'light', sizes: [[1366, 768], [800, 900]], dialogSizes: [[1366, 768], [800, 900]] },
        { tag: 'app-de-light', lang: 'de', theme: 'light', sizes: [[1366, 768]], dialogSizes: [[800, 900]] },
        { tag: 'app-en-dark', lang: 'en', theme: 'dark', sizes: [[1366, 768]], dialogSizes: [[1366, 768]] },
      ]
    : [
        { tag: 'app-en-light', lang: 'en', theme: 'light', sizes: ALL, dialogSizes: [[1366, 768], [800, 900], [1920, 1080]] },
        { tag: 'app-de-light', lang: 'de', theme: 'light', sizes: ALL, dialogSizes: [[1366, 768], [800, 900], [1920, 1080]] },
        { tag: 'app-en-dark', lang: 'en', theme: 'dark', sizes: ALL, dialogSizes: [[1366, 768], [800, 900]] },
        { tag: 'app-de-dark', lang: 'de', theme: 'dark', sizes: ALL, dialogSizes: [[1366, 768], [800, 900]] },
      ]
  for (const pass of passes) {
    await runAppPass(browser, pass)
    // Platform branches get their own fresh stack each, after the first
    // app pass, so a stack failure cannot skip the remaining passes.
    if (pass === passes[0]) {
      for (const pid of ['darwin', 'win32']) {
        let pst = null
        try { pst = await startStack(); await runPlatformPass(browser, pst, pid) }
        catch (e) { fail(`platform-${pid}`, `stack start failed: ${String(e.message).split('\n')[0]}`) }
        finally { if (pst) await pst.stop().catch(() => {}) }
      }
    }
  }
  await runWordPass(browser)
} finally {
  await browser.close().catch(() => {})
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(report, null, 1))
  console.log(`\nui-audit report: ${outFile}`)
}
if (failures.length) { console.log(`\n${failures.length} UI audit problem(s).`); process.exit(1) }
console.log('\nUI audit passed.')
