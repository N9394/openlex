// UX P2 layout/keyboard (F-20/F-28) regression contracts.
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('F-28: min window width is 800 (usable at 800px)', () => {
  const main = read('desktop/electron/main/main.js')
  assert.match(main, /minWidth:\s*800/)
  assert.doesNotMatch(main, /minWidth:\s*900/)
})

test('F-28: sidebar keeps full labels at 1024 (narrow rail only below 900)', () => {
  const vp = read('desktop/client/src/lib/viewport.ts')
  assert.match(vp, /export const NARROW_APP\s*=\s*900/)
})

test('F-20: rail items keep tooltips/aria-labels when collapsed', () => {
  const s = read('desktop/client/src/components/Layout.tsx')
  assert.match(s, /title=\{collapsed \? item\.label : undefined\}/)
  assert.match(s, /aria-label=\{collapsed \? item\.label : undefined\}/)
})

test('F-20: saved note action buttons are labelled and >=24px targets', () => {
  const s = read('desktop/client/src/pages/Saved.tsx')
  assert.match(s, /aria-label=\{t\('saved\.favorite'/)
  assert.match(s, /aria-label=\{t\('saved\.copy'/)
  assert.match(s, /aria-label=\{t\('saved\.delete'/)
  assert.match(s, /min-w-\[24px\] min-h-\[24px\]/)
})

test('F-28: last matter restored on launch (localStorage fallback)', () => {
  const s = read('desktop/client/src/components/MatterPicker.tsx')
  assert.match(s, /LAST_MATTER_KEY/)
  assert.match(s, /localStorage\.getItem\(LAST_MATTER_KEY\)/)
  assert.match(s, /localStorage\.setItem\(LAST_MATTER_KEY, next\)/)
})

test('F-28: light theme title-bar overlay is updated', () => {
  const main = read('desktop/electron/main/main.js')
  const preload = read('desktop/electron/main/preload.js')
  const theme = read('desktop/client/src/lib/theme.ts')
  assert.match(main, /lexvault:setTitleBarTheme/)
  assert.match(preload, /setTitleBarTheme/)
  assert.match(theme, /setTitleBarTheme/)
})
