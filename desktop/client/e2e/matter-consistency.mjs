// Repro + regression for OPENLEX-MATTER-SELECTOR-CONSISTENCY-V1.
// The matter selector (sidebar) and the conversation header must agree on the
// active matter. Two cases:
//  (A) active matter exists -> selector and header show the same matter name.
//  (B) no active matter -> BOTH show the "no matter" label (never a stale name).
// Case (B) also covers the stale-localStorage drift: when the engine has no
// active matter but localStorage remembers an old id, the selector must NOT
// resurrect it (that made the surfaces disagree).
//
// Real client UI, real engine, stub model (stack.mjs). No paid calls.
//   node e2e/matter-consistency.mjs
import { createRequire } from 'node:module'
import path from 'node:path'
import { startStack, BRIDGE, WEB_PORT, ROOT } from './stack.mjs'

const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')

const fail = (m) => { console.log(`✗ ${m}`); process.exitCode = 1 }
const ok = (m) => console.log(`✓ ${m}`)

async function readState(page) {
  return page.evaluate(() => {
    const sel = document.querySelector('[data-testid=matter-button]')?.textContent?.trim() || ''
    // Prefer stable testid; fall back to the header h1 truncate span (pre-fix).
    const hdrEl = document.querySelector('[data-testid=chat-matter-title]')
      || document.querySelector('.min-h-\\[64px\\] h1 span.truncate')
    const hdr = hdrEl?.textContent?.trim() || ''
    return { selector: sel, header: hdr }
  })
}

function assertAgree(label, s, { expectNoMatter, expectName }) {
  const selNo = /Keine Akte|No matter/i.test(s.selector)
  const hdrNo = /Keine Akte|No matter|Schnelle Frage|Quick question/i.test(s.header)
  if (expectNoMatter) {
    if (!selNo) fail(`${label}: selector should show no-matter but shows "${s.selector}"`)
    if (!hdrNo) fail(`${label}: header should show no-matter but shows "${s.header}"`)
    if (selNo && hdrNo) ok(`${label}: selector and header both show no matter`)
    return
  }
  if (expectName) {
    if (!s.selector.includes(expectName)) fail(`${label}: selector missing "${expectName}" (got "${s.selector}")`)
    if (!s.header.includes(expectName)) fail(`${label}: header missing "${expectName}" (got "${s.header}")`)
    if (s.selector.includes(expectName) && s.header.includes(expectName)) ok(`${label}: selector and header agree on "${expectName}"`)
  }
}

const st = await startStack()
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { executablePath: '/opt/google/chrome/chrome' })
try {
  // (A) active matter set -> both surfaces show it.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(1500)
    const s = await readState(page)
    console.log('  A initial:', JSON.stringify(s))
    assertAgree('A/active', s, { expectName: 'Alpine share deal' })
    await ctx.close()
  }

  // (B) no active matter + stale localStorage lastMatterId -> both show no matter.
  // Before the fix, useMatters resurrected the stale id and the selector showed
  // the matter name while the engine/header state disagreed.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    // bridge reports no active matter
    await ctx.addInitScript(BRIDGE(null))
    // but localStorage remembers a stale matter id (the drift source)
    await ctx.addInitScript(`try { localStorage.setItem('openlex:lastMatterId', ${JSON.stringify(st.ids.a)}); localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(2000)
    const s = await readState(page)
    console.log('  B stale-localStorage:', JSON.stringify(s))
    assertAgree('B/stale-localStorage', s, { expectNoMatter: true })
    await ctx.close()
  }

  // (C) choose "no matter" in the selector -> both surfaces switch to no matter.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } })
    await ctx.addInitScript(BRIDGE(st.ids.a))
    await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'de'); localStorage.setItem('theme', 'light') } catch {}`)
    const page = await ctx.newPage()
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.waitForTimeout(1500)
    const before = await readState(page)
    console.log('  C before:', JSON.stringify(before))
    assertAgree('C/before', before, { expectName: 'Alpine share deal' })
    await page.click('[data-testid=matter-button]')
    await page.waitForSelector('[role=dialog]', { timeout: 5000 })
    const noneBtn = page.locator('button', { hasText: /Ohne Akte arbeiten|Work without a matter/ })
    if (await noneBtn.count() === 0) fail('C: no-matter button not found in picker')
    else {
      await noneBtn.first().click()
      await page.waitForTimeout(1500)
      const after = await readState(page)
      console.log('  C after no-matter:', JSON.stringify(after))
      assertAgree('C/after-no-matter', after, { expectNoMatter: true })
    }
    await ctx.close()
  }
} finally {
  await browser.close()
  st.stop()
}
if (process.exitCode) { console.log('\nMatter consistency check FAILED.'); process.exit(process.exitCode) }
console.log('\nMatter consistency check passed.')
