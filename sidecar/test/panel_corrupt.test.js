"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-panel-'))
process.env.LEXVAULT_DATA_DIR = DATA

const panel = require('../src/panel')

const fileFor = (id) => path.join(DATA, 'panels', `${id}.json`)
const seed = (id) => {
  fs.mkdirSync(path.join(DATA, 'panels'), { recursive: true })
  const p = { id, at: new Date().toISOString(), mode: 'parallel', question: 'q', matterId: null, members: [] }
  fs.writeFileSync(fileFor(id), JSON.stringify(p, null, 2))
  return p
}

test('ENOENT: get throws not-found, list returns []', () => {
  assert.throws(() => panel.get('pn_000000000000'), /no longer on this computer/)
  assert.deepStrictEqual(panel.list(), [])
})

test('seed panel then corrupt: get() throws PANEL_CORRUPT and keeps backup', () => {
  seed('pn_aaaaaaaaaaaa')
  const good = fs.readFileSync(fileFor('pn_aaaaaaaaaaaa'), 'utf8')
  fs.writeFileSync(fileFor('pn_aaaaaaaaaaaa'), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => panel.get('pn_aaaaaaaaaaaa'), (e) => e.code === 'PANEL_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor('pn_aaaaaaaaaaaa'), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.join(DATA, 'panels')).filter((x) => x.includes('pn_aaaaaaaaaaaa.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor('pn_aaaaaaaaaaaa'), good)
  const p = panel.get('pn_aaaaaaaaaaaa')
  assert.strictEqual(p.id, 'pn_aaaaaaaaaaaa')
})

test('garbage: get() throws PANEL_CORRUPT', () => {
  seed('pn_bbbbbbbbbbbb')
  const good = fs.readFileSync(fileFor('pn_bbbbbbbbbbbb'), 'utf8')
  fs.writeFileSync(fileFor('pn_bbbbbbbbbbbb'), '{not json')
  assert.throws(() => panel.get('pn_bbbbbbbbbbbb'), (e) => e.code === 'PANEL_CORRUPT')
  fs.writeFileSync(fileFor('pn_bbbbbbbbbbbb'), good)
})

test('empty file: list() throws PANEL_CORRUPT', () => {
  seed('pn_cccccccccccc')
  const good = fs.readFileSync(fileFor('pn_cccccccccccc'), 'utf8')
  fs.writeFileSync(fileFor('pn_cccccccccccc'), '')
  assert.throws(() => panel.list(), (e) => e.code === 'PANEL_CORRUPT')
  fs.writeFileSync(fileFor('pn_cccccccccccc'), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
