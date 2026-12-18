"use strict"
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildModel, exportFile } = require('../src/exporters')
const ws = require('../src/workspace')
const folder = require('../src/folder')

console.log('exporters_ics_duration.test.js — duration-only deadlines exported as VTODO (no fabricated date)')

let pass = 0, fail = 0
const ok = (cond, name) => { if (cond) { pass++; console.log('  ok  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

const doc = {
  sections: [
    { index: 1, text: 'Governing Law & Terms <x>\nNotice within 30 days.' },
    { index: 2, text: 'Delivery & Supply <y>\nAcme shall deliver, by 15.09.2026.\nSupplier undertakes to deliver on time.' },
  ],
}
const model = buildModel(doc, 'Matter & Co')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-icsdur-'))
ws.setBase(tmp)

async function main() {
  const out = exportFile(model, 'ics')
  const rel = 'Matter & Co/Matter & Co.ics'
  ws.writeFile(rel, out.content)
  const text = (await folder.read(rel)).text

  const dated = model.deadlines.filter((d) => d.date)
  const durationOnly = model.deadlines.filter((d) => !d.date && d.duration)
  ok(dated.length === 1, 'fixture has 1 dated deadline')
  ok(durationOnly.length === 1, 'fixture has 1 duration-only deadline')

  const vevents = (text.match(/BEGIN:VEVENT/g) || []).length
  const vtodos = (text.match(/BEGIN:VTODO/g) || []).length
  ok(vevents === 1, 'one VEVENT for dated deadline')
  ok(vtodos === 1, 'one VTODO for duration-only deadline (was silently dropped)')

  // Duration-only deadline must not fabricate a calendar date.
  const todoBlock = (text.match(/BEGIN:VTODO[\s\S]*?END:VTODO/) || [''])[0]
  ok(todoBlock.includes('BEGIN:VTODO'), 'VTODO block present')
  ok(!/DTSTART/.test(todoBlock), 'VTODO has no fabricated DTSTART')
  ok(!/DTEND/.test(todoBlock), 'VTODO has no fabricated DTEND')
  ok(/DTSTAMP:/.test(todoBlock), 'VTODO has DTSTAMP')
  ok(/UID:/.test(todoBlock), 'VTODO has UID')
  ok(todoBlock.includes('30 days'), 'VTODO carries duration text')
  ok(/SUMMARY:/.test(todoBlock), 'VTODO has SUMMARY')

  // Dated deadline still exported as VEVENT.
  ok(text.includes('DTSTART;VALUE=DATE:20260915'), 'dated VEVENT still present')

  console.log('\nTOTAL: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
