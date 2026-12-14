// Regression tests for UX P2 bundle (F-13/F-14/F-15/F-16/F-18/F-19/F-17 copy).
// Source-contract tests: no React runtime needed, no new deps.
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.resolve(HERE, '..')
const ROOT = path.resolve(CLIENT, '..', '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('F-13: matter form clears error when user edits title', () => {
  const s = read('desktop/client/src/components/MatterPicker.tsx')
  assert.match(s, /onChange=\{\(e\) => \{ setForm\(\{ \.\.\.form, title: e\.target\.value \}\); if \(error\) setError\(''\) \}\}/)
})

test('F-14: empty note save shows inline reason and button stays enabled', () => {
  const s = read('desktop/client/src/pages/Saved.tsx')
  assert.match(s, /needsTitleAndText/)
  assert.match(s, /Fill in a title and the text\./)
  assert.doesNotMatch(s, /disabled=\{!content\.trim\(\)\} onClick=\{add\}/)
  // validation guards the save
  assert.match(s, /if \(!title\.trim\(\) \|\| !content\.trim\(\)\) \{\s*setError\(t\('saved\.needsTitleAndText'/)
})

test('F-15: delete uses inline confirm with Cancel focused and destructive action', () => {
  const s = read('desktop/client/src/pages/Saved.tsx')
  assert.doesNotMatch(s, /if \(!confirm\(t\('saved\.deleteConfirm'/)
  assert.match(s, /confirmDelete/)
  assert.match(s, /role="alertdialog"/)
  // Cancel is first and auto-focused
  assert.match(s, /<button type="button" autoFocus onClick=\{\(\) => setConfirmDelete\(false\)\} className="btn-secondary !py-1\.5 text-sm">\{t\('common\.cancel'/)
  // destructive styling on delete action
  assert.match(s, /bg-red-800 text-red-100 hover:bg-red-700/)
})

test('F-16: native file picker defaults to Documents/last-used and labels types', () => {
  const main = read('desktop/electron/main/main.js')
  assert.match(main, /lexvault:pickFiles/)
  assert.match(main, /lastPickDir \|\| app\.getPath\('documents'\)/)
  assert.match(main, /lastPickDir = path\.dirname\(res\.filePaths\[0\]\)/)
  assert.match(main, /Documents \(Word, PDF, Excel, e-mail, text\)/)
  const preload = read('desktop/electron/main/preload.js')
  assert.match(preload, /pickFiles: \(opts\) => ipcRenderer\.invoke\('lexvault:pickFiles'/)
})

test('F-17: first-screen copy removes /matter and Terminal-App jargon', () => {
  const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
  const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))
  assert.doesNotMatch(en.research.emptyQuickHelp, /\/matter/)
  assert.doesNotMatch(de.research.emptyQuickHelp, /\/matter/)
  assert.doesNotMatch(en.research.emptyMatterHelp, /terminal app/i)
  assert.doesNotMatch(de.research.emptyMatterHelp, /Terminal-App/)
})

test('F-18: grid Run disabled at 0 docs and shows add-document action', () => {
  const s = read('desktop/client/src/pages/Grid.tsx')
  assert.match(s, /disabled=\{busy \|\| !view\.rows\.length\}/)
  assert.match(s, /Keine Dokumente/)
  assert.match(s, /Dokument hinzufügen/)
  assert.match(s, /navigate\('\/saved'\)/)
})

test('F-19: saved dates use one formatter (no raw toLocaleDateString)', () => {
  const s = read('desktop/client/src/pages/Saved.tsx')
  assert.doesNotMatch(s, /toLocaleDateString\(\)/)
  assert.match(s, /const fmtDate = \(iso: string\) => new Date\(iso\)\.toLocaleString/)
  // used for list, drafts and detail
  const uses = s.match(/fmtDate\(/g) || []
  assert.ok(uses.length >= 3, `expected >=3 fmtDate uses, got ${uses.length}`)
})

test('F-14 i18n: needsTitleAndText exists in en and de', () => {
  const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
  const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))
  assert.equal(en.saved.needsTitleAndText, 'Fill in a title and the text.')
  assert.equal(de.saved.needsTitleAndText, 'Titel und Text ausfüllen.')
})
