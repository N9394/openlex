'use strict'
/**
 * IPC arg validation for testRetrieval + downloadPack (item 287/289, G3/G4).
 * Fail-before (pristine ced50d3): no validator module / handlers accept
 * non-string/oversized values and forward arbitrary pack codes.
 * Pass-after: typed shape+length checks + pack-code allowlist/format.
 *
 *   node --test desktop/electron/test/ipc-arg-validate.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const { validateTestRetrievalOpts, validateDownloadPackCode } = require('../main/ipc-arg-validate')

test('testRetrieval: defaults preserved for missing/undefined opts', () => {
  assert.deepStrictEqual(validateTestRetrievalOpts(), { jurisdiction: 'AT', query: 'Verjährung' })
  assert.deepStrictEqual(validateTestRetrievalOpts({}), { jurisdiction: 'AT', query: 'Verjährung' })
  assert.deepStrictEqual(validateTestRetrievalOpts({ jurisdiction: undefined, query: undefined }), { jurisdiction: 'AT', query: 'Verjährung' })
})

test('testRetrieval: accepts legitimate values and trims', () => {
  assert.deepStrictEqual(validateTestRetrievalOpts({ jurisdiction: ' DE ', query: '  Kaufvertrag  ' }), { jurisdiction: 'DE', query: 'Kaufvertrag' })
})

test('testRetrieval: rejects non-string or malformed jurisdiction/query', () => {
  for (const bad of [123, true, {}, [], () => {}]) {
    assert.throws(() => validateTestRetrievalOpts({ jurisdiction: bad }), /jurisdiction must be a string/)
    assert.throws(() => validateTestRetrievalOpts({ query: bad }), /query must be a string/)
  }
  assert.throws(() => validateTestRetrievalOpts({ jurisdiction: '' }), /jurisdiction must not be empty/)
  assert.throws(() => validateTestRetrievalOpts({ jurisdiction: 'AT/../../x' }), /jurisdiction must be a short code/)
  assert.throws(() => validateTestRetrievalOpts({ jurisdiction: 'A'.repeat(17) }), /jurisdiction must be a short code/)
  assert.throws(() => validateTestRetrievalOpts({ query: '' }), /query must not be empty/)
  assert.throws(() => validateTestRetrievalOpts({ query: 'x'.repeat(501) }), /query is too long/)
  assert.throws(() => validateTestRetrievalOpts(null), /options must be an object/)
  assert.throws(() => validateTestRetrievalOpts([]), /options must be an object/)
})

test('downloadPack: accepts entitled code and enforces format/allowlist', () => {
  const license = { entitlements: [{ type: 'jurisdiction', code: 'AT' }, { type: 'jurisdiction', code: 'DE' }] }
  assert.strictEqual(validateDownloadPackCode('AT', license), 'AT')
  assert.strictEqual(validateDownloadPackCode(' DE ', license), 'DE')
})

test('downloadPack: rejects non-string, malformed, or unknown code before sync', () => {
  const license = { entitlements: [{ type: 'jurisdiction', code: 'AT' }] }
  for (const bad of [undefined, null, 123, {}, []]) {
    assert.throws(() => validateDownloadPackCode(bad, license), /pack code must be a string/)
  }
  assert.throws(() => validateDownloadPackCode('', license), /pack code must not be empty/)
  assert.throws(() => validateDownloadPackCode('   ', license), /pack code must not be empty/)
  assert.throws(() => validateDownloadPackCode('../etc/passwd', license), /invalid format/)
  assert.throws(() => validateDownloadPackCode('A'.repeat(33), license), /invalid format/)
  assert.throws(() => validateDownloadPackCode('AT;rm -rf /', license), /invalid format/)
  assert.throws(() => validateDownloadPackCode('ZZ', license), /not available/)
})

test('downloadPack: format-checked when no entitlements known', () => {
  assert.strictEqual(validateDownloadPackCode('AT', {}), 'AT')
  assert.strictEqual(validateDownloadPackCode('EU-ALL', { entitlements: [] }), 'EU-ALL')
  assert.throws(() => validateDownloadPackCode('../x', {}), /invalid format/)
})
