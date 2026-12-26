"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-decide-'))
process.env.LEXVAULT_DATA_DIR = DATA

const decide = require('../src/decide')

const CFG = path.join(DATA, 'decide.json')
const seed = () => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(CFG, JSON.stringify({ url: 'http://127.0.0.1:9999', model: 'test-model', region: 'eu' }, null, 2)) }

test('ENOENT: loadConfig returns null', () => {
  assert.strictEqual(decide.loadConfig(), null)
})

test('corrupt: loadConfig throws DECIDE_CONFIG_CORRUPT and keeps backup', () => {
  seed()
  const good = fs.readFileSync(CFG, 'utf8')
  fs.writeFileSync(CFG, good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => decide.loadConfig(), (e) => e.code === 'DECIDE_CONFIG_CORRUPT')
  assert.strictEqual(fs.readFileSync(CFG, 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('decide.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(CFG, good)
  const c = decide.loadConfig()
  assert.strictEqual(c.model, 'test-model')
})

test('garbage: loadConfig throws DECIDE_CONFIG_CORRUPT', () => {
  seed()
  const good = fs.readFileSync(CFG, 'utf8')
  fs.writeFileSync(CFG, '{not json')
  assert.throws(() => decide.loadConfig(), (e) => e.code === 'DECIDE_CONFIG_CORRUPT')
  fs.writeFileSync(CFG, good)
})

test('corrupt file preserved by saveConfig (no overwrite)', () => {
  seed()
  fs.writeFileSync(CFG, '{not json')
  assert.throws(() => decide.saveConfig({ provider: 'gowa' }), (e) => e.code === 'DECIDE_CONFIG_CORRUPT')
  assert.strictEqual(fs.readFileSync(CFG, 'utf8'), '{not json')
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('decide.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.rmSync(CFG, { force: true })
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
