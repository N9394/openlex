"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-provsettings-'))
process.env.LEXVAULT_DATA_DIR = DATA

const settings = require('../src/providers/settings')

const fileFor = () => settings.SETTINGS_PATH

test('ENOENT: load returns local default (no error)', () => {
  const s = settings.load()
  assert.strictEqual(s.active, 'local')
  assert.deepStrictEqual(s.overrides, {})
})

test('seed non-local active + overrides then corrupt: update() throws and keeps backup', () => {
  settings.update({ active: 'openai', provider: 'openai', overrides: { baseUrl: 'https://example.com/v1', model: 'gpt-x', region: 'eu-central-1' } })
  const good = fs.readFileSync(fileFor(), 'utf8')
  const parsed = JSON.parse(good)
  assert.strictEqual(parsed.active, 'openai')
  fs.writeFileSync(fileFor(), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => settings.update({ active: 'local' }), (e) => e.code === 'PROVIDER_SETTINGS_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.dirname(fileFor())).filter((x) => x.includes('providers.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor(), good)
  const s = settings.load()
  assert.strictEqual(s.active, 'openai')
  assert.strictEqual(s.overrides.openai.model, 'gpt-x')
})

test('garbage: load() throws PROVIDER_SETTINGS_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  assert.throws(() => settings.load(), (e) => e.code === 'PROVIDER_SETTINGS_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test('empty file: update() throws PROVIDER_SETTINGS_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  assert.throws(() => settings.update({ active: 'local' }), (e) => e.code === 'PROVIDER_SETTINGS_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
