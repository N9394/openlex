"use strict"
/**
 * monitors.js corruption: a damaged store is never read as empty and overwritten.
 * (Contract updated by store-durability fix: readers get empty fallback, writers refuse.)
 *   node --test test/monitors_corrupt.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-monitors-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_MONITORS = '0'

const mon = require('../src/monitors')

const fileFor = () => path.join(DATA, 'monitors.json')

test('ENOENT: list returns empty (no error)', () => {
  const items = mon.list()
  assert.deepStrictEqual(items, [])
})

test('seed 2 monitors then corrupt: list() falls back empty, create() refuses, damaged file preserved', () => {
  mon.create({ title: 'm1', source: { type: 'eurlex', query: 'artificial intelligence' } })
  mon.create({ title: 'm2', source: { type: 'eurlex', query: 'data protection' } })
  const good = fs.readFileSync(fileFor(), 'utf8')
  const damaged = good.slice(0, Math.floor(good.length / 2))
  fs.writeFileSync(fileFor(), damaged)
  // reader keeps the empty fallback (no silent restore of stale data)
  assert.deepStrictEqual(mon.list(), [])
  // writer refuses to overwrite the damaged file
  assert.throws(() => mon.create({ title: 'm3', source: { type: 'eurlex', query: 'x' } }), /monitors\.json cannot be read/)
  // damaged file is preserved (not overwritten)
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), damaged)
  // restoring the good file makes it readable again
  fs.writeFileSync(fileFor(), good)
  const items = mon.list()
  assert.strictEqual(items.length, 2)
})

test('garbage: list() falls back empty, create() refuses', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  assert.deepStrictEqual(mon.list(), [])
  assert.throws(() => mon.create({ title: 'm3', source: { type: 'eurlex', query: 'x' } }), /monitors\.json cannot be read/)
  fs.writeFileSync(fileFor(), good)
})

test('empty file: create() refuses and damaged file preserved', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  assert.deepStrictEqual(mon.list(), [])
  assert.throws(() => mon.create({ title: 'm4', source: { type: 'eurlex', query: 'y' } }), /monitors\.json cannot be read/)
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), '')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
