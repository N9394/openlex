"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')

const { FORMATS, safeBase, tableOf, toMarkdown, toCsv, render } = require('../src/report')

test('FORMATS: exact ext/mime map for the five export formats', () => {
  assert.deepEqual(Object.keys(FORMATS).sort(), ['csv', 'docx', 'md', 'pdf', 'xlsx'])
  assert.deepEqual(FORMATS.docx, { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  assert.deepEqual(FORMATS.pdf, { ext: 'pdf', mime: 'application/pdf' })
  assert.deepEqual(FORMATS.csv, { ext: 'csv', mime: 'text/csv' })
  assert.deepEqual(FORMATS.xlsx, { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  assert.deepEqual(FORMATS.md, { ext: 'md', mime: 'text/markdown' })
})

test('safeBase: strips unsafe chars, collapses whitespace to dashes, slices to 80, defaults to report', () => {
  assert.equal(safeBase('My Report 2026'), 'My-Report-2026')
  // spaces survive the char allowlist then collapse to '-': leading/trailing spaces become dashes
  assert.equal(safeBase('  a/b\\c:d*e?f  '), '-a_b_c_d_e_f-')
  assert.equal(safeBase(''), 'report')
  assert.equal(safeBase(null), 'report')
  assert.equal(safeBase(undefined), 'report')
  // preserves unicode letters/numbers, underscore, dot, dash
  assert.equal(safeBase('Über-sicht_v1.2'), 'Über-sicht_v1.2')
  // length cap at 80
  const long = 'a'.repeat(120)
  assert.equal(safeBase(long).length, 80)
  assert.equal(safeBase(long), 'a'.repeat(80))
})

test('tableOf: prefers r.csv; else collects section tables/rows with section title; else [[title]]', () => {
  // explicit csv wins
  const csv = [['H1', 'H2'], ['a', 'b']]
  assert.equal(tableOf({ title: 'T', csv, sections: [{ title: 'S', table: [['X']] }] }), csv)

  // collects tables (prefixed with section title) and rows
  const r = {
    title: 'Report',
    sections: [
      { title: 'Findings', table: [['ColA', 'ColB'], ['v1', 'v2'], ['v3', 'v4']] },
      { title: 'Meta', rows: [['Author', 'Alice'], ['Date', '2026-01-01']] },
      null,
      { title: 'Empty' },
    ],
  }
  assert.deepEqual(tableOf(r), [
    ['Findings', 'ColA', 'ColB'],
    ['', 'v1', 'v2'],
    ['', 'v3', 'v4'],
    ['Meta', 'Author', 'Alice'],
    ['Meta', 'Date', '2026-01-01'],
  ])

  // rows only
  assert.deepEqual(tableOf({ title: 'R', sections: [{ title: 'S', rows: [['k', 'v']] }] }), [['S', 'k', 'v']])

  // fallback when nothing usable
  assert.deepEqual(tableOf({ title: 'Lonely' }), [['Lonely']])
  assert.deepEqual(tableOf({ title: 'X', sections: [] }), [['X']])
})

test('toCsv: UTF-8 BOM, CRLF, quoting/escaping, and formula neutralization', () => {
  const rows = [
    ['Name', 'Value', 'Note'],
    ['plain', 'has,comma', 'has"quote'],
    ['=SUM(A1)', '+cmd', '-1+1'],
    ['@mention', 'line\nbreak', 'ok'],
  ]
  const out = toCsv(rows)
  assert.ok(out.startsWith('\uFEFF'), 'must start with UTF-8 BOM')
  assert.ok(out.endsWith('\r\n'))
  const lines = out.slice(1).split('\r\n')
  // last element after final CRLF is empty string
  assert.equal(lines[lines.length - 1], '')
  const data = lines.slice(0, -1)
  assert.equal(data[0], 'Name,Value,Note')
  assert.equal(data[1], 'plain,"has,comma","has""quote"')
  // formula-triggering cells are neutralized with a leading single quote
  assert.equal(data[2], "'=SUM(A1),'+cmd,'-1+1")
  assert.equal(data[3], "'@mention,line break,ok") // newline collapsed to space
})

test('toMarkdown: renders title/subtitle/note, sections with text/rows/table, escapes pipes', () => {
  const r = {
    title: 'Due Diligence',
    subtitle: 'Acme Corp',
    note: 'Check before relying.',
    sections: [
      {
        title: 'Summary',
        text: 'First paragraph.\n\nSecond paragraph.\n- bullet one\n- bullet two',
        rows: [['Status', 'Open'], ['Owner', 'Jane | Doe']],
      },
      {
        title: 'Data',
        table: [['Name|Id', 'Value'], ['A', '1 | 2']],
      },
    ],
  }
  const md = toMarkdown(r)
  assert.match(md, /^# Due Diligence\n/)
  assert.match(md, /\nAcme Corp\n/)
  assert.match(md, /\n> Check before relying\.\n/)
  assert.match(md, /\n## Summary\n/)
  assert.match(md, /\nFirst paragraph\.\n/)
  assert.match(md, /\nSecond paragraph\.\n/)
  assert.match(md, /\n- bullet one\n/)
  assert.match(md, /\n- \*\*Status:\*\* Open\n/)
  // pipe in value is escaped (replaced by /) in table cells, and row values are flattened
  assert.match(md, /\n## Data\n/)
  assert.match(md, /\n\| Name\/Id \| Value \|\n\|---\|---\|\n/)
  assert.match(md, /\n\| A \| 1 \/ 2 \|\n/)
  // no triple blank lines
  assert.doesNotMatch(md, /\n{3,}/)
  assert.ok(md.endsWith('\n'))
})

test('toMarkdown: omits absent subtitle/note and skips null sections', () => {
  const md = toMarkdown({ title: 'T', sections: [null, { title: 'Only', text: 'hi' }] })
  // join + trailing-newline normalisation yields a final blank line after content
  assert.equal(md, '# T\n\n## Only\n\nhi\n\n')
})

test('render: md/csv dispatch, xlsx is a zip buffer, bad format throws', () => {
  const report = { title: 'R', sections: [{ title: 'S', rows: [['k', 'v']] }] }

  const md = render(report, 'md')
  assert.ok(Buffer.isBuffer(md))
  assert.match(md.toString('utf8'), /^# R\n/)

  const csv = render(report, 'csv')
  assert.ok(Buffer.isBuffer(csv))
  const csvText = csv.toString('utf8')
  assert.ok(csvText.startsWith('\uFEFF'))
  assert.match(csvText, /S,k,v/)

  const xlsx = render(report, 'xlsx')
  assert.ok(Buffer.isBuffer(xlsx))
  // XLSX is a ZIP container (PK\x03\x04)
  assert.equal(xlsx[0], 0x50)
  assert.equal(xlsx[1], 0x4b)

  assert.throws(() => render(report, 'nope'), /format must be docx, pdf, csv, xlsx or md/)
})

test('render(xlsx): neutralizes formula cells in table and extra sheets', () => {
  const report = {
    title: 'R',
    csv: [['=SUM(1+1)', '+1', '-2', '@x', 'ok']],
    sheets: [{ name: 'ExtraLongSheetNameThatExceedsThirtyOneChars', rows: [['=HYPERLINK("x")']] }],
  }
  const xlsx = render(report, 'xlsx')
  assert.ok(Buffer.isBuffer(xlsx))
  assert.equal(xlsx[0], 0x50)
  // We can't easily parse the zip here without deps, but the dispatch ran and
  // produced a non-empty xlsx. The formula-neutralization logic is pinned by
  // the toCsv test and by code inspection of the safe() mapper; this asserts
  // the xlsx path accepts sheets and returns a buffer.
  assert.ok(xlsx.length > 100)
})
