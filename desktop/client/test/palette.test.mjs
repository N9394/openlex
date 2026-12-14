// Command palette a11y contract (P1-1): footer hint wording, polite live
// region announcing the result count, and a non-colour selected-row
// indicator (accent bar). Source-level pins because the client test runner
// has no DOM harness; the live-DOM equivalents run in e2e/ui-audit.mjs.
//
//   node --test test/palette.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const tsx = fs.readFileSync(path.join(root, 'src/components/CommandPalette.tsx'), 'utf8')
const en = JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales/en.json'), 'utf8'))
const de = JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales/de.json'), 'utf8'))

test('footer hint says move / Enter open / Esc close (EN) and mirrors in DE', () => {
  assert.match(tsx, /palette\.keys', '↑↓ move · Enter open · Esc close'/)
  assert.equal(en.palette.keys, '↑↓ move · Enter open · Esc close')
  assert.equal(de.palette.keys, '↑↓ bewegen · Enter öffnen · Esc schließen')
})

test('polite live region announces the result count', () => {
  assert.match(tsx, /aria-live="polite"[^>]*data-testid="palette-count"/)
  assert.match(tsx, /results\.length \? t\('palette\.count'/)
  assert.equal(en.palette.count, '{{count}} results')
  assert.equal(de.palette.count, '{{count}} Ergebnisse')
})

test('selected row carries a non-colour accent bar, not colour alone', () => {
  assert.match(tsx, /border-l-\[3px\]/)
  assert.match(tsx, /i === selected \? 'bg-accent\/10 border-accent'/)
  assert.match(tsx, /data-selected=\{i === selected \|\| undefined\}/)
})
