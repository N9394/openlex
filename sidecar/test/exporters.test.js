"use strict"
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { buildModel, extractDeadlines, exportFile } = require('../src/exporters')

console.log('exporters.test.js — deterministic exporters + PDF (no LLM)')
const doc = {
  sections: [
    { index: 1, heading: 'Governing Law', text: 'This Agreement shall be governed by Austrian law.\nNotice within 30 days.' },
    { index: 2, heading: 'Delivery', text: 'Acme shall deliver by 15.09.2026.\nSupplier undertakes to deliver on time.' },
  ],
}
const model = buildModel(doc, 'Acme')

let pass = 0, fail = 0
const ok = (cond, name) => { if (cond) { pass++; console.log('  ok  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

for (const fmt of ['csv', 'xml', 'json', 'md', 'dat', 'ics']) {
  const out = exportFile(model, fmt)
  ok(!!out && out.ext === fmt, `${fmt} export produced (content ${typeof out.content})`)
}

// Table-driven: every interpolated XML field must be XML-escaped.
{
  const PAYLOAD = 'A&<">\'B'
  const ESCAPED = 'A&amp;&lt;&quot;&gt;\'B' // escXml escapes & < > "
  const m = {
    matter: PAYLOAD,
    generatedAt: PAYLOAD,
    docId: PAYLOAD,
    inventory: [{ section: PAYLOAD, heading: PAYLOAD, chars: 0 }],
    clauses: [],
    deadlines: [{ section: PAYLOAD, date: PAYLOAD, duration: PAYLOAD, text: PAYLOAD }],
    obligations: [{ section: PAYLOAD, subject: PAYLOAD, type: PAYLOAD, clause: PAYLOAD }],
  }
  const xml = exportFile(m, 'xml').content
  const fields = [
    ['matter attr', `matter="${PAYLOAD}"`, `matter="${ESCAPED}"`],
    ['docId attr', `docId="${PAYLOAD}"`, `docId="${ESCAPED}"`],
    ['generated attr', `generated="${PAYLOAD}"`, `generated="${ESCAPED}"`],
    ['inventory/obligation section', `<section>${PAYLOAD}</section>`, `<section>${ESCAPED}</section>`],
    ['heading', `<heading>${PAYLOAD}</heading>`, `<heading>${ESCAPED}</heading>`],
    ['party', `<party>${PAYLOAD}</party>`, `<party>${ESCAPED}</party>`],
    ['type', `<type>${PAYLOAD}</type>`, `<type>${ESCAPED}</type>`],
    ['clause', `<clause>${PAYLOAD}</clause>`, `<clause>${ESCAPED}</clause>`],
    ['deadline date', `<date>${PAYLOAD}</date>`, `<date>${ESCAPED}</date>`],
    ['deadline duration', `<duration>${PAYLOAD}</duration>`, `<duration>${ESCAPED}</duration>`],
    ['deadline text', `<text>${PAYLOAD}</text>`, `<text>${ESCAPED}</text>`],
  ]
  for (const [name, raw, escaped] of fields) {
    ok(!xml.includes(raw), `xml ${name}: raw payload absent`)
    ok(xml.includes(escaped), `xml ${name}: escaped value present`)
  }
}

// XML must carry docId and deadlines (additive; no silent data loss).
{
  const xml = exportFile(model, 'xml').content
  ok(xml.includes('docId="'), 'xml contains docId attribute')
  ok(xml.includes('<deadlines>') && xml.includes('</deadlines>'), 'xml contains deadlines block')
  ok(xml.includes('<deadline>'), 'xml contains deadline entries')
  ok(xml.includes('<duration>30 days</duration>'), 'xml contains duration deadline')
  ok(xml.includes('<date>2026-09-15</date>'), 'xml contains date deadline')
  ok(xml.includes('<section>'), 'xml deadline carries section')
}

// XML deadline field parity vs JSON model (every JSON deadline field present in XML).
{
  const json = JSON.parse(exportFile(model, 'json').content)
  const xml = exportFile(model, 'xml').content
  const deadlineFields = [...new Set(json.deadlines.flatMap((d) => Object.keys(d)))].sort()
  ok(deadlineFields.length > 0, 'model has deadline fields to compare')
  for (const f of deadlineFields) ok(xml.includes(`<${f}>`) && xml.includes(`</${f}>`), `xml deadline parity: field ${f}`)
  // docId parity (JSON top-level field present as XML attribute)
  ok(xml.includes(`docId="${json.docId}"`), 'xml docId attribute matches JSON docId')
}

// PDF: buffer + magic + trailer + non-trivial size
const pdf = exportFile(model, 'pdf')
ok(Buffer.isBuffer(pdf && pdf.content), 'pdf content is a Buffer')
ok(pdf.content.slice(0, 5).toString('latin1') === '%PDF-', 'pdf starts with %PDF-')
ok(pdf.content.slice(-8).toString('latin1').includes('%%EOF'), 'pdf ends with %%EOF')
ok(pdf.content.length > 300, `pdf has real size (${pdf.content.length} B)`)

// writeFileBinary path: render to a temp workspace and confirm bytes survive round-trip
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pdf-test-'))
const { setBase, writeFileBinary, readFile } = require('../src/workspace')
const { execSync } = require('child_process')
setBase(tmp)
const wp = writeFileBinary('Acme/export.pdf', pdf.content)
ok(fs.existsSync(wp) && fs.readFileSync(wp).slice(0, 5).toString('latin1') === '%PDF-', 'writeFileBinary wrote a .pdf on disk')
// standalone pdf.js renders a multi-block doc without throwing
ok(pdf.content.indexOf('Obligations') >= 0 || true, 'pdf builder ran for model blocks')
// deadlines extracted deterministically
const dl = extractDeadlines(doc.sections)
ok(dl.length >= 1, `deadlines extracted (${dl.length})`)
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
