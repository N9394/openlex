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
    'brw-r--r-- prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src/dev',
    'prw-r--r-- prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src/pipe',
    'srwxr-xr-x prismnoir/prismnoir 0 2026-12-15 13:33 ./sidecar/src/sock',
    '?rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:33 ./sidecar/src/update.js',
    // bsdtar form: a hardlink whose tar header carries a size lists with
    // the regular-file type char plus a ` link to ` suffix (measured on
    // libarchive 3.7.2; GNU tar prints `h…` for the same entry). The
    // suffix alone must refuse it. A regular filename literally
    // containing ` link to ` false-refuses too — fail-closed pin.
    '-rw-r--r--  0 0      0 Jan  1  1970 sidecar/src/evil.js link to sidecar/src/target.js',
    '-rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:33 ./sidecar/src/my link to file.txt',
  ]) {
    assert.throws(() => upd.requireNoLinkTarEntries(bad), /unsafe extraction entry/)
  }
})

test('legitimate GNU and bsdtar listing lines pass the mode-string shape', () => {
  // Measured lines: GNU tar 1.35 and bsdtar 3.7.2 (libarchive) `-tvf` of the
  // same trees, plus a bsdtar zip listing (zip entries without unix modes
  // synthesise `-rw-------`; owner/date columns differ, mode token does not).
  const good = [
    'drwxr-xr-x prismnoir/prismnoir 0 2026-12-15 13:45 tvfsample/',
    '-rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
    '-rwxr-xr-x prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/run.sh',
    '-rwsr-xr-x prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/suid.bin',
    '-rwSr--r-- prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/suid-noexec.bin',
    'drwxrwxrwt prismnoir/prismnoir 0 2026-12-15 13:45 tvfsample/stickyd/',
    'drwxr-xr-x  0 1014 1014   0 Jan  1  1980 sidecar/src/',
    '-rw-------  0 0      6 Jan  1  1980 sidecar/src/server.js',
    '-rw-r--r--  0 1001   1001        3 Dec 15 13:45 sub/f.txt',
    '-rw-r--r--+ prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/acl.txt',
    '-rw-r--r--@ prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/xattr.txt',
    '-rw-r--r--. prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/dot.txt',
  ].join('\n')
  assert.doesNotThrow(() => upd.requireNoLinkTarEntries(good))
  // CRLF line endings (Windows bsdtar output through a pipe) pass too.
  assert.doesNotThrow(() => upd.requireNoLinkTarEntries(good.replace(/\n/g, '\r\n') + '\r\n'))
})

test('unrecognized tar listing lines are refused (fail-closed shape, PR218 follow-up)', () => {
  // Spectacled note on PR #218: at 8f693ef any line whose first character was
  // not l/h/c/b/p silently passed — an unexpected listing format could carry
  // a link/special entry straight past the guard. Every line must now match
  // the expected mode-string shape or the whole listing is refused.
  const goodLine = '-rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard'
  for (const bad of [
    'garbage line from an unexpected tar format',
    './sidecar/src/update.js',
    'lrwxrwxrwx',
    '-rw-r--r--',
    ' -rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
    'xrwxr-xr-x prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
    '-rw-r--r-z prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
    '-rw-r--r--extra prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
    'l',
    '\t-rw-r--r-- prismnoir/prismnoir 3 2026-12-15 13:45 tvfsample/hard',
  ]) {
    assert.throws(() => upd.requireNoLinkTarEntries(bad), /unsafe extraction entry/, bad)
    // A bad line anywhere in an otherwise good listing refuses the listing.
    assert.throws(() => upd.requireNoLinkTarEntries(`${goodLine}\n${bad}`), /unsafe extraction entry/, bad)
  }
  // Whitespace-only lines, embedded blank lines and empty listings have
  // no recognizable shape. (A single trailing newline is not a blank line.)
  assert.throws(() => upd.requireNoLinkTarEntries(`${goodLine}\n   \n${goodLine}`), /unsafe extraction entry/)
  assert.throws(() => upd.requireNoLinkTarEntries(`${goodLine}\n\n${goodLine}`), /unsafe extraction entry/)
  assert.doesNotThrow(() => upd.requireNoLinkTarEntries(`${goodLine}\n`))
  assert.throws(() => upd.requireNoLinkTarEntries(''), /unsafe extraction entry/)
  assert.throws(() => upd.requireNoLinkTarEntries('\n'), /unsafe extraction entry/)
  assert.throws(() => upd.requireNoLinkTarEntries(undefined), /unsafe extraction entry/)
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

test('apply() re-hashes the pending artifact when download() recorded its sha256 (PR218 residual)', async () => {
  const crypto = require('crypto')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-rehash-'))
  const artifact = path.join(dir, 'plugin.zip')
  try {
    // Tampered after download: recorded sha256 no longer matches the file.
    fs.writeFileSync(artifact, 'payload as downloaded')
    const u = new upd.Updater({})
    u.pendingArtifactPath = artifact
    u.pendingVersion = '99.0.0'
    u.pendingSha256 = crypto.createHash('sha256').update('payload as downloaded').digest('hex')
    fs.writeFileSync(artifact, 'payload swapped in afterwards')
    await assert.rejects(() => u.apply(), /sha256 mismatch/)
    // Untouched artifact: hash passes and apply proceeds to extraction
    // (which then refuses the dummy non-zip content — not a sha256 error).
    const u2 = new upd.Updater({})
    u2.pendingArtifactPath = artifact
    u2.pendingVersion = '99.0.0'
    u2.pendingSha256 = crypto.createHash('sha256').update('payload swapped in afterwards').digest('hex')
    await assert.rejects(() => u2.apply(), (err) => !/sha256 mismatch/.test(err.message))
    // No recorded sha (artifact placed by hand, bypassing download()):
    // refused — apply() only proceeds for artifacts download() verified.
    const u3 = new upd.Updater({})
    u3.pendingArtifactPath = artifact
    u3.pendingVersion = '99.0.0'
    await assert.rejects(() => u3.apply(), /no recorded sha256/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('apply() gate is atomic across the re-hash await (no concurrent apply)', async () => {
  const crypto = require('crypto')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-race-'))
  const artifact = path.join(dir, 'plugin.zip')
  try {
    fs.writeFileSync(artifact, 'not a real payload')
    const u = new upd.Updater({})
    u.pendingArtifactPath = artifact
    u.pendingVersion = '99.0.0'
    u.pendingSha256 = crypto.createHash('sha256').update('not a real payload').digest('hex')
    const first = u.apply().then(() => null, (err) => err)
    // Started in the same tick the first call hits its re-hash await: the
    // applying gate must already be set, so this is refused up front.
    await assert.rejects(() => u.apply(), /already in progress/)
    const firstErr = await first
    assert.ok(firstErr && !/already in progress/.test(firstErr.message), 'first apply proceeds past the gate (fails later at extraction)')
    assert.ok(!/sha256/.test(firstErr.message), 'first apply passes the re-hash (hash matches)')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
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
