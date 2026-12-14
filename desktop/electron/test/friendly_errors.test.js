import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../../..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('friendly() maps IPC/raw-body/empty errors to localized messages (F-21/F-22/F-24/F-27)', () => {
  const src = read('desktop/client/src/lib/turn.ts')
  assert.match(src, /No handler registered/)
  assert.match(src, /Error invoking remote method/)
  assert.match(src, /err\.ipc/)
  assert.match(src, /err\.rawBody/)
  assert.match(src, /err\.emptyFile/)
})

test('Diagnose panels use friendly() and hide raw HTTP bodies (F-21/F-22)', () => {
  const src = read('desktop/client/src/components/DependenciesTab.tsx')
  assert.match(src, /friendly\(e\)/)
  assert.match(src, /friendly\(result\.error/)
  assert.equal(src.includes("s.body || ''"), false)
  assert.equal(src.includes("result.error?.slice(0, 200)"), false)
})

test('Update check uses friendly() (F-27)', () => {
  const src = read('desktop/client/src/pages/Settings.tsx')
  assert.match(src, /friendly\(e\)/)
})

test('Empty send gives a hint (F-24)', () => {
  const src = read('desktop/client/src/pages/Research.tsx')
  assert.match(src, /chat\.emptyHint/)
})

test('DE locale has friendly error keys', () => {
  const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))
  assert.equal(de.turn.err.ipc.includes('neu') || de.turn.err.ipc.includes('Starten'), true)
  assert.equal(de.turn.err.rawBody.length > 10, true)
  assert.equal(de.turn.err.emptyFile.length > 10, true)
  assert.equal(de.chat.emptyHint.includes('Frage'), true)
})
