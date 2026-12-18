'use strict'
/**
 * Direct unit tests for chain.js (audit-log tamper evidence).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function freshChain() {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/chain.js')) delete require.cache[k]
  }
  return require('../src/chain')
}

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-'))
  return path.join(dir, 'audit.jsonl')
}

test('sha is a 64-hex string', () => {
  const { sha } = freshChain()
  assert.match(sha('abc'), /^[0-9a-f]{64}$/)
  assert.notEqual(sha('abc'), sha('abd'))
})

test('parseLine returns null h for unchained line', () => {
  const { parseLine } = freshChain()
  const r = parseLine('{"ts":"2020-01-01T00:00:00Z","msg":"hi"}')
  assert.equal(r.h, null)
  assert.ok(r.e)
})

test('parseLine returns h for a chained line', () => {
  const c = freshChain()
  const f = tmpFile()
  const h = c.append(f, { ts: '2020-01-01T00:00:00Z', msg: 'hi' })
  const line = fs.readFileSync(f, 'utf8').trim()
  const r = c.parseLine(line)
  assert.equal(r.h, h)
  assert.equal(r.e.h, h)
  fs.rmSync(path.dirname(f), { recursive: true, force: true })
})

test('append + verify round trip', () => {
  const c = freshChain()
  const f = tmpFile()
  const h1 = c.append(f, { ts: '2020-01-01T00:00:00Z', msg: 'a' })
  const h2 = c.append(f, { ts: '2020-01-02T00:00:00Z', msg: 'b' })
  assert.match(h1, /^[0-9a-f]{64}$/)
  assert.notEqual(h1, h2)
  const v = c.verify(f)
  assert.equal(v.ok, true)
  assert.equal(v.entries, 2)
  assert.equal(v.head, h2)
  fs.rmSync(path.dirname(f), { recursive: true, force: true })
})

test('verify detects a tampered line', () => {
  const c = freshChain()
  const f = tmpFile()
  c.append(f, { ts: '2020-01-01T00:00:00Z', msg: 'a' })
  c.append(f, { ts: '2020-01-02T00:00:00Z', msg: 'b' })
  // tamper the first entry's message
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  lines[0] = lines[0].replace('"a"', '"A"')
  fs.writeFileSync(f, lines.join('\n'))
  c.reset(f)
  const v = c.verify(f)
  assert.equal(v.ok, false)
  assert.ok(v.broken && v.broken.why)
  fs.rmSync(path.dirname(f), { recursive: true, force: true })
})

test('tsOf reads ts or at', () => {
  const { tsOf } = freshChain()
  assert.equal(tsOf({ ts: 't1' }), 't1')
  assert.equal(tsOf({ at: 't2' }), 't2')
  assert.equal(tsOf({}), '')
  assert.equal(tsOf(null), '')
})

test('prune refuses on a broken chain', () => {
  const c = freshChain()
  const f = tmpFile()
  c.append(f, { ts: '2020-01-01T00:00:00Z', msg: 'a' })
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  lines[0] = lines[0].replace('"a"', '"A"')
  fs.writeFileSync(f, lines.join('\n'))
  c.reset(f)
  let thrown = null
  try { c.prune(f, '2020-02-01T00:00:00Z') } catch (e) { thrown = e }
  assert.ok(thrown, 'prune should throw on broken chain')
  assert.equal(thrown.code, 'CHAIN_BROKEN')
  fs.rmSync(path.dirname(f), { recursive: true, force: true })
})
