"use strict"
/**
 * Plain text from a .docx without dependencies: read the zip central
 * directory, inflate word/document.xml, keep paragraph breaks, strip tags.
 * Good enough for indexing (no tables-as-grids, no footnotes ordering).
 *
 * The XML is inflated and stripped in bounded chunks, so a large part is
 * never held as one inflated Buffer plus one full JS string plus full-size
 * regex copies at the same time: one reused inflate buffer, one decoded
 * slice, a bounded text buffer, and the extracted text itself. (Retained
 * slices can keep a decoded slice alive until the text buffer is flattened;
 * that bounds retention to the inflated size, not to a full extra copy.)
 */

const fs = require('fs')
const zlib = require('zlib')
const { StringDecoder } = require('string_decoder')

const MAX_INFLATED = 256 * 1024 * 1024 // one part of a Word/Excel file, uncompressed
// One spare inflate chunk stops the sync inflate from growing a second
// full-size buffer when the output exactly fills the first one.
const INFLATE_SLACK = 4096
const INFLATE_CHUNK = 1024 * 1024
const STRIP_CHUNK = 1024 * 1024 // inflated XML decoded and stripped at a time

/** One zip entry: compressed bytes, method and declared uncompressed size. */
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

/** A declared part size over the cap gets a plain coded error, before any allocation. */
function tooLarge(uncompSize) {
  const mb = (n) => Math.round(n / 1048576)
  const e = new Error(`this Word file holds ${mb(uncompSize)} MB of text in one part; the reader's limit is ${mb(MAX_INFLATED)} MB. Split it into smaller files.`)
  e.code = 'FILE_TOO_LARGE'
  return e
}

/** Inflate one whole zip entry (kept for the other readers of this module). */
function readZipEntry(buf, name) {
  const entry = zipEntry(buf, name)
  if (!entry) return null
  if (entry.method === 0) return entry.data
  if (entry.method !== 8) throw new Error(`unsupported zip compression ${entry.method}`)
  // A zip bomb (a few MB that inflate to gigabytes) must not exhaust memory.
  if (entry.uncompSize > MAX_INFLATED) throw tooLarge(entry.uncompSize)
  // Size the output buffer from the directory: one allocation of the real
  // size instead of the sync inflate's geometric growth (2x).
  return zlib.inflateRawSync(entry.data, { chunkSize: entry.uncompSize + INFLATE_SLACK, maxOutputLength: MAX_INFLATED })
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
          const e = new RangeError(`Cannot create a Buffer larger than ${maxOutput} bytes`)
          e.code = 'ERR_BUFFER_TOO_LARGE'
          throw e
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

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const ENTITY = /^&(#x[0-9a-f]+|#\d+|\w+);$/i
const BODY = /^[#\w]*/i

/** Decode one `&…;` candidate exactly as the old whole-string regex did; null when it is no entity. */
function decodeEntity(candidate) {
  const m = ENTITY.exec(candidate)
  if (!m) return null
  const e = m[1]
  if (e[0] === '#') {
    const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd'
  }
  return ENTITIES[e] ?? candidate
}

/**
 * The old chain, as one streaming pass:
 *   <w:tab/> -> \t · <w:(br|cr)/> -> \n · </w:p> -> \n · <[^>]+> -> ''
 *   entities · [ \t]+\n -> \n · \n{3,} -> \n\n · trim
 * Each stage feeds the next exactly as the sequential replaces did, so a
 * tag removed between two entity characters still joins them.
 */
function createTextSink() {
  const chunks = []
  // Text is buffered, and every 256 KB the buffer is flattened in place and
  // kept. A flat copy drops the sliced strings it was built from, so their
  // 1 MB decoded parents do not stay pinned by a few retained characters.
  let builder = ''
  const BUILDER_FLUSH = 256 * 1024
  const push = (s) => {
    builder += s
    if (builder.length < BUILDER_FLUSH) return
    builder.charCodeAt(0) // flatten the cons string in place
    chunks.push(builder)
    builder = ''
  }
  // stage 4: trim. The last string is held whole (never sliced) so nothing
  // is copied just to find the trailing whitespace.
  let started = false
  let hold = null
  let holdTail = 0
  let held = []
  const flush = () => {
    if (hold) push(hold)
    for (const x of held) push(x)
    hold = null
    held = []
    holdTail = 0
  }
  const emit = (s) => {
    if (!started) {
      s = s.replace(/^\s+/, '')
      if (!s) return
      started = true
    }
    if (/^\s*$/.test(s)) { held.push(s); return }
    flush()
    const m = /\s+$/.exec(s)
    if (m) { hold = s; holdTail = m[0].length } else push(s)
  }
  // stage 3: whitespace (runs of newlines cross slices). Works on segments of
  // the slice, so nothing full-size is copied here.
  let spaces = ''
  let newlines = 0
  const whitespace = (s) => {
    // Extend the held spaces; they are dropped before a newline, and are
    // interior (emitted) before anything else.
    const lead = /^[ \t]+/.exec(s)
    if (lead) { spaces += lead[0]; s = s.slice(lead[0].length) }
    if (!s) return
    if (s[0] === '\n') spaces = ''
    else if (spaces) { emit(spaces); spaces = ''; newlines = 0 }
    let last = 0
    let m
    const re = /\n+/g
    while ((m = re.exec(s))) {
      const text = s.slice(last, m.index).replace(/[ \t]+$/, '')
      if (text) { emit(text); newlines = 0 } // text between two runs ends the first one
      const n = Math.min(newlines + m[0].length, 2) - newlines
      if (n > 0) emit('\n'.repeat(n))
      newlines = Math.min(newlines + m[0].length, 2)
      last = m.index + m[0].length
    }
    let rest = s.slice(last)
    const heldSpaces = /[ \t]+$/.exec(rest)
    if (heldSpaces) { spaces = heldSpaces[0]; rest = rest.slice(0, rest.length - heldSpaces[0].length) }
    if (rest) { emit(rest); newlines = 0 }
  }
  // stage 2: entities (a candidate can span slices, and tags removed in
  // between belong to it)
  let candidate = ''
  const entities = (s) => {
    while (s) {
      if (candidate) {
        const end = s.indexOf(';')
        if (end < 0) {
          const body = BODY.exec(s)[0]
          candidate += body
          s = s.slice(body.length)
          if (!s) return
          // The candidate cannot match any more (the body has no '&' to
          // retry at): the regex leaves it as text.
          const rest = candidate.slice(1)
          candidate = ''
          whitespace('&')
          whitespace(rest)
          continue
        }
        candidate += s.slice(0, end + 1)
        // On a failed match the regex retries at the next '&' in the candidate.
        for (;;) {
          const decoded = decodeEntity(candidate)
          if (decoded !== null) { whitespace(decoded); break }
          const next = candidate.indexOf('&', 1)
          if (next < 0) { whitespace(candidate); break }
          whitespace(candidate.slice(0, next))
          candidate = candidate.slice(next)
        }
        candidate = ''
        s = s.slice(end + 1)
      } else {
        const amp = s.indexOf('&')
        if (amp < 0) return whitespace(s)
        if (amp > 0) whitespace(s.slice(0, amp))
        candidate = '&'
        s = s.slice(amp + 1)
      }
    }
  }
  // stage 1: tags (a tag can span slices)
  let tag = null
  const tags = (s) => {
    while (s) {
      if (tag !== null) {
        const end = s.indexOf('>')
        if (end < 0) { tag += s; return }
        tag += s.slice(0, end + 1)
        s = s.slice(end + 1)
        const whole = tag
        tag = null
        if (whole === '<w:tab/>') entities('\t')
        else if (whole === '<w:br/>' || whole === '<w:cr/>' || whole === '</w:p>') entities('\n')
        else if (whole.length > 2) { /* any other tag is dropped */ }
        else entities(whole) // "<>" is not a tag to the old regex
      } else {
        const lt = s.indexOf('<')
        if (lt < 0) return entities(s)
        if (lt > 0) entities(s.slice(0, lt))
        tag = '<'
        s = s.slice(lt + 1)
      }
    }
  }
  return {
    /** Feed a piece of the XML text. */
    write(s) { if (s) tags(s) },
    /** Flush every stage and return the extracted text. */
    end() {
      if (tag !== null) entities(tag)
      if (candidate) { whitespace(candidate); candidate = '' }
      // Whatever stage 3 still holds is trailing whitespace; trim drops it.
      if (hold) push(hold.slice(0, hold.length - holdTail))
      if (builder) chunks.push(builder)
      return chunks.join('')
    },
  }
}

/** Feed a Buffer through the text sink, decoding UTF-8 across slice edges. */
function stripBuffer(sink, buf, chunkSize = STRIP_CHUNK) {
  const decoder = new StringDecoder('utf8')
  for (let i = 0; i < buf.length; i += chunkSize) {
    sink.write(decoder.write(buf.subarray(i, Math.min(i + chunkSize, buf.length))))
  }
  sink.write(decoder.end())
}

function xmlToText(xml, chunkSize = STRIP_CHUNK) {
  const sink = createTextSink()
  for (let i = 0; i < xml.length; i += chunkSize) sink.write(xml.slice(i, i + chunkSize))
  return sink.end()
}

/** Feed one zip entry's text into the sink; the file buffer is local to this call. */
function stripEntry(entry, sink) {
  const decoder = new StringDecoder('utf8')
  const feed = (chunk) => sink.write(decoder.write(chunk))
  if (entry.method === 0) feed(entry.data)
  else inflateChunks(entry.data, feed)
  sink.write(decoder.end())
}

/** Read the Word part of `file` into the sink; the file buffer stays inside this call. */
function stripFile(file, sink) {
  const buf = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  const entry = zipEntry(buf, 'word/document.xml')
  if (!entry) throw new Error('no word/document.xml — not a Word document')
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`unsupported zip compression ${entry.method}`)
  if (entry.method === 8 && entry.uncompSize > MAX_INFLATED) throw tooLarge(entry.uncompSize)
  stripEntry(entry, sink)
}

function docxText(file) {
  const sink = createTextSink()
  // The join in end() is the last big allocation; the file buffer is
  // unreachable by then, so a collection at that point can give it back.
  stripFile(file, sink)
  return sink.end()
}

module.exports = { docxText, readZipEntry, xmlToText }
