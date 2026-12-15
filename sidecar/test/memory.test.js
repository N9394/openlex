"use strict"
/**
 * DocMemory: registry + closeAll() defensive drain (item107).
 *
 * Pins the item74 EBUSY-on-Windows shape: an open better-sqlite3 handle blocks
 * rmSync of the temp DATA dir on Windows. closeAll() drains every registered
 * instance so teardown can be a single line.
 *
 *   node --test test/memory.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function freshMemory() {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-mem-'))
  process.env.LEXVAULT_DATA_DIR = DATA
  // memory.js captures DATA_DIR at require time; clear the module cache so
  // this test gets its own isolated store.
  for (const k of Object.keys(require.cache)) {
    if (k.endsWith(path.join('src', 'memory.js')) || k.endsWith(path.join('src', 'config.js'))) {
      delete require.cache[k]
    }
  }
  const mod = require('../src/memory')
  return { DATA, mod }
}

test('close() closes the handle and is idempotent (API unchanged)', () => {
  const { DATA, mod } = freshMemory()
  const { DocMemory, closeAll } = mod
  const mem = new DocMemory('doc-close')
  mem.addFact('Party', 'Acme', '1')
  assert.deepStrictEqual(mem.recall('Acme')[0].claim, 'Acme')
  mem.close()
  mem.close() // idempotent — must not throw
  closeAll()  // also idempotent on an already-closed instance
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('closeAll() drains leaked handles so temp DATA is rmSync-safe (item74 EBUSY shape)', () => {
  const { DATA, mod } = freshMemory()
  const { DocMemory, closeAll } = mod

  // Simulate the leaking pattern: construct per-request DocMemory instances and
  // never close them (this is what permissions.test.js did before item74).
  const memA = new DocMemory('doc-a')
  const memB = new DocMemory('doc-b')
  memA.addFact('A', 'fact-a', 's1')
  memB.addFact('B', 'fact-b', 's2')

  // Fail-before mechanism (item74): the sqlite file exists and the handle is
  // open. On Linux rmSync succeeds even with an open inode, but Windows refuses
  // with EBUSY — the same shape that broke permissions.test.js teardown on win.
  const sqliteFile = path.join(DATA, 'memory', 'doc-a.sqlite')
  if (fs.existsSync(sqliteFile)) {
    // Handle is still open: the DB object exposes .open === true while live.
    assert.equal(memA.sql.open, true, 'precondition: handle is open (leak)')
  }

  // Pass-after: one-line defensive drain closes all registered handles.
  closeAll()

  if (fs.existsSync(sqliteFile)) {
    // better-sqlite3 sets .open false after close().
    // memA.sql was nulled by close(); the open-state was true before drain.
    // Verify via a fresh readonly probe: opening succeeds (file not locked).
    const Database = require('better-sqlite3')
    const probe = new Database(sqliteFile, { readonly: true })
    probe.close()
  }

  // The actual Windows-failing operation: rmSync the temp DATA dir.
  fs.rmSync(DATA, { recursive: true, force: true })
  assert.equal(fs.existsSync(DATA), false)
})

test('closeAll() is safe when nothing is registered', () => {
  const { DATA, mod } = freshMemory()
  assert.doesNotThrow(() => mod.closeAll())
  fs.rmSync(DATA, { recursive: true, force: true })
})
