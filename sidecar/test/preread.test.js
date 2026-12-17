"use strict"
/**
 * Pre-read pass (agent.js prereadBlock): for a rewrite ask on a document that
 * is too big for full injection, the target clause and one neighbour each side
 * are injected verbatim into the system prompt so the model does not spend a
 * hop re-fetching them.
 *
 * The old E2E (preread-e2e.js) needed a live model on :11439, so it never ran
 * in the suite. These assertions pin the mechanism offline.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { prereadBlock } = require('../src/agent')
const { Document } = require('../src/doc')

const FM = 'Neither Party shall be liable for any failure or delay in performing its obligations under this Agreement if such failure or delay results from an event of Force Majeure.'
const PAD = ' The affected Party shall notify the other Party in writing within five (5) Business Days of the onset of the event.'

function buildDoc(fmBody = FM) {
  const parts = []
  for (let i = 1; i <= 9; i++) {
    parts.push(`Section ${i}. Boilerplate ${i}\n` + `The parties acknowledge that this clause is filler number ${i} and carries no legal meaning. `.repeat(12))
  }
  parts.push(`Section 10. Force Majeure\n${fmBody}`)
  parts.push('Section 11. Governing Law\nThis Agreement shall be governed by the laws of the Republic of Austria.')
  return new Document(parts.join('\n\n'), 'preread-unit')
}

test('pre-read injects the target clause and its neighbours verbatim', () => {
  const doc = buildDoc()
  const { block, indices } = prereadBlock({ doc }, 'please rewrite the force majeure clause')
  assert.ok(block.includes('PRE-READ SECTIONS'), 'pre-read block present')
  assert.ok(block.includes(FM), 'target clause text is verbatim in the block')
  assert.ok(block.includes('do not re-fetch'), 'the block tells the model not to re-fetch')
  assert.equal(indices.length, 3, 'target plus one neighbour each side')
  const target = doc.map().sections.find((s) => String(s.heading || '').toLowerCase().includes('force majeure'))
  assert.ok(target, 'force majeure section detected')
  assert.deepEqual(indices, [target.index - 1, target.index, target.index + 1])
})

test('pre-read is skipped for a non-edit ask', () => {
  const doc = buildDoc()
  const { block, indices } = prereadBlock({ doc }, 'what does this agreement say about liability?')
  assert.equal(block, '')
  assert.deepEqual(indices, [])
})

test('pre-read injects the full target section (sections are capped at 2000 chars upstream)', () => {
  const doc = buildDoc(FM + PAD)
  const { block } = prereadBlock({ doc }, 'rewrite the force majeure clause')
  const target = doc.map().sections.find((s) => String(s.heading || '').toLowerCase().includes('force majeure'))
  assert.ok(block.includes(doc.section(target.index).text), 'the whole section text is present')
})

test('pre-read is skipped when no target can be resolved', () => {
  const doc = buildDoc()
  const { block, indices } = prereadBlock({ doc }, 'rewrite the quantum entanglement clause')
  assert.equal(block, '')
  assert.deepEqual(indices, [])
})
