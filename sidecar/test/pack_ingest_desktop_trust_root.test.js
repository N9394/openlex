"use strict"

// Pins the B-on-A pack-signing trust root contract on the DESKTOP copy
// (desktop/electron/sidecars/pack_ingest.js). The two copies are kept in sync
// by hand; this test fails if the desktop copy drifts from the security contract.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const DESKTOP = path.resolve(__dirname, '..', '..', 'desktop', 'electron', 'sidecars', 'pack_ingest.js')
const SIDECAR = path.resolve(__dirname, '..', 'src', 'pack_ingest.js')

function loadDesktop() {
  const resolved = require.resolve(DESKTOP)
  delete require.cache[resolved]
  return require(resolved)
}

test('desktop pack_ingest copy is byte-identical to sidecar copy (sync contract)', () => {
  const desktop = fs.readFileSync(DESKTOP)
  const sidecar = fs.readFileSync(SIDECAR)
  assert.deepEqual(desktop, sidecar)
})

test('desktop: pinned key is a valid Ed25519 public key', () => {
  const mod = loadDesktop()
  const pem = mod.loadPinnedPublicKey()
  const key = crypto.createPublicKey(pem)
  assert.equal(key.asymmetricKeyType, 'ed25519')
  assert.equal(key.type, 'public')
})

test('desktop: missing-key fails closed', () => {
  const mod = loadDesktop()
  assert.throws(
    () => mod.resolvePackSigningPublicKey({ allowUnsigned: false, envKey: null, pinned: null }),
    /no pack-signing public key configured/
  )
})

test('desktop: env override without dev opt-in is rejected (no prod bypass)', () => {
  const mod = loadDesktop()
  assert.throws(
    () => mod.resolvePackSigningPublicKey({ allowUnsigned: false, envKey: 'PEM', pinned: 'pinned' }),
    /dev-only override.*no prod bypass/
  )
})

test('desktop: env override allowed only with explicit dev opt-in', () => {
  const mod = loadDesktop()
  const r = mod.resolvePackSigningPublicKey({ allowUnsigned: true, envKey: 'PEM', pinned: 'pinned' })
  assert.deepEqual(r, { keyPem: 'PEM', source: 'env-dev' })
})

test('desktop: unsigned dev opt-in explicit (no env key)', () => {
  const mod = loadDesktop()
  const r = mod.resolvePackSigningPublicKey({ allowUnsigned: true, envKey: null, pinned: 'pinned' })
  assert.deepEqual(r, { keyPem: null, source: 'dev-unsigned' })
})

test('desktop: default uses pinned key (fail-closed trust root)', () => {
  const mod = loadDesktop()
  const pinned = mod.loadPinnedPublicKey()
  const r = mod.resolvePackSigningPublicKey({ allowUnsigned: false, envKey: null, pinned })
  assert.deepEqual(r, { keyPem: pinned, source: 'pinned' })
})
