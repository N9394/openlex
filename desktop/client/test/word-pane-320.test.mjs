// Word pane 320px pass (P1-4, playbook §4/§3.7): source-level pins for the
// taskpane.css hit-target heights, the wrapping data line (status word +
// symbol stays readable at 320px), the mainrow nowrap, and the retained
// focus-visible / reduced-motion rules. Live-DOM equivalents (overflow,
// measured target sizes, Tab order, 320+450px screenshots light+dark) run
// in e2e/ui-audit.mjs runWordPass.
//
//   node --test test/word-pane-320.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const repoRoot = path.join(root, '..', '..')
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

const css = read('add-in/taskpane.css')
const html = read('add-in/taskpane.html')

// Extract the declaration block of the rule whose selector is exactly `sel`
// (anchored at a rule start so `.err-details summary` cannot shadow `summary`).
const block = (sel) => {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = css.match(new RegExp('(^|\\n|})\\s*' + esc + '\\s*\\{([^}]*)\\}'))
  return m ? m[2] : ''
}

test('every interactive text control class carries a >=24px hit target', () => {
  for (const sel of ['summary', '.dl-link', '.hint-act', '.link', '.app-pill', 'label.row', 'input[type="date"]', '.rec-filters .rec-left']) {
    const b = block(sel)
    assert.ok(b, `${sel} rule exists`)
    assert.match(b, /min-height:\s*24px/, `${sel} min-height 24px`)
    assert.ok(!/max-height\s*:/.test(b), `${sel} has no max-height cap undercutting the floor`)
    // exactly one anchored rule per pinned selector, so a later duplicate
    // cannot silently override the floor the first-match block() read
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const all = css.match(new RegExp('(^|\\n|})\\s*' + esc + '\\s*\\{', 'g')) || []
    assert.equal(all.length, 1, `${sel} defined exactly once (found ${all.length})`)
  }
})

test('data line wraps instead of squeezing the record link at 320px', () => {
  assert.match(block('.dataline'), /flex-wrap:\s*wrap/)
  // status stays word + symbol (never colour alone): symbol, words, AI badge
  assert.match(html, /class="dl-sym"[^>]*>✓</)
  assert.match(html, /class="dl-text">Nothing has left this computer</)
  assert.match(html, /id="aiBadge"/)
  assert.match(html, /id="statusDot"/)
  assert.match(html, /id="statusText"/)
})

test('primary row does not break its label across lines at 320px, but can wrap whole buttons', () => {
  assert.match(block('.mainrow .btn'), /white-space:\s*nowrap/)
  assert.match(block('.mainrow'), /flex-wrap:\s*wrap/, 'a longer label wraps the row instead of overflowing')
})

test('native controls follow the pane theme (date picker legibility)', () => {
  assert.match(css, /:root \{[^}]*color-scheme:\s*dark/)
  assert.match(css, /\[data-theme="light"\] \{[^}]*color-scheme:\s*light/)
})

test('focus-visible and reduced-motion rules are retained', () => {
  assert.match(block(':focus-visible'), /outline:\s*2px solid var\(--focus\)/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*animation: none !important/)
  // no new palette: hex colours live only in the two token blocks at the top
  const head = css.slice(0, css.indexOf('[data-theme="light"]'))
  const light = css.slice(css.indexOf('[data-theme="light"]'), css.indexOf('}\n\n* {'))
  const rest = css.slice(css.indexOf('}\n\n* {'))
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(rest), 'no hex colour outside the token blocks')
  assert.ok(head && light, 'token blocks found')
})
