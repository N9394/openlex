"use strict"
/**
 * Size-triggered chain retention (backlog item 55; Polar measurement
 * d3b52db61b81 @5c52a07: 1000 activity records = 340,938 B, 1000 audit
 * rows = 265,938 B, unbounded by default — chain.prune was time-based
 * only and default-off).
 *
 * The daily tick (server.js keep()) now also runs record.applySizeRetention,
 * which cuts each chain file over the named CHAIN_MAX_BYTES threshold back
 * under it at a seal boundary with the usual retention marker (chain.verify
 * stays ok). keepMonths time-prune is unchanged.
 *
 * Fail-before @5c52a07: no size trigger exists; files stay at full size.
 * Pin: append 1000 activity + 1000 audit records via the real writers,
 * trigger with a small threshold, assert both files <= threshold,
 * chain.verify() ok on both, activity.list() newest-first readable.
 *
 *   node --test test/chain_size_prune.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-size-'))
process.env.LEXVAULT_DATA_DIR = DATA

const activity = require('../src/activity')
const policy = require('../src/policy')
const chain = require('../src/chain')
const record = require('../src/record')

const THRESHOLD = 8192
const actFile = activity.fileFor(null)
const auditFile = policy.AUDIT_PATH

test.before(() => {
  for (let i = 0; i < 1000; i++) activity.start({ asked: `size prune question ${i}` }).finish()
  for (let i = 0; i < 1000; i++) policy.audit({ provider: 'openai', model: 'gpt-x', call: 'chat', ok: true, ms: 1, inChars: 10 })
})
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('seed: both chain files are far over the test threshold and verify clean', () => {
  for (const f of [actFile, auditFile]) {
    assert.ok(fs.statSync(f).size > THRESHOLD, `${path.basename(f)} seeded over threshold (${fs.statSync(f).size}B)`)
    const v = chain.verify(f)
    assert.strictEqual(v.ok, true, path.basename(f))
    assert.strictEqual(v.entries, 1000, path.basename(f))
  }
})

test('the named default threshold exists (owner-tunable constant)', () => {
  assert.strictEqual(record.CHAIN_MAX_BYTES, 1024 * 1024)
})

test('trigger: size retention cuts both files to <= threshold, oldest gone, newest kept', () => {
  const out = record.applySizeRetention(new Date(), THRESHOLD)
  const byName = Object.fromEntries(out.map((r) => [r.name, r]))
  assert.strictEqual(out.length, 2, `one removal per chain file (got ${JSON.stringify(out.map((r) => r.name))})`)
  for (const [name, r] of Object.entries(byName)) assert.ok(r.removed && r.removed.count > 900, `${name}: most old entries removed (${JSON.stringify(r.removed)})`)

  for (const f of [actFile, auditFile]) {
    const size = fs.statSync(f).size
    assert.ok(size <= THRESHOLD, `${path.basename(f)} now ${size}B <= ${THRESHOLD}B`)
    const v = chain.verify(f)
    assert.strictEqual(v.ok, true, `${path.basename(f)} still verifies: ${v.broken && v.broken.why}`)
    assert.ok(v.entries > 0 && v.entries < 1000, `${path.basename(f)} keeps a newest tail (${v.entries} entries)`)
  }

  const newest = activity.list(null, 5)
  assert.strictEqual(newest[0].asked, 'size prune question 999', 'activity.list reads the newest records first')
  const auditTail = fs.readFileSync(auditFile, 'utf8').trim().split('\n')
  assert.strictEqual(JSON.parse(auditTail[auditTail.length - 1]).model, 'gpt-x', 'audit tail still readable')
})

test('trigger idempotent when under threshold; time retention default unchanged', () => {
  assert.deepStrictEqual(record.applySizeRetention(new Date(), THRESHOLD), [], 'nothing over threshold, nothing removed')
  assert.deepStrictEqual(record.applyRetention(), [], 'keepMonths still unset by default: time prune stays off')
})

test('chain.pruneToSize: under-threshold file is a no-op (bytes unchanged)', () => {
  const before = fs.readFileSync(actFile)
  assert.strictEqual(chain.pruneToSize(actFile, THRESHOLD * 4), null)
  assert.ok(fs.readFileSync(actFile).equals(before), 'file bytes unchanged')
})

test('append after size prune chains correctly (head cache)', () => {
  activity.start({ asked: 'after prune question' }).finish()
  policy.audit({ provider: 'openai', model: 'gpt-x', call: 'chat', ok: true, ms: 1, inChars: 10 })
  assert.strictEqual(chain.verify(actFile).ok, true, 'activity chain links after append-after-prune')
  assert.strictEqual(chain.verify(auditFile).ok, true, 'audit chain links after append-after-prune')
  assert.strictEqual(activity.list(null, 1)[0].asked, 'after prune question')
})

const scratch = (name) => path.join(DATA, name)
function legacyLines(file, n) {
  const lines = []
  for (let i = 0; i < n; i++) lines.push(JSON.stringify({ ts: new Date(Date.now() - (n - i) * 1000).toISOString(), n: i }))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return lines
}

test('pruneToSize over an unsealed tail: verify + append-after stay linked (review blocker)', () => {
  const f = scratch('mixed.jsonl')
  for (let i = 0; i < 30; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  // 5 legacy (unchained) lines at EOF, as an older version would leave them.
  const tail = legacyLines(scratch('tail-src.jsonl'), 5)
  fs.appendFileSync(f, tail.join('\n') + '\n')
  const removed = chain.pruneToSize(f, 600)
  assert.ok(removed && removed.count > 0, 'something was cut')
  assert.ok(fs.statSync(f).size <= 600, `bounded (${fs.statSync(f).size}B)`)
  assert.strictEqual(chain.verify(f).ok, true, 'verifies right after the cut')
  chain.append(f, { ts: new Date().toISOString(), n: 99 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after the cut still links up')
})

test('pruneToSize on a sealed legacy file cuts whole-file and stays verifiable', () => {
  const f = scratch('legacy.jsonl')
  legacyLines(f, 40)
  chain.seal(f) // startup sealAll shape: unchained run + seal marker at EOF
  assert.strictEqual(chain.verify(f).ok, true)
  const removed = chain.pruneToSize(f, 1000)
  assert.ok(removed && removed.count >= 40, `legacy run removed (${JSON.stringify(removed)})`)
  assert.ok(fs.statSync(f).size <= 1000, `bounded (${fs.statSync(f).size}B)`)
  assert.strictEqual(chain.verify(f).ok, true)
  chain.append(f, { ts: new Date().toISOString(), n: 1 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after whole-file cut still links up')
})

test('pruneToSize with a legacy head run keeps the chained tail (review major)', () => {
  const f = scratch('legacy-head.jsonl')
  legacyLines(f, 10)
  chain.seal(f) // head run + seal marker, as sealAll leaves an old file
  for (let i = 0; i < 10; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  assert.strictEqual(chain.verify(f).ok, true)
  const rawLines = fs.readFileSync(f, 'utf8').trim().split('\n')
  const tailBytes = rawLines.slice(-10).reduce((s, l) => s + Buffer.byteLength(l) + 1, 0)
  const thr = tailBytes + 512 // marker + whole chained tail fits; full file does not
  assert.ok(fs.statSync(f).size > thr, 'fixture seeded over threshold')
  const removed = chain.pruneToSize(f, thr)
  assert.strictEqual(removed.count, 10, 'only the legacy head run was removed')
  assert.ok(fs.statSync(f).size <= thr, `bounded (${fs.statSync(f).size}B <= ${thr}B)`)
  const v = chain.verify(f)
  assert.strictEqual(v.ok, true, 'verifies after the cut')
  assert.strictEqual(v.entries, 10, 'the chained tail survived intact')
  const last = JSON.parse(fs.readFileSync(f, 'utf8').trim().split('\n').at(-1))
  assert.strictEqual(last.n, 9, 'newest entry kept')
  chain.append(f, { ts: new Date().toISOString(), n: 99 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after the cut still links up')
})

const legacyPad = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ ts: new Date(Date.now() - (n - i) * 1000).toISOString(), n: i, pad: '' }))

test('second size prune over a retention-headed file keeps the link (sweep-found)', () => {
  const f = scratch('second-prune.jsonl')
  fs.writeFileSync(f, legacyPad(10).join('\n') + '\n')
  chain.seal(f)
  for (let i = 0; i < 10; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  fs.appendFileSync(f, legacyPad(4).join('\n') + '\n')
  chain.reset(f)
  chain.pruneToSize(f, 1000)
  assert.strictEqual(chain.verify(f).ok, true, 'first prune verifies')
  chain.append(f, { ts: new Date().toISOString(), n: 999 }) // regrows past 1000B
  assert.strictEqual(chain.verify(f).ok, true, 'append after first prune verifies')
  assert.ok(fs.statSync(f).size > 1000, 'regrown over threshold, second prune must trigger')
  const removed2 = chain.pruneToSize(f, 1000)
  assert.ok(removed2, 'second prune cut something')
  assert.ok(fs.statSync(f).size <= 1000, `bounded (${fs.statSync(f).size}B)`)
  assert.strictEqual(chain.verify(f).ok, true, 'second prune (cut after the retention marker) still verifies')
  chain.append(f, { ts: new Date().toISOString(), n: 1000 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after second prune still links up')
})

test('recover seals legacy lines after a retention marker with its continues', () => {
  const f = scratch('recover-retention.jsonl')
  for (let i = 0; i < 3; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  chain.pruneToSize(f, 350) // cut-all: file is just the retention marker
  assert.strictEqual(chain.verify(f).ok, true)
  assert.strictEqual(fs.readFileSync(f, 'utf8').trim().split('\n').length, 1, 'marker-only file')
  fs.appendFileSync(f, legacyPad(3).join('\n') + '\n') // lines from an older version
  chain.reset(f)
  chain.append(f, { ts: new Date().toISOString(), n: 99 }) // recover() seals them first
  assert.strictEqual(chain.verify(f).ok, true, 'sealed after the retention marker with prev=continues')
})

test('append after restart (seal/recover) to a marker-only file links to continues (round-3 blocker)', () => {
  const f = scratch('marker-only.jsonl')
  for (let i = 0; i < 3; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  chain.pruneToSize(f, 350) // cut-all: marker-only file, continues = last entry's h
  assert.strictEqual(chain.verify(f).ok, true)
  assert.strictEqual(fs.readFileSync(f, 'utf8').trim().split('\n').length, 1, 'marker-only file')
  assert.ok(JSON.parse(fs.readFileSync(f, 'utf8').trim()).continues, 'continues is set')
  chain.seal(f) // startup path: caches recover()'s head — must be continues, not marker.h
  chain.append(f, { ts: new Date().toISOString(), n: 99 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after seal() links up')
  chain.reset(f) // cold path: append recovers from the file alone
  chain.append(f, { ts: new Date().toISOString(), n: 100 })
  assert.strictEqual(chain.verify(f).ok, true, 'append after recover() links up')
})

test('pruneToSize refuses broken chains and sub-marker limits without writing', () => {
  const f = scratch('control.jsonl')
  for (let i = 0; i < 20; i++) chain.append(f, { ts: new Date().toISOString(), n: i })
  const good = fs.readFileSync(f)
  assert.throws(() => chain.pruneToSize(f, 10), /smaller than the retention marker/)
  assert.ok(fs.readFileSync(f).equals(good), 'tiny limit: bytes unchanged')
  const lines = good.toString('utf8').split('\n')
  lines[2] = lines[2].replace('"n":2', '"n":9')
  fs.writeFileSync(f, lines.join('\n'))
  const broken = fs.readFileSync(f)
  chain.reset(f)
  assert.throws(() => chain.pruneToSize(f, 500), (e) => e.code === 'CHAIN_BROKEN')
  assert.ok(fs.readFileSync(f).equals(broken), 'broken chain: bytes unchanged')
  chain.reset(f)
})
