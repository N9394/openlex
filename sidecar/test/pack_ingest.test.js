"use strict"
/**
 * pack_ingest verification arms, exercised directly (not by pattern-matching
 * the source): the key-unset DEV skip, and the tampered-manifest/file checks
 * that must refuse a pack whose contents no longer match its manifest or
 * signature.
 *
 * Both copies of pack_ingest.js (the engine sidecar and the Electron
 * sidecar, kept in sync by hand) are run through the same cases, so drift
 * between the copies fails here. Note the signed payload is only the
 * "name\0sha256" lines (see verifySignature): manifest fields outside it
 * (jurisdiction, pack_version) get no signature cover — pinned only where
 * a downstream check catches the tamper (verifyFiles/readManifest below).
 *
 *   node --test test/pack_ingest.test.js
 */

const test = require('node:test')
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-ingest-'))
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const COPIES = [
  ['sidecar', require('../src/pack_ingest')],
  ['desktop sidecar', require('../../desktop/electron/sidecars/pack_ingest')],
]
const COPY_PATHS = ['../src/pack_ingest', '../../desktop/electron/sidecars/pack_ingest']

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' })
const other = crypto.generateKeyPairSync('ed25519')

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// Signature payload, built exactly as verifySignature builds it: one
// "name\0sha256" line per manifest file, names sorted, lines joined by \n.
const signManifest = (manifest, key = privateKey) => {
  const payload = Object.keys(manifest.files).sort()
    .map((name) => `${name}\0${manifest.files[name].sha256}`)
    .join('\n')
  return crypto.sign(null, Buffer.from(payload, 'utf8'), key)
}

let seq = 0
// A minimal intact unpacked pack: two files, a manifest naming their size
// and sha256, and (unless opts.sign === false) a valid signature over it.
function makePack(opts = {}) {
  const dir = path.join(DATA, `pack-${seq++}`)
  fs.mkdirSync(dir, { recursive: true })
  const files = {}
  for (const [name, content] of [['dense.bin', 'fake-dense-bytes'], ['chunks.parquet', 'fake-parquet-bytes']]) {
    fs.writeFileSync(path.join(dir, name), content)
    files[name] = { size: Buffer.byteLength(content), sha256: sha256(Buffer.from(content)) }
  }
  const manifest = {
    format_version: 1,
    vector_dim: 1024,
    jurisdiction: 'XX',
    pack_version: '1',
    chunk_count: 2,
    files,
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  if (opts.sign !== false) {
    fs.writeFileSync(path.join(dir, 'signature.ed25519'), signManifest(manifest, opts.signKey))
  }
  return { dir, manifest }
}

for (const [label, mod] of COPIES) {
  test(`${label}: with no public key configured, signature verification is skipped (DEV ONLY)`, () => {
    const { dir, manifest } = makePack({ sign: false })
    // Missing signature file: skipped, not refused.
    assert.doesNotThrow(() => mod.verifySignature(manifest, dir, null))
    assert.doesNotThrow(() => mod.verifySignature(manifest, dir, ''))
    // Garbage signature bytes are likewise never even read without a key.
    fs.writeFileSync(path.join(dir, 'signature.ed25519'), 'not-a-signature')
    assert.doesNotThrow(() => mod.verifySignature(manifest, dir, null))
  })

  test(`${label}: a valid signature verifies when a public key is configured`, () => {
    const { dir, manifest } = makePack()
    assert.doesNotThrow(() => mod.verifySignature(manifest, dir, PUBLIC_PEM))
  })

  test(`${label}: tampered manifest (a sha256 edited after signing) fails signature verification`, () => {
    const { dir, manifest } = makePack()
    manifest.files['dense.bin'].sha256 = '0'.repeat(64)
    assert.throws(() => mod.verifySignature(manifest, dir, PUBLIC_PEM), /signature did NOT verify/)
  })

  test(`${label}: a pack signed by a different key fails signature verification`, () => {
    const { dir, manifest } = makePack({ signKey: other.privateKey })
    assert.throws(() => mod.verifySignature(manifest, dir, PUBLIC_PEM), /signature did NOT verify/)
  })

  test(`${label}: with a public key configured, a missing signature file is refused`, () => {
    const { dir, manifest } = makePack({ sign: false })
    assert.throws(() => mod.verifySignature(manifest, dir, PUBLIC_PEM), /missing signature\.ed25519/)
  })

  test(`${label}: with a public key configured, garbage or truncated signature bytes are refused`, () => {
    const { dir, manifest } = makePack()
    const sigPath = path.join(dir, 'signature.ed25519')
    const valid = fs.readFileSync(sigPath)
    for (const junk of [Buffer.from('nope'), valid.subarray(0, 10), Buffer.alloc(0)]) {
      fs.writeFileSync(sigPath, junk)
      assert.throws(() => mod.verifySignature(manifest, dir, PUBLIC_PEM), /signature did NOT verify/)
    }
  })

  test(`${label}: swapped file content with the manifest updated to match still fails the signature`, () => {
    const { dir, manifest } = makePack()
    // Attacker replaces a file and rewrites the manifest to match it, so the
    // checksum arm passes; only the signature over the original manifest
    // can (and must) refuse the pack.
    const swapped = 'attacker-bytes!!'
    fs.writeFileSync(path.join(dir, 'dense.bin'), swapped)
    manifest.files['dense.bin'] = { size: Buffer.byteLength(swapped), sha256: sha256(Buffer.from(swapped)) }
    assert.doesNotThrow(() => mod.verifyFiles(manifest, dir), 'checksums match the rewritten manifest')
    assert.throws(() => mod.verifySignature(manifest, dir, PUBLIC_PEM), /signature did NOT verify/)
  })

  test(`${label}: verifyFiles passes on an intact pack and refuses tampered contents`, () => {
    const { dir, manifest } = makePack()
    assert.doesNotThrow(() => mod.verifyFiles(manifest, dir))

    // Same length, different bytes: isolates the checksum arm from the size arm.
    const densePath = path.join(dir, 'dense.bin')
    const original = fs.readFileSync(densePath)
    const flipped = Buffer.from(original)
    flipped[0] = flipped[0] ^ 1
    fs.writeFileSync(densePath, flipped)
    assert.throws(() => mod.verifyFiles(manifest, dir), /dense\.bin checksum mismatch/)
    fs.writeFileSync(densePath, original)

    fs.appendFileSync(densePath, 'x')
    assert.throws(() => mod.verifyFiles(manifest, dir), /dense\.bin size mismatch/)
    fs.writeFileSync(densePath, original)

    // A size field edited in the manifest (file untouched, sha still right)
    // is likewise refused: the size arm pins what the signature payload,
    // which covers only name+sha256, does not.
    manifest.files['dense.bin'].size += 1
    assert.throws(() => mod.verifyFiles(manifest, dir), /dense\.bin size mismatch/)
    manifest.files['dense.bin'].size -= 1

    fs.rmSync(densePath)
    assert.throws(() => mod.verifyFiles(manifest, dir), /missing dense\.bin from pack/)
  })

  test(`${label}: readManifest refuses a tampered format version or vector dim`, () => {
    const { dir, manifest } = makePack()
    assert.deepStrictEqual(mod.readManifest(dir), manifest)

    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, format_version: 2 }))
    assert.throws(() => mod.readManifest(dir), /unsupported pack format 2/)

    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, vector_dim: 512 }))
    assert.throws(() => mod.readManifest(dir), /unexpected vector dim 512/)
  })
}

// The key-unset skip above passes the key explicitly; this pins the wiring
// that production relies on, for BOTH copies: no LEXVAULT_PUBLIC_KEY_PEM at
// load time means the default is the DEV skip, and setting it makes signing
// mandatory. (A copy whose default silently became null would otherwise
// pass every test above while running permanently in DEV-skip mode.)
test('both copies: the default key comes from LEXVAULT_PUBLIC_KEY_PEM at load time', () => {
  const saved = process.env.LEXVAULT_PUBLIC_KEY_PEM
  const { dir, manifest } = makePack({ sign: false })
  for (const [i, copyPath] of COPY_PATHS.entries()) {
    const label = COPIES[i][0]
    const resolved = require.resolve(copyPath)
    try {
      delete process.env.LEXVAULT_PUBLIC_KEY_PEM
      delete require.cache[resolved]
      const unset = require(copyPath)
      assert.doesNotThrow(() => unset.verifySignature(manifest, dir), `${label}: unset at load: DEV skip, even with no signature file`)

      process.env.LEXVAULT_PUBLIC_KEY_PEM = PUBLIC_PEM
      delete require.cache[resolved]
      const keyed = require(copyPath)
      assert.throws(() => keyed.verifySignature(manifest, dir), /missing signature\.ed25519/, `${label}: set at load: signature mandatory`)
    } finally {
      if (saved === undefined) delete process.env.LEXVAULT_PUBLIC_KEY_PEM
      else process.env.LEXVAULT_PUBLIC_KEY_PEM = saved
      delete require.cache[resolved]
      require(copyPath)
    }
  }
})
