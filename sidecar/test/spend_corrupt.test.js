"use strict"
/**
 * spend.js corruption: catch-default-write regression (CS1-CS3).
 *
 *   node --test test/spend_corrupt.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-spend-corrupt-'))
process.env.LEXVAULT_DATA_DIR = DATA

const spend = require('../src/spend')

test.before(() => {
  // seed 2 records
  spend.record({ provider: 'anthropic', model: 'claude-sonnet-5-5', matterId: 'm1', usage: { input_tokens: 1e6, output_tokens: 1e5 } })
  spend.record({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', matterId: 'm2', usage: { prompt_tokens: 10, completion_tokens: 10, cost: 0.5 } })
})

test('ENOENT: fresh store, no error, no backup', () => {
  // use a different month that doesn't exist
  const m = '2099-01'
  const data = spend.load(m)
  assert.deepStrictEqual(data, { month: m, byModel: {}, byMatter: {} })
  // no .corrupt file
  const dir = path.join(DATA, 'spend')
  const files = fs.readdirSync(dir).filter((f) => f.includes('corrupt'))
  // only check that no new corrupt file was created for this month
  assert.ok(!files.some((f) => f.startsWith('2099-01')))
})

test('corrupt file: record() throws SPEND_CORRUPT, backup kept, records lost to corruption', () => {
  const m = spend.month()
  const f = path.join(DATA, 'spend', `${m}.json`)
  // save good copy
  const good = fs.readFileSync(f, 'utf8')
  // corrupt
  fs.writeFileSync(f, good.slice(0, Math.floor(good.length / 2)))
  // record should throw
  assert.throws(() => spend.record({ provider: 'mistral', model: 'mistral-large-latest', matterId: 'm3', usage: { prompt_tokens: 10, completion_tokens: 5 } }), (e) => e.code === 'SPEND_CORRUPT')
  // backup exists
  const backups = fs.readdirSync(path.join(DATA, 'spend')).filter((x) => x.includes('.corrupt-'))
  assert.ok(backups.length >= 1, 'corrupt backup should exist')
  // corrupt file still there (not overwritten)
  const now = fs.readFileSync(f, 'utf8')
  assert.strictEqual(now, good.slice(0, Math.floor(good.length / 2)), 'corrupt file should be untouched')
  // restore good file
  fs.writeFileSync(f, good)
  // records readable
  const st = spend.status()
  assert.strictEqual(st.byModel.length, 2, 'seeded records should be readable after restore')
})

test('garbage file: record() throws SPEND_CORRUPT', () => {
  const m = spend.month()
  const f = path.join(DATA, 'spend', `${m}.json`)
  const good = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '{not json at all')
  assert.throws(() => spend.record({ provider: 'google', model: 'gemini', matterId: 'm4', usage: { prompt_tokens: 1, completion_tokens: 1 } }), (e) => e.code === 'SPEND_CORRUPT')
  // restore
  fs.writeFileSync(f, good)
})

test('empty file: record() throws SPEND_CORRUPT', () => {
  const m = spend.month()
  const f = path.join(DATA, 'spend', `${m}.json`)
  const good = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '')
  assert.throws(() => spend.record({ provider: 'google', model: 'gemini', matterId: 'm5', usage: { prompt_tokens: 1, completion_tokens: 1 } }), (e) => e.code === 'SPEND_CORRUPT')
  // restore
  fs.writeFileSync(f, good)
})

test('status() throws on corrupt file', () => {
  const m = spend.month()
  const f = path.join(DATA, 'spend', `${m}.json`)
  const good = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, '{broken')
  assert.throws(() => spend.status(), (e) => e.code === 'SPEND_CORRUPT')
  // restore
  fs.writeFileSync(f, good)
})

test('check() throws on corrupt file', () => {
  const m = spend.month()
  const f = path.join(DATA, 'spend', `${m}.json`)
  const good = fs.readFileSync(f, 'utf8')
  spend.setCap(100)
  fs.writeFileSync(f, '{broken')
  assert.throws(() => spend.check({ id: 'scaleway', local: false }), (e) => e.code === 'SPEND_CORRUPT')
  // restore
  fs.writeFileSync(f, good)
  spend.setCap(null)
})

test.after(() => {
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})
