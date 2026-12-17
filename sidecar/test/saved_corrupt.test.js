"use strict"
/**
 * saved.js corruption: catch-default-write regression (CS1-CS3).
 *   node --test test/saved_corrupt.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-saved-'))
process.env.LEXVAULT_DATA_DIR = DATA

const saved = require('../src/saved')

const matterId = 'm_test'
const fileFor = () => path.join(DATA, 'saved', `${matterId}.json`)

test('ENOENT: list returns empty (no error)', () => {
  const items = saved.list({ matterId })
  assert.deepStrictEqual(items, [])
})

test('seed 2 items then corrupt: add() throws SAVED_CORRUPT and keeps backup', () => {
  saved.add({ matterId, kind: 'note', title: 'n1', content: 'hello' })
  saved.add({ matterId, kind: 'note', title: 'n2', content: 'world' })
  const good = fs.readFileSync(fileFor(), 'utf8')
  // corrupt
  fs.writeFileSync(fileFor(), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => saved.add({ matterId, kind: 'note', title: 'n3', content: 'after' }), (e) => e.code === 'SAVED_CORRUPT')
  // corrupt file preserved
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  // backup exists
  const backups = fs.readdirSync(path.join(DATA, 'saved')).filter((x) => x.includes('.corrupt-'))
  assert.ok(backups.length >= 1)
  // restore and verify
  fs.writeFileSync(fileFor(), good)
  const items = saved.list({ matterId })
  assert.strictEqual(items.length, 2)
})

test('garbage: list() throws SAVED_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  assert.throws(() => saved.list({ matterId }), (e) => e.code === 'SAVED_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test('empty file: add() throws SAVED_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  assert.throws(() => saved.add({ matterId, kind: 'note', title: 'n4', content: 'x' }), (e) => e.code === 'SAVED_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
