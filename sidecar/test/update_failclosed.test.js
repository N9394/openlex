"use strict"

/**
 * Updater fail-closed hardening (item-337 gaps in update.js).
 * The manifest is server-supplied: a missing sha256, a traversal filename,
 * or a downgrade version must be refused before any download/apply.
 * These tests pin the pure guards exported from update.js so a regression
 * to fail-open is caught without a live update server.
 */

const test = require('node:test')
const assert = require('assert')
const path = require('path')
const fs = require('fs')
const os = require('os')

const upd = require('../src/update')

test('missing/invalid sha256 is refused (fail-closed)', () => {
  for (const bad of [undefined, null, '', 'zz', 'abc', 123]) {
    assert.throws(() => upd.requireManifestSha256({ sha256: bad }), /sha256/)
  }
  const ok = 'a'.repeat(64)
  assert.strictEqual(upd.requireManifestSha256({ sha256: ok }), ok)
  assert.strictEqual(upd.requireManifestSha256({ sha256: ok.toUpperCase() }), ok.toUpperCase())
})

test('payload filename must be a safe basename .zip (no traversal)', () => {
  for (const bad of ['../evil.zip', '..\\evil.zip', '/etc/passwd.zip', 'a/b.zip', 'a\\b.zip', '', undefined, 'evil.tar', 'evil.zip.exe']) {
    assert.throws(() => upd.requireSafePayloadFilename(bad), /filename|payload/)
  }
  assert.strictEqual(upd.requireSafePayloadFilename('plugin-win.zip'), 'plugin-win.zip')
})

test('downgrade / equal version is refused before download (fail-closed)', () => {
  assert.throws(() => upd.requireNewerVersion('1.0.0', '2.0.0'), /version/)
  assert.throws(() => upd.requireNewerVersion('2.0.0', '2.0.0'), /version/)
  assert.strictEqual(upd.requireNewerVersion('2.0.1', '2.0.0'), '2.0.1')
  assert.throws(() => upd.requireNewerVersion('', '1.0.0'), /version/)
})

test('extraction entry guard rejects traversal/absolute entries', () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-'))
  try {
    for (const bad of ['../evil.txt', '/etc/passwd', 'a/../../evil.txt', 'C:\\Windows\\evil.exe']) {
      assert.throws(() => upd.requireSafeExtractionEntry(bad, dest), /extract|escape|traversal/i)
    }
    assert.doesNotThrow(() => upd.requireSafeExtractionEntry('sidecar/src/update.js', dest))
  } finally { fs.rmSync(dest, { recursive: true, force: true }) }
})
