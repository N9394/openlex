// Shared helpers for the UI audit harnesses (screens.mjs, ui-audit.mjs,
// layout-check.mjs): platform emulation for the renderer's darwin/win32
// branches, the tiny-target / clipping check, and the answer-step helper
// (dismiss the redaction dialog first, then wait — with a short, clear
// timeout — for the answer table).
//
// Platform branches in the renderer (measured in the source, 2026-12-13):
//   - isMac hints: Help.tsx, ChatCommands.tsx, Dashboard.tsx and the Word
//     pane (add-in/taskpane.js) show "⌘K" on Mac, "Ctrl+K" elsewhere, based
//     on navigator.platform || navigator.userAgent.
//   - Windows title-bar drag strip: Layout.tsx renders a 32 px
//     -webkit-app-region:drag strip when window.lexvault.isElectron and
//     /win/i.test(navigator.platform). macOS uses hiddenInset instead
//     (Electron main, titleBarStyle) — not testable in a plain browser.
//
// A "primary" tiny target is any visible button/link/control under 24 px
// in either dimension that is not a dense inline text link. Inline text
// links (underlined, or anchors inside prose) are kept as they are by
// owner direction and are reported with kind "inline" instead of failing.
// input[type=range] is excluded: its 16 px rect is the slider track, not
// its hit area (Polar audit, 2026-12-13).

export const PLATFORMS = {
  darwin: {
    platform: 'MacIntel',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  win32: {
    platform: 'Win32',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  linux: {
    platform: 'Linux x86_64',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
}

/** Playwright context options for a platform emulation (userAgent + locale). */
export function platformContextOptions(id) {
  const p = PLATFORMS[id]
  if (!p) throw new Error(`unknown platform emulation: ${id} (want darwin|win32|linux)`)
  return { userAgent: p.userAgent }
}

/** Init script pinning navigator.platform (userAgent alone does not set it
 *  reliably in headless Chromium, and Layout.tsx tests navigator.platform). */
export function platformInitScript(id) {
  const p = PLATFORMS[id]
  if (!p) throw new Error(`unknown platform emulation: ${id} (want darwin|win32|linux)`)
  return `try { Object.defineProperty(navigator, 'platform', { get: () => ${JSON.stringify(p.platform)}, configurable: true }) } catch {}`
}

// The in-page check, as a string so screens.mjs / ui-audit.mjs share it.
// Returns { hScroll, tiny: [{label,w,h,kind}], clipped: [{label,dx,dy}] }.
export const CHECK_JS = `(() => {
  const labelOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim().replace(/\\s+/g, ' ')).slice(0, 44)
  const tiny = []
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea')) {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none' || el.type === 'file' || el.type === 'range' || el.classList.contains('sr-only')) continue
    if (!(el.matches('input[type=checkbox],input[type=radio]') && el.closest('label')) && (r.width < 24 || r.height < 24)) {
      const inline = /underline/.test(cs.textDecorationLine || '') || el.classList.contains('underline')
        || (el.tagName === 'A' && !!el.closest('.prose-custom, .prose-custom-xs, p'))
      tiny.push({ label: el.tagName.toLowerCase() + ':"' + labelOf(el) + '"', w: Math.round(r.width), h: Math.round(r.height), kind: inline ? 'inline' : 'primary' })
    }
  }
  const clipped = []
  for (const el of document.querySelectorAll('button, a[href], input:not([type=range]):not([type=hidden]), select, label, h1, h2, h3, h4')) {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none' || el.classList.contains('sr-only')) continue
    if (cs.textOverflow === 'ellipsis' || el.classList.contains('truncate') || el.classList.contains('line-clamp-2') || el.classList.contains('line-clamp-3') || el.classList.contains('line-clamp-4')) continue
    const dx = el.scrollWidth - el.clientWidth, dy = el.scrollHeight - el.clientHeight
    const tag = el.tagName.toLowerCase()
    if (dx > 4 && cs.overflowX === 'hidden') clipped.push({ label: tag + ':"' + labelOf(el) + '"', dx, dy: 0 })
    else if (dy > 4 && cs.overflowY === 'hidden' && ['button', 'a', 'label', 'h1', 'h2', 'h3', 'h4', 'input', 'select'].includes(tag)) clipped.push({ label: tag + ':"' + labelOf(el) + '"', dx: 0, dy })
  }
  const seen = new Set()
  return {
    hScroll: document.documentElement.scrollWidth > innerWidth + 1,
    tiny: tiny.filter((t) => { const k = t.label + t.w + 'x' + t.h + t.kind; if (seen.has(k)) return false; seen.add(k); return true }),
    clipped: clipped.filter((t) => { const k = t.label + t.dx + ',' + t.dy; if (seen.has(k)) return false; seen.add(k); return true }),
  }
})()`

/** Collect pageerror / console-error events on a page into `sink` (array of strings).
 *  One known intentional 404 is filtered: the Word pane probes
 *  /api/matters/overview?id=__probe__ on load and treats the engine's own
 *  404 for the unknown matter as "endpoint absent" (add-in/taskpane.js
 *  probeCapabilities) — the browser console error for that probe is by
 *  design, not a page defect. Everything else still fails the audit. */
export function collectPageErrors(page, sink) {
  page.on('pageerror', (e) => sink.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const url = m.location()?.url || ''
    if (url.includes('/api/matters/overview?id=__probe__')) return
    sink.push(`console: ${m.text()}`)
  })
}

/** Answer step: sending shows the redaction dialog first (cloud model). Dismiss
 *  it ("Send with these hidden"), then wait for the answer table. The wait is
 *  short and the failure names the timeout, so a broken answer step fails in
 *  seconds instead of burning 60 s per pass. */
export async function dismissRedactionAndWaitForAnswer(page, { answerTimeoutMs = 15000 } = {}) {
  const dialog = page.locator('[data-testid=redaction-check]')
  const appeared = await dialog.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
  if (appeared) {
    await page.click('[data-testid=redaction-send]', { timeout: 5000 })
  }
  try {
    await page.waitForSelector('.prose-custom table', { timeout: answerTimeoutMs })
  } catch {
    throw new Error(`answer table did not appear within ${answerTimeoutMs}ms${appeared ? ' after dismissing the redaction dialog' : ' (no redaction dialog appeared either)'}`)
  }
  await page.waitForTimeout(800)
}

/** Reset the chat page (fresh navigation) so a failed step cannot leak its
 *  composer/dialog state into the next step. Safe on a closed page: throws. */
export async function resetChat(page, webPort) {
  await page.goto(`http://127.0.0.1:${webPort}/research`)
  await page.waitForSelector('[data-testid=question]', { timeout: 15000 })
  await page.waitForTimeout(600)
}
