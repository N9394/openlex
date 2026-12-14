"use strict"
/**
 * Direct tests for citation.norm / citation.lookup edge cases.
 * Pinned:
 *   - norm() is total: never throws; returns a string for any input.
 *   - norm() transliterates diacritics and strips non-alphanumerics.
 *   - lookup() is total on missing DB / missing file: never throws, returns null.
 *   - lookup() returns null for unidentifiable source or missing section.
 *
 *   node --test sidecar/test/citation_edge_cases.test.js
 */
const test = require('node:test')
const assert = require('assert')
const citation = require('../src/citation')

test('norm is total and returns a string', () => {
  const cases = [undefined, null, '', '  ', 'ABGB §1', 'GmbH-Gesetz', 42, true, {}, [], 'ÄÖÜß', 'a'.repeat(10000)]
  for (const c of cases) {
    const out = citation.norm(c)
    assert.strictEqual(typeof out, 'string', `norm(${JSON.stringify(c)})`)
  }
})

test('norm lowercases and strips non-alphanumerics', () => {
  assert.strictEqual(citation.norm('ABGB'), 'abgb')
  assert.strictEqual(citation.norm('GmbH-Gesetz'), 'gmbhgesetz')
  assert.strictEqual(citation.norm('StrGB §123'), 'strgb123')
  assert.strictEqual(citation.norm(''), '')
})

test('norm transliterates umlauts and eszett', () => {
  assert.strictEqual(citation.norm('Österreich'), 'osterreich')
  assert.strictEqual(citation.norm('Größe'), 'grosse')
  assert.strictEqual(citation.norm('Müller'), 'muller')
})

test('dirPath returns a string path containing jurisdiction', () => {
  assert.strictEqual(typeof citation.dirPath('AT'), 'string')
  assert.ok(citation.dirPath('AT').toLowerCase().includes('at'))
  assert.ok(citation.dirPath('de').toLowerCase().includes('de'))
})

test('lookup is total on missing DB/file and returns null', () => {
  const combos = [
    ['AT', 'ABGB', '1'],
    ['XX', 'unknown', '1'],
    ['', '', ''],
    [null, null, null],
    ['AT', 'ABGB', null],
    ['AT', null, '1'],
  ]
  for (const [jur, src, sec] of combos) {
    let threw = false
    let out
    try { out = citation.lookup(jur, src, sec) } catch { threw = true }
    assert.strictEqual(threw, false, `lookup(${JSON.stringify(jur)},${JSON.stringify(src)},${JSON.stringify(sec)}) threw`)
    // Either null (no DB/file) or a verdict object; never undefined.
    assert.ok(out === null || (typeof out === 'object' && out !== null && typeof out.ok === 'boolean'))
  }
})

test('lookup returns null when source is empty', () => {
  // Even if a DB existed, empty source short-circuits to null.
  const out = citation.lookup('AT', '', '1')
  assert.strictEqual(out, null)
})

test('lookup returns null when section has no digits', () => {
  const out = citation.lookup('AT', 'ABGB', 'abc')
  assert.strictEqual(out, null)
})
