// Unit tests for the SSE frame integrity check: no Electron, synthetic lines
// in the exact format the four hops print under OPENLEX_SSE_TRACE.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkSseIntegrity, describeSseFailure } from './sse-integrity.mjs'

const stream = (types, hop) => types.map((t, i) => {
  const n = i + 1
  if (hop === 'engine') return `[sse-engine] #${n} ${t}`
  if (hop === 'hub') return `[sse-hub] #${n} ${t}`
  if (hop === 'ipc') return `[sse-ipc] forward #${n} ${t}`
  return `[sse-preload] #${n} ${t}`
})

const intact = (types) => [...stream(types, 'engine'), ...stream(types, 'hub'), ...stream(types, 'ipc'), ...stream(types, 'preload')]
const TYPES = ['meta', 'text', 'text', 'summary', 'done']

test('an intact stream passes with one stream per hop', () => {
  const r = checkSseIntegrity(intact(TYPES))
  assert.equal(r.ok, true)
  assert.deepEqual(r.counts, { engine: 1, hub: 1, ipc: 1, preload: 1 })
  assert.equal(r.streams, 1)
})

test('the historical loss (preload misses the last forwarded frame) fails and names it', () => {
  const lines = [...intact(TYPES).filter((l) => !/^\[sse-preload\] #5 /.test(l))]
  const r = checkSseIntegrity(lines)
  assert.equal(r.ok, false)
  assert.equal(r.mismatches[0].hop, 'preload')
  assert.equal(r.mismatches[0].index, 5)
  assert.equal(r.mismatches[0].expected, 'done')
  assert.equal(r.mismatches[0].got, null)
  assert.match(describeSseFailure(r), /stream 1 preload #5 expected done got \(none\)/)
})

test('a frame the hub could not parse fails at the hub', () => {
  const lines = [...intact(TYPES).filter((l) => !/^\[sse-hub\] #3 /.test(l))]
  const r = checkSseIntegrity(lines)
  assert.equal(r.ok, false)
  assert.equal(r.mismatches[0].hop, 'hub')
  assert.equal(r.mismatches[0].expected, 'text')
})

test('a wrong event type at a hop is a mismatch, not just a count difference', () => {
  const lines = intact(TYPES).map((l) => l.replace('[sse-preload] #4 summary', '[sse-preload] #4 meta'))
  const r = checkSseIntegrity(lines)
  assert.equal(r.ok, false)
  assert.deepEqual([r.mismatches[0].hop, r.mismatches[0].index, r.mismatches[0].expected, r.mismatches[0].got], ['preload', 4, 'summary', 'meta'])
})

test('two streams are compared separately, never globally', () => {
  const lines = [...intact(['meta', 'done']), ...intact(['meta', 'text', 'done'])]
  const r = checkSseIntegrity(lines)
  assert.equal(r.ok, true)
  assert.deepEqual(r.counts, { engine: 2, hub: 2, ipc: 2, preload: 2 })
})

test('a loss in the second stream is reported as stream 2', () => {
  const second = intact(['meta', 'text', 'done']).filter((l) => !/^\[sse-preload\] #2 /.test(l))
  const r = checkSseIntegrity([...intact(['meta', 'done']), ...second])
  assert.equal(r.ok, false)
  assert.equal(r.mismatches[0].stream, 2)
})

test('interleaved streams are an error, not a silent merge', () => {
  const lines = [
    '[sse-engine] #1 meta', '[sse-engine] #1 meta', '[sse-engine] #2 done', '[sse-engine] #2 done',
  ]
  const r = checkSseIntegrity(lines)
  assert.equal(r.ok, false)
  // Streams are matched by ordinal only: an interleave is caught when a
  // counter skips, not at the second #1 (which looks like a new stream).
  assert.match(r.errors[0], /unexpected #2/)
})

test('unrelated lines are ignored', () => {
  const r = checkSseIntegrity([...intact(TYPES), '[harness] stack ready', '[sse-hub] end after #5, leftover 0 bytes'])
  assert.equal(r.ok, true)
})
