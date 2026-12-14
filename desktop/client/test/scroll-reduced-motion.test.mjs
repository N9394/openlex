// JS smooth scrolling honours reduced motion (follow-up to P2-1, PR #144):
// the CSS block cannot reach `scrollIntoView({ behavior })`, so every smooth
// jump goes through `scrollBehavior()` in lib/scroll.ts, which returns
// 'instant' under prefers-reduced-motion and 'smooth' otherwise. These pins
// prove the helper logic and that no literal smooth behaviour survives at
// any call site. Runtime behaviour-unchanged is covered by the ui-audit
// quick pass (same build, motion allowed).
//
//   node --test test/scroll-reduced-motion.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const srcDir = path.join(root, 'src')

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])
const read = (abs) => fs.readFileSync(abs, 'utf8')
const rel = (abs) => path.relative(root, abs)

test('the helper gates on prefers-reduced-motion', () => {
  const helper = read(path.join(srcDir, 'lib/scroll.ts'))
  // one regex over the full assignment: query, linkage and polarity pinned
  // together, so a `!…matches` mutant cannot pass
  assert.match(helper, /const reduced = typeof window !== 'undefined' && !!window\.matchMedia\?\.\('\(prefers-reduced-motion: reduce\)'\)\.matches/)
  assert.match(helper, /return reduced \? 'instant' : 'smooth'/)
  assert.match(helper, /export function scrollBehavior\(\)/)
})

test('no literal smooth behaviour remains anywhere in src', () => {
  const offenders = []
  for (const f of walk(srcDir)) {
    if (!/\.(ts|tsx)$/.test(f)) continue
    const text = read(f)
    if (/behavior:\s*['"]smooth['"]/.test(text)) offenders.push(rel(f))
  }
  assert.deepEqual(offenders, [], `literal smooth behaviour left in: ${offenders.join(', ')}`)
})

test('every former smooth site goes through the helper', () => {
  const expected = {
    'src/pages/Investigate.tsx': 1,
    'src/pages/DocumentView.tsx': 7,
    'src/components/RedactionCheck.tsx': 1,
    'src/components/AnalysisCard.tsx': 1,
  }
  for (const [file, count] of Object.entries(expected)) {
    const text = read(path.join(root, file))
    assert.ok(text.includes("from '../lib/scroll'"), `${file} imports the helper`)
    const uses = (text.match(/behavior: scrollBehavior\(\)/g) || []).length
    assert.equal(uses, count, `${file} uses scrollBehavior() ${count} time(s), found ${uses}`)
  }
  // the two block:'nearest' sites deliberately keep the default behaviour
  for (const file of ['src/components/MatterPicker.tsx', 'src/components/CommandPalette.tsx']) {
    assert.ok(!read(path.join(root, file)).includes('scrollBehavior'), `${file} unchanged`)
  }
})
