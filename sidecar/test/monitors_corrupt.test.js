"use strict"
/**
 * monitors.js corruption: catch-default-write regression.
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

test('seed 2 monitors then corrupt: create() throws MONITORS_CORRUPT and keeps backup', () => {
  const m1 = mon.create({ title: 'm1', source: { type: 'eurlex', query: 'artificial intelligence' } })
  const m2 = mon.create({ title: 'm2', source: { type: 'eurlex', query: 'data protection' } })
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => mon.create({ title: 'm3', source: { type: 'eurlex', query: 'x' } }), (e) => e.code === 'MONITORS_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('monitors.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor(), good)
  const items = mon.list()
  assert.strictEqual(items.length, 2)
})

test('garbage: list() throws MONITORS_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  assert.throws(() => mon.list(), (e) => e.code === 'MONITORS_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test('empty file: create() throws MONITORS_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  assert.throws(() => mon.create({ title: 'm4', source: { type: 'eurlex', query: 'y' } }), (e) => e.code === 'MONITORS_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
