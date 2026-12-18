"use strict"
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildModel, exportFile } = require('../src/exporters')
const ws = require('../src/workspace')
const folder = require('../src/folder')
const { parseCsv } = require('../src/lists')

const doc = {
  sections: [
    { index: 1, text: 'Governing Law & Terms <x>\nThis body has "quotes" and a comma, plus unicode café.\nNotice within 30 days.' },
    { index: 2, text: 'Delivery & Supply <y>\nAcme shall deliver, by 15.09.2026.\nSupplier undertakes to deliver on time.' },
  ],
}
const model = buildModel(doc, 'Matter & Co')

let pass = 0, fail = 0
const perFmt = {}
for (const f of ['csv', 'xml', 'json', 'md', 'dat', 'ics']) perFmt[f] = { pass: 0, fail: 0 }
const ok = (fmt, cond, name) => {
  if (cond) { pass++; perFmt[fmt].pass++; console.log('  ok   [' + fmt + '] ' + name) }
  else { fail++; perFmt[fmt].fail++; console.log('  FAIL [' + fmt + '] ' + name) }
}

function xmlUnescape(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-rt-'))
ws.setBase(tmp)
const matter = 'Matter & Co'

async function main() {
  // ---------- JSON ----------
  {
    const fmt = 'json'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.json'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    let parsed = null
    try { parsed = JSON.parse(text) } catch (e) { parsed = null }
    ok(fmt, parsed !== null, 're-read parses as JSON')
    ok(fmt, parsed && parsed.matter === model.matter, 'matter')
    ok(fmt, parsed && parsed.generatedAt === model.generatedAt, 'generatedAt')
    ok(fmt, parsed && parsed.docId === model.docId, 'docId')
    ok(fmt, parsed && Array.isArray(parsed.clauses) && parsed.clauses.length === model.clauses.length, 'clauses count')
    for (let i = 0; i < model.clauses.length; i++) {
      ok(fmt, parsed && parsed.clauses[i].section === model.clauses[i].section, 'clause[' + i + '].section')
      ok(fmt, parsed && parsed.clauses[i].heading === model.clauses[i].heading, 'clause[' + i + '].heading')
      ok(fmt, parsed && parsed.clauses[i].chars === model.clauses[i].chars, 'clause[' + i + '].chars')
    }
    ok(fmt, parsed && Array.isArray(parsed.obligations) && parsed.obligations.length === model.obligations.length, 'obligations count')
    for (let i = 0; i < model.obligations.length; i++) {
      ok(fmt, parsed && parsed.obligations[i].section === model.obligations[i].section, 'obligation[' + i + '].section')
      ok(fmt, parsed && parsed.obligations[i].subject === model.obligations[i].subject, 'obligation[' + i + '].subject')
      ok(fmt, parsed && parsed.obligations[i].type === model.obligations[i].type, 'obligation[' + i + '].type')
      ok(fmt, parsed && parsed.obligations[i].clause === model.obligations[i].clause, 'obligation[' + i + '].clause')
    }
    ok(fmt, parsed && Array.isArray(parsed.inventory) && parsed.inventory.length === model.inventory.length, 'inventory count')
    for (let i = 0; i < model.inventory.length; i++) {
      ok(fmt, parsed && parsed.inventory[i].section === model.inventory[i].section, 'inventory[' + i + '].section')
      ok(fmt, parsed && parsed.inventory[i].heading === model.inventory[i].heading, 'inventory[' + i + '].heading')
      ok(fmt, parsed && parsed.inventory[i].chars === model.inventory[i].chars, 'inventory[' + i + '].chars')
    }
    ok(fmt, parsed && Array.isArray(parsed.deadlines) && parsed.deadlines.length === model.deadlines.length, 'deadlines count')
    for (let i = 0; i < model.deadlines.length; i++) {
      ok(fmt, parsed && parsed.deadlines[i].date === model.deadlines[i].date, 'deadline[' + i + '].date')
      ok(fmt, parsed && parsed.deadlines[i].text === model.deadlines[i].text, 'deadline[' + i + '].text')
      ok(fmt, parsed && parsed.deadlines[i].section === model.deadlines[i].section, 'deadline[' + i + '].section')
      if (model.deadlines[i].duration !== undefined) ok(fmt, parsed && parsed.deadlines[i].duration === model.deadlines[i].duration, 'deadline[' + i + '].duration')
    }
  }

  // ---------- CSV ----------
  {
    const fmt = 'csv'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.csv'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    const rows = parseCsv(text)
    ok(fmt, rows.length >= 1, 'has header')
    const header = rows[0].map((x) => x.trim())
    ok(fmt, header.join(',') === 'section,subject,type,clause', 'header fields')
    const data = rows.slice(1)
    ok(fmt, data.length === model.obligations.length, 'row count (' + data.length + ' vs ' + model.obligations.length + ')')
    const h = (name) => header.indexOf(name)
    for (let i = 0; i < model.obligations.length; i++) {
      const r = data[i] || []
      ok(fmt, String(r[h('section')]) === String(model.obligations[i].section), 'row[' + i + '].section')
      ok(fmt, r[h('subject')] === model.obligations[i].subject, 'row[' + i + '].subject')
      ok(fmt, r[h('type')] === model.obligations[i].type, 'row[' + i + '].type')
      ok(fmt, r[h('clause')] === model.obligations[i].clause, 'row[' + i + '].clause')
    }
  }

  // ---------- XML ----------
  {
    const fmt = 'xml'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.xml'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    const matterM = text.match(/matter="([^"]*)"/)
    ok(fmt, matterM && xmlUnescape(matterM[1]) === model.matter, 'matter attr')
    const genM = text.match(/generated="([^"]*)"/)
    ok(fmt, genM && xmlUnescape(genM[1]) === model.generatedAt, 'generated attr')
    const docRe = /<document>\s*<section>([\s\S]*?)<\/section>\s*<heading>([\s\S]*?)<\/heading>\s*<chars>([\s\S]*?)<\/chars>\s*<\/document>/g
    const docs = [...text.matchAll(docRe)]
    ok(fmt, docs.length === model.inventory.length, 'inventory count (' + docs.length + ' vs ' + model.inventory.length + ')')
    for (let i = 0; i < model.inventory.length; i++) {
      const m = docs[i]
      ok(fmt, m && xmlUnescape(m[1]) === String(model.inventory[i].section), 'inventory[' + i + '].section')
      ok(fmt, m && xmlUnescape(m[2]) === model.inventory[i].heading, 'inventory[' + i + '].heading')
      ok(fmt, m && xmlUnescape(m[3]) === String(model.inventory[i].chars), 'inventory[' + i + '].chars')
    }
    const obRe = /<obligation>\s*<section>([\s\S]*?)<\/section>\s*<party>([\s\S]*?)<\/party>\s*<type>([\s\S]*?)<\/type>\s*<clause>([\s\S]*?)<\/clause>\s*<\/obligation>/g
    const obs = [...text.matchAll(obRe)]
    ok(fmt, obs.length === model.obligations.length, 'obligations count (' + obs.length + ' vs ' + model.obligations.length + ')')
    for (let i = 0; i < model.obligations.length; i++) {
      const m = obs[i]
      ok(fmt, m && xmlUnescape(m[1]) === String(model.obligations[i].section), 'obligation[' + i + '].section')
      ok(fmt, m && xmlUnescape(m[2]) === model.obligations[i].subject, 'obligation[' + i + '].subject(party)')
      ok(fmt, m && xmlUnescape(m[3]) === model.obligations[i].type, 'obligation[' + i + '].type')
      ok(fmt, m && xmlUnescape(m[4]) === model.obligations[i].clause, 'obligation[' + i + '].clause')
    }
  }

  // ---------- MD ----------
  {
    const fmt = 'md'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.md'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    ok(fmt, text.startsWith('# ' + model.matter + ' — OpenLex analysis'), 'title line')
    ok(fmt, text.includes('Generated: ' + model.generatedAt), 'generated line')
    for (const c of model.clauses) {
      ok(fmt, text.includes('§' + c.section + ' ' + c.heading + ' (' + c.chars + ' chars)'), 'clause §' + c.section + ' rendered')
    }
    for (const o of model.obligations) {
      ok(fmt, text.includes('§' + o.section + ' [' + o.type + '] ' + o.subject + ': ' + o.clause), 'obligation §' + o.section + ' ' + o.subject + ' rendered')
    }
    for (const d of model.deadlines) {
      const key = d.date || d.duration || '?'
      ok(fmt, text.includes('- ' + key + ': ' + d.text), 'deadline ' + key + ' rendered')
    }
  }

  // ---------- DAT ----------
  {
    const fmt = 'dat'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.dat'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    ok(fmt, text.startsWith('DOCID|BEGBATES|ENDBATES|FILE|TITLE|TEXT'), 'header')
    const lines = text.trim().split(/\n/).slice(1)
    ok(fmt, lines.length === model.inventory.length, 'row count (' + lines.length + ' vs ' + model.inventory.length + ')')
    for (let i = 0; i < model.inventory.length; i++) {
      const fields = (lines[i] || '').split('|')
      ok(fmt, fields.length === 6, 'row[' + i + '] field count')
      const id = String(i + 1).padStart(6, '0')
      ok(fmt, fields[0] === id, 'row[' + i + '].DOCID')
      ok(fmt, fields[1] === 'LV' + id, 'row[' + i + '].BEGBATES')
      ok(fmt, fields[2] === 'LV' + id, 'row[' + i + '].ENDBATES')
      ok(fmt, fields[3] === '', 'row[' + i + '].FILE empty')
      ok(fmt, fields[4] === model.inventory[i].heading, 'row[' + i + '].TITLE heading (raw)')
      ok(fmt, fields[5] === model.inventory[i].heading + ' § ' + model.inventory[i].section, 'row[' + i + '].TEXT heading § section (raw)')
    }
  }

  // ---------- ICS ----------
  {
    const fmt = 'ics'
    const out = exportFile(model, fmt)
    const rel = matter + '/' + matter + '.ics'
    ws.writeFile(rel, out.content)
    const text = (await folder.read(rel)).text
    ok(fmt, text.includes('BEGIN:VCALENDAR'), 'calendar begin')
    ok(fmt, text.includes('END:VCALENDAR'), 'calendar end')
    const events = (text.match(/BEGIN:VEVENT/g) || []).length
    const dated = model.deadlines.filter((d) => d.date)
    ok(fmt, events === dated.length, 'event count (' + events + ' vs ' + dated.length + ' dated deadlines)')
    const expectedStamp = String(model.generatedAt).replace(/[-:]/g, '').slice(0, 15) + 'Z'
    ok(fmt, text.includes('DTSTAMP:' + expectedStamp), 'DTSTAMP deterministic from generatedAt')
    for (const d of dated) {
      const safe = d.date.replace(/-/g, '')
      ok(fmt, text.includes('DTSTART;VALUE=DATE:' + safe), 'DTSTART for ' + d.date)
      ok(fmt, text.includes('DTEND;VALUE=DATE:'), 'DTEND present')
      const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
      ok(fmt, text.includes('SUMMARY:' + esc(d.text)), 'SUMMARY RFC5545-escaped for ' + d.date)
    }
  }

  console.log('\nPer format:')
  for (const f of ['csv', 'xml', 'json', 'md', 'dat', 'ics']) {
    console.log('  ' + f + ': ' + perFmt[f].pass + ' passed, ' + perFmt[f].fail + ' failed')
  }
  console.log('\nTOTAL: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
