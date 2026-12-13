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

test('the renderer identity never carries a token, whatever the licence object holds', () => {
  const secret = 'lv_live_' + 'a'.repeat(40)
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

test('main.js sends only the allowlisted identity to the renderer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.ok(!src.includes('activation_token'), 'the identity handler must not read or return the activation token')
  assert.match(src, /ipcMain\.handle\('lexvault:identity', \(\) => rendererIdentity\(license/)
  assert.match(src, /ipcMain\.handle\('lexvault:reloadEntitlements', async \(\) => rendererIdentity\(readLicense\(\)/)
  // The main process itself still reads the token file for refresh/downloads —
  // those uses stay in main, they just never reach the renderer.
  assert.match(src, /readToken|PATHS\.token/)
})
