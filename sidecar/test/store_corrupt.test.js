"use strict"
/**
 * Corrupt-store gate (CS1-CS3).
 *
 * One corrupt byte plus one normal write must NOT silently replace a store.
 * The reader must distinguish ENOENT (fresh store) from corruption, throw a
 * typed error, keep the corrupt bytes as <store>.corrupt-<ts>, and no mutator
 * may write after a failed read. After the corrupt file is restored, the
 * original records must be readable.
 *
 *   node --test test/store_corrupt.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-corrupt-store-'))
process.env.LEXVAULT_DATA_DIR = DATA
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const matters = require('../src/matters')
const monitors = require('../src/monitors')
const policy = require('../src/policy')

function reset() {
  for (const f of fs.readdirSync(DATA)) fs.rmSync(path.join(DATA, f), { recursive: true, force: true })
}

function corrupt(filePath) {
  const full = fs.readFileSync(filePath, 'utf8')
  fs.writeFileSync(filePath, full.slice(0, Math.max(1, Math.floor(full.length / 2))))
}

function corruptCopies(filePath) {
  const dir = path.dirname(filePath)
  const base = path.basename(filePath)
  return fs.readdirSync(dir).filter((f) => f.startsWith(base + '.corrupt-')).map((f) => path.join(dir, f))
}

function restore(filePath) {
  const copies = corruptCopies(filePath)
  assert.ok(copies.length >= 1, `expected a kept corrupt copy of ${path.basename(filePath)}`)
  // The preserved copy holds the original bytes (copied before we truncated? no:
  // we truncate the live file; the reader copies the corrupt live file then throws).
  // So the kept copy is the corrupt bytes, not the original. Restore means: put
  // the original back. For this test we keep the original ourselves.
  return copies
}

function assertCorruptThrow(fn, storeName) {
  let err
  try { fn() } catch (e) { err = e }
  assert.ok(err, `expected ${storeName} mutator/read to throw`)
  const msg = String(err && (err.message || err))
  assert.match(msg, new RegExp(storeName, 'i'), `error should name the store: ${msg}`)
  assert.strictEqual(err.code, 'CORRUPT_STORE', `typed code: ${msg}`)
  assert.strictEqual(err.name, 'CorruptStoreError')
}

test('matters: corrupt store is not overwritten; records readable after restore', () => {
  reset()
  const ids = [
    matters.create({ title: 'M1' }).id,
    matters.create({ title: 'M2' }).id,
    matters.create({ title: 'M3' }).id,
  ]
  const file = path.join(DATA, 'matters.json')
  const original = fs.readFileSync(file, 'utf8')
  corrupt(file)

  assertCorruptThrow(() => matters.create({ title: 'new-after-corrupt' }), 'matters')

  // corrupt file kept
  const copies = corruptCopies(file)
  assert.ok(copies.length >= 1, 'corrupt copy kept')
  // the corrupt (truncated) file is still in place, so reads keep failing
  assertCorruptThrow(() => matters.list({ includeClosed: true }), 'matters')

  // restore original bytes -> all 3 records readable
  fs.writeFileSync(file, original)
  const list = matters.list({ includeClosed: true })
  for (const id of ids) assert.ok(list.some((m) => m.id === id), `missing ${id} after restore`)
  assert.strictEqual(list.filter((m) => ids.includes(m.id)).length, 3)
})

test('monitors: corrupt store is not overwritten; records readable after restore', () => {
  reset()
  const ids = [
    monitors.create({ title: 'C1', source: { type: 'rss', url: 'https://example.invalid/a' } }).id,
    monitors.create({ title: 'C2', source: { type: 'rss', url: 'https://example.invalid/b' } }).id,
    monitors.create({ title: 'C3', source: { type: 'rss', url: 'https://example.invalid/c' } }).id,
  ]
  const file = path.join(DATA, 'monitors.json')
  const original = fs.readFileSync(file, 'utf8')
  corrupt(file)

  assertCorruptThrow(() => monitors.create({ title: 'new', source: { type: 'rss', url: 'https://example.invalid/n' } }), 'monitors')

  const copies = corruptCopies(file)
  assert.ok(copies.length >= 1, 'corrupt copy kept')
  assertCorruptThrow(() => monitors.list(), 'monitors')

  fs.writeFileSync(file, original)
  const list = monitors.list()
  for (const id of ids) assert.ok(list.some((m) => m.id === id), `missing ${id} after restore`)
  assert.strictEqual(list.filter((m) => ids.includes(m.id)).length, 3)
})

test('policy: corrupt store is not overwritten; rules readable after restore (no fail-open)', () => {
  reset()
  // seed 3 records (default + 2 matter rules)
  policy.setRule(null, { mode: 'local-only' })
  policy.setRule('m_p1', { mode: 'local-only' })
  policy.setRule('m_p2', { mode: 'local-only' })
  const file = path.join(DATA, 'policy.json')
  const original = fs.readFileSync(file, 'utf8')
  corrupt(file)

  assertCorruptThrow(() => policy.setRule(null, { mode: 'allow-list', providers: ['anthropic'] }), 'policy')

  const copies = corruptCopies(file)
  assert.ok(copies.length >= 1, 'corrupt copy kept')
  // a read also throws (so no silent default, no fail-open guess)
  assertCorruptThrow(() => policy.ruleFor('m_p1'), 'policy')

  fs.writeFileSync(file, original)
  assert.strictEqual(policy.ruleFor('m_p1').mode, 'local-only')
  assert.strictEqual(policy.ruleFor('m_p2').mode, 'local-only')
  assert.strictEqual(policy.load().default.mode, 'local-only')
})

test('ENOENT is still a fresh store (no false positive)', () => {
  reset()
  // no files at all -> reads return defaults, mutators work
  assert.deepStrictEqual(matters.list({ includeClosed: true }), [])
  assert.deepStrictEqual(monitors.list(), [])
  assert.strictEqual(policy.ruleFor('m_none').mode, 'local-only')
  const m = matters.create({ title: 'fresh' })
  assert.ok(m.id)
})
