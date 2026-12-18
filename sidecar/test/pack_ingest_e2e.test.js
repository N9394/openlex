"use strict"
/**
 * pack_ingest black-box wiring: a tampered .lvpack must be refused during
 * verification, BEFORE any Qdrant contact (fail-closed ordering in
 * ingestPack), and an intact pack (no public key configured -> DEV skip)
 * must pass verification and reach Qdrant.
 *
 * Complements test/pack_ingest.test.js (unit arms) by exercising the real
 * untar -> readManifest -> verifyFiles -> verifySignature -> Qdrant path
 * against a fake Qdrant on 127.0.0.1 that only records requests.
 *
 *   node --test test/pack_ingest_e2e.test.js
 */

const test = require('node:test')
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const hasTarZstd = (() => {
  const z = spawnSync('zstd', ['--version'], { stdio: 'pipe' })
  if (z.status !== 0) return false
  const t = spawnSync('tar', ['--help'], { encoding: 'utf8' })
  return String(t.stdout || t.stderr || '').includes('--zstd')
})()
const skip = hasTarZstd ? false : 'needs tar --zstd and zstd in PATH'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

const requests = []
const fakeQdrant = http.createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end('{}')
})

let ingestPack
test.before(async () => {
  await new Promise((r) => fakeQdrant.listen(0, '127.0.0.1', r))
  // pack_ingest captures Qdrant URL / public key at load time.
  process.env.LEXVAULT_LOCAL_QDRANT_URL = `http://127.0.0.1:${fakeQdrant.address().port}`
  delete process.env.LEXVAULT_PUBLIC_KEY_PEM
  delete require.cache[require.resolve('../src/pack_ingest')]
  ingestPack = require('../src/pack_ingest').ingestPack
})
test.after(() => fakeQdrant.close())

// Minimal pack: manifest + the three files ingestPack stats before Qdrant.
// chunk_count 0 keeps dense/sparse sizes at zero; chunks.parquet bytes are
// never parsed on the refusal paths, and on the intact path reading them
// fails AFTER verification + collection ensure (the assertion there).
function makePack(t, mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const src = path.join(root, 'src')
  fs.mkdirSync(src)
  const files = {}
  for (const name of ['dense.bin', 'sparse.bin', 'chunks.parquet']) {
    fs.writeFileSync(path.join(src, name), '')
    files[name] = { size: 0, sha256: sha256(Buffer.alloc(0)) }
  }
  const manifest = {
    format_version: 1, vector_dim: 1024, jurisdiction: 'XX',
    pack_version: '1', chunk_count: 0, files,
  }
  if (mutate) mutate(src, manifest)
  fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify(manifest))
  const packPath = path.join(root, 'XX.lvpack')
  const r = spawnSync('tar', ['--zstd', '-cf', packPath, '-C', src, '.'], { stdio: 'pipe' })
  assert.strictEqual(r.status, 0, `tar --zstd failed: ${r.stderr}`)
  return { packPath, workDir: path.join(root, 'work') }
}

const VERIFY_ERROR = /checksum mismatch|size mismatch|signature|unsupported pack format|unexpected vector dim|missing .* from pack/

test('tampered pack file is refused at verification with zero Qdrant contact', { skip }, async (t) => {
  requests.length = 0
  const { packPath, workDir } = makePack(t, (src) => fs.appendFileSync(path.join(src, 'dense.bin'), 'x'))
  await assert.rejects(() => ingestPack(packPath, { workDir }), /dense\.bin size mismatch/)
  assert.deepStrictEqual(requests, [], 'no Qdrant request may happen before verification passes')
})

test('tampered manifest format is refused at verification with zero Qdrant contact', { skip }, async (t) => {
  requests.length = 0
  const { packPath, workDir } = makePack(t, (src, manifest) => { manifest.format_version = 2 })
  await assert.rejects(() => ingestPack(packPath, { workDir }), /unsupported pack format 2/)
  assert.deepStrictEqual(requests, [], 'no Qdrant request may happen before verification passes')
})

test('intact pack passes verification (key unset) and reaches Qdrant', { skip }, async (t) => {
  requests.length = 0
  const { packPath, workDir } = makePack(t, null)
  // With chunk_count 0 and garbage-free empty files, ingest proceeds past
  // ensureCollection into the parquet read, which fails on the empty
  // chunks.parquet — a NON-verification error. What matters here: the
  // rejection (if any) is not a verification refusal, and Qdrant was hit.
  let err = null
  try { await ingestPack(packPath, { workDir }) } catch (e) { err = e }
  if (err) assert.doesNotMatch(err.message, VERIFY_ERROR, `intact pack must not fail verification: ${err.message}`)
  assert.ok(requests.length >= 1, `expected Qdrant contact after verification, saw: ${requests.join(', ')}`)
})
