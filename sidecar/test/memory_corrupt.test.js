"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-mem-'))
process.env.LEXVAULT_DATA_DIR = DATA

const mem = require('../src/memory')

test('factsFor missing store returns []', () => {
  assert.deepStrictEqual(mem.factsFor('nope'), [])
})

test('sqlite corrupt: factsFor throws MEMORY_CORRUPT and keeps backup', (t) => {
  let hasSqlite = true
  try { require('better-sqlite3') } catch { hasSqlite = false }
  if (!hasSqlite) return t.skip('no better-sqlite3')
  const docId = 'doc1'
  const m = new mem.DocMemory(docId)
  m.addFact('Alice', 'signed', 's1')
  m.close()
  const f = path.join(DATA, 'memory', 'doc1.sqlite')
  const good = fs.readFileSync(f)
  fs.writeFileSync(f, good.subarray(0, Math.floor(good.length / 2)))
  assert.throws(() => mem.factsFor(docId), (e) => e.code === 'MEMORY_CORRUPT')
  const backups = fs.readdirSync(path.join(DATA, 'memory')).filter((x) => x.includes('doc1.sqlite.corrupt-'))
  assert.ok(backups.length >= 1)
  // restore
  fs.writeFileSync(f, good)
  const facts = mem.factsFor(docId)
  assert.strictEqual(facts.length, 1)
  assert.strictEqual(facts[0].entity, 'Alice')
})

test('json fallback corrupt: factsFor throws MEMORY_CORRUPT and keeps backup', () => {
  // Force json path by writing a .json file for a doc with no sqlite
  const docId = 'jsondoc'
  const dir = path.join(DATA, 'memory')
  fs.mkdirSync(dir, { recursive: true })
  const f = path.join(dir, 'jsondoc.json')
  const good = JSON.stringify({ facts: [{ entity: 'Bob', claim: 'owes', section: 's2', created_at: '2026-01-01T00:00:00Z' }], glossary: {}, suggestions: [] })
  fs.writeFileSync(f, good.slice(0, 10))
  assert.throws(() => mem.factsFor(docId), (e) => e.code === 'MEMORY_CORRUPT')
  const backups = fs.readdirSync(dir).filter((x) => x.includes('jsondoc.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(f, good)
  const facts = mem.factsFor(docId)
  assert.strictEqual(facts.length, 1)
  assert.strictEqual(facts[0].entity, 'Bob')
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
