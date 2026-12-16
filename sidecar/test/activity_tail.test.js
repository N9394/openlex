"use strict"
/**
 * Item 66: activity.list() reads a bounded tail of the log instead of the
 * whole file. Output must be byte-identical to the old full-read behaviour
 * (newest valid records first, chain markers and broken lines skipped
 * without consuming the limit), with bytes read bounded by the tail
 * segments actually needed.
 *
 *   node --test test/activity_tail.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-activity-tail-'))
process.env.LEXVAULT_DATA_DIR = DATA
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const activity = require('../src/activity')

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const recLine = (i) => JSON.stringify({ at: new Date(BASE + i * 60000).toISOString(), rid: `r_${i}`, matter: 'm_tail', kind: 'question', asked: `Q${i}`, result: 'done', prev: 'a'.repeat(64), h: 'b'.repeat(64) })
const markerLine = (i) => JSON.stringify({ ts: new Date(BASE + i * 60000).toISOString(), chain: 'start', why: 'sealed', earlier: { lines: 3, sha256: 'x'.repeat(64) }, prev: 'a'.repeat(64), h: 'b'.repeat(64) })

function writeMatter(lines) {
  fs.mkdirSync(activity.DIR, { recursive: true })
  fs.writeFileSync(activity.fileFor('m_tail'), lines.join('\n') + '\n')
}

/** Run fn while counting bytes read from the m_tail activity file. */
function counted(fn) {
  const origReadFile = fs.readFileSync
  const origRead = fs.readSync
  const spy = { fileBytes: 0, readBytes: 0 }
  fs.readFileSync = function (p, ...a) {
    const r = origReadFile.apply(this, [p, ...a])
    if (String(p).includes('m_tail')) spy.fileBytes += Buffer.isBuffer(r) ? r.length : Buffer.byteLength(String(r))
    return r
  }
  fs.readSync = function (fd, buf, offset, length, position) {
    const n = origRead.call(this, fd, buf, offset, length, position)
    spy.readBytes += n
    return n
  }
  try { return { out: fn(), spy } } finally { fs.readFileSync = origReadFile; fs.readSync = origRead }
}

test('tail read: newest page identical to full-read order, bytes bounded to segments needed', () => {
  const lines = []
  for (let i = 0; i < 3000; i++) lines.push(recLine(i))
  lines.splice(1500, 0, markerLine(1500000)) // a sealed run in the middle
  lines.splice(2995, 0, 'broken{not json') // a broken line near the tail
  writeMatter(lines)
  const size = fs.statSync(activity.fileFor('m_tail')).size
  assert.ok(size > 512 * 1024, `fixture is bound-scale (${size}B)`)
  const { out, spy } = counted(() => activity.list('m_tail', 20))
  assert.deepStrictEqual(out.map((r) => r.rid), Array.from({ length: 20 }, (_, k) => `r_${2999 - k}`))
  assert.ok(out.every((r) => !('h' in r) && !('prev' in r) && !r.chain), 'chain fields stripped, markers excluded')
  assert.strictEqual(spy.fileBytes, 0, 'no whole-file readFileSync')
  assert.ok(spy.readBytes > 0 && spy.readBytes <= 64 * 1024, `one 64KiB segment read (${spy.readBytes}B of ${size}B file)`)
})

test('tail read widens past a marker/broken-heavy tail until the page fills', () => {
  const lines = []
  for (let i = 0; i < 2000; i++) lines.push(recLine(i))
  for (let i = 0; i < 1500; i++) lines.push(i % 2 ? 'broken{line' : markerLine(3000 + i))
  writeMatter(lines)
  const size = fs.statSync(activity.fileFor('m_tail')).size
  const { out, spy } = counted(() => activity.list('m_tail', 20))
  assert.deepStrictEqual(out.map((r) => r.rid), Array.from({ length: 20 }, (_, k) => `r_${1999 - k}`))
  assert.ok(spy.readBytes <= 4 * 64 * 1024 && spy.readBytes < size, `widened but bounded (${spy.readBytes}B of ${size}B file)`)
})

test('edge shapes: no trailing newline, empty file, and a newest record larger than one segment', () => {
  fs.mkdirSync(activity.DIR, { recursive: true })
  fs.writeFileSync(activity.fileFor('m_tail'), [recLine(0), recLine(1), recLine(2)].join('\n')) // no trailing newline
  assert.deepStrictEqual(activity.list('m_tail').map((r) => r.rid), ['r_2', 'r_1', 'r_0'])
  fs.writeFileSync(activity.fileFor('m_tail'), '')
  assert.deepStrictEqual(activity.list('m_tail'), [])
  const huge = JSON.stringify({ at: new Date(BASE + 99 * 60000).toISOString(), rid: 'r_huge', matter: 'm_tail', kind: 'question', asked: 'x'.repeat(200 * 1024), result: 'done', prev: 'a'.repeat(64), h: 'b'.repeat(64) })
  assert.ok(Buffer.byteLength(huge) > 64 * 1024)
  writeMatter([recLine(0), recLine(1), huge])
  const out = activity.list('m_tail', 3)
  assert.deepStrictEqual(out.map((r) => r.rid), ['r_huge', 'r_1', 'r_0'])
})

test('cap, small files and absent matter unchanged', () => {
  writeMatter(Array.from({ length: 250 }, (_, i) => recLine(i)))
  const capped = activity.list('m_tail', 500)
  assert.strictEqual(capped.length, 200) // MAX_RECORDS cap
  assert.strictEqual(capped[0].rid, 'r_249')
  assert.strictEqual(capped[199].rid, 'r_50')
  writeMatter([recLine(0), markerLine(1), 'broken{', recLine(1), recLine(2)])
  assert.deepStrictEqual(activity.list('m_tail').map((r) => r.rid), ['r_2', 'r_1', 'r_0'])
  assert.deepStrictEqual(activity.list('m_missing'), [])
})
