"use strict"
/**
 * A workspace write is all-or-nothing: a crash, kill or full disk leaves the
 * previous file intact and no temp file behind, because every export,
 * attachment and report lands in the workspace and readers treat any
 * present file as complete.
 *
 *   node --test test/workspace_atomic.test.js
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ws-atomic-'))
process.env.LEXVAULT_DATA_DIR = DATA
const ws = require('../src/workspace')
const WS = path.join(DATA, 'workspace')
ws.setBase(WS)

/** Write half the data, then fail like a disk that filled up mid-write. */
function failMidWrite(fn) {
  const orig = fs.writeFileSync
  let first = true
  fs.writeFileSync = (target, data, ...rest) => {
    if (first) {
      first = false
      const text = String(data)
      orig(target, text.slice(0, Math.max(1, Math.ceil(text.length / 2))), ...rest)
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    return orig(target, data, ...rest)
  }
  try { fn() } finally { fs.writeFileSync = orig }
}

const tmpLeft = (dir) => fs.readdirSync(path.join(WS, dir)).filter((n) => n.endsWith('.tmp'))

test('writeFile: a failed write keeps the previous file and no temp file', () => {
  ws.writeFile('matter/note.txt', 'previous')
  failMidWrite(() => assert.throws(() => ws.writeFile('matter/note.txt', 'half written'), /ENOSPC/))
  assert.equal(ws.readFile('matter/note.txt'), 'previous')
  assert.deepEqual(tmpLeft('matter'), [])
})

test('writeFileBinary: a failed write keeps the previous file and no temp file', () => {
  ws.writeFileBinary('matter/table.xlsx', Buffer.from('previous'))
  failMidWrite(() => assert.throws(() => ws.writeFileBinary('matter/table.xlsx', Buffer.from('half')), /ENOSPC/))
  assert.equal(ws.readFile('matter/table.xlsx', 100), 'previous')
  assert.deepEqual(tmpLeft('matter'), [])
})

test('a successful write replaces the file and keeps the old version in history', () => {
  ws.writeFile('matter/history.txt', 'v1')
  ws.writeFile('matter/history.txt', 'v2')
  assert.equal(ws.readFile('matter/history.txt'), 'v2')
  assert.ok(ws.versions('matter/history.txt').length >= 1)
  assert.deepEqual(tmpLeft('matter'), [])
})
