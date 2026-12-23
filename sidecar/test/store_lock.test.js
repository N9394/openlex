"use strict"
/**
 * Cross-process store lock (src/store_lock.js) — withLock runs a
 * read-modify-write under the lock and leaves no lock file behind;
 * releaseLock only removes the caller's own lock; a held lock makes
 * withLock throw after the timeout (never a silent unlocked write).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { withLock, acquireLock, releaseLock } = require('../src/store_lock')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-storelock-'))
}

test('withLock: runs the fn and leaves no lock file', () => {
  const dir = makeTempDir()
  const store = path.join(dir, 'store.json')
  let ran = false
  withLock(store, () => {
    ran = true
    fs.writeFileSync(store, JSON.stringify({ a: 1 }))
  })
  assert.equal(ran, true)
  assert.ok(fs.existsSync(store))
  assert.equal(fs.existsSync(`${store}.lock`), false)
})

test('releaseLock: only the owner token removes the lock', () => {
  const dir = makeTempDir()
  const store = path.join(dir, 'store.json')
  const held = acquireLock(store)
  assert.ok(fs.existsSync(`${store}.lock`))
  // A wrong token must not remove the lock.
  releaseLock({ lock: held.lock, token: 'wrong-token' })
  assert.ok(fs.existsSync(`${store}.lock`))
  releaseLock({ lock: held.lock, token: held.token })
  assert.equal(fs.existsSync(`${store}.lock`), false)
})

test('withLock: throws when the lock is held elsewhere (timeout)', () => {
  const dir = makeTempDir()
  const store = path.join(dir, 'store.json')
  const held = acquireLock(store)
  assert.throws(() => withLock(store, () => {}, { timeoutMs: 50 }), /store lock timeout after 50 ms/)
  releaseLock(held)
})

test('acquireLock: creates the lock file next to the store', () => {
  const dir = makeTempDir()
  const store = path.join(dir, 'store.json')
  const held = acquireLock(store)
  assert.ok(fs.existsSync(held.lock))
  releaseLock(held)
})
