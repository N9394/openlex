"use strict"
/**
 * A corrupt Word, PDF or Excel file gets one coded, plain error from
 * readDocument (UNREADABLE) instead of a raw parser message or a stack.
 *
 *   node --test test/read_errors.test.js
 *
 * Offline, no keys, no network.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-readerr-'))
process.env.LEXVAULT_DATA_DIR = DATA
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const { readDocument } = require('../src/read')
const { renderPdf } = require('../src/pdf')
const { tinyDocx } = require('./fixtures/docx')

// Raw parser vocabulary that must never reach the lawyer.
const LEAK = /zip|inflate|invalid|structure|pdfjs|rangeerror|unexpected|trailer|stream/i

async function assertCoded(name, buffer, opts = {}) {
  await assert.rejects(
    readDocument({ buffer, name }, opts),
    (err) => {
      assert.strictEqual(err.code, 'UNREADABLE', `${name}: expected UNREADABLE, got ${err.code}: ${err.message}`)
      assert.ok(!LEAK.test(err.message), `${name}: parser text leaked: ${err.message}`)
      assert.ok(String(err.message).length < 200, `${name}: message too long: ${err.message}`)
      return true
    },
    `${name} must reject`
  )
}

/** Point the zip central-directory offset outside the buffer. */
function corruptCentralDir(buf) {
  const b = Buffer.from(buf)
  for (let i = b.length - 22; i >= 0; i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { b.writeUInt32LE(0xfffffff0, i + 16); return b }
  }
  throw new Error('no end-of-central-directory in the fixture')
}

test('corrupt Word file: one coded plain error', async () => {
  const good = tinyDocx('The liability cap is EUR 1 million.')
  await assertCoded('half.docx', good.subarray(0, Math.floor(good.length / 2)))
  await assertCoded('junk.docx', Buffer.from('this is not a word file at all'))
  await assertCoded('offset.docx', corruptCentralDir(good))
})

test('corrupt PDF file: one coded plain error', async () => {
  const good = Buffer.from(renderPdf([{ title: 'Lease', rows: [['Term', '24 months']] }]), 'latin1')
  await assertCoded('half.pdf', good.subarray(0, Math.floor(good.length / 2)), { ocr: false })
  await assertCoded('garbage.pdf', Buffer.from('not a pdf at all'), { ocr: false })
})

test('not-really-Excel file: one coded plain error', async () => {
  await assertCoded('fake.xlsx', tinyDocx('a Word file renamed'))
})

test('a PDF without a text layer keeps its plain sentence, coded', async () => {
  const empty = Buffer.from(renderPdf([{ title: ' ', rows: [] }]), 'latin1')
  await assert.rejects(readDocument({ buffer: empty, name: 'scan.pdf' }, { ocr: false }), (e) => e.code === 'UNREADABLE' && /no text layer/.test(e.message))
})

test('real files still read and existing codes are preserved', async () => {
  const w = await readDocument({ buffer: tinyDocx('The cap is EUR 1 million.'), name: 'ok.docx' })
  assert.match(w.text, /EUR 1 million/)
  const p = await readDocument({ buffer: Buffer.from(renderPdf([{ title: 'Lease', rows: [['Term', '24 months']] }]), 'latin1'), name: 'ok.pdf' }, { ocr: false })
  assert.match(p.text, /24 months/)

  await assert.rejects(readDocument({ buffer: Buffer.from('x'), name: 'old.doc' }), (e) => e.code === 'UNSUPPORTED')
  await assert.rejects(readDocument({ buffer: Buffer.from([0, 1, 2]), name: 'bin.txt' }), (e) => e.code === 'UNSUPPORTED')
  process.env.OPENLEX_MAX_FILE_MB = '0.001'
  try {
    await assert.rejects(readDocument({ buffer: Buffer.alloc(5000, 0x61), name: 'big.txt' }), (e) => e.code === 'FILE_TOO_LARGE')
  } finally {
    delete process.env.OPENLEX_MAX_FILE_MB
  }
})
