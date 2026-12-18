"use strict"
/**
 * Export fidelity: every stored row (finding, deadline, obligation, key term,
 * clause, legal term) appears exactly once in each export format - Word, PDF,
 * CSV, Markdown - and a row's level still matches the stored analysis.
 *
 * Exports are what leave the office: a dropped risk or a duplicated row used
 * to pass because the tests asserted a handful of strings. This renders one
 * stored analysis with N rows of each type and re-reads every export with its
 * own parser (docx_text, pdf_text, a CSV split, Markdown lines).
 *
 *   node --test test/export_fidelity.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-export-fidelity-'))
process.env.LEXVAULT_DATA_DIR = DATA

const ws = require('../src/workspace')
ws.setBase(path.join(DATA, 'ws'))
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const matters = require('../src/matters')
const analysis = require('../src/analysis')
const config = require('../src/config')
const { docxText } = require('../src/docx_text')
const { pdfText } = require('../src/pdf_text')

const matterId = matters.create({ title: 'Export fidelity', number: '2026-98' }).id

// ── the stored analysis: N rows of every kind ───────────────────────────────
const N = 3
const LEVELS = ['high', 'medium', 'low']
const title = (kind, i) => `${kind}-${'ALPHA BRAVO CHARLIE'.split(' ')[i]}-${i + 1}`
const loc = (i) => ({ section: i + 1, page: null, text: `§ ${i + 1}`, pos: i })

const stored = {
  id: 'an_fedcba9876543210',
  matterId,
  createdAt: '2026-12-17T00:00:00.000Z',
  overall: { level: 'medium', score: 55, explanation: 'Overall risk.' },
  readability: {},
  document: { name: 'fidelity.docx', pages: 3, language: 'en', ocrPages: 0 },
  summary: { type: 'Contract', what: 'A contract.', parties: [{ name: 'Acme', role: 'supplier' }], purpose: 'Purpose', governingLaw: 'Austria', keyPoints: ['A point.'] },
  stats: { verified: 6, dropped: 0, lawSearches: 0, web: false, high: 1, medium: 1, low: 1, errors: [], parts: 1, strategy: { mode: 'full', parts: 1 } },
  risks: LEVELS.map((level, i) => ({ level, title: title('FINDING', i), why: `Reason ${i + 1}.`, quote: `Quote ${i + 1}.`, location: loc(i), sources: [], fix: `Fix ${i + 1}.`, fixCheck: ['checked', 'corrected', 'unchecked'][i] })),
  deadlines: LEVELS.map((importance, i) => ({ importance, what: title('DEADLINE', i), when: `in ${i + 1} months`, date: `2026-0${i + 1}-15`, quote: `Deadline quote ${i + 1}.`, location: loc(i + 3) })),
  obligations: LEVELS.map((_, i) => ({ party: i % 2 ? 'Billa' : 'Acme', duty: title('OBLIGATION', i), quote: `Obligation quote ${i + 1}.`, location: loc(i + 6) })),
  keyTerms: LEVELS.map((_, i) => ({ term: title('TERM', i), value: `Value ${i + 1}.`, quote: `Term quote ${i + 1}.`, location: loc(i + 9) })),
  clauses: [
    { kind: 'notable', title: title('CLAUSE', 0), category: 'law', note: 'Note 1.', quote: 'Clause quote 1.', location: loc(12) },
    { kind: 'missing', title: title('CLAUSE', 1), importance: 'critical', note: 'Note 2.', quote: '', location: { section: null, page: null, text: '', pos: Number.MAX_SAFE_INTEGER } },
    { kind: 'notable', title: title('CLAUSE', 2), category: 'payment', note: 'Note 3.', quote: 'Clause quote 3.', location: loc(14) },
  ],
  glossary: LEVELS.map((_, i) => ({ term: title('GLOSSARY', i), explanation: `Explanation ${i + 1}.` })),
}
fs.mkdirSync(path.join(config.DATA_DIR, 'analyses'), { recursive: true })
fs.writeFileSync(path.join(config.DATA_DIR, 'analyses', `${stored.id}.json`), JSON.stringify(stored))

// A legacy stored row: older records can lack a location (stripPos keeps it
// optional), and three of the four exporters used to throw on it.
const legacy = { ...stored, id: 'an_0123456789abcdef', clauses: [{ kind: 'notable', title: 'LEGACY-CLAUSE-1 no location', note: 'Note.', quote: 'Quote.' }] }
fs.writeFileSync(path.join(config.DATA_DIR, 'analyses', `${legacy.id}.json`), JSON.stringify(legacy))

// ── parsing each format back to text ────────────────────────────────────────
/** One CSV record list, quotes honoured (the exporter quotes commas/newlines). */
function csvRecords(text) {
  const s = String(text).replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++ } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' } else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' } else if (c !== '\r') field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  return rows
}

const parse = async (format, buf) => {
  if (format === 'md') return buf.toString('utf8')
  if (format === 'csv') return csvRecords(buf.toString('utf8'))
  if (format === 'docx') return docxText(buf)
  return pdfText(buf, { ocr: false })
}

// ── the checks ─────────────────────────────────────────────────────────────
/** Text with page markers gone and whitespace collapsed to one space. */
const norm = (s) => String(s).replace(/\[Page \d+(?: · OCR)?\]/g, ' ').replace(/\s+/g, ' ').trim()
/** Text with page markers and ALL whitespace gone (PDF wraps and joins words). */
const squash = (s) => String(s).replace(/\[Page \d+(?: · OCR)?\]/g, '').replace(/\s+/g, '')

const LEVEL_WORDS = { high: ['high', 'high risk'], medium: ['medium', 'medium risk'], low: ['low', 'low risk'], critical: ['critical'], recommended: ['recommended'], optional: ['optional'] }
const levelOf = (word) => {
  const w = String(word).toLowerCase()
  for (const [level, words] of Object.entries(LEVEL_WORDS)) if (words.includes(w)) return level
  return null
}
/** The level words in a piece of text, in order (titles are level-free). */
function levelsIn(text) {
  const out = []
  const re = /\b(high risk|medium risk|low risk|high|medium|low|critical|recommended|optional)\b/gi
  for (const m of String(text).matchAll(re)) out.push(levelOf(m[1]))
  return out
}

/** The section between one heading line and the next known heading. */
function section(text, heading, headings) {
  const lines = String(text).split('\n')
  const start = lines.findIndex((l) => l.trim().replace(/^#+\s*/, '') === heading)
  if (start < 0) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim().replace(/^#+\s*/, '')
    if (headings.includes(t)) { end = i; break }
  }
  return lines.slice(start + 1, end).join('\n')
}

const HEADINGS = ['Risks', 'Deadlines and dates', 'Who has to do what', 'Key terms', 'Notable and missing clauses', 'Legal terms in plain words', 'How this was checked']
const EXPECTED = {
  risks: { heading: 'Risks', rows: stored.risks.map((r) => ({ title: r.title, level: r.level })), levels: true },
  deadlines: { heading: 'Deadlines and dates', rows: stored.deadlines.map((d) => ({ title: d.what, level: d.importance })), levels: true },
  obligations: { heading: 'Who has to do what', rows: stored.obligations.map((o) => ({ title: o.duty, level: null })), levels: false },
  keyTerms: { heading: 'Key terms', rows: stored.keyTerms.map((t) => ({ title: t.term, level: null })), levels: false },
  clauses: { heading: 'Notable and missing clauses', rows: stored.clauses.map((c) => ({ title: c.title, level: null })), levels: false },
  glossary: { heading: 'Legal terms in plain words', rows: stored.glossary.map((g) => ({ title: g.term, level: null })), levels: false },
}

/**
 * Audit one parsed export: every expected title exactly once, and the level
 * words of a section in the stored row order.
 * @returns {{ type, title, count, level }[]} one entry per expected row
 */
function audit(format, text) {
  const out = []
  for (const [type, exp] of Object.entries(EXPECTED)) {
    const body = section(text, exp.heading, HEADINGS)
    assert.ok(body.trim(), `${format}/${type}: section "${exp.heading}" not found`)
    // PDF wraps (and can join) words, so compare there without whitespace.
    const hay = format === 'pdf' ? squash(body) : norm(body)
    const levels = exp.levels ? levelsIn(format === 'pdf' ? body : norm(body)) : []
    if (exp.levels) assert.deepStrictEqual(levels, exp.rows.map((r) => r.level), `${format}/${type}: level sequence`)
    exp.rows.forEach((row, i) => {
      const needle = format === 'pdf' ? squash(row.title) : row.title
      const count = hay.split(needle).length - 1
      out.push({ type, title: row.title, count, level: exp.levels ? levels[i] : row.level })
    })
  }
  return out
}

const ratio = (rows) => {
  const good = rows.filter((r) => r.count === 1).length
  return { good, total: rows.length, pct: Math.round((good / rows.length) * 100) }
}

test('every stored row appears exactly once in Word, PDF, CSV and Markdown with its level', async () => {
  const table = []
  for (const format of ['docx', 'pdf', 'csv', 'md']) {
    const r = analysis.exportAnalysis(stored.id, format, { write: false })
    const buf = Buffer.from(r.data, 'base64')
    if (format === 'csv') {
      const records = csvRecords(buf.toString('utf8'))
      const head = records[0]
      const ti = head.indexOf('Title')
      const li = head.indexOf('Level')
      const body = records.slice(1)
      for (const [type, exp] of Object.entries(EXPECTED)) {
        for (const row of exp.rows) {
          const hits = body.filter((rec) => rec[ti] === row.title)
          table.push({ format, type, title: row.title, count: hits.length, level: row.level })
          if (row.level != null && hits.length === 1) assert.strictEqual(String(hits[0][li] || '').toLowerCase(), row.level, `csv/${type}: level of ${row.title}`)
        }
      }
    } else {
      for (const row of audit(format, await parse(format, buf))) table.push({ format, ...row })
    }
  }
  const byFormat = {}
  for (const f of ['docx', 'pdf', 'csv', 'md']) byFormat[f] = ratio(table.filter((r) => r.format === f))
  console.log('rows in/out:', Object.entries(byFormat).map(([f, x]) => `${f} ${x.good}/${x.total} (${x.pct}%)`).join(', '))
  const missing = table.filter((r) => r.count === 0)
  const duplicated = table.filter((r) => r.count > 1)
  assert.strictEqual(missing.length, 0, `missing: ${missing.map((r) => `${r.format}/${r.title}`).join(', ')}`)
  assert.strictEqual(duplicated.length, 0, `duplicated: ${duplicated.map((r) => `${r.format}/${r.title} x${r.count}`).join(', ')}`)
  for (const f of Object.keys(byFormat)) assert.strictEqual(byFormat[f].pct, 100, `${f}: ${byFormat[f].good}/${byFormat[f].total}`)
})

test('a deliberately broken exporter is caught (the check has teeth)', async () => {
  const pdf = require('../src/pdf')
  const original = pdf.renderPdf
  // Drop the first glossary row: exactly what a regression that loses one
  // legal term would produce (a level-carrying row would also trip the level
  // sequence assertion, which the main test already covers).
  pdf.renderPdf = (blocks) => original(blocks.map((b) => (b.title === 'Legal terms in plain words' ? { ...b, rows: b.rows.slice(1) } : b)))
  try {
    const r = analysis.exportAnalysis(stored.id, 'pdf', { write: false })
    const rows = audit('pdf', await pdfText(Buffer.from(r.data, 'base64'), { ocr: false }))
    const lost = rows.filter((x) => x.count === 0)
    assert.deepStrictEqual(lost.map((x) => x.title), [stored.glossary[0].term])
    assert.notStrictEqual(ratio(rows).pct, 100)
  } finally { pdf.renderPdf = original }
})

test('a stored row without a location does not break the export', async () => {
  for (const format of ['docx', 'pdf', 'csv', 'md']) {
    const r = analysis.exportAnalysis(legacy.id, format, { write: false })
    assert.ok(r.bytes > 0, format)
    const text = await parse(format, Buffer.from(r.data, 'base64'))
    const hay = format === 'pdf' ? squash(text) : format === 'csv' ? JSON.stringify(text) : norm(text)
    const needle = format === 'pdf' ? squash('LEGACY-CLAUSE-1 no location') : 'LEGACY-CLAUSE-1 no location'
    assert.ok(hay.includes(needle), `${format}: legacy clause title missing`)
  }
})
