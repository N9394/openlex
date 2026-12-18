"use strict"
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-policy-'))
process.env.LEXVAULT_DATA_DIR = DATA

const policy = require('../src/policy')

const P = policy.POLICY_PATH
const seed = () => {
  fs.mkdirSync(path.dirname(P), { recursive: true })
  fs.writeFileSync(P, JSON.stringify({
    default: { mode: 'local-only' },
    matters: {
      m1: { mode: 'allow-list', providers: ['anthropic'], redact: true, regions: ['eu'] },
    },
  }, null, 2))
}

test('ENOENT: load returns default local-only policy', () => {
  try { fs.rmSync(P, { force: true }) } catch {}
  const p = policy.load()
  assert.deepEqual(p.default, { mode: 'local-only' })
  assert.deepEqual(p.matters, {})
})

test('corrupt (half JSON): load throws POLICY_CORRUPT and keeps backup', () => {
  seed()
  const good = fs.readFileSync(P, 'utf8')
  fs.writeFileSync(P, good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => policy.load(), (e) => e && e.code === 'POLICY_CORRUPT')
  // corrupt file preserved (not overwritten)
  assert.equal(fs.readFileSync(P, 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.dirname(P)).filter((x) => x.startsWith('policy.json.corrupt-'))
  assert.ok(backups.length >= 1, 'backup created')
  // restore
  fs.writeFileSync(P, good)
  const restored = policy.load()
  assert.equal(restored.matters.m1.mode, 'allow-list')
  assert.deepEqual(restored.matters.m1.providers, ['anthropic'])
})

test('garbage: load throws POLICY_CORRUPT', () => {
  seed()
  const good = fs.readFileSync(P, 'utf8')
  fs.writeFileSync(P, '{not json')
  assert.throws(() => policy.load(), (e) => e && e.code === 'POLICY_CORRUPT')
  fs.writeFileSync(P, good)
})

test('non-object JSON: load throws POLICY_CORRUPT', () => {
  seed()
  const good = fs.readFileSync(P, 'utf8')
  fs.writeFileSync(P, JSON.stringify(['not', 'an', 'object']))
  assert.throws(() => policy.load(), (e) => e && e.code === 'POLICY_CORRUPT')
  fs.writeFileSync(P, good)
})

test('corrupt file preserved by setRule (no silent reset)', () => {
  seed()
  const good = fs.readFileSync(P, 'utf8')
  fs.writeFileSync(P, '{not json')
  assert.throws(() => policy.setRule('m2', { mode: 'local-only' }), (e) => e && e.code === 'POLICY_CORRUPT')
  // original corrupt bytes still there (not replaced by default policy)
  assert.equal(fs.readFileSync(P, 'utf8'), '{not json')
  const backups = fs.readdirSync(path.dirname(P)).filter((x) => x.startsWith('policy.json.corrupt-'))
  assert.ok(backups.length >= 1)
  // restore and confirm original rules survived
  fs.writeFileSync(P, good)
  const p = policy.load()
  assert.equal(p.matters.m1.mode, 'allow-list')
  assert.equal(p.matters.m1.redact, true)
  assert.deepEqual(p.matters.m1.regions, ['eu'])
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
