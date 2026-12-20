"use strict"
/**
 * Regression: raw read primitives must reject path reads outside allowed roots
 * when containment is requested (traversal / absolute / symlink escape).
 * No network, no model.
 */
const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

let DATA, OUT, SECRET, MATTER_ID

function setup() {
  DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rrc-'))
  OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rrc-out-'))
  SECRET = path.join(OUT, 'secret.txt')
  fs.writeFileSync(SECRET, 'TOP SECRET CANARY')

  process.env.LEXVAULT_DATA_DIR = DATA
  process.env.OPENLEX_DATA_DIR = DATA
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/')) delete require.cache[k]
  }

  const matters = require('../src/matters')
  const lib = require('../src/library')
  const ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'workspace'))
  const m = matters.create({ title: 'RRC test' })
  MATTER_ID = m.id
  const docs = path.join(DATA, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, 'ok.txt'), 'SAFE CONTENT')
  lib.addFolder(docs, MATTER_ID)
  return { docs }
}

function cleanup() {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/')) delete require.cache[k]
  }
  delete process.env.LEXVAULT_DATA_DIR
  delete process.env.OPENLEX_DATA_DIR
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
  assert.match(msg, /outside the allowed folders|not in this matter|may not read/i, `${label}: ${msg}`)
  assert.ok(!msg.includes('TOP SECRET CANARY'), `${label}: leaked canary in error`)
}

beforeEach(() => { setup() })
afterEach(() => { cleanup() })

test('readDocument rejects absolute/traversal/symlink paths when strict roots are set', async () => {
  const { readDocument } = require('../src/read')
  const docs = path.join(DATA, 'docs')
  const roots = [docs]
  const link = makeSymlinkEscape(docs)
  const cases = [SECRET, path.join(docs, '..', '..', 'secret.txt')]
  if (link) cases.push(link)
  for (const p of cases) {
    await assert.rejects(() => readDocument({ file: p, name: path.basename(p) }, { roots }), (e) => { assertBlocked(e, `readDocument ${p}`); return true })
  }
})

test('readDocument allows in-root path and buffer reads', async () => {
  const { readDocument } = require('../src/read')
  const docs = path.join(DATA, 'docs')
  const roots = [docs]
  const ok = await readDocument({ file: path.join(docs, 'ok.txt'), name: 'ok.txt' }, { roots, ocr: false })
  assert.match(ok.text, /SAFE CONTENT/)
  const buf = await readDocument({ buffer: Buffer.from('hello'), name: 'inline.txt' }, { roots })
  assert.match(buf.text, /hello/)
})

test('readDocument strict+matterId computes default roots', async () => {
  const { readDocument } = require('../src/read')
  const docs = path.join(DATA, 'docs')
  // in-matter path allowed
  const ok = await readDocument({ file: path.join(docs, 'ok.txt'), name: 'ok.txt' }, { strict: true, matterId: MATTER_ID, ocr: false })
  assert.match(ok.text, /SAFE CONTENT/)
  // outside path blocked
  await assert.rejects(() => readDocument({ file: SECRET, name: 'secret.txt' }, { strict: true, matterId: MATTER_ID }), (e) => { assertBlocked(e, 'readDocument strict+matterId'); return true })
})

test('docx_text rejects outside path when roots provided', () => {
  const { docxText } = require('../src/docx_text')
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)
  const cases = [SECRET, path.join(docs, '..', '..', 'secret.txt')]
  if (link) cases.push(link)
  for (const p of cases) {
    assert.throws(() => docxText(p, { roots: [docs] }), (e) => { assertBlocked(e, `docxText ${p}`); return true })
  }
})

test('pdf_text rejects outside path when roots provided', async () => {
  const { pdfText } = require('../src/pdf_text')
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)
  const cases = [SECRET, path.join(docs, '..', '..', 'secret.txt')]
  if (link) cases.push(link)
  for (const p of cases) {
    await assert.rejects(() => pdfText(p, { roots: [docs] }), (e) => { assertBlocked(e, `pdfText ${p}`); return true })
  }
})


test('readDocument strict+matterId allows in-root file accessed via a symlink alias path (macOS /var alias shape)', async () => {
  // Simulate macOS /var -> /private/var: the folder is registered by its real path,
  // but the file is referenced through a symlink alias that resolves to the same place.
  const realBase = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rrc-real-'))
  const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rrc-alias-'))
  const aliasBase = path.join(aliasParent, 'link')
  try {
    const docs = path.join(realBase, 'docs')
    fs.mkdirSync(docs, { recursive: true })
    fs.writeFileSync(path.join(docs, 'ok.txt'), 'SAFE CONTENT')
    // Symlink aliasBase -> realBase (so aliasBase/docs/ok.txt is the same file via alias).
    fs.symlinkSync(realBase, aliasBase, 'dir')
    const aliasDocs = path.join(aliasBase, 'docs')

    // Register the real (canonical) docs path as a matter folder.
    const matters = require('../src/matters')
    const lib = require('../src/library')
    const m = matters.create({ title: 'RRC alias' })
    lib.addFolder(docs, m.id)

    const { readDocument } = require('../src/read')
    // Access via the alias path: abs differs from stored real root, but realpath is the same.
    const ok = await readDocument({ file: path.join(aliasDocs, 'ok.txt'), name: 'ok.txt' }, { strict: true, matterId: m.id, ocr: false })
    assert.match(ok.text, /SAFE CONTENT/)
  } finally {
    try { fs.rmSync(realBase, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(aliasParent, { recursive: true, force: true }) } catch {}
  }
})
test('ocrPdf rejects outside path when roots provided', async () => {
  const { ocrPdf } = require('../src/ocr')
  const docs = path.join(DATA, 'docs')
  const link = makeSymlinkEscape(docs)
  const cases = [SECRET, path.join(docs, '..', '..', 'secret.txt')]
  if (link) cases.push(link)
  for (const p of cases) {
    await assert.rejects(() => ocrPdf(p, [1], { roots: [docs] }), (e) => { assertBlocked(e, `ocrPdf ${p}`); return true })
  }
})
