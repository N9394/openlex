"use strict"
/**
 * Regression: workspace store file/dir modes are hardened to 0600/0700 on Linux.
 * Covers writeFile, writeFileBinary, appendFile, keepVersion copies, restoreVersion.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ws-mode-'))
process.env.LEXVAULT_DATA_DIR = DATA

let ws
test.before(() => {
  ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'workspace'))
})
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

function mode(p) {
  return fs.statSync(p).mode & 0o777
}

test('workspace dirs/files are 0700/0600 on Linux (write + append + binary + history)', { skip: process.platform !== 'linux' }, () => {
  const base = path.join(DATA, 'workspace')
  assert.strictEqual(mode(base), 0o700, 'workspace base dir')

  const p = ws.writeFile('matter-a/note.txt', 'hello')
  assert.strictEqual(mode(p), 0o600, 'writeFile file mode')
  assert.strictEqual(mode(path.dirname(p)), 0o700, 'writeFile parent dir mode')

  const b = ws.writeFileBinary('matter-a/blob.bin', Buffer.from([1, 2, 3]))
  assert.strictEqual(mode(b), 0o600, 'writeFileBinary file mode')

  const a = ws.appendFile('matter-a/log.txt', 'line1\n')
  assert.strictEqual(mode(a), 0o600, 'appendFile file mode')
  // append to existing file should still be readable and keep content
  ws.appendFile('matter-a/log.txt', 'line2\n')
  assert.strictEqual(fs.readFileSync(a, 'utf8'), 'line1\nline2\n')

  // keepVersion created a history copy when we overwrote
  ws.writeFile('matter-a/note.txt', 'hello v2')
  const vers = ws.versions('matter-a/note.txt')
  assert.ok(vers.length >= 1, 'version kept')
  for (const v of vers) {
    assert.strictEqual(mode(v.path), 0o600, `version copy ${v.version} should be 0600`)
    assert.strictEqual(mode(path.dirname(v.path)), 0o700, 'history dir should be 0700')
  }

  // restoreVersion copies version back
  const restored = ws.restoreVersion('matter-a/note.txt', vers[0].version)
  assert.strictEqual(mode(restored.path), 0o600, 'restored file mode 0600')
  assert.strictEqual(fs.readFileSync(restored.path, 'utf8'), 'hello')
})

test('existing workspace files remain readable after hardening', () => {
  // Self-contained: does not depend on the Linux-only mode assertion test.
  const p = ws.writeFile('matter-b/readable.txt', 'hello')
  assert.strictEqual(fs.readFileSync(p, 'utf8'), 'hello')
  ws.writeFile('matter-b/readable.txt', 'hello v2')
  assert.strictEqual(fs.readFileSync(p, 'utf8'), 'hello v2')
})
