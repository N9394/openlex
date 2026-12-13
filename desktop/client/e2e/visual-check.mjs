// Visual regression for the five main screens + the command palette
// (docs/DESIGN-SYSTEM.md): screenshots at 1366x768 (plus 800x900 for the
// empty chat) diffed against committed baselines in e2e/baselines/.
//
//   node e2e/visual-check.mjs            compare, exit 1 beyond tolerance
//   node e2e/visual-check.mjs --update   rewrite the baselines from this run
//
// Tolerance: pixelmatch threshold 0.1 per pixel; a screen fails when more
// than 0.1% of its pixels differ. Same-build re-renders measure 0. Baselines
// are Linux/Chromium renders from the pinned ubuntu-24.04 CI image (no
// webfonts — fontconfig fallbacks come with the image, so the runner is
// pinned in ci.yml) — CI diffs on the Linux job only (client-layout);
// macOS/Windows upload ui-audit screenshots without diffing because font
// rendering differs per OS and would flake. Current shots and diff images
// land in e2e/visual-out/ (uploaded as a CI artifact). Fake model, no network.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack, BRIDGE, WEB_PORT, ROOT } from './stack.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASELINES = path.join(HERE, 'baselines')
const OUT = path.join(HERE, 'visual-out')
const UPDATE = process.argv.includes('--update')
fs.mkdirSync(OUT, { recursive: true })
fs.mkdirSync(BASELINES, { recursive: true })

const require = createRequire(path.join(ROOT, 'sidecar', 'package.json'))
const { chromium } = require('playwright-core')
const { docxBuffer } = require(path.join(ROOT, 'sidecar', 'src', 'docx_write.js'))
const crequire = createRequire(path.join(ROOT, 'desktop', 'client', 'package.json'))
const { PNG } = crequire('pngjs')
const pixelmatchMod = crequire('pixelmatch')
const pixelmatch = pixelmatchMod.default || pixelmatchMod

const MAX_DIFF_RATIO = 0.001 // 0.1% of pixels, on top of pixelmatch's own threshold

const CONTRACT = [
  { text: 'SERVICE AGREEMENT', style: 'Title' },
  { text: 'between Alpha GmbH and Beta AG' },
  { text: '§ 1 Payment' },
  { text: 'The customer pays the agreed fee monthly in advance.' },
  { text: '§ 2 Termination' },
  { text: 'Either party may terminate with three months notice to the end of a quarter.' },
]

const answer = (prompt) => {
  if (prompt.includes('Analyse this document')) {
    return JSON.stringify({ summary: { type: 'Service agreement', what: 'Monthly services against a monthly fee, terminable quarterly.', parties: [{ name: 'Alpha GmbH', role: 'Provider' }, { name: 'Beta AG', role: 'Customer' }], purpose: 'Ongoing services', key_points: ['Monthly fee in advance', 'Termination quarterly with three months notice'], governing_law: 'not stated' }, key_terms: [], dates: [], obligations: [], risks: [], clauses: [], glossary: [] })
  }
  if (/CHECK THE SUGGESTED FIXES|"verdict"/.test(prompt)) return '[]'
  return '**Short answer:** under the terms shown, the fee is due monthly in advance.\n\n| Point | Assessment |\n|---|---|\n| Payment | monthly in advance |\n| Termination | quarterly, three months notice |'
}

const failures = []
const results = []
function compare(name, file) {
  const shotPath = path.join(OUT, file)
  const basePath = path.join(BASELINES, file)
  if (UPDATE) {
    fs.copyFileSync(shotPath, basePath)
    results.push(`${name}: baseline updated`)
    return
  }
  if (!fs.existsSync(basePath)) {
    failures.push(`${name}: baseline missing (${file}) — run with --update on Linux and commit e2e/baselines/`)
    return
  }
  const a = PNG.sync.read(fs.readFileSync(basePath))
  const b = PNG.sync.read(fs.readFileSync(shotPath))
  if (a.width !== b.width || a.height !== b.height) {
    failures.push(`${name}: size changed ${a.width}x${a.height} -> ${b.width}x${b.height}`)
    return
  }
  const diff = new PNG({ width: a.width, height: a.height })
  const changed = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 })
  const ratio = changed / (a.width * a.height)
  fs.writeFileSync(path.join(OUT, file.replace('.png', '.diff.png')), PNG.sync.write(diff))
  if (ratio > MAX_DIFF_RATIO) failures.push(`${name}: ${(ratio * 100).toFixed(3)}% pixels differ (limit ${MAX_DIFF_RATIO * 100}%)`)
  results.push(`${name}: ${(ratio * 100).toFixed(4)}% pixels differ`)
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const st = await startStack({ answer })
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  await ctx.addInitScript(BRIDGE(st.ids.a))
  await ctx.addInitScript(`try { localStorage.setItem('lexvault-ui-lang', 'en'); localStorage.setItem('theme', 'light') } catch {}`)
  // Freeze animation/transition state at its end position: screenshots must
  // be a pure function of layout and tokens, not of when the shutter fell.
  await ctx.addInitScript(() => {
    const kill = () => {
      const s = document.createElement('style')
      s.textContent = '*,*::before,*::after{animation-duration:0ms!important;animation-delay:0ms!important;transition-duration:0ms!important}'
      ;(document.head || document.documentElement).appendChild(s)
    }
    if (document.head) kill(); else document.addEventListener('DOMContentLoaded', kill, { once: true })
  })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })

  const settle = async (ms = 700) => { await page.evaluate(() => document.fonts?.ready).catch(() => {}); await page.waitForTimeout(ms) }
  const shot = async (name, file) => { await settle(); await page.screenshot({ path: path.join(OUT, file) }); compare(name, file); console.log('[visual]', name, file) }
  const step = async (name, fn) => { try { await fn() } catch (e) { failures.push(`${name}: ${String(e.message).split('\n')[0]}`); console.log('FAIL', name, String(e.message).split('\n')[0]) } }
  const go = async (to) => { await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')) }, to); await settle(900) }

  await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
  await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
  await step('research-empty', async () => {
    await shot('research-empty', '01-research-empty__1366x768.png')
    await page.setViewportSize({ width: 800, height: 900 })
    await shot('research-empty-800', '01-research-empty__800x900.png')
    await page.setViewportSize({ width: 1366, height: 768 })
  })
  await step('research-answer', async () => {
    await page.fill('[data-testid=question]', 'When is the fee due?')
    await page.keyboard.press('Enter')
    const red = page.locator('[data-testid=redaction-check]')
    if (await red.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) await page.click('[data-testid=redaction-send]')
    await page.waitForSelector('.prose-custom table', { timeout: 20000 })
    await shot('research-answer', '02-research-answer__1366x768.png')
  })
  await step('palette', async () => {
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.keyboard.press('Meta+k')
    if (!(await page.locator('[data-testid=palette]').waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false))) await page.keyboard.press('Control+k')
    await page.waitForSelector('[data-testid=palette-input]', { timeout: 5000 })
    await page.fill('[data-testid=palette-input]', '/')
    await shot('palette-dialog', '03-palette-dialog__1366x768.png')
    await page.keyboard.press('Escape')
  })
  await step('document-analysis', async () => {
    await page.goto(`http://127.0.0.1:${WEB_PORT}/research`)
    await page.waitForSelector('[data-testid=question]', { timeout: 30000 })
    await page.setInputFiles('[data-testid=attach-input]', { name: 'Service Agreement.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: docxBuffer(CONTRACT) })
    await page.waitForSelector('[data-testid=attachments]', { timeout: 30000 })
    await page.waitForTimeout(800)
    await page.fill('[data-testid=question]', '/analyse')
    await page.keyboard.press('Enter')
    const red = page.locator('[data-testid=redaction-check]')
    if (await red.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)) await page.click('[data-testid=redaction-send]', { timeout: 5000 })
    await page.waitForSelector('[data-testid=analysis-card]', { timeout: 30000 })
    // Pin the chat scroll to the bottom: the auto-scroll races the shutter
    // (measured 4.9% pixel diff from scroll position alone, 2026-12-14).
    await page.evaluate(() => {
      const els = [...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(e).overflowY))
      const c = els.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
      if (c) c.scrollTop = c.scrollHeight
    })
    await page.waitForTimeout(500)
    await shot('document-analysis', '04-document-analysis__1366x768.png')
  })
  await step('review-grid', async () => { await go('/grid'); await shot('review-grid', '05-review-grid__1366x768.png') })
  await step('matter-home', async () => { await go('/hub'); await shot('matter-home', '06-matter-home__1366x768.png') })
  await step('settings', async () => { await go('/settings'); await shot('settings', '07-settings__1366x768.png') })
  if (errors.length) failures.push(`page/console errors: ${errors.slice(0, 3).join(' | ')}`)
} finally {
  await browser.close().catch(() => {})
  await st.stop().catch(() => {})
}
for (const r of results) console.log(r)
if (failures.length) { console.log(`\n${failures.length} visual problem(s):`); for (const f of failures) console.log(`  ${f}`); process.exit(1) }
console.log(UPDATE ? '\nbaselines updated — review the diff before committing.' : '\nvisual check passed.')
