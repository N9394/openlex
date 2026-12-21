// OPENLEX-ACTIVE-MATTER-PATH-DISPLAY-V1
import { createRequire } from 'node:module'
import path from 'node:path'
import { startStack, BRIDGE, WEB_PORT, ROOT } from './stack.mjs'
const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')

const fail = (m) => { console.log(`✗ ${m}`); process.exitCode = 1 }
const ok = (m) => console.log(`✓ ${m}`)

const shorten = (p, max = 46) => {
  if (!p || p.length <= max) return p
  const keep = Math.floor((max - 1) / 2)
  return `${p.slice(0, keep)}…${p.slice(-keep)}`
}

const st = await startStack()
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { executablePath: '/opt/google/chrome/chrome' })
try {
  // (A) active matter -> path shown equals store path.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(1500)
    const info = await page.evaluate(async (aid) => {
      const res = await fetch('/__engine/api/matters')
      const j = await res.json()
      const m = (j.matters || []).find((x) => x.id === aid)
      const el = document.querySelector('[data-testid=matter-path]')
      return { expected: m?.path || null, title: el?.getAttribute('title') || '', text: el?.textContent?.trim() || '' }
    }, st.ids.a)
    if (!info.expected) fail('A: store returned no path for active matter')
    else if (info.title !== info.expected) fail(`A: title "${info.title}" != store path "${info.expected}"`)
    else if (info.text !== shorten(info.expected)) fail(`A: shown text "${info.text}" != shortened "${shorten(info.expected)}"`)
    else ok(`A: path shown equals store path (${info.expected})`)
    await ctx.close()
  }

  // (B) no active matter -> says so.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    await ctx.addInitScript(BRIDGE(null))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(1500)
    const text = await page.locator('[data-testid=matter-path]').textContent()
    if (!/No matter path|Keine Akte/i.test(text || '')) fail(`B: expected no-matter path text, got "${text}"`)
    else ok('B: no active matter says so')
    await ctx.close()
  }

  // (C) change selector to no matter -> path line changes.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(1500)
    const before = await page.locator('[data-testid=matter-path]').getAttribute('title')
    await page.click('[data-testid=matter-button]')
    await page.waitForSelector('[role=dialog]', { timeout: 5000 })
    const noneBtn = page.locator('button', { hasText: /Ohne Akte arbeiten|Work without a matter/ })
    if (await noneBtn.count()) {
      await noneBtn.first().click()
      await page.waitForTimeout(1000)
      const after = await page.locator('[data-testid=matter-path]').getAttribute('title')
      if (before && after === before) fail('C: path did not change after switching to no matter')
      else ok('C: path changes with the selector')
    } else fail('C: no-matter button not found')
    await ctx.close()
  }
} finally {
  await browser.close()
  await st.stop()
}
if (process.exitCode) { console.log('\\nMatter path check FAILED.'); process.exit(process.exitCode) }
console.log('\\nMatter path check passed.')
