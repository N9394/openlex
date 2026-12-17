"use strict"
/**
 * Document keeps each section's token count (the map needs it) but not a
 * second, compressed copy of every section: `compressed` is computed on
 * first read and cached. Same values as before, less memory.
 *
 *   node --test test/doc_lazy_compress.test.js
 */

const test = require('node:test')
const assert = require('assert')
const { Document } = require('../src/doc')
const { compressSection, estimateTokens } = require('../src/compress')

const TEXT = [
  'LEASE AGREEMENT',
  '',
  'This lease is made between Acme Properties GmbH (the Landlord) and Beta Consulting Ltd (the Tenant).',
  '',
  '§ 1 Premises',
  'The Landlord lets to the Tenant the office premises at Ringstrasse 1, Vienna. The Tenant shall pay the rent on the first day of each month. The Landlord may terminate this lease only for good cause. The Tenant shall return the premises in their original condition.',
  '',
  '§ 2 Term',
  'The lease runs for five years and renews for one year unless either party gives notice.',
].join('\n')

test('compressed is lazy, cached and equal to compressSection(text)', () => {
  const doc = new Document(TEXT, 'lazy')
  assert.ok(doc.sections.length >= 2, 'sections split')
  const desc = Object.getOwnPropertyDescriptor(doc.sections[0], 'compressed')
  assert.strictEqual(typeof desc.get, 'function', 'not computed before first use')
  assert.strictEqual(desc.value, undefined)
  for (const s of doc.sections) {
    assert.strictEqual(s.tokens, estimateTokens(compressSection(s.text)), 'token count is the same')
    const first = s.compressed
    assert.strictEqual(first, compressSection(s.text), 'compressed text is the same')
    assert.strictEqual(s.compressed, first, 'cached on second read')
  }
})
