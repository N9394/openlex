"use strict"
/**
 * Read a file into text for the shared document model (doc.js): the one
 * reader the chat attachments, the analysis, the workflows and the batch
 * runs use.
 *
 *   .docx            Word (docx_text.js)
 *   .pdf             PDF text layer, scanned pages OCR'd on this computer (pdf_text.js, ocr.js)
 *   .xlsx            every sheet as tab-separated rows
 *   .eml             e-mail: headers, the text part, the names of attachments;
 *                    attached Word/PDF/text files are read too
 *   .txt .md .csv .json .xml .rtf .html …   plain text (HTML/RTF markup removed)
 *
 * Old binary formats (.doc, .xls, .msg) get a sentence that says what to do.
 * The one size rule (limits.js) applies before anything is read.
 *
 *   readDocument({ file } | { buffer, name }, { ocr }) →
 *     { name, kind, text, chars, pages, ocrPages, pagesRead?, pagesTotal?, tokens, attachments? }
 *     (pagesRead/pagesTotal are set for PDFs; pagesTotal is the file's page count)
 */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { Readable } = require('stream')
const { StringDecoder } = require('string_decoder')
const limits = require('./limits')

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.log', '.text'])
const KINDS = { '.docx': 'word', '.pdf': 'pdf', '.xlsx': 'excel', '.eml': 'email', '.html': 'html', '.htm': 'html', '.rtf': 'rtf' }
const OLD = {
  '.doc': 'This is the old Word format (.doc). Open it in Word and save it as .docx, then attach it again.',
  '.xls': 'This is the old Excel format (.xls). Open it in Excel and save it as .xlsx, then attach it again.',
  '.msg': 'Outlook .msg files cannot be read yet. In Outlook, use File → Save As → .eml (or forward it as an attachment), then attach that.',
  '.pages': 'Pages files cannot be read. Export it as Word (.docx) or PDF first.',
}
const SUPPORTED = ['.docx', '.pdf', '.xlsx', '.eml', '.html', '.htm', '.rtf', ...TEXT_EXT]
// Zip/markup formats: an extraction that yields no text from a non-empty
// file is a failed read (corrupt file, empty body, markup-only HTML),
// never a silent empty document — downstream analysis must not proceed
// on nothing (item 234 PF-G2). Deliberate exclusions, pinned by
// parser_contract.test.js / read_fuzz.test.js on main: .eml keeps its
// lenient-empty contract ("no readable content", callers guard), .pdf
// throws its own no-text-layer error, text kinds are left to their
// callers (attachments.js guards them, folder.js lists them), and
// zero-byte buffers keep the fuzz-pinned string return. A valid
// empty-sheet .xlsx still passes: its text carries the sheet header.
const STRUCTURED = new Set(['.docx', '.xlsx', '.html', '.htm', '.rtf'])

/** Rough token count (the same 4-characters rule compress.js uses, a little more for safety). */
const tokensFor = (text) => Math.ceil(String(text || '').length / 3.8)

/** Pages: PDF page markers when present, else ~3,000 characters per page. */
function pagesOf(text) {
  const marks = String(text || '').match(/\[Page \d+(?: · OCR)?\]/g)
  if (marks && marks.length) return marks.length
  return Math.max(1, Math.ceil(String(text || '').length / 3000))
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') { try { return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) } catch { return m } }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

function htmlText(html) {
  return decodeEntities(String(html)
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|table|section|article)>/gi, '\n')
    .replace(/<(td|th)[^>]*>/gi, '\t')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function rtfText(rtf) {
  let s = String(rtf)
  s = s.replace(/\{\\\*[^{}]*\}/g, '') // destinations
  s = s.replace(/\\par[d]?\b ?/g, '\n').replace(/\\line\b ?/g, '\n').replace(/\\tab\b ?/g, '\t')
  s = s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => Buffer.from([parseInt(h, 16)]).toString('latin1'))
  s = s.replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode((+n + 65536) % 65536))
  s = s.replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '')
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

// ── Excel (.xlsx): shared strings + every sheet, rows as tab-separated lines ──
// Excel stores a date as a number and says it is a date only in the cell's
// number format (styles.xml), so a deadline list would otherwise read as
// serials. The epoch is 1899-12-30: it matches the real calendar from serial 61
// on, and Excel's non-existent 1900-02-29 (serial 60) is why the day is added
// back below 61.
const EXCEL_EPOCH = Date.UTC(1899, 11, 30)
const DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])

/** Is a custom number format a date/time? Quoted literals, [sections] and \escapes are not tokens. */
function isDateFormat(code) {
  const bare = String(code || '').replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '')
  return /[ydhs]/i.test(bare)
}

/** The cellXfs indexes whose number format is a date/time (a Set of style ids). */
function dateStyles(stylesXml) {
  const custom = {}
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = (m[0].match(/numFmtId="(\d+)"/) || [])[1]
    if (id !== undefined) custom[id] = decodeEntities((m[0].match(/formatCode="([^"]*)"/) || [])[1] || '')
  }
  const ids = new Set()
  const xfs = (stylesXml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/) || [''])[0]
  let i = 0
  for (const m of xfs.matchAll(/<xf\b[^>]*>/g)) {
    const id = +((m[0].match(/numFmtId="(\d+)"/) || [])[1] || 0)
    if (DATE_FMT_IDS.has(id) || isDateFormat(custom[id])) ids.add(i)
    i++
  }
  return ids
}

/** An Excel serial to a UTC date, with the time appended when it is not midnight. */
function excelDate(serial) {
  const secs = Math.round(serial * 86400) + (serial < 61 ? 86400 : 0)
  const iso = new Date(EXCEL_EPOCH + secs * 1000).toISOString()
  return secs % 86400 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`
}

// Excel's grid is 16,384 columns (XFD). A crafted cell ref must not allocate past it.
const XLSX_MAX_COLS = 16384

/** Inflate one zip entry in chunks, capped like readZipEntry (a bomb must not exhaust memory). */
async function* inflateEntry(entry, cap) {
  if (entry.method === 0) { yield entry.data; return }
  if (entry.method !== 8) throw new Error(`unsupported zip compression ${entry.method}`)
  const inflate = zlib.createInflateRaw()
  Readable.from([entry.data]).pipe(inflate)
  let total = 0
  for await (const chunk of inflate) {
    total += chunk.length
    if (total > cap) { inflate.destroy(); throw new Error('the Excel sheet is larger than OpenLex reads') }
    yield chunk
  }
}

/** One <row> as a tab-separated line (null when every cell is empty). */
function xlsxRow(row, shared, styles) {
  const cells = []
  for (const c of row.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
    const ref = (c.match(/\br="([A-Z]+)\d+"/) || [])[1]
    const col = ref ? Math.min([...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1, XLSX_MAX_COLS - 1) : cells.length
    const type = (c.match(/\bt="([^"]+)"/) || [])[1]
    const style = +((c.match(/\bs="(\d+)"/) || [])[1] || 0)
    const formula = (c.match(/<f\b[^>]*>([\s\S]*?)<\/f>/) || [])[1]
    let v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1]
    if (type === 's') v = shared[+v] ?? ''
    else if (type === 'inlineStr') v = (c.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')
    else if (type === 'b') v = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : v
    else if (styles.has(style) && v !== undefined && Number.isFinite(Number(v))) v = excelDate(Number(v))
    if (v === undefined && formula !== undefined) v = `[uncached formula: ${formula.trim() || 'no expression'}]`
    v = decodeEntities(v ?? '')
    while (cells.length < col) cells.push('')
    cells[col] = String(v).replace(/[\t\n]+/g, ' ')
  }
  return cells.some((x) => x !== '') ? cells.join('\t') : null
}

async function xlsxText(buf) {
  const { zipEntry, MAX_INFLATED } = require('./docx_text')
  const text = async (name) => {
    const e = zipEntry(buf, name)
    if (!e) return ''
    const dec = new StringDecoder('utf8')
    let out = ''
    for await (const chunk of inflateEntry(e, MAX_INFLATED)) out += dec.write(chunk)
    return out + dec.end()
  }
  const styles = dateStyles(await text('xl/styles.xml'))
  const shared = []
  for (const si of (await text('xl/sharedStrings.xml')).match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push(decodeEntities((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')))
  }
  const wb = await text('xl/workbook.xml')
  if (!wb) throw new Error('not an Excel workbook (.xlsx)')
  const rels = await text('xl/_rels/workbook.xml.rels')
  const target = {}
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = (m[0].match(/Id="([^"]+)"/) || [])[1]
    const t = (m[0].match(/Target="([^"]+)"/) || [])[1]
    if (id && t) target[id] = t.replace(/^\/?xl\//, '').replace(/^\//, '')
  }
  const out = []
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = decodeEntities((m[0].match(/name="([^"]*)"/) || [])[1] || 'Sheet')
    const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1]
    const entry = zipEntry(buf, `xl/${target[rid] || ''}`)
    if (!entry) continue
    // Rows are parsed as they arrive: the sheet XML is never held whole.
    const rows = []
    const dec = new StringDecoder('utf8')
    let tail = ''
    let chars = 0
    const takeRows = () => {
      let r
      while ((r = tail.match(/<row\b[\s\S]*?<\/row>/))) {
        const line = xlsxRow(r[0], shared, styles)
        if (line) rows.push(line)
        tail = tail.slice(r.index + r[0].length)
      }
    }
    for await (const chunk of inflateEntry(entry, MAX_INFLATED)) {
      const s = dec.write(chunk)
      chars += s.length
      tail += s
      takeRows()
      if (tail.length > MAX_INFLATED) throw new Error('the Excel sheet is larger than OpenLex reads')
    }
    const last = dec.end()
    chars += last.length
    tail += last
    takeRows()
    if (!chars) continue
    out.push(`=== Sheet: ${name} ===\n${rows.join('\n')}`)
  }
  return out.join('\n\n')
}

// ── E-mail (.eml): headers, the readable body, attachments ──────────────
function decodeWords(s) {
  // RFC 2047 encoded words: =?utf-8?B?...?= / =?iso-8859-1?Q?...?=
  return String(s || '').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, enc, data) => {
    try {
      const buf = enc.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
      return /utf-?8/i.test(cs) ? buf.toString('utf8') : buf.toString('latin1')
    } catch { return data }
  })
}

function parseHeaders(raw) {
  const h = {}
  for (const line of raw.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return h
}

function decodeBody(body, headers) {
  const enc = String(headers['content-transfer-encoding'] || '').toLowerCase()
  const charset = (String(headers['content-type'] || '').match(/charset="?([^";\s]+)/i) || [])[1] || 'utf-8'
  let buf
  if (enc === 'base64') buf = Buffer.from(body.replace(/\s+/g, ''), 'base64')
  else if (enc === 'quoted-printable') buf = Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
  else buf = Buffer.from(body, 'latin1')
  return { buf, text: () => (/utf-?8/i.test(charset) ? buf.toString('utf8') : buf.toString('latin1')) }
}

function mimeParts(raw, depth = 0) {
  const split = raw.search(/\r?\n\r?\n/)
  const headers = parseHeaders(split < 0 ? raw : raw.slice(0, split))
  const body = split < 0 ? '' : raw.slice(split).replace(/^\r?\n\r?\n/, '')
  const type = String(headers['content-type'] || 'text/plain').toLowerCase()
  const boundary = (String(headers['content-type'] || '').match(/boundary="?([^";]+)"?/i) || [])[1]
  if (type.startsWith('multipart/') && boundary && depth < 5) {
    const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\s*`)).filter((p) => p.trim() && !/^--\s*$/.test(p))
    return parts.flatMap((p) => mimeParts(p, depth + 1))
  }
  const disp = String(headers['content-disposition'] || '')
  const filename = decodeWords((disp.match(/filename\*?="?([^";]+)"?/i) || String(headers['content-type'] || '').match(/name="?([^";]+)"?/i) || [])[1] || '')
  return [{ headers, type, body, filename, attachment: /attachment/i.test(disp) || !!filename }]
}

async function emlText(buf, opts) {
  const raw = buf.toString('latin1')
  const parts = mimeParts(raw)
  const top = parseHeaders(raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/))))
  const head = ['From', 'To', 'Cc', 'Date', 'Subject'].map((k) => (top[k.toLowerCase()] ? `${k}: ${decodeWords(top[k.toLowerCase()])}` : '')).filter(Boolean)
  let body = ''
  const plain = parts.find((p) => !p.attachment && p.type.startsWith('text/plain'))
  const html = parts.find((p) => !p.attachment && p.type.startsWith('text/html'))
  if (plain) body = decodeBody(plain.body, plain.headers).text()
  else if (html) body = htmlText(decodeBody(html.body, html.headers).text())
  const attachments = []
  const attachedText = []
  for (const p of parts.filter((x) => x.attachment && x.filename)) {
    attachments.push(p.filename)
    const ext = path.extname(p.filename).toLowerCase()
    if (!SUPPORTED.includes(ext) || ext === '.eml') continue
    try {
      const r = await readDocument({ buffer: decodeBody(p.body, p.headers).buf, name: p.filename }, opts)
      if (r.text.trim()) attachedText.push(`=== Attachment: ${p.filename} ===\n${r.text}`)
    } catch { /* unreadable attachment: listed by name only */ }
  }
  return {
    text: [head.join('\n'), body.replace(/\r\n/g, '\n').trim(), attachments.length ? `Attachments: ${attachments.join(', ')}` : '', ...attachedText].filter(Boolean).join('\n\n'),
    attachments,
  }
}

function realOf(p) { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
function inside(child, root) { const r = path.relative(path.resolve(root), path.resolve(child)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) }

/**
 * Containment boundary for raw path reads: a file path must resolve inside an
 * allowed root (matter folders, workspace, or current working folder). Symlinks
 * are resolved so an in-root link pointing out is rejected. Used as defense in
 * depth behind resolveDoc() caller-side strict resolution.
 */
function assertContained(file, { roots = [], label = 'file' } = {}) {
  if (!roots.length) return
  const abs = path.resolve(file)
  const real = realOf(abs)
  const ok = roots.some((root) => {
    const rr = path.resolve(root)
    const rrReal = realOf(rr)
    // Realpath containment is the security boundary (rejects symlink escapes).
    // Also accept the string-vs-real alias case (macOS /var <-> /private/var)
    // where one path form is inside the root but the other differs only by alias.
    return (inside(abs, rr) || inside(abs, rrReal) || inside(real, rr)) && inside(real, rrReal)
  })
  if (!ok) throw new Error(`"${label}" is outside the allowed folders, so OpenLex may not read it`)
}

function defaultRoots(matterId) {
  const roots = []
  try { roots.push(...require('./workflows').matterFolders(matterId)) } catch { /* no matter context */ }
  try { roots.push(require('./workspace').base()) } catch { /* no workspace */ }
  try { const fo = require('./folder'); const cur = fo.current?.(); if (cur?.root) roots.push(cur.root) } catch { /* no folder */ }
  return roots.filter(Boolean)
}

/**
 * Read one file. `src` is { file } (a path) or { buffer, name }.
 * opts.ocr: OCR scanned PDF pages on this computer (default true).
 * opts.roots: when set (array), path reads must resolve inside one of these roots.
 * opts.matterId + opts.strict: compute allowed roots (matter folders + workspace + folder) and enforce.
 */
async function readDocument(src = {}, opts = {}) {
  const name = String(src.name || (src.file ? path.basename(src.file) : 'document')).slice(0, 200)
  const ext = path.extname(name).toLowerCase()
  if (OLD[ext]) { const e = new Error(`${name}: ${OLD[ext]}`); e.code = 'UNSUPPORTED'; throw e }
  let buf = src.buffer
  if (!buf) {
    const roots = Array.isArray(opts.roots) ? opts.roots : (opts.strict ? defaultRoots(opts.matterId || null) : null)
    if (roots && roots.length) assertContained(src.file, { roots, label: name })
    const st = fs.statSync(src.file)
    limits.checkSize(name, st.size)
    buf = fs.readFileSync(src.file)
  } else limits.checkSize(name, buf.length)
  let text = ''
  let attachments
  let pdfCounts
  let kind = KINDS[ext] || 'text'
  // The binary parsers throw their own raw errors (pdf.js, zlib, the zip
  // reader). The lawyer gets one coded, plain sentence instead; the original
  // error stays on `cause` for the logs. Already-coded errors pass through.
  const binary = ext === '.docx' || ext === '.pdf' || ext === '.xlsx' || ext === '.eml'
  try {
    if (ext === '.docx') text = require('./docx_text').docxText(buf)
    else if (ext === '.pdf') {
      const r = await require('./pdf_text').pdfRead(buf, { ocr: opts.ocr !== false })
      text = r.text
      pdfCounts = { pagesRead: r.pagesRead, pagesTotal: r.pagesTotal }
    }
    else if (ext === '.xlsx') text = await xlsxText(buf)
    else if (ext === '.eml') ({ text, attachments } = await emlText(buf, opts))
    else if (ext === '.html' || ext === '.htm') text = htmlText(buf.toString('utf8'))
    else if (ext === '.rtf') text = rtfText(buf.toString('latin1'))
    else if (TEXT_EXT.has(ext) || !ext) {
      // Binary check: a NUL byte in the first 8 KB is not text.
      if (buf.subarray(0, 8192).includes(0)) { const e = new Error(`${name}: this kind of file cannot be read; save it as Word, PDF or text`); e.code = 'UNSUPPORTED'; throw e }
      text = buf.toString('utf8').replace(/^﻿/, '')
    } else {
      const e = new Error(`${name}: this kind of file cannot be read; save it as Word, PDF or text`)
      e.code = 'UNSUPPORTED'
      throw e
    }
    // A malformed .eml can parse to nothing (no headers, no body, no attachments).
    // That is not a usable document; surface it as coded UNREADABLE, not an empty result.
    if (ext === '.eml' && !String(text || '').trim() && !(Array.isArray(attachments) && attachments.length)) {
      const e = new Error(`${name}: the file could not be read. It may be damaged, or not a real email file.`)
      e.code = 'UNREADABLE'
      throw e
    }
  } catch (err) {
    if (!binary || (err && err.code)) throw err
    const what = { '.docx': 'Word', '.pdf': 'PDF', '.xlsx': 'Excel', '.eml': 'email' }[ext]
    // OCR already speaks plainly about a scan with no text; keep that sentence.
    const message = /^no text layer/.test(String(err && err.message))
      ? `${name}: ${err.message}`
      : `${name}: the file could not be read. It may be damaged, or not a real ${what} file.`
    const e = new Error(message, { cause: err })
    e.code = 'UNREADABLE'
    throw e
  }
  text = String(text || '').replace(/\r\n/g, '\n')
  if (STRUCTURED.has(ext) && buf.length > 0 && !text.trim()) {
    const e = new Error(`${name}: no text found — this file may be corrupt, empty, or carry no readable text`)
    e.code = 'EMPTY'
    throw e
  }
  const ocrPages = (text.match(/\[Page \d+ · OCR\]/g) || []).length
  return { name, kind, bytes: buf.length, text, chars: text.length, pages: pagesOf(text), ocrPages, ...(pdfCounts || {}), tokens: tokensFor(text), ...(attachments ? { attachments } : {}) }
}

module.exports = { readDocument, tokensFor, pagesOf, htmlText, rtfText, xlsxText, SUPPORTED, assertContained, defaultRoots }
