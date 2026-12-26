"use strict"
/**
 * Pre-existing loose-mode files are tightened (A1 census:
 * research/openlex-existing-file-modes-2026-12-16.md).
 *
 *   node --test test/private_modes.test.js
 *
 * An older version, a copied profile or a restored backup can leave a
 * secret/client file at 0644. writeFileSync keeps an existing file's mode, so
 * the next write alone would not fix it, and a stale 0644 hub token stays the
 * live auth secret. This pins: the helper tightens on write, hub.ensureToken
 * tightens an existing token, and the boot pass tightens the known stores.
 * POSIX only - Windows uses user-profile ACLs, so the tests skip there.
 */

const { test, after } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const skipPosix = process.platform === 'win32' ? 'POSIX file modes only (Windows: user-profile ACLs)' : false
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-private-modes-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_MONITORS = '0'

const pf = require('../src/private_fs')
const hub = require('../src/hub')
const { Session } = require('../src/session')

const mode = (p) => fs.statSync(p).mode & 0o777
const loose = (rel, content = 'CANARY\n') => {
  const p = path.join(DATA, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
  fs.chmodSync(p, 0o644)
  return p
}

test('the umask does not decide a new client file', { skip: skipPosix }, () => {
  const prev = process.umask(0o022)
  try {
    const p = path.join(DATA, 'sessions', 'fresh.jsonl')
    pf.appendFileSync(p, 'CANARY\n')
    assert.strictEqual(mode(p), 0o600)
    assert.strictEqual(mode(path.dirname(p)), 0o700)
  } finally { process.umask(prev) }
})

test('a pre-existing 0644 client file is tightened by the next write', { skip: skipPosix }, () => {
  const p = loose('sessions/pre.jsonl', '')
  new Session('pre').append('CANARY question', 'CANARY answer')
  assert.strictEqual(mode(p), 0o600)
})

test('a pre-existing 0644 hub token is tightened and still accepted', { skip: skipPosix }, () => {
  const token = 'a'.repeat(64)
  const p = loose('run/hub.token', token)
  assert.strictEqual(hub.ensureToken(), token)
  assert.strictEqual(mode(p), 0o600)
})

test('the boot pass tightens the known client and secret stores', { skip: skipPosix }, () => {
  const files = ['providers.json', 'openlex.json', 'monitors.json', 'sidecar-turndump.jsonl', 'grids/g1.json', 'chain/c1.jsonl'].map((rel) => loose(rel))
  const dir = path.join(DATA, 'panels')
  fs.mkdirSync(dir, { recursive: true })
  fs.chmodSync(dir, 0o755)
  fs.writeFileSync(path.join(dir, 'p1.json'), '{}')
  fs.chmodSync(path.join(dir, 'p1.json'), 0o644)
  assert.ok(pf.hardenDataDir(DATA) >= files.length)
  for (const p of files) assert.strictEqual(mode(p), 0o600, p)
  assert.strictEqual(mode(dir), 0o700)
  assert.strictEqual(mode(path.join(dir, 'p1.json')), 0o600)
})

after(() => fs.rmSync(DATA, { recursive: true, force: true }))
