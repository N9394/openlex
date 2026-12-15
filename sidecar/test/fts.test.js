"use strict"
/**
 * connectors/fts.js — direct unit tests (both backends, temp dirs).
 *
 * The local FTS index over law-data clones: `words()` is the sanitizer
 * between a user query and FTS5 MATCH syntax (injection-relevant), the
 * scan fallback (`OPENLEX_FTS=scan`) must answer the same searches, and
 * both had zero direct tests on main. Backend forced via env + `_reset()`.
 * Run: node --test sidecar/test/fts.test.js
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const fts = require(path.resolve(__dirname, '../src/connectors/fts.js'))
const { words } = fts

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-fts-unit-'))
const savedEnv = process.env.OPENLEX_FTS

const DOCS = [
  { id: 'a', title: 'Gewährleistung bei Kauf', body: 'Der Käufer kann Gewährleistung wegen eines Mangels geltend machen. Frist zwei Jahre.', meta: { src: 1 } },
  { id: 'b', title: 'Kündigung Mietvertrag', body: 'Die Kündigung ist mit einer Frist von drei Monaten möglich.', meta: {} },
  { id: 'c', title: 'Kündigung Arbeitsvertrag', body: 'Kündigung und Abfindung im Arbeitsrecht.', meta: {} },
]

const INJECTION_QUERIES = ['" OR 1=1', '*', 'AND', '"unclosed', "'; DROP TABLE docs; --", 'a NOT b']

function useBackend(forceScan) {
  if (forceScan) process.env.OPENLEX_FTS = 'scan'
  else delete process.env.OPENLEX_FTS
  fts._reset()
}

function restoreEnv() {
  if (savedEnv === undefined) delete process.env.OPENLEX_FTS
  else process.env.OPENLEX_FTS = savedEnv
  fts._reset()
}

after(() => {
  restoreEnv()
  try { fs.rmSync(DATA, { recursive: true, force: true }) } catch { /* closed */ }
})

describe('fts words() sanitizer', () => {
  it('lowercases, keeps letters/digits only, drops single letters unless digit', () => {
    assert.deepEqual(words('"Gewähr, a 1 x OR * AND "'), ['gewähr', '1', 'or', 'and'])
    assert.deepEqual(words('§ 7 Kündigung!'), ['7', 'kündigung'])
  })

  it('dedupes and caps at 12 words', () => {
    assert.deepEqual(words('Frist frist FRIST'), ['frist'])
    const many = Array.from({ length: 20 }, (_, i) => `wort${i}`).join(' ')
    assert.deepEqual(words(many), Array.from({ length: 12 }, (_, i) => `wort${i}`))
  })

  it('returns [] for empty / punctuation-only queries', () => {
    assert.deepEqual(words(''), [])
    assert.deepEqual(words('*** ---'), [])
  })
})

for (const forceScan of [false, true]) {
  const label = forceScan ? 'scan backend' : 'sqlite backend (host default)'
  describe(`fts ${label}`, () => {
    before(() => useBackend(forceScan))

    it('backend() names the forced scan backend', () => {
      if (forceScan) assert.equal(fts.backend(), 'scan')
      else assert.match(fts.backend(), /sqlite|scan/, 'host without SQLite falls back to scan')
    })

    it('replace/count/search round-trip with meta', () => {
      const ix = fts.open(path.join(DATA, forceScan ? 'scan1' : 'sql1'))
      ix.replace(DOCS)
      assert.equal(ix.count(), 3)
      const hits = ix.search('Gewährleistung')
      assert.deepEqual(hits.map((h) => h.id), ['a'])
      assert.deepEqual(hits[0].meta, { src: 1 })
      assert.match(hits[0].snippet, /Gewährleistung/)
      assert.deepEqual(ix.search('xyzqqq'), [])
      assert.deepEqual(ix.search(''), [])
      ix.close()
    })

    it('upsert replaces by id, remove drops, append adds', () => {
      const ix = fts.open(path.join(DATA, forceScan ? 'scan2' : 'sql2'))
      ix.replace(DOCS)
      ix.upsert([{ id: 'b', title: 'Neuer Titel', body: 'Vollkommen anderer Inhalt', meta: {} }])
      assert.equal(ix.count(), 3)
      assert.deepEqual(ix.search('Mietvertrag').map((h) => h.id), [])
      ix.remove(['c'])
      assert.equal(ix.count(), 2)
      assert.deepEqual(ix.search('Arbeitsvertrag').map((h) => h.id), [])
      ix.append([{ id: 'd', title: 'Anhang', body: 'Zusatzdokument', meta: {} }])
      assert.equal(ix.count(), 3)
      assert.deepEqual(ix.search('Zusatzdokument').map((h) => h.id), ['d'])
      ix.close()
    })

    it('injection-shaped queries never throw and never match', () => {
      const ix = fts.open(path.join(DATA, forceScan ? 'scan3' : 'sql3'))
      ix.replace(DOCS)
      for (const q of INJECTION_QUERIES) {
        let hits
        assert.doesNotThrow(() => { hits = ix.search(q) }, q)
        assert.deepEqual(hits, [], q)
      }
      ix.close()
    })
  })
}

describe('fts cross-backend parity', () => {
  it('same hit sets on both backends (order may differ)', () => {
    const sets = {}
    for (const forceScan of [false, true]) {
      useBackend(forceScan)
      const ix = fts.open(path.join(DATA, forceScan ? 'scanP' : 'sqlP'))
      ix.replace(DOCS)
      sets[forceScan ? 'scan' : 'sql'] = {
        kuendigung: ix.search('Kündigung').map((h) => h.id).sort(),
        both: ix.search('kündigung frist').map((h) => h.id).sort(),
        gewaehr: ix.search('Gewährleistung').map((h) => h.id).sort(),
      }
      ix.close()
    }
    assert.deepEqual(sets.sql, sets.scan)
    assert.deepEqual(sets.sql.kuendigung, ['b', 'c'])
    assert.deepEqual(sets.sql.both, ['b'])
    assert.deepEqual(sets.sql.gewaehr, ['a'])
  })
})
