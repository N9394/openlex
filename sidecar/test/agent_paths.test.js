"use strict"
/**
 * Paths the model names (analyse_document's `file`): only the matter's
 * folders, the working folder or the workspace — never any file on the
 * computer, also not through a symlink.
 *
 *   node --test test/agent_paths.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-paths-'))
process.env.LEXVAULT_DATA_DIR = DATA
const WS = path.join(DATA, 'workspace')
const OUTSIDE = path.join(DATA, 'outside')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('the agent may name documents in the workspace, not files elsewhere', () => {
  require('../src/workspace').setBase(WS)
  fs.mkdirSync(path.join(WS, 'm1'), { recursive: true })
  fs.mkdirSync(OUTSIDE)
  fs.writeFileSync(path.join(WS, 'm1', 'contract.txt'), 'A contract.')
  fs.writeFileSync(path.join(OUTSIDE, 'id_rsa'), 'PRIVATE KEY')
  try { fs.symlinkSync(OUTSIDE, path.join(WS, 'link')) } catch { /* Windows without symlink rights */ }
  const { resolveDoc } = require('../src/workflows_docs')
  assert.strictEqual(fs.realpathSync(resolveDoc(null, path.join(WS, 'm1', 'contract.txt'), { strict: true })), fs.realpathSync(path.join(WS, 'm1', 'contract.txt')))
  assert.ok(resolveDoc(null, 'm1/contract.txt', { strict: true }).endsWith('contract.txt'))
  for (const f of [path.join(OUTSIDE, 'id_rsa'), '../outside/id_rsa', '~/.ssh/id_rsa', 'link/id_rsa', path.join(WS, 'link', 'id_rsa')]) {
    assert.throws(() => resolveDoc(null, f, { strict: true }), /may not|outside|not in this matter/, f)
  }
  // The lawyer's own front ends (a file they picked) are not limited.
  assert.strictEqual(resolveDoc(null, path.join(OUTSIDE, 'id_rsa')), path.join(OUTSIDE, 'id_rsa'))
})

test('analyse_document passes the strict rule for the file the model names', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'tools.js'), 'utf8')
  assert.match(src, /runAnalyse\(\{ matterId, \.\.\.input, strict: true \}\)/)
})

test('API file inputs resolve strictly: document/read, redaction check, analyse, workflows', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  const between = (a, b) => {
    const i = server.indexOf(a)
    const j = server.indexOf(b, i)
    assert.ok(i >= 0 && j > i, `route block ${a} … ${b}`)
    return server.slice(i, j)
  }
  assert.match(between("p === '/api/redaction/check'", "p === '/api/redaction/confirm'"), /resolveDoc\(matterId, f, \{ strict: true \}\)/, 'redaction check resolves files strictly')
  assert.match(between("p === '/api/analyse'", "p === '/api/analysis'"), /runAnalyse\(\{\s*\n?\s*matterId, strict: true, attachments, files/, '/api/analyse passes strict to runAnalyse')
  assert.match(between("p === '/api/workflows/run'", "p === '/api/models'"), /matterId, strict: true, folder:/, '/api/workflows/run passes strict')
  assert.match(between("p === '/api/document/read'", "p === '/api/document/attachment'"), /attachments'\)\.add\(\{/, 'document/read attach delegates to attachments.add')
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'attachments.js'), 'utf8'), /resolveDoc\(matterId, String\(f\), \{ strict: true \}\)/, 'attachments.add resolves file paths strictly')
})

test('attaching by path (POST /api/document/read {file}) refuses files outside the allowed places', async () => {
  require('../src/workspace').setBase(WS)
  const m = require('../src/matters').create({ title: 'Paths matter' })
  require('../src/library').addFolder(path.join(WS, 'm1'), m.id)
  const at = require('../src/attachments')
  const outside = path.join(OUTSIDE, 'id_rsa')
  await assert.rejects(at.add({ file: outside, matterId: m.id }), /may not|outside|not in this matter/)
  const ok = await at.add({ file: path.join(WS, 'm1', 'contract.txt'), matterId: m.id })
  assert.strictEqual(at.text(ok.id), 'A contract.')
  // A matter folder outside the workspace is allowed for that matter (matterId-scoped).
  const mdocs = path.join(DATA, 'matterdocs')
  fs.mkdirSync(mdocs, { recursive: true })
  fs.writeFileSync(path.join(mdocs, 'brief.txt'), 'Matter brief.')
  require('../src/library').addFolder(mdocs, m.id)
  const ok2 = await at.add({ file: path.join(mdocs, 'brief.txt'), matterId: m.id })
  assert.strictEqual(at.text(ok2.id), 'Matter brief.')
  // Strict resolution also accepts the working folder while a request runs inside folder.run (the folder-scoped routes).
  const work = path.join(DATA, 'work')
  fs.mkdirSync(work, { recursive: true })
  fs.writeFileSync(path.join(work, 'note.txt'), 'Working note.')
  const { resolveDoc } = require('../src/workflows_docs')
  assert.strictEqual(require('../src/folder').run(work, () => resolveDoc(null, path.join(work, 'note.txt'), { strict: true })), path.join(work, 'note.txt'))
})

test('runAnalyse with strict refuses an outside file before any model work', async () => {
  require('../src/workspace').setBase(WS)
  const sources = { local: async () => [], web: async () => [] }
  await assert.rejects(
    require('../src/analysis').runAnalyse({ matterId: null, files: [path.join(OUTSIDE, 'id_rsa')], strict: true, sources }),
    /may not|outside|not in this matter/)
})

test('lists.seedFromFile refuses an outside CSV even when the path starts inside the workspace', () => {
  require('../src/workspace').setBase(WS)
  fs.writeFileSync(path.join(OUTSIDE, 'seed.csv'), 'date,event,document,quote\n2026-01-01,Event,Doc,Quote\n')
  const { seedFromFile } = require('../src/lists')
  assert.throws(() => seedFromFile('x', path.join(WS, '..', 'outside', 'seed.csv')), /inside the OpenLex workspace/)
  try { fs.symlinkSync(path.join(OUTSIDE, 'seed.csv'), path.join(WS, 'seed-link.csv')) } catch { return }
  assert.throws(() => seedFromFile('x', path.join(WS, 'seed-link.csv')), /inside the OpenLex workspace/)
})

test('translate/compare with strict refuse an outside file', async () => {
  require('../src/workspace').setBase(WS)
  const wfd = require('../src/workflows_docs')
  await assert.rejects(wfd.runTranslate({ matterId: null, file: path.join(OUTSIDE, 'id_rsa'), target: 'en', strict: true }), /may not|outside|not in this matter/)
  await assert.rejects(wfd.runCompare({ matterId: null, fileA: path.join(WS, 'm1', 'contract.txt'), fileB: path.join(OUTSIDE, 'id_rsa'), rate: false, strict: true }), /may not|outside|not in this matter/)
})
