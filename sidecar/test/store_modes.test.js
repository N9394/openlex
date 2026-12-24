"use strict"
/**
 * Regression: sensitive store files/dirs are owner-only on posix (0600/0700).
 * Covers providers/settings.js and memory.js (JSON fallback path).
 *
 *   node --test test/store_modes.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-storemodes-'))
process.env.LEXVAULT_DATA_DIR = DATA

const settings = require('../src/providers/settings')
const { DocMemory, closeAll } = require('../src/memory')

test.after(() => {
  try { closeAll() } catch { /* best effort */ }
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('provider settings: new dir/file are owner-only on posix', () => {
  settings.update({ provider: 'openai', overrides: { model: 'gpt-test' } })
  const dir = path.join(DATA)
  const file = path.join(DATA, 'providers.json')
  assert.ok(fs.existsSync(file))
  const dirMode = fs.statSync(dir).mode & 0o777
  const fileMode = fs.statSync(file).mode & 0o777
  if (process.platform !== 'win32') {
    assert.strictEqual(dirMode, 0o700, `settings dir mode should be 0700, got ${dirMode.toString(8)}`)
    assert.strictEqual(fileMode, 0o600, `settings file mode should be 0600, got ${fileMode.toString(8)}`)
  }
  // behavior unchanged: readable and round-trips
  const loaded = settings.load()
  assert.strictEqual(loaded.overrides.openai.model, 'gpt-test')
})

test('memory store: new dir/file are owner-only on posix (JSON fallback)', () => {
  const mem = new DocMemory('matter_mode_test')
  mem.addFact('client', 'secret sk-TEST-123', 's1')
  const memDir = path.join(DATA, 'memory')
  assert.ok(fs.existsSync(memDir))
  const dirMode = fs.statSync(memDir).mode & 0o777
  if (process.platform !== 'win32') {
    assert.strictEqual(dirMode, 0o700, `memory dir mode should be 0700, got ${dirMode.toString(8)}`)
  }
  // JSON fallback file (when better-sqlite3 not present) should be 0600
  const jsonFile = path.join(memDir, 'matter_mode_test.json')
  const sqliteFile = path.join(memDir, 'matter_mode_test.sqlite')
  if (fs.existsSync(jsonFile)) {
    const fileMode = fs.statSync(jsonFile).mode & 0o777
    if (process.platform !== 'win32') {
      assert.strictEqual(fileMode, 0o600, `memory json mode should be 0600, got ${fileMode.toString(8)}`)
    }
  } else if (fs.existsSync(sqliteFile)) {
    const fileMode = fs.statSync(sqliteFile).mode & 0o777
    if (process.platform !== 'win32') {
      assert.strictEqual(fileMode, 0o600, `memory sqlite mode should be 0600, got ${fileMode.toString(8)}`)
    }
  } else {
    assert.fail('expected memory store file (json or sqlite) to exist')
  }
  // behavior unchanged
  const facts = mem.recall('client')
  assert.strictEqual(facts.length, 1)
  assert.strictEqual(facts[0].claim, 'secret sk-TEST-123')
  mem.close()
})

test('existing lax-mode settings file remains readable', () => {
  // Simulate pre-existing lax file
  const file = path.join(DATA, 'providers.json')
  fs.writeFileSync(file, JSON.stringify({ active: 'local', overrides: { openai: { model: 'old-model' } } }, null, 2), { encoding: 'utf8', mode: 0o644 })
  const loaded = settings.load()
  assert.strictEqual(loaded.overrides.openai.model, 'old-model')
  // After update, file is tightened
  settings.update({ provider: 'openai', overrides: { model: 'new-model' } })
  const fileMode = fs.statSync(file).mode & 0o777
  if (process.platform !== 'win32') {
    assert.strictEqual(fileMode, 0o600, `settings file should be tightened to 0600, got ${fileMode.toString(8)}`)
  }
  assert.strictEqual(settings.load().overrides.openai.model, 'new-model')
})
