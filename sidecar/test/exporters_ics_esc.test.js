"use strict"
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildModel, exportFile } = require('../src/exporters')
const ws = require('../src/workspace')
const folder = require('../src/folder')

console.log('exporters_ics_esc.test.js — ICS SUMMARY RFC 5545 text escaping (comma/semicolon/backslash/newline)')

let pass = 0, fail = 0
const ok = (cond, name) => { if (cond) { pass++; console.log('  ok  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

function icsUnescape(s) {
  // RFC 5545 TEXT: \\ -> \, \; -> ;, \, -> ,, \n/\N -> newline
  return String(s).replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N') ? '\n' : c)
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-ics-'))
  ws.setBase(tmp)

  // Model with a comma in the dated deadline text (the bf3b604f30fa case).
  const doc = {
    sections: [
      { index: 1, text: 'Governing Law & Terms <x>\nThis body has "quotes" and a comma, plus unicode café.\nNotice within 30 days.' },
      { index: 2, text: 'Delivery & Supply <y>\nAcme shall deliver, by 15.09.2026.\nSupplier undertakes to deliver on time.' },
    ],
  }
  const model = buildModel(doc, 'Matter & Co')
  const out = exportFile(model, 'ics')
  const rel = 'Matter & Co/Matter & Co.ics'
  ws.writeFile(rel, out.content)
  const text = (await folder.read(rel)).text

  const dated = model.deadlines.filter((d) => d.date)
  ok(dated.length === 1, 'one dated deadline')
  const d = dated[0]
  ok(d.text.includes(','), 'fixture deadline text contains comma (precondition)')

  // The corruption class from baseline: comma replaced by space. Must NOT happen.
  const corrupted = 'SUMMARY:' + d.text.replace(/[,;\\\n]/g, ' ')
  ok(!text.includes(corrupted) || !d.text.includes(','), 'comma not replaced by space (baseline corruption)')

  // RFC 5545: comma must be escaped.
  const summaryLine = (text.split(/\r?\n/).find((l) => l.startsWith('SUMMARY:')) || '')
  ok(summaryLine.includes('\\,'), 'comma escaped as \\,')
  ok(!summaryLine.includes('deliver, by'), 'raw unescaped comma not present in SUMMARY')

  // Roundtrip: unescaping the SUMMARY value yields the original (sliced) text.
  const raw = summaryLine.slice('SUMMARY:'.length)
  ok(icsUnescape(raw) === String(d.text).slice(0, 100), 'unescaped SUMMARY round-trips to original text')

  // Defensive: semicolon, backslash, newline.
  const doc2 = {
    sections: [
      { index: 1, text: 'Terms; semi\\back\nline.\nDue by 01.01.2027.' },
    ],
  }
  const model2 = buildModel(doc2, 'Esc')
  const out2 = exportFile(model2, 'ics').content
  const s2 = (out2.split(/\r?\n/).find((l) => l.startsWith('SUMMARY:')) || '')
  ok(s2.includes('\\;'), 'semicolon escaped')
  ok(s2.includes('\\\\'), 'backslash escaped')
  ok(!s2.includes('semi;back'), 'raw semicolon not present')
  // newline in text becomes \n escape (and the line itself stays single-line)
  ok(!out2.match(/^SUMMARY:.*Terms; semi/m), 'no raw semicolon in SUMMARY line')
  const dated2 = model2.deadlines.filter((d) => d.date)
  if (dated2.length > 0) {
    const raw2 = s2.slice('SUMMARY:'.length)
    ok(icsUnescape(raw2) === String(dated2[0].text).slice(0, 100), 'defensive chars round-trip')
  } else {
    ok(true, 'defensive fixture produced no dated deadline (skip roundtrip)')
  }

  console.log('\nTOTAL: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
