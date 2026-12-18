'use strict'
/**
 * readDocument must give one coded plain error for malformed DOCX/PDF/EML input,
 * never a raw stack and never an empty silent result.
 *
 *   node --test sidecar/test/read_doc_parse_error.test.js
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const read = require(path.resolve(__dirname, '../src/read.js'))

async function expectUnreadable(name, buffer, formatWord) {
  let err, result
  try { result = await read.readDocument({ name, buffer }) } catch (e) { err = e }
  assert.ok(err, `${name}: must throw (got result chars=${result && result.chars})`)
  assert.equal(err.code, 'UNREADABLE', `${name}: code must be UNREADABLE, got ${err.code} (${err.message})`)
  assert.match(err.message, new RegExp(formatWord, 'i'), `${name}: message must name format (${formatWord})`)
  assert.equal(typeof err.message, 'string')
  assert.ok(err.message.length < 300, `${name}: message must be plain/short`)
  // must not leak raw parser internals
  assert.doesNotMatch(err.message, /Error:|at \w+ \(|node_modules/i, `${name}: must not leak stack/parser internals`)
  // no empty-result "success"
  assert.equal(result, undefined)
}

describe('readDocument malformed input -> coded plain error', () => {
  it('DOCX: garbage bytes', async () => {
    await expectUnreadable('broken.docx', Buffer.from('this is not a zip at all'), 'Word')
  })

  it('DOCX: truncated zip header', async () => {
    await expectUnreadable('trunc.docx', Buffer.from('PK\x03\x04\x14\x00'), 'Word')
  })

  it('DOCX: zip-flipped bytes (corrupt central dir)', async () => {
    // looks like a zip local header but content is nonsense
    const buf = Buffer.alloc(128, 0)
    buf.write('PK\x03\x04', 0)
    buf.write('garbage-garbage-garbage', 30)
    // flip bytes in the middle
    for (let i = 40; i < 80; i++) buf[i] = buf[i] ^ 0xff
    await expectUnreadable('flipped.docx', buf, 'Word')
  })

  it('PDF: garbage bytes', async () => {
    await expectUnreadable('broken.pdf', Buffer.from('%PDF- nope garbage'), 'PDF')
  })

  it('PDF: truncated header only', async () => {
    await expectUnreadable('trunc.pdf', Buffer.from('%PDF-1.4\n%'), 'PDF')
  })

  it('PDF: non-PDF bytes with .pdf name', async () => {
    await expectUnreadable('notpdf.pdf', Buffer.from('just some plain text pretending to be pdf'), 'PDF')
  })

  it('EML: garbage bytes yield coded error (not empty result)', async () => {
    await expectUnreadable('garbage.eml', Buffer.from('this is not an eml\x00\x01\x02'), 'email')
  })

  it('EML: truncated headers yield coded error', async () => {
    await expectUnreadable('trunc.eml', Buffer.from('From: a@b.com\r\nSubj'), 'email')
  })

  it('EML: binary junk yields coded error', async () => {
    await expectUnreadable('bin.eml', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00]), 'email')
  })

  it('valid EML still parses', async () => {
    const eml = Buffer.from('From: a@b.com\r\nTo: c@d.com\r\nSubject: Hi\r\nDate: Mon, 1 Jan 2024 00:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nHello world')
    const r = await read.readDocument({ name: 'ok.eml', buffer: eml })
    assert.equal(r.kind, 'email')
    assert.match(r.text, /Hello world/)
  })
})
