"use strict"
const path = require('path')
/**
 * Plain text from a .docx without dependencies: read the zip central
 * directory, inflate word/document.xml, keep paragraph breaks, strip tags.
 * Revision markup resolves to the accepted text (insertions kept, deletions
 * and field instructions dropped). Footnotes and endnotes are appended in
 * marked sections (legal text lives there); comments are skipped by decision.
 * Good enough for indexing (no tables-as-grids).
 */

const fs = require('fs')
const zlib = require('zlib')

const MAX_INFLATED = 256 * 1024 * 1024 // one part of a Word/Excel file, uncompressed

function zipEntry(buf, name) {
  // End of central directory: signature 0x06054b50, within the last 64K.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not a zip file')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    // A crafted archive can put the directory (or a local header) outside the
    // buffer; fail with a clean error instead of leaking a RangeError.
    if (p < 0 || p + 46 > buf.length) throw new Error('corrupt zip directory')
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory')
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen)
    if (entryName === name) {
      if (localOff < 0 || localOff + 30 > buf.length) throw new Error('corrupt zip directory')
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const start = localOff + 30 + lNameLen + lExtraLen
      return { method, data: buf.subarray(start, start + compSize), uncompSize }
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

function readZipEntry(buf, name) {
  const e = zipEntry(buf, name)
  if (!e) return null
  if (e.method === 0) return e.data
  // A zip bomb (a few MB that inflate to gigabytes) must not exhaust memory.
  if (e.method === 8) {
    // Refuse from the directory's own size first: a doomed 256 MB inflate
    // costs the memory it was trying to avoid, and "file could not be
    // read" blames a file that is simply too big for this reader.
    if (e.uncompSize > MAX_INFLATED) {
      const mb = (n) => Math.round(n / 1048576)
      const err = new Error(`this Word file holds ${mb(e.uncompSize)} MB of text in one part; the reader's limit is ${mb(MAX_INFLATED)} MB. Split it into smaller files.`)
      err.code = 'FILE_TOO_LARGE'
      throw err
    }
    return zlib.inflateRawSync(e.data, { maxOutputLength: MAX_INFLATED })
  }
  throw new Error(`unsupported zip compression ${e.method}`)
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

// Revision markup resolves to the accepted text, the document as it reads
// after every change is accepted: insertions (w:ins) and moved-to text
// (w:moveTo) stay; deletions (w:del), moved-from text (w:moveFrom) and field
// instructions (w:instrText) are not part of the page. A self-closing
// marker (<w:del .../>, a deleted paragraph mark) has no body and is left
// alone. Hidden text (w:vanish) is kept on purpose: the injection check
// must see what the lawyer cannot.
// One linear pass with a stack, not a lazy regex: with the regex, a file of
// unclosed deletions rescans the rest of the document per opening tag (a
// 340 KB crafted file took 2.4 s). A range is cut only when its closing tag
// exists, so malformed markup without one drops nothing.
const GONE_TAG = /<(\/?)w:(del|moveFrom|instrText|delText)\b[^>]*?(\/?)>/g

function dropRevisions(xml) {
  const cuts = []
  const open = []
  GONE_TAG.lastIndex = 0
  for (let m; (m = GONE_TAG.exec(xml));) {
    const [, closing, name, selfClose] = m
    if (selfClose) continue
    if (!closing) { open.push({ name, from: m.index + m[0].length }); continue }
    let i = open.length - 1
    while (i >= 0 && open[i].name !== name) i--
    if (i < 0) continue
    cuts.push([open[i].from, m.index])
    open.length = i
  }
  if (!cuts.length) return xml
  cuts.sort((a, b) => a[0] - b[0])
  let out = ''
  let at = 0
  for (const [from, to] of cuts) {
    if (to <= at) continue
    out += xml.slice(at, Math.max(from, at))
    at = to
  }
  return out + xml.slice(at)
}

function xmlToText(xml) {
  return dropRevisions(xml)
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

function realOf(p) { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
function inside(child, root) { const r = path.relative(path.resolve(root), path.resolve(child)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) }
function assertContained(file, roots, label) {
  if (!roots || !roots.length) return
  const abs = path.resolve(file)
  const real = realOf(abs)
  const ok = roots.some((root) => { const rr = path.resolve(root); return inside(abs, rr) && inside(real, realOf(rr)) })
  if (!ok) throw new Error(`"${label || path.basename(String(file))}" is outside the allowed folders, so OpenLex may not read it`)
}

// Parts that carry legal text outside the main body, in reading order.
// Comments (word/comments.xml) are deliberately left out: they are review
// chatter, not the document, and would read as if they were its text.
const EXTRA_PARTS = [['word/footnotes.xml', 'Footnotes'], ['word/endnotes.xml', 'Endnotes']]

function docxText(file, opts = {}) {
  if (!Buffer.isBuffer(file)) assertContained(file, opts.roots, path.basename(String(file)))
  const buf = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  const xml = readZipEntry(buf, 'word/document.xml')
  if (!xml) throw new Error('no word/document.xml — not a Word document')
  const sections = [xmlToText(xml.toString('utf8'))]
  for (const [name, label] of EXTRA_PARTS) {
    const part = readZipEntry(buf, name)
    if (!part) continue
    const text = xmlToText(part.toString('utf8'))
    if (text) sections.push(`[${label}]\n${text}`)
  }
  return sections.filter(Boolean).join('\n\n')
}

module.exports = { docxText, readZipEntry, zipEntry, xmlToText, MAX_INFLATED }
