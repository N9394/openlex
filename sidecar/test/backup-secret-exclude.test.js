"use strict"
/**
 * Backup/restore secret-exclude manifest fixture (spec: PrismNoir
 * research/openlex-backup-secret-exclude-spec-v1-2026-12-18.md).
 * Proves denied secret paths are excluded by manifest; fails if a denied path
 * is classified include. No runtime backup implementation. No deps.
 *
 *   node --test test/backup-secret-exclude.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const manifestPath = path.join(__dirname, '..', '..', 'scripts', 'backup-secret-exclude.manifest.json')
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

function globToRegExp(glob) {
  let re = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*'
        i++
        if (glob[i + 1] === '/') i++
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re)
}

function normalize(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function matchesAnyGlob(p, globs) {
  const n = normalize(p)
  return globs.some((g) => globToRegExp(normalize(g)).test(n) || globToRegExp('**/' + normalize(g).replace(/^\*\*\//, '')).test(n))
}

function classById(id) {
  return manifest.classes.find((c) => c.id === id)
}

function classificationForPath(p) {
  // explicit deny globs win as hard exclude
  if (matchesAnyGlob(p, manifest.deny_path_globs || [])) return 'exclude'
  // match class path patterns (simple placeholder expansion)
  for (const c of manifest.classes) {
    const patterns = (c.paths || []).map((x) => x.replace('$DATA_DIR/', '**/').replace('$WORKSPACE/', '**/').replace('$TMP/', '**/').replace('~/.lexvault/', '**/'))
    if (matchesAnyGlob(p, patterns) || matchesAnyGlob(p, c.paths || [])) {
      if (c.classification === 'exclude') return 'exclude'
      if (c.classification === 'owner-decision') return c.default || 'owner-decision'
      return c.classification
    }
  }
  return manifest.default_policy === 'deny' ? 'exclude' : 'include'
}

test('manifest has required metadata and deny-by-default', () => {
  assert.strictEqual(manifest.default_policy, 'deny')
  assert.strictEqual(manifest.version, 'v1-2026-12-18')
  assert.ok(Array.isArray(manifest.classes) && manifest.classes.length >= 10)
  assert.ok(Array.isArray(manifest.deny_path_globs) && manifest.deny_path_globs.length > 0)
})

test('DPAPI blobs are excluded (class + glob)', () => {
  const c = classById('secrets_dpapi')
  assert.ok(c)
  assert.strictEqual(c.classification, 'exclude')
  for (const p of [
    'DATA_DIR/secrets/source-ansvar.dpapi',
    'DATA_DIR/secrets/source-ansvar-client.dpapi',
    'DATA_DIR/secrets/source-piste.dpapi',
    '/home/u/.lexvault/secrets/openai.dpapi',
  ]) {
    assert.strictEqual(classificationForPath(p), 'exclude', p)
  }
})

test('token and hub.token are excluded', () => {
  assert.strictEqual(classById('license_token').classification, 'exclude')
  assert.strictEqual(classById('hub_token').classification, 'exclude')
  assert.strictEqual(classificationForPath('DATA_DIR/token'), 'exclude')
  assert.strictEqual(classificationForPath('/home/u/.lexvault/token'), 'exclude')
  assert.strictEqual(classificationForPath('DATA_DIR/run/hub.token'), 'exclude')
  assert.strictEqual(classificationForPath('/home/u/.lexvault/run/hub.token'), 'exclude')
})

test('source-* secret store paths are excluded', () => {
  // source-* keys live in secrets/*.dpapi (Windows) or OS keychain (macOS/Linux)
  const dpapi = classById('secrets_dpapi')
  assert.ok(dpapi.paths.some((p) => p.includes('secrets/*.dpapi')))
  const osStore = classById('os_secret_store')
  assert.strictEqual(osStore.classification, 'exclude')
  for (const name of ['source-ansvar', 'source-ansvar-client', 'source-piste']) {
    assert.strictEqual(classificationForPath(`DATA_DIR/secrets/${name}.dpapi`), 'exclude', name)
  }
})

test('cert private key is excluded', () => {
  const c = classById('cert_private_key')
  assert.strictEqual(c.classification, 'exclude')
  assert.strictEqual(classificationForPath('DATA_DIR/certs/key.pem'), 'exclude')
  assert.strictEqual(classificationForPath('/home/u/.lexvault/certs/key.pem'), 'exclude')
})

test('.env files are excluded', () => {
  const c = classById('dotenv')
  assert.strictEqual(c.classification, 'exclude')
  assert.strictEqual(classificationForPath('.env'), 'exclude')
  assert.strictEqual(classificationForPath('.env.local'), 'exclude')
  assert.strictEqual(classificationForPath('sidecar/.env.production'), 'exclude')
})

test('qdrant storage is excluded (including hardcoded ~/.lexvault/qdrant)', () => {
  const c = classById('qdrant_storage')
  assert.strictEqual(c.classification, 'exclude')
  assert.ok(c.paths.includes('~/.lexvault/qdrant/**'))
  assert.strictEqual(classificationForPath('DATA_DIR/qdrant/storage'), 'exclude')
  assert.strictEqual(classificationForPath('/home/u/.lexvault/qdrant/storage'), 'exclude')
  assert.strictEqual(classificationForPath('/home/u/.lexvault/qdrant/config.yaml'), 'exclude')
})

test('manifest deny examples are all excluded', () => {
  for (const p of manifest.explicit_denied_examples) {
    assert.strictEqual(classificationForPath(p), 'exclude', p)
  }
})

test('no denied secret class is classified include', () => {
  const mustExclude = [
    'secrets_dpapi', 'os_secret_store', 'license_token', 'hub_token',
    'runtime_state', 'cert_private_key', 'dotenv', 'tiers_cache',
    'pack_registry', 'qdrant_storage', 'update_rollback_temp',
  ]
  for (const id of mustExclude) {
    const c = classById(id)
    assert.ok(c, `missing class ${id}`)
    assert.notStrictEqual(c.classification, 'include', `${id} must not be include`)
    assert.strictEqual(c.classification === 'exclude' || c.classification === 'owner-decision', true, `${id}`)
    if (c.classification === 'owner-decision') {
      assert.notStrictEqual(c.default, 'include', `${id} owner-decision default must not be include`)
    }
  }
})

test('workspace is owner-decision include-with-review (not a secret auto-include)', () => {
  const c = classById('workspace')
  assert.strictEqual(c.classification, 'owner-decision')
  assert.strictEqual(c.default, 'include-with-review')
})
