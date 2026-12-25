"use strict"
/**
 * The streaming Word reader must extract exactly the same text as the old
 * whole-string chain of regexes, whatever the chunk boundaries are, and it
 * must fail loudly on damaged input instead of aborting or returning half a
 * document.
 *
 *   node --test test/docx_stream_reader.test.js
 *
 * The oracle below is the previous implementation, kept verbatim: the gate
 * is exact string equality (not whitespace-normalised), on the fixture
 * corpus and on synthetic XML swept across every chunk boundary.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { docxText, readZipEntry, xmlToText } = require('../src/docx_text')
const { docxBuffer } = require('../src/docx_write')

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** The previous implementation: the oracle for the streaming pass. */
function oracle(xml) {
  return xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(br|cr)\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') { const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd' }
      return ENTITIES[e] ?? m
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const SAMPLES = [
  '',
  'plain text',
  '<w:t>Hello</w:t><w:p/><w:t>World</w:t></w:p>',
  'a<w:tab/>b<w:br/>c<w:cr/>d</w:p>e',
  'x<unknown attr="1">y</unknown>z',
  '<> stays <>',
  'a < b and c > d',
  'trailing <',
  '&amp; &lt; &gt; &quot; &apos; &AMP; &bogus; & alone',
  '&#65;&#x41;&#X41;&#x110000;&#0;&#xD800;',
  '&am<p>p; joins across a removed tag',
  '&am<w:tab/>p; does not',
  '&&amp; retries at the second ampersand',
  '&a&amp;&bogus;&amp;',
  '&&&',
  'one\n\n\n\ntwo',
  'spaces   \nbefore\n\n\nnewlines  \t\n',
  '  leading and trailing  \n\n ',
  'line\r\nwith\r\ncrlf',
  '<w:t xml:space="preserve"> &amp; text </w:t>',
  'unicode: äöü ß 中文 🙈 end',
  '<w:p>one</w:p><w:p>two</w:p><w:p>three</w:p>',
]

test('xmlToText equals the old chain at every chunk size and boundary', () => {
  for (const xml of SAMPLES) {
    assert.strictEqual(xmlToText(xml, 1024 * 1024), oracle(xml), `whole: ${JSON.stringify(xml.slice(0, 40))}`)
    // Size 1 puts a boundary between every pair of characters.
    for (let size = 1; size <= 17; size++) {
      assert.strictEqual(xmlToText(xml, size), oracle(xml), `size ${size}: ${JSON.stringify(xml.slice(0, 40))}`)
    }
  }
})

test('entity retries do not recurse: thousands of ampersands before one semicolon', () => {
  for (const n of [10000, 200000]) {
    const xml = '&a'.repeat(n) + ';'
    assert.strictEqual(xmlToText(xml), oracle(xml))
  }
})

test('docxText equals the old chain on the repo Word fixtures', () => {
  const files = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.docx')) files.push(p)
    }
  }
  walk(path.join(__dirname, 'fixtures'))
  assert.ok(files.length >= 1, 'at least one Word fixture')
  for (const file of files) {
    const buf = fs.readFileSync(file)
    const xml = readZipEntry(buf, 'word/document.xml')
    assert.strictEqual(docxText(buf), oracle(xml.toString('utf8')), file)
  }
})

test('docxText equals the old chain on a generated Word file with unicode and markup', () => {
  const paragraphs = [
    { text: 'The Supplier shall indemnify the Customer.  ' },
    { text: 'Second paragraph with entities & <brackets> and äöü 中文 🙈.' },
    { text: 'Third\tparagraph   with   spacing.' },
  ]
  const buf = docxBuffer(paragraphs)
  const xml = readZipEntry(buf, 'word/document.xml').toString('utf8')
  assert.strictEqual(docxText(buf), oracle(xml))
  assert.match(docxText(buf), /indemnify/)
})

/** A generated Word file whose inflated XML is larger than one 1 MB inflate chunk. */
function bigDocx() {
  const paragraphs = []
  for (let i = 0; i < 60; i++) paragraphs.push({ text: `Paragraph ${i}: ${'the Supplier shall indemnify the Customer for all losses. '.repeat(500)} äöü 中文` })
  const buf = docxBuffer(paragraphs)
  assert.ok(readZipEntry(buf, 'word/document.xml').length > 1024 * 1024, 'large enough to chunk')
  return buf
}

test('a Word file larger than one inflate chunk reads exactly like the old chain', () => {
  const buf = bigDocx()
  assert.strictEqual(docxText(buf), oracle(readZipEntry(buf, 'word/document.xml').toString('utf8')))
})

test('a Word part is inflated in chunks, not one-shot', () => {
  const stream = new zlib.InflateRaw()
  const canChunk = !!(stream._handle && typeof stream._handle.writeSync === 'function' && stream._writeState && stream._outBuffer)
  stream.close()
  if (!canChunk) return // the documented one-shot fallback
  const buf = bigDocx()
  const orig = zlib.inflateRawSync
  zlib.inflateRawSync = () => { throw new Error('one-shot inflate used') }
  try {
    assert.match(docxText(buf), /indemnify/)
  } finally {
    zlib.inflateRawSync = orig
  }
})

test('a multi-byte character split across a chunk boundary is decoded', () => {
  // Choose the padding so that the 1 MiB inflate boundary falls inside a
  // 3-byte '€': then a chunk.toString() instead of a StringDecoder would
  // produce a replacement character.
  let picked = null
  for (let pad = 0; pad < 4 && !picked; pad++) {
    const buf = docxBuffer([{ text: 'a'.repeat(pad) + '€'.repeat(400000) }])
    const bytes = Buffer.from(readZipEntry(buf, 'word/document.xml').toString('utf8'), 'utf8')
    const at = 1024 * 1024
    if (bytes.length <= at) continue
    let i = at
    while (i > 0 && (bytes[i] & 0xc0) === 0x80) i-- // back to the lead byte
    const lead = bytes[i]
    const len = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (i + len > at) picked = buf
  }
  assert.ok(picked, 'a split character was found')
  const xml = readZipEntry(picked, 'word/document.xml').toString('utf8')
  assert.strictEqual(docxText(picked), oracle(xml))
  assert.ok(!docxText(picked).includes('\ufffd'), 'no replacement character')
})

// ── damaged input ────────────────────────────────────────────────────────
/** One-entry zip with the given deflated data (same shape as parser_contract). */
function minimalZip(name, deflated) {
  const nameB = Buffer.from(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
  local.writeUInt32LE(deflated.length, 18); local.writeUInt16LE(nameB.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
  central.writeUInt16LE(8, 10); central.writeUInt32LE(deflated.length, 20); central.writeUInt16LE(nameB.length, 28)
  const cdStart = 30 + nameB.length + deflated.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cdStart, 16)
  return Buffer.concat([Buffer.concat([local, nameB]), deflated, central, nameB, eocd])
}

const DEFLATED = zlib.deflateRawSync(Buffer.from('<w:p>' + 'hello world '.repeat(2000) + '</w:p>'))

test('corrupt compressed data throws, it does not abort the process', () => {
  const corrupt = Buffer.concat([DEFLATED.subarray(0, 20), Buffer.from([0xff, 0xff, 0xff, 0xff]), DEFLATED.subarray(20)])
  assert.throws(() => docxText(minimalZip('word/document.xml', corrupt)))
})

test('a truncated compressed stream throws instead of returning half a document', () => {
  assert.throws(() => docxText(minimalZip('word/document.xml', DEFLATED.subarray(0, DEFLATED.length - 5))))
  assert.throws(() => docxText(minimalZip('word/document.xml', DEFLATED.subarray(0, DEFLATED.length >> 1))))
  assert.throws(() => docxText(minimalZip('word/document.xml', Buffer.alloc(0))))
})

test('a Buffer and a path read the same', () => {
  const buf = docxBuffer([{ text: 'same either way' }])
  const file = path.join(require('os').tmpdir(), `openlex-stream-${process.pid}.docx`)
  fs.writeFileSync(file, buf)
  try {
    assert.strictEqual(docxText(buf), docxText(file))
  } finally {
    fs.rmSync(file, { force: true })
  }
})
