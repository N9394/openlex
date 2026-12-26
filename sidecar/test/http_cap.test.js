"use strict";
const test = require('node:test')
const assert = require('node:assert/strict')
const { ReadableStream } = require('node:stream/web')
const { getJson, getText } = require('../src/connectors/http')

function bigStream(bytes) {
  let sent = 0
  return new ReadableStream({ pull(c) {
    const n = Math.min(1024 * 1024, bytes - sent)
    if (n <= 0) { c.close(); return }
    sent += n
    c.enqueue(Buffer.alloc(n, 0x61))
  } })
}

test('getText rejects oversized response with clear SourceError', async () => {
  const orig = global.fetch
  global.fetch = async () => new Response(bigStream(9 * 1024 * 1024), { status: 200 })
  try {
    await assert.rejects(() => getText('https://example.test/x', { label: 'Test' }), (err) => {
      assert.equal(err.code, 'bad')
      assert.match(err.message, /too large to read safely/)
      assert.match(err.message, /response too large/)
      return true
    })
  } finally { global.fetch = orig }
})

test('getJson rejects oversized response (distinct from not-JSON)', async () => {
  const orig = global.fetch
  global.fetch = async () => new Response(bigStream(9 * 1024 * 1024), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(() => getJson('https://example.test/x', { label: 'Test' }), (err) => {
      assert.equal(err.code, 'bad')
      assert.match(err.message, /too large/)
      assert.doesNotMatch(err.message, /not JSON/)
      return true
    })
  } finally { global.fetch = orig }
})

test('getJson preserves not-JSON SourceError for normal-size bad JSON', async () => {
  const orig = global.fetch
  global.fetch = async () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(() => getJson('https://example.test/x', { label: 'Test' }), (err) => {
      assert.equal(err.code, 'bad')
      assert.match(err.message, /not JSON/)
      return true
    })
  } finally { global.fetch = orig }
})

test('getJson normal JSON unchanged', async () => {
  const orig = global.fetch
  global.fetch = async () => new Response(JSON.stringify({ ok: true, n: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const r = await getJson('https://example.test/x', { label: 'Test' })
    assert.deepEqual(r, { ok: true, n: 1 })
  } finally { global.fetch = orig }
})

test('getText normal text unchanged', async () => {
  const orig = global.fetch
  global.fetch = async () => new Response('hello', { status: 200 })
  try {
    const r = await getText('https://example.test/x', { label: 'Test' })
    assert.equal(r, 'hello')
  } finally { global.fetch = orig }
})
