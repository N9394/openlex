"use strict"
/**
 * connectors/http.js getJson/getText response-cap regression (item 293 G1).
 * Fail-before (pristine ced50d3 @ main): oversized bodies buffered fully.
 * Pass-after: oversized rejects "response too large"; normal bodies unchanged.
 * Offline: global.fetch stubbed with real Responses (body streams present).
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const { request, getJson, getText, SourceError } = require(path.resolve(__dirname, '../src/connectors/http.js'))

const realFetch = global.fetch
function install(body, headers = {}) {
  global.fetch = async () => new Response(body, { status: 200, headers })
}
test.after(() => { global.fetch = realFetch })

const BIG = 'x'.repeat(1024 * 1024) // 1 MiB payload, over a 64 KiB test cap

test('getJson rejects oversized body clearly (not buffered, not generic bad-JSON)', async () => {
  install(BIG)
  await assert.rejects(
    getJson('https://example.test/j', { label: 'The register', maxBytes: 64 * 1024 }),
    (e) => /response too large/.test(e?.message || '') && !(e instanceof SourceError && e.code === 'bad'),
  )
})

test('getText rejects oversized body clearly', async () => {
  install(BIG)
  await assert.rejects(
    getText('https://example.test/t', { label: 'The register', maxBytes: 64 * 1024 }),
    (e) => /response too large/.test(e?.message || ''),
  )
})

test('getJson/getText accept normal bodies unchanged', async () => {
  install(JSON.stringify({ ok: 1 }))
  assert.deepEqual(await getJson('https://example.test/j'), { ok: 1 })
  install('plain text')
  assert.equal(await getText('https://example.test/t'), 'plain text')
})

test('content-length over cap rejects before streaming', async () => {
  install(BIG, { 'content-length': String(BIG.length) })
  await assert.rejects(
    getText('https://example.test/t', { maxBytes: 1024 }),
    (e) => /response too large/.test(e?.message || ''),
  )
})
