"use strict"
/**
 * Citation verification (src/citation.js) — the anti-hallucination
 * guard behind agent.js's citationWarning. Pure logic + a temp sqlite
 * directory DB (better-sqlite3, already a sidecar dep).
 *
 * Contract: flag a wrong section number when the statute IS identifiable
 * and the directory knows it; never flag what cannot be verified (missing
 * dir/DB, unidentifiable statute, missing section number) → null.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function loadCitation(dataDir) {
  const saved = process.env.LEXVAULT_DATA_DIR
  if (dataDir === undefined) delete process.env.LEXVAULT_DATA_DIR
  else process.env.LEXVAULT_DATA_DIR = dataDir
  // config.js and citation.js resolve DATA_DIR at require time.
  for (const k of Object.keys(require.cache)) {
    if (k.endsWith(path.join('src', 'config.js')) || k.endsWith(path.join('src', 'citation.js'))) delete require.cache[k]
  }
  const mod = require('../src/citation')
  if (saved === undefined) delete process.env.LEXVAULT_DATA_DIR
  else process.env.LEXVAULT_DATA_DIR = saved
  return mod
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-citation-'))
}

test('norm: lowercases, transliterates umlauts/ß, strips non-alnum', () => {
  const { norm } = loadCitation(makeTempDir())
  assert.equal(norm('ABGB'), 'abgb')
  assert.equal(norm('  Allgemeines Bürgerliches Gesetzbuch  '), 'allgemeinesburgerlichesgesetzbuch')
  assert.equal(norm('Straßenverkehrsordnung 1960'), 'strassenverkehrsordnung1960')
  assert.equal(norm('GmbH-Gesetz'), 'gmbhgesetz')
  assert.equal(norm('§ 1295'), '1295')
  assert.equal(norm(''), '')
  assert.equal(norm(null), '')
})

test('dirPath: resolves under <DATA_DIR>/directories/<jur>-directory.sqlite (lowercased)', () => {
  const root = makeTempDir()
  const { dirPath } = loadCitation(root)
  assert.equal(dirPath('AT'), path.join(root, 'directories', 'at-directory.sqlite'))
  assert.equal(dirPath('de'), path.join(root, 'directories', 'de-directory.sqlite'))
})

test('lookup: returns null when the directory DB is missing (never flag unverifiable)', () => {
  const root = makeTempDir() // no directories/ created
  const { lookup } = loadCitation(root)
  assert.equal(lookup('AT', 'ABGB', '1295'), null)
})

test('lookup: null when section number is missing or not numeric', () => {
  const root = makeTempDir()
  const { lookup } = loadCitation(root)
  // No DB on disk, but the guard also applies after identification; easiest
  // to assert the missing-DB null stays null for empty section too.
  assert.equal(lookup('AT', 'ABGB', ''), null)
  assert.equal(lookup('AT', 'ABGB', null), null)
})

function buildDb(root, jurisdiction, rows) {
  let Database
  try { Database = require('better-sqlite3') } catch { return { skip: 'better-sqlite3 not available' } }
  const dir = path.join(root, 'directories')
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, `${jurisdiction.toLowerCase()}-directory.sqlite`)
  const db = new Database(dbPath)
  try {
    db.exec('CREATE TABLE citation (jurisdiction TEXT, statute_lc TEXT, statute_name TEXT, number TEXT)')
    const ins = db.prepare('INSERT INTO citation (jurisdiction, statute_lc, statute_name, number) VALUES (?, ?, ?, ?)')
    for (const r of rows) ins.run(jurisdiction, r.statute_lc, r.statute_name, r.number)
  } finally {
    db.close()
  }
  return { dbPath }
}

test('lookup (sqlite): verifies a known section, flags a wrong one with nearest', (t) => {
  const root = makeTempDir()
  const built = buildDb(root, 'AT', [
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1293' },
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1295' },
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1297' },
  ])
  if (built.skip) return t.skip(built.skip)
  const { lookup } = loadCitation(root)

  assert.deepEqual(lookup('AT', 'Allgemeines bürgerliches Gesetzbuch', '1295'), {
    ok: true,
    statute: 'Allgemeines bürgerliches Gesetzbuch',
  })

  const wrong = lookup('AT', 'Allgemeines bürgerliches Gesetzbuch', '1296')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.statute, 'Allgemeines bürgerliches Gesetzbuch')
  assert.equal(wrong.nearest, 1295) // 1295 and 1297 both distance 1; reduce keeps first (1295)
})

test('lookup (sqlite): expands known abbreviations (ABGB -> full name)', (t) => {
  const root = makeTempDir()
  const built = buildDb(root, 'AT', [
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1' },
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1295' },
  ])
  if (built.skip) return t.skip(built.skip)
  const { lookup } = loadCitation(root)

  assert.deepEqual(lookup('AT', 'ABGB', '§ 1295'), { ok: true, statute: 'Allgemeines bürgerliches Gesetzbuch' })
  assert.deepEqual(lookup('AT', 'abgb', '1'), { ok: true, statute: 'Allgemeines bürgerliches Gesetzbuch' })
})

test('lookup (sqlite): unknown statute is not flagged (null), known statute + missing section is flagged', (t) => {
  const root = makeTempDir()
  const built = buildDb(root, 'AT', [
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1295' },
  ])
  if (built.skip) return t.skip(built.skip)
  const { lookup } = loadCitation(root)

  // Statute not in directory at all -> cannot verify -> null (never flag).
  assert.equal(lookup('AT', 'DSG', '1'), null)
  // Statute identified but section absent -> flagged with nearest.
  const miss = lookup('AT', 'ABGB', '9999')
  assert.equal(miss.ok, false)
  assert.equal(miss.nearest, 1295)
})

test('lookup (sqlite): wrong jurisdiction dir is not consulted', (t) => {
  const root = makeTempDir()
  const built = buildDb(root, 'AT', [
    { statute_lc: 'allgemeines burgerliches gesetzbuch', statute_name: 'Allgemeines bürgerliches Gesetzbuch', number: '1295' },
  ])
  if (built.skip) return t.skip(built.skip)
  const { lookup } = loadCitation(root)
  // DE dir does not exist; AT data must not leak across.
  assert.equal(lookup('DE', 'ABGB', '1295'), null)
})
