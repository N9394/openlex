"use strict"
/**
 * CSV formula-injection gate: one csvSafe for every CSV writer, payload set
 * from the export census (research/openlex-export-formula-injection-census-2026-12-16.md).
 *
 *   node --test test/csv_safe.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-csv-'))
process.env.LEXVAULT_DATA_DIR = DATA

const { csvSafe } = require('../src/csv_safe')
const workflows = require('../src/workflows')
const report = require('../src/report')
const analysis = require('../src/analysis')
const record = require('../src/record')
const exporters = require('../src/exporters')
const lists = require('../src/lists')
const grid = require('../src/grid')
const workspace = require('../src/workspace')

// The census payload set. Each one is evaluated as a formula (or breaks the
// row) by a spreadsheet when a CSV cell carries it raw.
const PAYLOADS = [
  '=1+1',
  '+1+1',
  '-1+1',
  '@SUM(1+1)',
  '\t=1+1',
  '\r=1+1',
  ' =1+1',
  '=HYPERLINK("http://example.invalid","x")',
]

test.before(() => workspace.setBase(path.join(DATA, 'ws')))
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

/** The cell text a spreadsheet sees (quotes removed, doubled quotes undone). */
function cellText(out) {
  const t = String(out)
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/""/g, '"') : t
}

/** Minimal RFC 4180 parser for the emitted files (quotes, CRLF, embedded breaks). */
function parseCsv(text) {
  const rows = []
  let row = []
  let cur = ''
  let q = false
  const s = String(text).replace(/^\ufeff/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++ } else q = false } else cur += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(cur); cur = '' }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = '' }
    else if (c === '\r') { if (s[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = '' }
    else cur += c
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row) }
  return rows
}

function assertNeutralised(out, payload, where) {
  assert.ok(cellText(out).startsWith("'"), `${where}: ${JSON.stringify(payload)} -> ${JSON.stringify(out)} is not neutralised`)
}

test('csvSafe neutralises every payload and keeps ordinary values', () => {
  for (const p of PAYLOADS) assertNeutralised(csvSafe(p), p, 'csvSafe')
  assert.strictEqual(csvSafe('hello'), 'hello')
  assert.strictEqual(csvSafe(''), '')
  assert.strictEqual(csvSafe(null), '')
  assert.strictEqual(csvSafe(42), '42')
  assert.strictEqual(csvSafe('a,b'), '"a,b"')
  assert.strictEqual(csvSafe('a"b'), '"a""b"')
  assert.strictEqual(csvSafe('a\rb'), '"a\rb"')
  assert.strictEqual(csvSafe('a\nb'), '"a\nb"')
})

test('workflows.csvCell (review + chronology; used by grid and lists) neutralises every payload', () => {
  for (const p of PAYLOADS) assertNeutralised(workflows.csvCell(p), p, 'workflows.csvCell')
})

test('grid export CSV neutralises every payload', () => {
  const doc = path.join(DATA, 'doc.txt')
  fs.writeFileSync(doc, 'fixture')
  const g = grid.create({ title: 'G', columns: [{ id: 'c1', label: 'C1', type: 'text' }], documents: [doc] })
  for (const p of PAYLOADS) {
    grid.setCell(g.id, { document: doc, column: 'c1', value: p })
    const out = grid.exportGrid(g.id)
    const csv = fs.readFileSync(out.files.find((f) => f.endsWith('.csv')), 'utf8')
    const cell = parseCsv(csv)[1][1]
    assert.ok(cell.startsWith("'") && cell.includes(p), `grid: ${JSON.stringify(p)} -> ${JSON.stringify(cell)}`)
  }
})

test('list export CSV neutralises every payload', () => {
  for (const p of PAYLOADS) {
    const l = lists.create({ title: 'L', items: [{ text: p }] })
    const out = lists.exportList(l.id)
    const csv = fs.readFileSync(out.files.find((f) => f.endsWith('.csv')), 'utf8')
    const cell = parseCsv(csv)[1][0]
    assert.ok(cell.startsWith("'"), `lists: ${JSON.stringify(p)} -> ${JSON.stringify(cell)}`)
  }
})

test('report CSV neutralises every payload and keeps BOM + CRLF', () => {
  for (const p of PAYLOADS) assert.ok(report.toCsv([[p]]).includes(csvSafe(p)), `report: ${JSON.stringify(p)}`)
  const out = report.toCsv([['a']])
  assert.ok(out.startsWith('\ufeff'), 'report keeps its UTF-8 BOM')
  assert.ok(out.endsWith('\r\n'), 'report keeps CRLF row endings')
})

test('analysis CSV neutralises every payload and keeps BOM + CRLF', () => {
  const base = { document: { language: 'en' }, risks: [], deadlines: [], obligations: [], keyTerms: [], clauses: [] }
  for (const p of PAYLOADS) {
    const a = { ...base, glossary: [{ term: p, explanation: 'e' }] }
    assert.ok(analysis.toCsv(a).includes(csvSafe(p)), `analysis: ${JSON.stringify(p)}`)
  }
  const out = analysis.toCsv({ ...base, glossary: [] })
  assert.ok(out.startsWith('\ufeff'), 'analysis keeps its UTF-8 BOM')
  assert.ok(out.endsWith('\r\n'), 'analysis keeps CRLF row endings')
})

test('record CSV neutralises every payload', () => {
  const v = { ok: true, text: 'ok', checkedAt: 0, fingerprint: 'fp', files: [] }
  for (const p of PAYLOADS) {
    const r = { summary: { text: 's' }, entries: [{ at: 0, type: 'action', title: 't', result: p, ai: [], lookups: [], permissions: [], blocked: [], window: '', matter: '' }] }
    const cells = parseCsv(record.toCsv(r, v, {})).flat()
    assert.ok(cells.includes(`'${p}`), `record: ${JSON.stringify(p)} -> ${JSON.stringify(cells)}`)
  }
})

test('exporters CSV neutralises every payload', () => {
  for (const p of PAYLOADS) {
    const out = exporters.exportFile({ obligations: [{ section: p, subject: 's', type: 't', clause: 'c' }] }, 'csv')
    assert.ok(out.content.includes(csvSafe(p)), `exporters: ${JSON.stringify(p)}`)
  }
})

test('legacy helper is byte-identical in behaviour to the sidecar helper', () => {
  const legacy = require('../../desktop/server-fixes/csv_safe.js')
  const cases = [...PAYLOADS, '', 'hello', 'a,b', 'a"b', 'a\r\nb', 'a\nb', '2026-12-16', '-12.5', '  x', '\u00e4']
  for (const c of cases) assert.strictEqual(legacy.csvSafe(c), csvSafe(c), JSON.stringify(c))
})

test('legacy writers route their CSV cells through the shared helper', () => {
  const ma = fs.readFileSync(path.join(__dirname, '../../desktop/server-fixes/ma_route.js'), 'utf8')
  assert.match(ma, /require\('\.\.\/services\/csv_safe'\)/, 'ma_route must load the helper')
  assert.match(ma, /\.map\(csvSafe\)\.join\(','\)/, 'ma_route must escape every cell')
  const ad = fs.readFileSync(path.join(__dirname, '../../desktop/server-fixes/auditDashboardService.js'), 'utf8')
  assert.match(ad, /require\('\.\/csv_safe'\)/, 'auditDashboardService must load the helper')
  assert.match(ad, /row\.map\(csvSafe\)\.join\(','\)/, 'auditDashboardService must escape every cell')
  const stage = fs.readFileSync(path.join(__dirname, '../../desktop/electron/scripts/stage-legacy-server.js'), 'utf8')
  assert.match(stage, /'csv_safe\.js': 'dist\/services\/csv_safe\.js'/, 'the helper must be staged')
})
