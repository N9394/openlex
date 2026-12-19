'use strict'
/**
 * The identity handed to the renderer (main/identity.js) is built by
 * allowlist: account/edition fields only. The licence activation token
 * (lv_live_…, <userData>/token.txt) must never cross the preload bridge —
 * the renderer shows answers and documents, so any script running there
 * could otherwise exfiltrate the bearer used for licence refresh, pack
 * and model downloads and the update feed.
 *
 *   node --test desktop/electron/test/identity.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { rendererIdentity } = require('../main/identity')

// Clearly synthetic licence-token shape: no quoted assignment after a
// secret-like name, and never a usable credential.
const fakeToken = (ch) => ['lv', 'test', ch.repeat(40)].join('_')

test('the renderer identity never carries a token, whatever the licence object holds', () => {
  const secret = fakeToken('a')
  const id = rendererIdentity({
    account_id: 'acct-1',
    email: 'lawyer@example.com',
    tier: 'solo',
    language_pref: 'de',
    entitlements: [{ code: 'ris-at' }, { code: '' }, 'eurlex'],
    community: false,
    // Even if a future licence payload grew these fields, they stay behind.
    activation_token: secret,
    token: secret,
    password: 'hunter2',
  }, { backendUrl: 'http://127.0.0.1:9', isDev: false, canActivate: true, hasActivationToken: true })

  assert.deepStrictEqual(id, {
    account_id: 'acct-1',
    email: 'lawyer@example.com',
    tier: 'solo',
    language_pref: 'de',
    entitlements: ['ris-at', 'eurlex'],
    community: false,
    hasActivationToken: true,
    canActivate: true,
    backendUrl: 'http://127.0.0.1:9',
    isDev: false,
  })
  assert.ok(!JSON.stringify(id).includes(secret), 'the token value must not appear anywhere in the payload')
  assert.ok(!('activation_token' in id) && !('token' in id) && !('password' in id))
})

test('community and empty licences get safe defaults', () => {
  for (const lic of [{ tier: 'community', community: true }, null, undefined, 'nonsense']) {
    const id = rendererIdentity(lic)
    assert.strictEqual(id.tier, 'community')
    assert.strictEqual(id.account_id, null)
    assert.deepStrictEqual(id.entitlements, [])
    assert.strictEqual(id.hasActivationToken, false)
    assert.strictEqual(id.canActivate, false)
  }
})

// The activateToken success return is the handler's shaping path: evaluate
// the exact object literal main.js returns (`return { ok: true, … }`) with a
// secret-seeded payload, so the test binds to the shipped source, not a copy.
function activateSuccessResult(src, signed) {
  const start = src.indexOf('return { ok: true,')
  assert.ok(start >= 0, 'activateToken success return found in main.js')
  const open = src.indexOf('{', start)
  let depth = 0
  let quote = null
  let end = -1
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = i; break } }
  }
  assert.ok(end > open, 'success return object literal is balanced')
  const literal = src.slice(open, end + 1)
  const build = new Function(
    'signed', 'rendererIdentity', 'backendUrl', 'isDev', 'LICENSE_SERVER', 'fs', 'PATHS',
    `return (${literal})`,
  )
  return build(signed, rendererIdentity, 'http://127.0.0.1:9', false, 'https://license.example',
    { existsSync: () => true }, { token: '/nonexistent/token.txt' })
}

test('activateToken success license is allowlisted: seeded secrets and unknown extras never cross', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  const secret = fakeToken('b')
  const signed = {
    payload: {
      account_id: 'acct-1',
      email: 'lawyer@example.com',
      tier: 'solo',
      language_pref: 'de',
      entitlements: [{ code: 'ris-at' }, { code: '' }, 'eurlex'],
      community: false,
      // Token-like and unknown fields a licence payload must never leak.
      activation_token: secret,
      token: secret,
      license_token: secret,
      password: 'hunter2-secret',
      internal_note: 'INTERNAL-NOTE-MARKER',
    },
    signature: 'sig',
  }
  const result = activateSuccessResult(src, signed)
  assert.strictEqual(result.ok, true)
  const json = JSON.stringify(result)
  for (const leak of [secret, 'hunter2-secret', 'INTERNAL-NOTE-MARKER', 'activation_token', 'license_token', 'password', 'internal_note']) {
    assert.ok(!json.includes(leak), `success result must not contain ${leak}`)
  }
  // Legitimate fields survive, entitlements normalised to codes by the builder.
  for (const kept of ['acct-1', 'lawyer@example.com', 'solo', 'ris-at', 'eurlex']) {
    assert.ok(json.includes(kept), `success result keeps ${kept}`)
  }
  assert.deepStrictEqual(Object.keys(result.license).sort(), [
    'account_id', 'backendUrl', 'canActivate', 'community', 'email',
    'entitlements', 'hasActivationToken', 'isDev', 'language_pref', 'tier',
  ])
})

test('activateToken success return is pinned to the allowlist builder; error shapes unchanged', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.ok(!src.includes('license: signed.payload'), 'the raw licence payload must not be returned to the renderer')
  assert.match(src, /license:\s*rendererIdentity\(signed\.payload/)
  // Error returns stay byte-identical in shape, incl. the device-cap fields.
  assert.match(src, /code: 'device_cap_reached'/)
  assert.match(src, /bound_devices: err\.bound_devices/)
  assert.match(src, /manage_url:/)
})

test('main.js sends only the allowlisted identity to the renderer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.ok(!src.includes('activation_token'), 'the identity handler must not read or return the activation token')
  assert.match(src, /ipcMain\.handle\('lexvault:identity', \(\) => rendererIdentity\(license/)
  assert.match(src, /ipcMain\.handle\('lexvault:reloadEntitlements', async \(\) => rendererIdentity\(readLicense\(\)/)
  // The main process itself still reads the token file for refresh/downloads —
  // those uses stay in main, they just never reach the renderer.
  assert.match(src, /readToken|PATHS\.token/)
})
