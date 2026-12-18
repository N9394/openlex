"use strict"
/**
 * Updater integrity fail-closed regression (spec v1, 2026-12-17).
 * T1-T9: missing/empty sha256 must not be accepted (fresh or cached),
 * downloadFile() must require expectedSha256, apply() must rehash before install.
 *
 * Local only, no external network.
 *   node --test test/update_integrity.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-integrity-'))
process.env.LEXVAULT_DATA_DIR = tmp
process.env.LEXVAULT_LICENSE_URL = 'http://127.0.0.1:9/api/app/license' // unused by stubbed tests

const { saveToken } = require('../src/license')
const { Updater } = require('../src/update')
const { downloadFile } = require('../src/downloads')

saveToken('test-token')

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function mkUpdater(overrides = {}) {
  const u = new Updater({ onEvent: () => {} })
  // default stubs: fail if called unexpectedly
  u._fetchJson = async () => { throw new Error('unexpected fetchJson') }
  u._downloadFile = async () => { throw new Error('unexpected downloadFile') }
  u._streamSha256 = async () => { throw new Error('unexpected streamSha256') }
  u._applyUpdate = async () => { throw new Error('unexpected applyUpdate') }
  Object.assign(u, overrides)
  return u
}

function makeManifest(sha256Value) {
  const m = {
    version: '9.9.9',
    filename: 'plugin-update.zip',
    size_bytes: 123,
  }
  if (sha256Value !== undefined) m.sha256 = sha256Value
  return m
}

test('T1 download() rejects missing sha256 in manifest (fresh) — no download side effect', async () => {
  let downloadCalled = false
  const u = mkUpdater({
    _fetchJson: async () => makeManifest(''),
    _downloadFile: async () => { downloadCalled = true; throw new Error('should not download') },
  })
  await assert.rejects(() => u.download(), /missing sha256|checksum required|no valid sha256|refusing to trust/i)
  assert.strictEqual(downloadCalled, false, 'downloadFile must not be called')
  assert.strictEqual(u.pendingArtifactPath, null)
  assert.strictEqual(u.pendingSha256, null)
})

test('T2 download() rejects missing sha256 in manifest when cached artifact exists', async () => {
  const artifactDir = path.join(tmp, 'updates')
  fs.mkdirSync(artifactDir, { recursive: true })
  const artifactPath = path.join(artifactDir, 'plugin-update.zip')
  fs.writeFileSync(artifactPath, 'cached-payload')
  const before = fs.readFileSync(artifactPath, 'utf8')

  let downloadCalled = false
  const u = mkUpdater({
    _fetchJson: async () => makeManifest(undefined), // missing sha256
    _downloadFile: async () => { downloadCalled = true },
  })
  await assert.rejects(() => u.download(), /missing sha256|checksum required|no valid sha256|refusing to trust/i)
  assert.strictEqual(downloadCalled, false)
  assert.strictEqual(u.pendingArtifactPath, null)
  assert.strictEqual(u.pendingSha256, null)
  // cached file must not be accepted as pending; it should remain untouched
  assert.strictEqual(fs.readFileSync(artifactPath, 'utf8'), before)
})

test('T3 download() rejects cached artifact when sha256 mismatches and re-downloads', async () => {
  const artifactDir = path.join(tmp, 'updates')
  fs.mkdirSync(artifactDir, { recursive: true })
  const artifactPath = path.join(artifactDir, 'plugin-update.zip')
  fs.writeFileSync(artifactPath, 'stale-cached-payload')

  const goodPayload = Buffer.from('fresh-payload')
  const goodHash = sha256(goodPayload)
  let downloadCalled = 0
  const u = mkUpdater({
    _fetchJson: async () => makeManifest(goodHash),
    _streamSha256: async (p) => sha256(fs.readFileSync(p)),
    _downloadFile: async (url, dest, opts) => {
      downloadCalled++
      // simulate a verified download producing the dest file
      fs.writeFileSync(dest, goodPayload)
      return dest
    },
  })
  const out = await u.download()
  assert.strictEqual(downloadCalled, 1, 'must redownload after mismatch')
  assert.ok(!fs.existsSync(artifactPath) || fs.readFileSync(artifactPath).equals(goodPayload), 'stale cache must not remain as trusted payload')
  assert.strictEqual(u.pendingArtifactPath, out)
  assert.strictEqual(u.pendingSha256, goodHash)
})

test('T4 downloadFile() rejects missing expectedSha256 (defense-in-depth)', async () => {
  const dest = path.join(tmp, 'dl-nohash.bin')
  await assert.rejects(
    () => downloadFile('http://127.0.0.1:9/nope', dest, { token: 't', expectedSha256: undefined, what: 'test' }),
    /checksum required|expectedSha256/i
  )
  assert.ok(!fs.existsSync(dest), 'dest must not be created')
  assert.ok(!fs.existsSync(dest + '.partial'), 'partial must not be created')
})

test('T5 downloadFile() rejects hash mismatch (no finalize)', async () => {
  const payload = Buffer.from('hello-integrity')
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length })
    res.end(payload)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const dest = path.join(tmp, 'dl-mismatch.bin')
  try {
    await assert.rejects(
      () => downloadFile(`http://127.0.0.1:${port}/p.bin`, dest, {
        token: 't',
        expectedSha256: '0'.repeat(64),
        what: 'test',
      }),
      /checksum mismatch|sha256/i
    )
    assert.ok(!fs.existsSync(dest), 'dest must not be finalized on mismatch')
  } finally {
    server.close()
  }
})

test('T6 apply() rejects missing pendingSha256 before apply/extract', async () => {
  const artifact = path.join(tmp, 'pending-nohash.zip')
  fs.writeFileSync(artifact, 'zip-ish')
  let applied = false
  const u = mkUpdater({
    _applyUpdate: async () => { applied = true; return '/tmp/backup' },
  })
  u.pendingArtifactPath = artifact
  u.pendingSha256 = null
  u.pendingVersion = '9.9.9'
  await assert.rejects(() => u.apply(), /sha256 missing|refusing to apply/i)
  assert.strictEqual(applied, false, 'applyUpdate must not be called')
})

test('T7 apply() rejects hash mismatch before apply/extract', async () => {
  const artifact = path.join(tmp, 'pending-mismatch.zip')
  fs.writeFileSync(artifact, 'tampered-content')
  let applied = false
  const u = mkUpdater({
    _streamSha256: async (p) => sha256(fs.readFileSync(p)),
    _applyUpdate: async () => { applied = true; return '/tmp/backup' },
  })
  u.pendingArtifactPath = artifact
  u.pendingSha256 = '0'.repeat(64)
  u.pendingVersion = '9.9.9'
  await assert.rejects(() => u.apply(), /checksum mismatch|refusing to apply/i)
  assert.strictEqual(applied, false, 'applyUpdate must not be called on mismatch')
})

test('T8 apply() accepts matching hash and proceeds to applyUpdate', async () => {
  const artifact = path.join(tmp, 'pending-good.zip')
  const payload = Buffer.from('good-payload')
  fs.writeFileSync(artifact, payload)
  const goodHash = sha256(payload)
  let applied = 0
  const u = mkUpdater({
    _streamSha256: async (p) => sha256(fs.readFileSync(p)),
    _applyUpdate: async function (artifactPath) {
      applied++
      assert.strictEqual(artifactPath, artifact)
      this.emit({ kind: 'applied', version: this.pendingVersion })
      return path.join(tmp, 'backup')
    },
  })
  u.pendingArtifactPath = artifact
  u.pendingSha256 = goodHash
  u.pendingVersion = '9.9.9'
  const backup = await u.apply()
  assert.strictEqual(applied, 1)
  assert.strictEqual(backup, path.join(tmp, 'backup'))
})

test('T9 download() happy path with valid sha256 sets pendingArtifactPath and pendingSha256', async () => {
  const payload = Buffer.from('valid-update-payload')
  const goodHash = sha256(payload)
  let downloadCalled = 0
  const u = mkUpdater({
    _fetchJson: async () => makeManifest(goodHash),
    _streamSha256: async (p) => sha256(fs.readFileSync(p)),
    _downloadFile: async (url, dest, opts) => {
      downloadCalled++
      assert.strictEqual(opts.expectedSha256, goodHash)
      fs.writeFileSync(dest, payload)
      return dest
    },
  })
  const out = await u.download()
  assert.strictEqual(downloadCalled, 1)
  assert.strictEqual(out, u.pendingArtifactPath)
  assert.strictEqual(u.pendingSha256, goodHash)
  assert.strictEqual(u.pendingVersion, '9.9.9')
  assert.ok(fs.existsSync(out))
})
