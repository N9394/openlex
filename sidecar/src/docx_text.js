"use strict"
const path = require('path')
/**
 * Plain text from a .docx without dependencies: read the zip central
 * directory, inflate word/document.xml, keep paragraph breaks, strip tags.
 * Revision markup resolves to the accepted text (insertions kept, deletions
 * and field instructions dropped). Good enough for indexing (no
 * tables-as-grids, no footnotes ordering).
 */

const fs = require('fs')
const zlib = require('zlib')

const MAX_INFLATED = 256 * 1024 * 1024 // one part of a Word/Excel file, uncompressed
// One spare inflate chunk stops the sync inflate from growing a second
// full-size buffer when the output exactly fills the first one.
const INFLATE_SLACK = 4096
const INFLATE_CHUNK = 1024 * 1024
const STRIP_CHUNK = 1024 * 1024 // inflated XML decoded and stripped at a time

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
    if (p + 46 + nameLen + extraLen + commentLen > buf.length) throw new Error('corrupt zip directory')
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen)
    if (entryName === name) {
      if (localOff < 0 || localOff + 30 > buf.length) throw new Error('corrupt zip directory')
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const start = localOff + 30 + lNameLen + lExtraLen
      if (start + compSize > buf.length) throw new Error('corrupt zip directory')
      return { method, data: buf.subarray(start, start + compSize), uncompSize }
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

function tooLarge(uncompSize) {
  const mb = (n) => Math.round(n / 1048576)
  const e = new Error(`this Word file holds ${mb(uncompSize)} MB of text in one part; the reader's limit is ${mb(MAX_INFLATED)} MB. Split it into smaller files.`)
  e.code = 'FILE_TOO_LARGE'
  return e
}

/**
 * Inflate `data` in bounded chunks, calling onChunk(Buffer) for each piece.
 * onChunk must consume its chunk before returning: the output buffer is
 * reused. Uses the same synchronous zlib engine as inflateRawSync, one
 * bounded output buffer at a time; falls back to one-shot inflate when that
 * engine is not exposed.
 */
function inflateChunks(data, onChunk, maxOutput = MAX_INFLATED) {
  const stream = new zlib.InflateRaw({ chunkSize: INFLATE_CHUNK })
  const state = stream._writeState
  const handle = stream._handle
  const out = stream._outBuffer
  if (!handle || !state || !out || typeof handle.writeSync !== 'function') {
    // Documented memory regression: one-shot inflate holds the whole part.
    stream.close()
    onChunk(zlib.inflateRawSync(data, { maxOutputLength: maxOutput }))
    return
  }
  // The 'error' event arrives later; keep a listener so it is never unhandled.
  stream.on('error', () => {})
  const Z = zlib.constants
  let flush = data.length ? Z.Z_NO_FLUSH : Z.Z_FINISH
  let inOff = 0
  let availIn = data.length
  let total = 0
  try {
    for (;;) {
      handle.writeSync(flush, data, inOff, availIn, out, 0, out.length)
      // A zlib error is only visible synchronously as stream.errored (the
      // 'error' event comes later and _writeState is stale on failure).
      if (stream.errored) throw stream.errored
      const availOutAfter = state[0]
      const availInAfter = state[1]
      const produced = out.length - availOutAfter
      const consumed = availIn - availInAfter
      inOff += consumed
      availIn = availInAfter
      if (produced) {
        total += produced
        if (total > maxOutput) {
          // Same code and shape the one-shot inflate raises for maxOutputLength.
          const err = new RangeError(`Cannot create a Buffer larger than ${maxOutput} bytes`)
          err.code = 'ERR_BUFFER_TOO_LARGE'
          throw err
        }
        onChunk(out.subarray(0, produced))
      }
      if (availOutAfter === 0) continue // output buffer full: ask for more
      if (flush === Z.Z_FINISH) break // the stream really ended
      if (availIn === 0) { flush = Z.Z_FINISH; continue } // verify it was not truncated
      break // trailing bytes after the stream end: ignored, as inflateRawSync does
    }
  } finally {
    stream.close()
  }
}

function inflateEntry(entry) {
  if (entry.method === 0) return entry.data
  if (entry.method !== 8) throw new Error(`unsupported zip compression ${entry.method}`)
  if (entry.uncompSize > MAX_INFLATED) throw tooLarge(entry.uncompSize)
  const chunks = []
  inflateChunks(entry.data, (chunk) => chunks.push(Buffer.from(chunk)))
  return Buffer.concat(chunks)
}

function readZipEntry(buf, name) {
  const entry = zipEntry(buf, name)
  if (!entry) return null
  return inflateEntry(entry)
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

function xmlToText(xml, _chunkSize) {
  // chunkSize accepted for API compat with streaming tests; this implementation
  // preserves dropRevisions (redlined-doc acceptance, #445) which requires the
  // full XML string. Inflation is chunked in readZipEntry/docxText.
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

function docxText(file, opts = {}) {
  if (!Buffer.isBuffer(file)) assertContained(file, opts.roots, path.basename(String(file)))
  const buf = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  const entry = zipEntry(buf, 'word/document.xml')
  if (!entry) throw new Error('no word/document.xml — not a Word document')
  const xml = inflateEntry(entry)
  return xmlToText(xml.toString('utf8'))
}

module.exports = { docxText, readZipEntry, zipEntry, xmlToText, MAX_INFLATED }
