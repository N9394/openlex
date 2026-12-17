"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-library-'))
process.env.LEXVAULT_DATA_DIR = DATA

const library = require('../src/library')

const STATE = path.join(DATA, 'library.json')

test('ENOENT: status returns empty state', () => {
  const st = library.status()
  assert.deepStrictEqual(st.folders, [])
  assert.strictEqual(st.files, 0)
})

test('seed state then corrupt: status() throws LIBRARY_CORRUPT and keeps backup', () => {
  fs.mkdirSync(DATA, { recursive: true })
  const good = JSON.stringify({ folders: [{ path: '/tmp/x', matterId: '', addedAt: new Date().toISOString() }], files: {} }, null, 2)
  fs.writeFileSync(STATE, good)
  fs.writeFileSync(STATE, good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => library.status(), (e) => e.code === 'LIBRARY_CORRUPT')
  assert.strictEqual(fs.readFileSync(STATE, 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('library.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(STATE, good)
  const st = library.status()
  assert.strictEqual(st.folders.length, 1)
})

test('garbage: status() throws LIBRARY_CORRUPT', () => {
  fs.mkdirSync(DATA, { recursive: true })
  const good = JSON.stringify({ folders: [], files: {} }, null, 2)
  fs.writeFileSync(STATE, good)
  fs.writeFileSync(STATE, '{not json')
  assert.throws(() => library.status(), (e) => e.code === 'LIBRARY_CORRUPT')
  fs.writeFileSync(STATE, good)
})

test('corrupt file preserved by addFolder (no overwrite)', () => {
  fs.mkdirSync(DATA, { recursive: true })
  const good = JSON.stringify({ folders: [], files: {} }, null, 2)
  fs.writeFileSync(STATE, '{not json')
  assert.throws(() => library.addFolder('/tmp'), (e) => e.code === 'LIBRARY_CORRUPT')
  assert.strictEqual(fs.readFileSync(STATE, 'utf8'), '{not json')
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('library.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(STATE, good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
