"use strict"
/**
 * readBody boundary regression tests (P0 local-API body parsing).
 *
 *   node --test test/read_body.test.js
 */

const test = require('node:test')
const assert = require('assert')
const { EventEmitter } = require('events')
const { readBody } = require('../src/read_body')

function fakeReq(chunks, { emitEnd = true, emitError = null } = {}) {
  const req = new EventEmitter()
  req.destroyed = false
  req.destroy = () => { req.destroyed = true }
  process.nextTick(() => {
    for (const c of chunks) req.emit('data', Buffer.isBuffer(c) ? c : Buffer.from(c))
    if (emitError) req.emit('error', emitError)
    else if (emitEnd) req.emit('end')
  })
  return req
}

test('readBody parses valid JSON object', async () => {
  const body = await readBody(fakeReq(['{"a":1,"b":"x"}']))
  assert.deepStrictEqual(body, { a: 1, b: 'x' })
})

test('readBody returns {} for empty body', async () => {
  const body = await readBody(fakeReq([]))
  assert.deepStrictEqual(body, {})
})

test('readBody rejects invalid JSON', async () => {
  await assert.rejects(() => readBody(fakeReq(['{not json'])), (err) => {
    assert.strictEqual(err.message, 'invalid JSON')
    return true
  })
})

test('readBody rejects oversize body and destroys request (default 5MB)', async () => {
  const big = Buffer.alloc((5 * 1024 * 1024) + 10, 0x61) // > 5MB
  const req = fakeReq([big], { emitEnd: false })
  await assert.rejects(() => readBody(req), (err) => {
    assert.strictEqual(err.message, 'body too large')
    return true
  })
  assert.strictEqual(req.destroyed, true)
})

test('readBody enforces custom limit', async () => {
  const chunk = Buffer.alloc(128, 0x61) // 128 bytes
  const req = fakeReq([chunk], { emitEnd: false })
  await assert.rejects(() => readBody(req, 0.00005), (err) => { // ~51 bytes limit
    assert.strictEqual(err.message, 'body too large')
    return true
  })
  assert.strictEqual(req.destroyed, true)
})

test('readBody accepts payload under custom limit', async () => {
  const body = await readBody(fakeReq(['{"ok":true}']), 0.001)
  assert.deepStrictEqual(body, { ok: true })
})
