"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')

const { NAMES, isFirstName } = require('../src/pii_names')

test('NAMES: covers expected language seeds and is non-empty strings', () => {
  const langs = Object.keys(NAMES).sort()
  assert.deepEqual(langs, ['cs', 'de', 'en', 'fr', 'hu', 'it', 'pl', 'ro', 'sk'])
  for (const lang of langs) {
    assert.equal(typeof NAMES[lang], 'string')
    const words = NAMES[lang].split(/\s+/).filter(Boolean)
    assert.ok(words.length >= 15, `${lang} too small: ${words.length}`)
    for (const w of words) assert.ok(w.length > 1, `${lang}:${w}`)
  }
})

test('isFirstName: recognizes names from NAMES and MORE seeds (multilingual)', () => {
  // NAMES seeds
  for (const name of ['Johann', 'Jana', 'Marie', 'Andrei', 'Zoltán', 'Giulia', 'Łukasz', 'Katarína']) {
    assert.equal(isFirstName(name), true, name)
  }
  // MORE seeds (not all in NAMES)
  for (const name of ['Kwabena', 'Siobhan', 'Heinz', 'Fatima', 'Vratislav', 'Aliaksandr', 'Vasilica']) {
    assert.equal(isFirstName(name), true, name)
  }
})

test('isFirstName: rejects unknown words, case variants, and short tokens', () => {
  for (const bad of ['NotAName', 'HUBER', 'maria', 'AG', 'GmbH', '', 'X', 'AB']) {
    assert.equal(isFirstName(bad), false, JSON.stringify(bad))
  }
  // length<=2 words are not in ALL (filtered) and should not match
  assert.equal(isFirstName('Li'), false)
})

test('isFirstName: hyphenated names accepted only when every part is a known name', () => {
  assert.equal(isFirstName('Jean-Pierre'), true)
  assert.equal(isFirstName('Elena-Cristina'), true)
  assert.equal(isFirstName('Maria-Magdalena'), true)
  // one unknown part => reject
  assert.equal(isFirstName('Jean-Notname'), false)
  assert.equal(isFirstName('Notname-Pierre'), false)
  // single-part with dash-like nonsense
  assert.equal(isFirstName('Jean-'), false)
})

test('isFirstName: extra firm names are accepted (plain and hyphenated)', () => {
  const extra = new Set(['Xylona', 'Yzmir'])
  // not in built-in set
  assert.equal(isFirstName('Xylona'), false)
  assert.equal(isFirstName('Xylona', null), false)
  // accepted when passed via extra
  assert.equal(isFirstName('Xylona', extra), true)
  assert.equal(isFirstName('Yzmir', extra), true)
  assert.equal(isFirstName('Xylona-Yzmir', extra), true)
  // mix of built-in and extra
  assert.equal(isFirstName('Jean-Yzmir', extra), true)
  // unknown still rejected with extra set present
  assert.equal(isFirstName('Notname', extra), false)
})

test('isFirstName: non-string inputs are stringified (defensive)', () => {
  // String(123) = '123' not a name
  assert.equal(isFirstName(123), false)
  // object stringifies to [object Object]
  assert.equal(isFirstName({}), false)
  // null -> 'null'
  assert.equal(isFirstName(null), false)
  // undefined -> 'undefined'
  assert.equal(isFirstName(undefined), false)
})
