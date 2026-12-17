"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-clauses-'))
process.env.LEXVAULT_DATA_DIR = DATA

const cl = require('../src/clauses')

const LIAB = 'Die Haftung des Auftragnehmers ist auf den Auftragswert begrenzt, ausgenommen Vorsatz und grobe Fahrlässigkeit. Die Haftung für entgangenen Gewinn ist ausgeschlossen.'
const docA = `Werkvertrag Alpha\n\n§ 1 Gegenstand\nDer Auftragnehmer erstellt eine Software nach Anlage 1 und übergibt sie bis zum 30.10.2026 an den Auftraggeber.\n\n§ 9 Haftung\n${LIAB}\n`

test('ENOENT: load returns empty cache (no error)', () => {
  assert.deepStrictEqual(cl.search({}), [])
  assert.deepStrictEqual(cl.overview(), { files: 0, types: cl.TYPES.map(([id, label]) => ({ id, label, count: 0 })).concat([{ id: 'other', label: 'Other', count: 0 }]) })
})

test('seed clause then corrupt: updateFile throws and keeps backup', () => {
  cl.updateFile('/firm/alpha.docx', docA, '')
  const good = fs.readFileSync(cl.STORE, 'utf8')
  fs.writeFileSync(cl.STORE, good.slice(0, Math.floor(good.length / 2)))
  cl._reset()
  assert.throws(() => cl.updateFile('/firm/beta.docx', docA, ''), (e) => e.code === 'CLAUSES_CORRUPT')
  assert.strictEqual(fs.readFileSync(cl.STORE, 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.dirname(cl.STORE)).filter((x) => x.includes('clauses.json.corrupt-'))
  assert.ok(backups.length >= 1)
  cl._reset()
  fs.writeFileSync(cl.STORE, good)
  cl._reset()
  assert.strictEqual(cl.search({ type: 'liability' })[0].uses, 1)
})

test('garbage: search() throws CLAUSES_CORRUPT', () => {
  const good = fs.readFileSync(cl.STORE, 'utf8')
  cl._reset()
  fs.writeFileSync(cl.STORE, '{not json')
  cl._reset()
  assert.throws(() => cl.search({}), (e) => e.code === 'CLAUSES_CORRUPT')
  cl._reset()
  fs.writeFileSync(cl.STORE, good)
  cl._reset()
})

test('empty file: removeFile() throws CLAUSES_CORRUPT', () => {
  const good = fs.readFileSync(cl.STORE, 'utf8')
  cl._reset()
  fs.writeFileSync(cl.STORE, '')
  cl._reset()
  assert.throws(() => cl.removeFile('/firm/alpha.docx'), (e) => e.code === 'CLAUSES_CORRUPT')
  cl._reset()
  fs.writeFileSync(cl.STORE, good)
  cl._reset()
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
