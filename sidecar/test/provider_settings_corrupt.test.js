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
const backups = () => fs.readdirSync(path.dirname(fileFor())).filter((x) => x.includes('providers.json.corrupt-'))

test('ENOENT: load returns local default (no error, no unreadable flag, no backup)', () => {
  const before = backups().length
  const s = settings.load()
  assert.strictEqual(s.active, 'local')
  assert.deepStrictEqual(s.overrides, {})
  assert.ok(!('unreadable' in s), 'absent file is not unreadable')
  assert.strictEqual(backups().length, before, 'no backup for ENOENT')
})

test('seed non-local active + overrides then corrupt: load() defaults+unreadable, backup exists, file unchanged, update() refuses', () => {
  settings.update({ active: 'openai', provider: 'openai', overrides: { baseUrl: 'https://example.com/v1', model: 'gpt-x' } })
  const good = fs.readFileSync(fileFor(), 'utf8')
  const parsed = JSON.parse(good)
  assert.strictEqual(parsed.active, 'openai')
  const corrupt = good.slice(0, Math.floor(good.length / 2))
  fs.writeFileSync(fileFor(), corrupt)
  const before = backups().length

  // load() keeps defaults fallback (no crash) but surfaces unreadable (item62 contract)
  const s = settings.load()
  assert.deepStrictEqual(s, { active: 'local', overrides: {}, unreadable: true })
  assert.ok(backups().length >= before + 1, 'backup created on corrupt read')

  // file bytes unchanged by the read
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), corrupt)

  // update() refuses while unreadable
  assert.throws(() => settings.update({ active: 'local' }), /providers\.json cannot be read/)
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), corrupt, 'refused update left file unchanged')

  // restore
  fs.writeFileSync(fileFor(), good)
  const restored = settings.load()
  assert.strictEqual(restored.active, 'openai')
  assert.strictEqual(restored.overrides.openai.model, 'gpt-x')
  assert.ok(!('unreadable' in restored))
})

test('garbage: load() returns defaults with unreadable:true; backup exists; file unchanged; update() refuses', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  const before = backups().length
  const s = settings.load()
  assert.deepStrictEqual(s, { active: 'local', overrides: {}, unreadable: true })
  assert.ok(backups().length >= before + 1, 'backup created for garbage')
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), '{not json', 'garbage bytes unchanged')
  assert.throws(() => settings.update({ active: 'local' }), /providers\.json cannot be read/)
  fs.writeFileSync(fileFor(), good)
})

test('empty file: load() returns defaults with unreadable:true; backup exists; update() refuses', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  const before = backups().length
  const s = settings.load()
  assert.deepStrictEqual(s, { active: 'local', overrides: {}, unreadable: true })
  assert.ok(backups().length >= before + 1, 'backup created for empty file')
  assert.throws(() => settings.update({ active: 'local' }), /providers\.json cannot be read/)
  fs.writeFileSync(fileFor(), good)
})

test('non-object JSON: load() returns defaults with unreadable:true; backup exists; update() refuses', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '[1,2,3]')
  const before = backups().length
  const s = settings.load()
  assert.deepStrictEqual(s, { active: 'local', overrides: {}, unreadable: true })
  assert.ok(backups().length >= before + 1, 'backup created for non-object')
  assert.throws(() => settings.update({ active: 'local' }), /providers\.json cannot be read/)
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), '[1,2,3]', 'non-object bytes unchanged')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
