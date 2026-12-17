"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-agentcfg-'))
process.env.LEXVAULT_DATA_DIR = DATA

const cfg = require('../src/agent-config')

const fileFor = () => cfg.CONFIG_PATH

test('ENOENT: load returns defaults (no error)', () => {
  const s = cfg.load()
  assert.strictEqual(s.depth, cfg.DEFAULTS.depth)
  assert.strictEqual(s.applyMode, 'tracked')
})

test('seed non-default settings then corrupt: save() throws and keeps backup', () => {
  cfg.save({ depth: 'deep', applyMode: 'permanent', autopilot: true, answerLang: 'de' })
  const good = fs.readFileSync(fileFor(), 'utf8')
  const parsed = JSON.parse(good)
  assert.strictEqual(parsed.depth, 'deep')
  assert.strictEqual(parsed.autopilot, true)
  fs.writeFileSync(fileFor(), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => cfg.save({ uiLang: 'en' }), (e) => e.code === 'AGENT_CONFIG_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor(), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.dirname(fileFor())).filter((x) => x.includes('agent-config.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor(), good)
  const s = cfg.load()
  assert.strictEqual(s.depth, 'deep')
  assert.strictEqual(s.autopilot, true)
})

test('garbage: load() throws AGENT_CONFIG_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '{not json')
  assert.throws(() => cfg.load(), (e) => e.code === 'AGENT_CONFIG_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test('empty file: save() throws AGENT_CONFIG_CORRUPT', () => {
  const good = fs.readFileSync(fileFor(), 'utf8')
  fs.writeFileSync(fileFor(), '')
  assert.throws(() => cfg.save({ uiLang: 'de' }), (e) => e.code === 'AGENT_CONFIG_CORRUPT')
  fs.writeFileSync(fileFor(), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
