"use strict"
const path = require('path')
/**
 * Plain text from a PDF via Mozilla pdf.js (Apache-2.0), fully local.
 * Pages are marked "[Page N]" so findings and citations can point to them.
 * Pages without a text layer (scans) are OCR'd on the machine (ocr.js) and
 * marked "[Page N · OCR]" — OCR text can contain recognition errors, and
 * quote verification then checks against that text. A document over the
 * page cap ends with "[Pages N-M not read]" and reports pagesRead/pagesTotal.
 */

const fs = require('fs')

let pdfjs = null
async function lib() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return pdfjs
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

async function pdfText(file, opts) {
  return (await pdfRead(file, opts)).text
}

/**
 * Read a PDF and report what was read: the text (with a marker when the page
 * cap cut the document) and pagesRead/pagesTotal.
 */
async function pdfRead(file, { maxPages = 2000, ocr = true, roots = null } = {}) {
  if (!Buffer.isBuffer(file)) assertContained(file, roots)
  const raw = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  const data = new Uint8Array(raw) // a copy: pdf.js may detach its input
  const { getDocument } = await lib()
  const doc = await getDocument({ data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise
  const total = doc.numPages
  const pages = []
  try {
    for (let n = 1; n <= Math.min(total, maxPages); n++) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      let line = ''
      const lines = []
      for (const item of content.items) {
        line += item.str
        if (item.hasEOL) { lines.push(line); line = '' }
      }
      if (line) lines.push(line)
      const text = lines.map((l) => l.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
      pages.push({ n, text })
      page.cleanup()
    }
  } finally {
    await doc.destroy()
  }
  // Scanned pages: little or no text layer → OCR just those pages.
  const scanned = ocr ? pages.filter((p) => p.text.replace(/\s/g, '').length < 20).map((p) => p.n) : []
  let ocrError = null
  if (scanned.length) {
    try {
      const got = await require('./ocr').ocrPdf(raw, scanned)
      for (const p of pages) if (got[p.n] && got[p.n].trim()) { p.text = got[p.n].trim(); p.ocr = true }
    } catch (err) { ocrError = err.message }
  }
  const body = pages.map((p) => `[Page ${p.n}${p.ocr ? ' · OCR' : ''}]\n${p.text}`).join('\n\n')
  if (body.replace(/\[Page \d+( · OCR)?\]/g, '').trim().length < 20) {
    throw new Error(`no text layer (scanned PDF?)${ocrError ? ` — OCR failed: ${ocrError}` : ' — OCR found no text'}`)
  }
  // A cut document must say so: the analysis would otherwise answer from the
  // first maxPages pages as if they were the whole file.
  const text = pages.length < total ? `${body}\n\n[Pages ${pages.length + 1}-${total} not read]` : body
  return { text, pagesRead: pages.length, pagesTotal: total }
}

module.exports = { pdfText, pdfRead }
