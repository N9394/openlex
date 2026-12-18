"use strict"
/**
 * chain.js corruption: fail-closed on corrupt/broken chain (CS1/CS2-style).
 *
 *   node --test test/chain_corrupt.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const chain = require('../src/chain')

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-')) }

test('normal append + verify passes', () => {
  const dir = tmp()
  const f = path.join(dir, 'audit.jsonl')
  chain.append(f, { ts: '2026-01-01T00:00:00Z', kind: 'a', v: 1 })
  chain.append(f, { ts: '2026-01-01T00:00:01Z', kind: 'b', v: 2 })
  chain.append(f, { ts: '2026-01-01T00:00:02Z', kind: 'c', v: 3 })
  const v = chain.verify(f)
  assert.strictEqual(v.ok, true)
  assert.strictEqual(v.entries, 3)
})

test('corrupt (garbage) file: append throws CHAIN_CORRUPT and keeps backup', () => {
  const dir = tmp()
  const f = path.join(dir, 'audit.jsonl')
  chain.append(f, { ts: '2026-01-01T00:00:00Z', kind: 'a', v: 1 })
  chain.append(f, { ts: '2026-01-01T00:00:01Z', kind: 'b', v: 2 })
  const before = fs.readFileSync(f, 'utf8')
  // corrupt
  fs.writeFileSync(f, '{garbage\nnot-json\n')
  assert.throws(() => chain.append(f, { ts: '2026-01-01T00:00:02Z', kind: 'c', v: 3 }), (e) => e.code === 'CHAIN_CORRUPT')
  // corrupt file preserved
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{garbage\nnot-json\n')
  // backup exists
  const backups = fs.readdirSync(dir).filter((x) => x.includes('.corrupt-'))
  assert.ok(backups.length >= 1)
})

test('truncated file: append throws CHAIN_CORRUPT and keeps backup', () => {
  const dir = tmp()
  const f = path.join(dir, 'audit.jsonl')
  chain.append(f, { ts: '2026-01-01T00:00:00Z', kind: 'a', v: 1 })
  chain.append(f, { ts: '2026-01-01T00:00:01Z', kind: 'b', v: 2 })
  const full = fs.readFileSync(f, 'utf8')
  const trunc = full.slice(0, Math.floor(full.length / 2))
  fs.writeFileSync(f, trunc)
  assert.throws(() => chain.append(f, { ts: '2026-01-01T00:00:02Z', kind: 'c', v: 3 }), (e) => e.code === 'CHAIN_CORRUPT')
  assert.strictEqual(fs.readFileSync(f, 'utf8'), trunc)
  const backups = fs.readdirSync(dir).filter((x) => x.includes('.corrupt-'))
  assert.ok(backups.length >= 1)
})

test('middle-line tamper (parseable but broken hash): append throws CHAIN_CORRUPT', () => {
  const dir = tmp()
  const f = path.join(dir, 'audit.jsonl')
  chain.append(f, { ts: '2026-01-01T00:00:00Z', kind: 'a', v: 1 })
  chain.append(f, { ts: '2026-01-01T00:00:01Z', kind: 'b', v: 2 })
  chain.append(f, { ts: '2026-01-01T00:00:02Z', kind: 'c', v: 3 })
  // tamper middle line
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n')
  const mid = JSON.parse(lines[1])
  mid.v = 999
  lines[1] = JSON.stringify(mid) // breaks hash
  fs.writeFileSync(f, lines.join('\n') + '\n')
  const tampered = fs.readFileSync(f, 'utf8')
  assert.throws(() => chain.append(f, { ts: '2026-01-01T00:00:03Z', kind: 'd', v: 4 }), (e) => e.code === 'CHAIN_CORRUPT')
  // tampered file preserved
  assert.strictEqual(fs.readFileSync(f, 'utf8'), tampered)
})

test('prune still refuses broken chain (existing behavior)', () => {
  const dir = tmp()
  const f = path.join(dir, 'audit.jsonl')
  chain.append(f, { ts: '2026-01-01T00:00:00Z', kind: 'a', v: 1 })
  chain.append(f, { ts: '2026-01-01T00:00:01Z', kind: 'b', v: 2 })
  // corrupt
  const full = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, full.slice(0, Math.floor(full.length / 2)))
  assert.throws(() => chain.prune(f, '2026-01-01T00:00:01Z'), (e) => e.code === 'CHAIN_BROKEN')
})

test('legacy unchained JSON lines are still sealed (migration)', () => {
  const dir = tmp()
  const f = path.join(dir, 'legacy.jsonl')
  // write legacy lines (valid JSON, no chain fields)
  fs.writeFileSync(f, JSON.stringify({ts:'2026-01-01', kind:'old1'}) + '\n' + JSON.stringify({ts:'2026-01-02', kind:'old2'}) + '\n')
  // append should seal them and succeed
  chain.append(f, { ts: '2026-01-03T00:00:00Z', kind: 'new' })
  const v = chain.verify(f)
  // verify should be ok (sealed legacy + new entry)
  assert.strictEqual(v.ok, true)
})
