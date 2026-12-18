"use strict"
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildModel, exportFile } = require('../src/exporters')
const ws = require('../src/workspace')
const folder = require('../src/folder')

console.log('exporters_dat_esc.test.js — DAT roundtrip preserves special chars (no XML escaping)')

const doc = {
  sections: [
    { index: 1, text: 'Governing Law & Terms <x>\nThis body has "quotes" and a comma, plus unicode café.\nNotice within 30 days.' },
    { index: 2, text: 'Delivery & Supply <y>\nAcme shall deliver, by 15.09.2026.\nSupplier undertakes to deliver on time.' },
  ],
}
const model = buildModel(doc, 'Matter & Co')

let pass = 0, fail = 0
const ok = (cond, name) => { if (cond) { pass++; console.log('  ok  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-dat-'))
ws.setBase(tmp)

async function main() {
  const out = exportFile(model, 'dat')
  const rel = 'Matter & Co/Matter & Co.dat'
  ws.writeFile(rel, out.content)
  const text = (await folder.read(rel)).text
  const lines = text.trim().split(/\n/)
  ok(lines[0] === 'DOCID|BEGBATES|ENDBATES|FILE|TITLE|TEXT', 'header')
  const data = lines.slice(1)
  ok(data.length === model.inventory.length, 'row count')

  // The 4 escXml roundtrip cases (2 rows x 2 fields): raw heading must survive, not XML-escaped.
  for (let i = 0; i < model.inventory.length; i++) {
    const fields = (data[i] || '').split('|')
    ok(fields[4] === model.inventory[i].heading, 'row[' + i + '].TITLE heading (raw)')
    ok(fields[5] === model.inventory[i].heading + ' § ' + model.inventory[i].section, 'row[' + i + '].TEXT heading § section (raw)')
    ok(!fields[4].includes('&amp;') && !fields[4].includes('&lt;') && !fields[4].includes('&gt;'), 'row[' + i + '].TITLE not XML-escaped')
  }

  // Defensive: pipes/newlines in fields must not break the 6-column structure.
  const nasty = { sections: [{ index: 1, text: 'A | B\nC\r\nD' }] }
  const nastyModel = buildModel(nasty, 'Pipe')
  const nastyOut = exportFile(nastyModel, 'dat').content
  const nastyLine = nastyOut.trim().split(/\n/)[1] || ''
  const nastyFields = nastyLine.split('|')
  ok(nastyFields.length === 6, 'pipe/newline escaped: still 6 fields')
  ok(!nastyFields[4].includes('|'), 'pipe replaced in TITLE')
  ok(!nastyFields[4].includes('\n') && !nastyFields[4].includes('\r'), 'newlines replaced in TITLE')

  console.log('\nTOTAL: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
