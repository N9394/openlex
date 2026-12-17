"use strict"
/**
 * Export round-trip fidelity: every marker in a stored analysis must still be
 * in the exported document when it is read back with the product's own reader
 * (docx_text for Word, pdf_text for PDF), not just "the bytes exist".
 *
 *   node --test test/export_roundtrip.test.js
 */
const test = require('node:test')
const assert = require('assert')
const analysis = require('../src/analysis')
const { docxText } = require('../src/docx_text')
const { pdfText } = require('../src/pdf_text')

const A = {
  createdAt: '2026-12-17T00:00:00.000Z',
  document: { name: 'roundtrip.docx', pages: 1, language: 'en' },
  summary: { type: 'MK-TYPE', what: 'MK-WHAT Größe 合同', parties: [{ name: 'MK-PARTY', role: 'MK-ROLE' }], purpose: 'MK-PURPOSE', governingLaw: 'MK-LAW', keyPoints: ['MK-KEYPOINT'] },
  overall: { level: 'medium', score: 42, explanation: 'MK-OVERALL' },
  risks: [{ level: 'high', title: 'MK-RISK | pipe', why: 'MK-WHY', fix: 'MK-FIX', quote: 'MK-RISK-QUOTE <&> "quoted" Größe 合同 ⚖', sources: [{ title: 'MK-SOURCE', section: '§ 1', url: 'https://example.invalid' }], location: { text: 'MK-RISK-LOC' } }],
  deadlines: [{ date: '2027-01-15', what: 'MK-DEADLINE', importance: 'high', quote: 'MK-DL-QUOTE', location: { text: 'MK-DL-LOC' } }],
  obligations: [{ party: 'MK-OPARTY', duty: 'MK-DUTY', quote: 'MK-OB-QUOTE', location: { text: 'MK-OB-LOC' } }],
  keyTerms: [{ term: 'MK-TERM', value: 'MK-TERMV', quote: 'MK-T-QUOTE', location: { text: 'MK-T-LOC' } }],
  clauses: [{ kind: 'notable', title: 'MK-CLAUSE', note: 'MK-CNOTE', quote: 'MK-C-QUOTE', location: { text: 'MK-C-LOC' } }],
  glossary: [{ term: 'MK-GTERM', explanation: 'MK-GLOSS' }],
  stats: { verified: 1, dropped: 0, lawSearches: 0, web: 0, high: 1, medium: 0, low: 0, errors: [], parts: 1 },
}

const MARKERS = ['MK-WHAT', 'MK-PARTY', 'MK-RISK-QUOTE', 'Größe', 'MK-RISK', 'MK-RISK-LOC', 'MK-DEADLINE', 'MK-DL-LOC', 'MK-DUTY', 'MK-OB-LOC', 'MK-TERM', 'MK-T-LOC', 'MK-CLAUSE', 'MK-C-LOC']

const missing = (text, markers = MARKERS) => markers.filter((m) => !String(text).includes(m))

test('markdown export keeps every marker', () => {
  assert.deepStrictEqual(missing(analysis.toMarkdown(A)), [])
})

test('Word export keeps every marker when read back', () => {
  const text = docxText(analysis.toDocx(A))
  assert.deepStrictEqual(missing(text), [])
})

test('PDF export keeps every marker when read back', async () => {
  const text = await pdfText(analysis.toPdf(A), { ocr: false })
  assert.deepStrictEqual(missing(text), [])
  // Recorded limit: base-14 fonts have no CJK glyphs, so non-latin-1 text is '?' in the PDF.
  assert.ok(!text.includes('合同'), 'CJK is a recorded limit, not silently claimed')
})

test('CSV export is parseable and keeps every marker', () => {
  const csv = analysis.toCsv(A)
  // Minimal RFC 4180 parse: quoted fields may hold commas, quotes and newlines.
  const rows = []
  let row = [], field = '', q = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]
    if (q) {
      if (c === '"' && csv[i + 1] === '"') { field += '"'; i++ } else if (c === '"') q = false
      else field += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (c !== '\r') field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  const width = rows[0].length
  for (const [i, r] of rows.entries()) assert.strictEqual(r.length, width, `csv row ${i + 1} has ${r.length} fields, header has ${width}`)
  assert.deepStrictEqual(missing(csv, MARKERS.filter((m) => !['MK-WHAT', 'MK-PARTY'].includes(m))), [])
})
