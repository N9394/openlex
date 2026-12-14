// Desktop reduced motion (P2-1, playbook §4): source-level pins for the
// `@media (prefers-reduced-motion: reduce)` block in index.css — blanket
// stop for decorative animation/transition (mirroring the Word pane), with
// the loading spinner slowed instead of stilled. Live equivalents (computed
// styles under emulated reduced motion, palette screenshot) run in
// e2e/ui-audit.mjs.
//
//   node --test test/reduced-motion.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const repoRoot = path.join(root, '..', '..')
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

const css = read('desktop/client/src/index.css')

const mediaBlock = () => {
  const i = css.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(i >= 0, 'reduced-motion media block exists')
  return css.slice(i)
}

test('blanket stop mirrors the Word pane pattern', () => {
  const block = mediaBlock()
  // the trio pinned inside the blanket rule itself, not anywhere in the file
  const blanket = block.match(/\*,\s*\*::before,\s*\*::after\s*\{([^}]*)\}/)
  assert.ok(blanket, 'blanket rule exists inside the media block')
  assert.match(blanket[1], /animation:\s*none !important/)
  assert.match(blanket[1], /transition:\s*none !important/)
  assert.match(blanket[1], /scroll-behavior:\s*auto !important/)
  // the Word pane keeps its equivalent blanket stop (the pattern mirrored)
  const word = read('add-in/taskpane.css')
  assert.match(word, /@media \(prefers-reduced-motion: reduce\) \{[^}]*animation: none !important/)
  // exactly one such block in the desktop stylesheet
  assert.equal((css.match(/@media \(prefers-reduced-motion: reduce\)/g) || []).length, 1)
})

test('the loading spinner is slowed, not stilled, and ordered after the blanket rule', () => {
  const block = mediaBlock()
  const blanketAt = block.indexOf('animation: none !important')
  const spinAt = block.indexOf('.animate-spin')
  assert.ok(spinAt > blanketAt, 'spinner exception comes after the blanket stop')
  const spinRule = block.match(/\.animate-spin\s*\{([^}]*)\}/)
  assert.ok(spinRule, 'spinner exception rule exists')
  assert.match(spinRule[1], /animation:\s*spin 2\.5s linear infinite !important/)
  // self-contained: the keyframes live in the block, not borrowed from
  // whatever Tailwind happens to emit for other `animate-spin` usages
  assert.match(block, /@keyframes spin\s*\{[^}]*rotate\(360deg\)/)
})

test('the governed entrance animation is the one dialogs actually use', () => {
  // `.animate-fade-in` is defined in index.css and used by the dialog
  // surfaces the audit exercises — pinning usage, not just existence
  assert.ok(css.includes('.animate-fade-in'), 'fade-in still defined')
  for (const rel of ['desktop/client/src/components/CommandPalette.tsx', 'desktop/client/src/components/ChatCommands.tsx', 'desktop/client/src/pages/Research.tsx']) {
    assert.ok(read(rel).includes('animate-fade-in'), `${rel} uses animate-fade-in`)
  }
})
