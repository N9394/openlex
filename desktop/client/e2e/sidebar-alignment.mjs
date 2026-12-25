// OPENLEX-UI-ALIGNMENT-V1
// Sidebar key rows must share one left edge and width (no 4px drift between
// matter picker block and nav items). Real client UI + real engine, stub model.
//   node e2e/sidebar-alignment.mjs
import { createRequire } from 'node:module'
import path from 'node:path'
import { startStack, BRIDGE, WEB_PORT, ROOT } from './stack.mjs'

const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')

const fail = (m) => { console.log(`✗ ${m}`); process.exitCode = 1 }
const ok = (m) => console.log(`✓ ${m}`)

const st = await startStack()
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { executablePath: '/opt/google/chrome/chrome' })
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
  await ctx.addInitScript(BRIDGE(st.ids.a))
  await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
  const page = await ctx.newPage()
  await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
  await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
  await page.waitForTimeout(1500)
  const m = await page.evaluate(() => {
    const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x:+b.x.toFixed(1), w:+b.width.toFixed(1), text:(el.textContent||'').trim().slice(0,40) } }
    const side = document.querySelector('[data-testid=app-sidebar]') || document.querySelector('aside')
    const navs = [...(side?.querySelectorAll('a')||[])].map(r).filter(Boolean)
    return {
      matterLabel: r(side?.querySelector('.uppercase')),
      matterButton: r(document.querySelector('[data-testid=matter-button]')),
      navFirst: navs[0] || null,
      navLast: navs[navs.length-1] || null,
      navXs: [...new Set(navs.map(n=>n.x))],
      navWs: [...new Set(navs.map(n=>n.w))],
    }
  })
  console.log('  measured:', JSON.stringify(m))
  const xs = [m.matterLabel?.x, m.matterButton?.x, m.navFirst?.x, m.navLast?.x].filter(x => typeof x === 'number')
  const ws = [m.matterLabel?.w, m.matterButton?.w, m.navFirst?.w, m.navLast?.w].filter(x => typeof x === 'number')
  const xOk = new Set(xs).size === 1
  const wOk = new Set(ws).size === 1
  if (!xOk) fail(`left edges misaligned: ${JSON.stringify({matterLabel:m.matterLabel?.x, matterButton:m.matterButton?.x, navFirst:m.navFirst?.x, navLast:m.navLast?.x})}`)
  else ok(`left edges aligned at x=${xs[0]}`)
  if (!wOk) fail(`widths misaligned: ${JSON.stringify({matterLabel:m.matterLabel?.w, matterButton:m.matterButton?.w, navFirst:m.navFirst?.w, navLast:m.navLast?.w})}`)
  else ok(`widths aligned at w=${ws[0]}`)
  if (m.navXs.length !== 1) fail(`nav items have mixed left edges: ${JSON.stringify(m.navXs)}`)
  else ok(`all nav items share left edge x=${m.navXs[0]}`)
  await ctx.close()
} finally {
  await browser.close()
  st.stop()
}
if (process.exitCode) { console.log('\nSidebar alignment check FAILED.'); process.exit(process.exitCode) }
console.log('\nSidebar alignment check passed.')
