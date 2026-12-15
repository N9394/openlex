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

test('link/special entries in a verbose tar listing are refused before extraction', () => {
  // GNU tar and bsdtar `tar -tvf` both print a mode string first.
  const good = ['drwxr-xr-x prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/', '-rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:33 ./sidecar/src/update.js'].join('\n')
  assert.doesNotThrow(() => upd.requireNoLinkTarEntries(good))
  for (const bad of [
    'lrwxrwxrwx prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src -> /etc',
    'hrw-r--r-- prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src/update.js link to ./secret',
    'crw-r--r-- prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src/dev',
  ]) {
    assert.throws(() => upd.requireNoLinkTarEntries(bad), /unsafe extraction entry/)
  }
})

test('apply() re-checks the pending version and refuses downgrade/equal/missing', async () => {
  const dummy = path.join(os.tmpdir(), 'openlex-upd-apply-dummy.zip')
  fs.writeFileSync(dummy, 'not a real payload')
  try {
    for (const pending of [upd.PLUGIN_VERSION, '0.0.0', null]) {
      const u = new upd.Updater({})
      u.pendingArtifactPath = dummy
      u.pendingVersion = pending
      await assert.rejects(() => u.apply(), /version/)
    }
  } finally { fs.rmSync(dummy, { force: true }) }
})

test('downloadFile with requireSha256 refuses before any network when no hash is supplied', async () => {
  const { downloadFile } = require('../src/downloads')
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-dl-')), 'x.zip')
  await assert.rejects(
    () => downloadFile('http://127.0.0.1:1/never', dest, { token: 't', requireSha256: true }),
    /sha256/,
  )
  assert.ok(!fs.existsSync(dest), 'no file may be written on a refused unverified download')
  assert.ok(!fs.existsSync(dest + '.partial'), 'no partial may be left on a refused unverified download')
})
