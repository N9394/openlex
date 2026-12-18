"use strict"
/**
 * Matters store must not silently discard a corrupt index.
 * P28: 0-byte / half / garbage / one-byte '{' must surface an error,
 * keep a timestamped corrupt backup, and must not overwrite with empty.
 *
 *   node --test test/matters_corruption.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-matters-corrupt-'))
process.env.LEXVAULT_DATA_DIR = DATA

const matters = require('../src/matters')
const policy = require('../src/policy')

function reset() {
  fs.mkdirSync(DATA, { recursive: true })
  for (const f of fs.readdirSync(DATA)) fs.rmSync(path.join(DATA, f), { recursive: true, force: true })
}

function seed() {
  reset()
  const a = matters.create({ title: 'Matter Alpha', client: 'A', number: 'A-1', privileged: true })
  const b = matters.create({ title: 'Matter Beta', client: 'B', number: 'B-2', privileged: false })
  matters.bindDoc(a.id, 'doc-1', 'Doc 1')
  matters.setActive('app', a.id)
  const before = JSON.parse(fs.readFileSync(matters.MATTERS_PATH, 'utf8'))
  return { a, b, before }
}

function corruptFile(bytes) {
  fs.writeFileSync(matters.MATTERS_PATH, bytes)
}

function backupFiles() {
  return fs.readdirSync(DATA).filter((f) => f.startsWith('matters.json.corrupt-'))
}

function assertNoSilentEmpty(label) {
  // no silent empty-default overwrite: file must NOT be a fresh empty store
  const raw = fs.readFileSync(matters.MATTERS_PATH, 'utf8')
  let parsed = null
  try { parsed = JSON.parse(raw) } catch { /* still corrupt is fine */ }
  const isEmptyDefault = !!(parsed && Array.isArray(parsed.matters) && parsed.matters.length === 0 && parsed.active && typeof parsed.active === 'object' && Object.keys(parsed.active).length === 0 && Object.keys(parsed).length === 2)
  assert.strictEqual(isEmptyDefault, false, `${label}: corrupt file was overwritten with empty default`)
}

function assertBackupKept(label, corruptedBytes) {
  const backups = backupFiles()
  assert.ok(backups.length >= 1, `${label}: expected a corrupt backup file, found none`)
  // at least one backup preserves the corrupted bytes
  const found = backups.some((f) => {
    const b = fs.readFileSync(path.join(DATA, f))
    return b.length === corruptedBytes.length && b.equals(corruptedBytes)
  })
  assert.ok(found, `${label}: no backup matched corrupted bytes`)
}

async function expectThrows(fn, label) {
  let threw = false
  let err = null
  try { await fn() } catch (e) { threw = true; err = e }
  assert.ok(threw, `${label}: expected throw, got success`)
  return err
}

const shapes = [
  ['zero-byte', () => Buffer.alloc(0)],
  ['half-truncation', (full) => full.slice(0, Math.floor(full.length / 2))],
  ['garbage', () => Buffer.from('\x00\xff\xfe garbage not json \n{{{', 'binary')],
  ['one-byte-{', () => Buffer.from('{')],
]

for (const [name, make] of shapes) {
  test(`corrupt matters.json (${name}) surfaces error, keeps backup, no silent overwrite`, async () => {
    const { a, b, before } = seed()
    const full = Buffer.from(JSON.stringify(before, null, 2))
    const corrupted = make(full)
    corruptFile(corrupted)

    // read/list surfaces error
    const err = await expectThrows(() => matters.list({ includeClosed: true }), `${name} list`)
    assert.match(String(err && err.message), /corrupt|unreadable/i)

    // active also surfaces error (reads store)
    await expectThrows(() => matters.active('app'), `${name} active`)

    // mutating write must not silently discard corrupt state
    await expectThrows(() => matters.create({ title: 'AfterCorrupt', client: 'C', number: 'C-3', privileged: false }), `${name} create`)

    assertNoSilentEmpty(name)
    assertBackupKept(name, corrupted)

    // original data is not "recovered" as empty; corruption still detected
    await expectThrows(() => matters.get(a.id), `${name} get after`)

    // file on disk is still the corrupt bytes (not overwritten)
    const onDisk = fs.readFileSync(matters.MATTERS_PATH)
    assert.ok(onDisk.equals(corrupted), `${name}: original corrupt file bytes changed`)

    // sanity: backup count is bounded (idempotent per same mtime+size)
    const backups1 = backupFiles().length
    await expectThrows(() => matters.list({ includeClosed: true }), `${name} list again`)
    const backups2 = backupFiles().length
    assert.strictEqual(backups2, backups1, `${name}: repeated reads should not spam backups`)
  })
}

test('valid matters.json still reads normally (no regression)', () => {
  const { a, b } = seed()
  const list = matters.list({ includeClosed: true })
  assert.strictEqual(list.length, 2)
  const active = matters.active('app')
  assert.strictEqual(active.id, a.id)
  const got = matters.get(b.id)
  assert.strictEqual(got.title, 'Matter Beta')
})

test('missing matters.json returns empty store (fresh state)', () => {
  reset()
  assert.deepStrictEqual(matters.list({ includeClosed: true }), [])
  assert.strictEqual(matters.active('app'), null)
})
