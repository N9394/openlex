"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-analysis-'))
process.env.LEXVAULT_DATA_DIR = DATA

const analysis = require('../src/analysis')

const fileFor = (id) => path.join(DATA, 'analyses', `${id}.json`)
const seed = (id) => {
  fs.mkdirSync(path.join(DATA, 'analyses'), { recursive: true })
  const a = { id, createdAt: new Date().toISOString(), document: 'd', stats: { high: 0, medium: 0, low: 0, verified: 0, dropped: 0 } }
  fs.writeFileSync(fileFor(id), JSON.stringify(a))
  return a
}

test('ENOENT: get throws "unknown analysis"', () => {
  assert.throws(() => analysis.get('an_0000000000000000'), /unknown analysis/)
})

test('seed analysis then corrupt: get() throws ANALYSIS_CORRUPT and keeps backup', () => {
  seed('an_aaaaaaaaaaaaaaaa')
  const good = fs.readFileSync(fileFor('an_aaaaaaaaaaaaaaaa'), 'utf8')
  fs.writeFileSync(fileFor('an_aaaaaaaaaaaaaaaa'), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => analysis.get('an_aaaaaaaaaaaaaaaa'), (e) => e.code === 'ANALYSIS_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor('an_aaaaaaaaaaaaaaaa'), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.join(DATA, 'analyses')).filter((x) => x.includes('an_aaaaaaaaaaaaaaaa.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor('an_aaaaaaaaaaaaaaaa'), good)
  const a = analysis.get('an_aaaaaaaaaaaaaaaa')
  assert.strictEqual(a.id, 'an_aaaaaaaaaaaaaaaa')
})

test('garbage: get() throws ANALYSIS_CORRUPT', () => {
  seed('an_bbbbbbbbbbbbbbbb')
  const good = fs.readFileSync(fileFor('an_bbbbbbbbbbbbbbbb'), 'utf8')
  fs.writeFileSync(fileFor('an_bbbbbbbbbbbbbbbb'), '{not json')
  assert.throws(() => analysis.get('an_bbbbbbbbbbbbbbbb'), (e) => e.code === 'ANALYSIS_CORRUPT')
  fs.writeFileSync(fileFor('an_bbbbbbbbbbbbbbbb'), good)
})

test('corrupt file preserved by register (no overwrite)', () => {
  seed('an_cccccccccccccccc')
  const f = fileFor('an_cccccccccccccccc')
  const good = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '{not json')
  // register with same id should not overwrite corrupt file
  analysis.register({ id: 'an_cccccccccccccccc', createdAt: new Date().toISOString(), document: 'x', stats: { high: 0, medium: 0, low: 0, verified: 0, dropped: 0 } })
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{not json')
  const backups = fs.readdirSync(path.join(DATA, 'analyses')).filter((x) => x.includes('an_cccccccccccccccc.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(f, good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
