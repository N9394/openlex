"use strict"
/**
 * The Word reader must refuse a part it cannot inflate from the zip
 * directory's own size, before allocating, with a plain coded sentence:
 * a 50 MB Word file (allowed by limits.js) otherwise dies with a raw
 * RangeError after a doomed 256 MB inflate, and readDocument blames the
 * file as damaged. Measured on the 25 MB fixture: 178.9 MB of XML costs
 * 355 MB of inflate and the full pipeline peaks at 1004 MB.
 *
 *   node --test test/docx_inflate_guard.test.js
 */

const test = require('node:test')
const assert = require('assert')
const { docxBuffer } = require('../src/docx_write')
const { readZipEntry, docxText } = require('../src/docx_text')

/** Patch the central-directory uncompressed size of one entry. */
function patchDeclaredSize(buf, entryName, size) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(eocd >= 0, 'end of central directory present')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    if (buf.toString('utf8', p + 46, p + 46 + nameLen) === entryName) {
      buf.writeUInt32LE(size, p + 24)
      return true
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return false
}

test('a Word part declared over the inflate cap gets a plain coded error, and a normal one still reads', () => {
  const buf = docxBuffer([{ text: 'The Supplier shall indemnify the Customer.' }])
  assert.match(docxText(buf), /indemnify/)
  assert.equal(patchDeclaredSize(buf, 'word/document.xml', 1024 * 1024 * 1024), true)
  assert.throws(
    () => readZipEntry(buf, 'word/document.xml'),
    (e) => e.code === 'FILE_TOO_LARGE' && /1024 MB of text/.test(e.message) && /Split it/.test(e.message),
  )
  assert.throws(() => docxText(buf), (e) => e.code === 'FILE_TOO_LARGE')
})
