"use strict"
/**
 * A failed session write is reported, never swallowed: a disk-full or a
 * locked (OneDrive) Windows profile must not lose a turn silently.
 *
 *   node --test test/session_write_failure.test.js
 *
 * The failure is simulated with a read-only sessions directory (POSIX
 * permissions; skipped on Windows and when running as root, where chmod
 * cannot deny the write).
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-session-fail-'))
process.env.LEXVAULT_DATA_DIR = DATA

const { Session } = require('../src/session')

const CAN_DENY_WRITES = process.platform !== 'win32' && (!process.getuid || process.getuid() !== 0)
const skip = CAN_DENY_WRITES ? {} : { skip: 'needs POSIX permissions and a non-root user' }

test.after(() => {
  const dir = path.join(DATA, 'sessions')
  try { if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700) } catch { /* already fine */ }
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('a saved turn reports ok and is readable', () => {
  const s = new Session('saved')
  assert.deepStrictEqual(s.append('q', 'a'), { ok: true })
  assert.strictEqual(s.error, null)
  assert.strictEqual(new Session('saved').history().length, 2)
})

test('an unwritable sessions dir reports the failure and loses no error', skip, () => {
  const dir = path.join(DATA, 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  fs.chmodSync(dir, 0o500)
  try {
    const s = new Session('blocked')
    const r = s.append('q', 'a')
    assert.strictEqual(r.ok, false)
    assert.ok(r.error, 'the failure has a reason')
    assert.strictEqual(s.error, r.error, 'the reason stays on the session')
    assert.strictEqual(new Session('blocked').history().length, 0, 'nothing was written')
  } finally {
    fs.chmodSync(dir, 0o700)
  }
  // Once the directory is writable again the same session saves normally.
  const s = new Session('blocked')
  assert.deepStrictEqual(s.append('q', 'a'), { ok: true })
  assert.strictEqual(new Session('blocked').history().length, 2)
})
