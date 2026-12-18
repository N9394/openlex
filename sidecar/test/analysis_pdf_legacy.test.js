"use strict"
const test = require('node:test')
const assert = require('assert')
const { toPdf } = require('../src/analysis')

function base() {
  return {
    document: { name: 'legacy.txt', language: 'en' },
    createdAt: '2026-01-01T00:00:00.000Z',
    summary: { type: 'contract', what: 'Legacy', parties: [], purpose: '', governingLaw: '', keyPoints: [] },
    overall: { level: 'low', score: 10, explanation: 'ok' },
    risks: [],
    deadlines: [],
    obligations: [],
    keyTerms: [],
    clauses: [],
    glossary: [],
    stats: { verified: 0, dropped: 0, lawSearches: 0, web: false },
  }
}

test('toPdf tolerates legacy records with missing location (deadlines/obligations/keyTerms)', () => {
  const a = base()
  a.deadlines = [{ date: '2027-01-01', when: '2027-01-01', what: 'Due', importance: 'high', quote: 'q' }] // no location
  a.obligations = [{ party: 'A', duty: 'Do thing', quote: 'q' }] // no location
  a.keyTerms = [{ term: 'Term', value: 'Val', quote: 'q' }] // no location
  const buf = toPdf(a)
  assert.ok(Buffer.isBuffer(buf))
  assert.ok(buf.length > 100)
})
