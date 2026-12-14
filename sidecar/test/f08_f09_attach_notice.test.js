"use strict"
/**
 * F-08/F-09 (Windows UX audit): attach notice accuracy + attachments become
 * matter documents.
 *
 *   node --test test/f08_f09_attach_notice.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const strategy = require('../src/strategy')

test('F-08: explain omits notice when document fits (no false "exceeds")', () => {
  const s = { mode: 'full', kind: 'local', ctx: 8192, label: 'this computer' }
  assert.equal(strategy.explain(s, { name: 'NDA.pdf', pages: 1, lang: 'de' }), '')
  assert.equal(strategy.explain(s, { name: 'NDA.pdf', pages: 1, lang: 'en' }), '')
})

test('F-08: explain states real context limit in German when parts needed', () => {
  const s = { mode: 'parts', kind: 'local', ctx: 8192, label: 'this computer' }
  const out = strategy.explain(s, { name: 'NDA.pdf', pages: 1, lang: 'de' })
  assert.match(out, /8[.,]192 Token/)
  assert.match(out, /Kontextfenster/)
  assert.match(out, /NDA\.pdf/)
  assert.doesNotMatch(out, /reads in large parts|large parts|exceeds local model/i)
})

test('F-08: explain states real context limit in English when parts needed (cloud)', () => {
  const s = { mode: 'parts', kind: 'cloud', ctx: 32768, label: 'Claude', region: 'eu' }
  const out = strategy.explain(s, { name: 'NDA.pdf', pages: 1, lang: 'en' })
  assert.match(out, /32,768 tokens/)
  assert.match(out, /context window/)
  assert.match(out, /Claude/)
})

test('F-08: attachments.where() returns German text when lang=de', () => {
  // where() reads policy/matters; use a temp data dir so it falls back safely.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-f08-'))
  process.env.OPENLEX_DATA = dir
  // fresh require
  delete require.cache[require.resolve('../src/config')]
  delete require.cache[require.resolve('../src/attachments')]
  delete require.cache[require.resolve('../src/policy')]
  const att = require('../src/attachments')
  const w = att.where(null, 'de')
  assert.equal(typeof w.text, 'string')
  assert.match(w.text, /Computer|KI-Dienste|Mandantendaten/)
  assert.doesNotMatch(w.text, /Stays on this computer|May be sent to/)
})

test('F-09: attachment saved into matter folder is visible to grid doc listing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-f09-'))
  const matterDir = path.join(dir, 'Matters', 'test-matter')
  fs.mkdirSync(matterDir, { recursive: true })
  // Simulate what /api/document/add-to-matter writes: extracted text as .txt
  const out = path.join(matterDir, 'NDA.txt')
  fs.writeFileSync(out, 'NON-DISCLOSURE AGREEMENT\n\nThis Agreement...', 'utf8')

  // workflows.listDocs should find it (same function grid uses)
  const wf = require('../src/workflows')
  const docs = wf.listDocs([matterDir])
  assert.deepEqual(docs, [out])

  // Grid create uses listDocs(matterFolders) - verify a grid with explicit docs works too
  process.env.OPENLEX_DATA = dir
  delete require.cache[require.resolve('../src/config')]
  delete require.cache[require.resolve('../src/grid')]
  const grid = require('../src/grid')
  const g = grid.create({ matterId: 'm1', title: 'Test', columns: [{ label: 'Parties', prompt: 'Who are the parties?', type: 'text' }], documents: [out] })
  const view = grid.view(g.id)
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0].name, 'NDA.txt')
})

test('F-09: server exposes add-to-matter endpoint and client offers button', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  assert.match(server, /\/api\/document\/add-to-matter/)
  assert.match(server, /at\.meta\(|attachments\.meta\(/)
  const research = fs.readFileSync(path.join(__dirname, '..', '..', 'desktop', 'client', 'src', 'pages', 'Research.tsx'), 'utf8')
  assert.match(research, /add-to-matter/)
  assert.match(research, /chat\.addToMatter/)
  const grid = fs.readFileSync(path.join(__dirname, '..', '..', 'desktop', 'client', 'src', 'pages', 'Grid.tsx'), 'utf8')
  assert.match(grid, /grid\.noDocsAction/)
})
