"use strict"
/**
 * Regression: resolveDoc callers must not read paths outside the matter's
 * folders (traversal, absolute outside, symlink escape). Covers the callers
 * named in OPENLEX-RESOLVE-DOC-CALLERS-FIX-V1 (draft, batch, analysis,
 * server redaction/check file read). No network, no model.
 */
const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

let DATA, OUT, SECRET, MATTER_ID

function setup() {
  DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rdc-'))
  OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rdc-out-'))
  SECRET = path.join(OUT, 'secret.txt')
  fs.writeFileSync(SECRET, 'TOP SECRET CANARY')

  process.env.LEXVAULT_DATA_DIR = DATA
  process.env.OPENLEX_DATA_DIR = DATA
  process.env.OPENLEX_DISABLE_LOCAL_LLM = '1'
  // Fresh modules so DATA_DIR is picked up.
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/')) delete require.cache[k]
  }

  const matters = require('../src/matters')
  const lib = require('../src/library')
  const ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'workspace'))
  const m = matters.create({ title: 'Traversal test' })
  MATTER_ID = m.id
  const docs = path.join(DATA, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, 'ok.txt'), 'SAFE')
  lib.addFolder(docs, MATTER_ID)
  return { docs }
}

function cleanup() {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/')) delete require.cache[k]
  }
  delete process.env.LEXVAULT_DATA_DIR
  delete process.env.OPENLEX_DATA_DIR
  delete process.env.OPENLEX_DISABLE_LOCAL_LLM
  try { fs.rmSync(DATA, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(OUT, { recursive: true, force: true }) } catch {}
}

function makeSymlinkEscape(docs) {
  const link = path.join(docs, 'leak.txt')
  try { fs.symlinkSync(SECRET, link); return link } catch { return null }
}

function assertBlocked(err, label) {
  assert.ok(err, `${label}: expected an error`)
  const msg = String(err && err.message || err)
  assert.match(msg, /may not|not in this matter|outside|protected/i, `${label}: ${msg}`)
}

beforeEach(() => { setup() })
afterEach(() => { cleanup() })

test('draft.create rejects absolute-outside, traversal and symlink escape', async () => {
  const draft = require('../src/draft')
  const { docs } = { docs: path.join(DATA, 'docs') }
  const link = makeSymlinkEscape(docs)

  await assert.rejects(() => draft.create({ matterId: MATTER_ID, instruction: 'x', files: [SECRET] }), (e) => { assertBlocked(e, 'draft absolute'); return true })
  await assert.rejects(() => draft.create({ matterId: MATTER_ID, instruction: 'x', files: ['../secret.txt'] }), (e) => { assertBlocked(e, 'draft traversal'); return true })
  await assert.rejects(() => draft.create({ matterId: MATTER_ID, instruction: 'x', files: [path.join(docs, '..', '..', 'secret.txt')] }), (e) => { assertBlocked(e, 'draft dotdot'); return true })
  if (link) await assert.rejects(() => draft.create({ matterId: MATTER_ID, instruction: 'x', files: [link] }), (e) => { assertBlocked(e, 'draft symlink'); return true })
})

test('batch.resolveFiles rejects absolute-outside, traversal and symlink escape', () => {
  const batch = require('../src/batch')
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)

  assert.throws(() => batch.resolveFiles({ matterId: MATTER_ID, files: [SECRET] }), (e) => { assertBlocked(e, 'batch absolute'); return true })
  assert.throws(() => batch.resolveFiles({ matterId: MATTER_ID, files: ['../secret.txt'] }), (e) => { assertBlocked(e, 'batch traversal'); return true })
  assert.throws(() => batch.resolveFiles({ matterId: MATTER_ID, files: [path.join(docs, '..', '..', 'secret.txt')] }), (e) => { assertBlocked(e, 'batch dotdot'); return true })
  if (link) assert.throws(() => batch.resolveFiles({ matterId: MATTER_ID, files: [link] }), (e) => { assertBlocked(e, 'batch symlink'); return true })
})

test('analysis.runAnalyse rejects absolute-outside, traversal and symlink escape when strict', async () => {
  const analysis = require('../src/analysis')
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)
  // Server and tool callers pass strict:true; analysis must enforce it.
  await assert.rejects(() => analysis.runAnalyse({ matterId: MATTER_ID, files: [SECRET], strict: true }), (e) => { assertBlocked(e, 'analysis absolute'); return true })
  await assert.rejects(() => analysis.runAnalyse({ matterId: MATTER_ID, files: ['../secret.txt'], strict: true }), (e) => { assertBlocked(e, 'analysis traversal'); return true })
  await assert.rejects(() => analysis.runAnalyse({ matterId: MATTER_ID, files: [path.join(docs, '..', '..', 'secret.txt')], strict: true }), (e) => { assertBlocked(e, 'analysis dotdot'); return true })
  if (link) await assert.rejects(() => analysis.runAnalyse({ matterId: MATTER_ID, files: [link], strict: true }), (e) => { assertBlocked(e, 'analysis symlink'); return true })
})

test('server /api/redaction/check resolveDoc call is strict (source guard + functional)', async () => {
  // Source guard: the exact redaction/check file-read path must pass strict:true.
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  assert.match(src, /resolveDoc\(matterId,\s*f,\s*\{\s*strict:\s*true\s*\}\)/, 'server redaction/check must resolveDoc with strict:true')
  // Server /api/analyse must pass strict:true to runAnalyse.
  assert.match(src, /runAnalyse\(\{[\s\S]*?strict:\s*true[\s\S]*?\}\)/, 'server /api/analyse must pass strict:true')

  // Functional: the same call shape the server makes must reject outside paths.
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)
  const { resolveDoc } = require('../src/workflows_docs')
  const cases = [SECRET, '../secret.txt', path.join(docs, '..', '..', 'secret.txt')]
  if (link) cases.push(link)
  for (const f of cases) {
    assert.throws(() => resolveDoc(MATTER_ID, f, { strict: true }), (e) => { assertBlocked(e, `server-shape ${f}`); return true })
  }
})
