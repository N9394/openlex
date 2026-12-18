"use strict"
const { exportFile } = require('../src/exporters')

console.log('exporters_ics_dtstamp.test.js — ICS DTSTAMP is deterministic (derived from model.generatedAt)')

let pass = 0, fail = 0
const ok = (cond, name) => { if (cond) { pass++; console.log('  ok  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

const model = {
  matter: 'M',
  generatedAt: '2026-12-18T00:00:00.000Z',
  docId: '',
  clauses: [],
  obligations: [],
  inventory: [],
  deadlines: [{ date: '2026-09-15', text: 'deliver by 15.09.2026', section: 2 }],
}

function withFakeNow(iso, fn) {
  const Real = Date
  const fixed = new Real(iso)
  global.Date = class extends Real {
    constructor(...a) { if (a.length) return new Real(...a); return new Real(fixed) }
    static now() { return fixed.getTime() }
    static parse(...a) { return Real.parse(...a) }
    static UTC(...a) { return Real.UTC(...a) }
  }
  try { return fn() } finally { global.Date = Real }
}

const a = withFakeNow('2026-01-01T00:00:00Z', () => exportFile(model, 'ics').content)
const b = withFakeNow('2027-06-15T12:30:00Z', () => exportFile(model, 'ics').content)

ok(a === b, 'same model yields identical ICS bytes across different wall-clock times')
const stamp = (a.match(/DTSTAMP:([^\r\n]+)/) || [])[1]
ok(stamp === '20261218T000000Z', 'DTSTAMP derived from model.generatedAt')
ok((a.match(/DTSTAMP:/g) || []).length === 1, 'one DTSTAMP per VEVENT')

// Different model.generatedAt => different DTSTAMP (not a constant).
const model2 = { ...model, generatedAt: '2025-01-02T03:04:05.000Z' }
const c = exportFile(model2, 'ics').content
const stamp2 = (c.match(/DTSTAMP:([^\r\n]+)/) || [])[1]
ok(stamp2 === '20250102T030405Z', 'DTSTAMP reflects model.generatedAt value')
ok(a !== c, 'different generatedAt produces different bytes')

console.log('\nTOTAL: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
