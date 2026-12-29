"use strict"
/**
 * runtime.probe() must not buffer unbounded model-runtime responses.
 *
 *   node --test test/runtime_probe_cap.test.js
 *
 * Offline: local stub HTTP server only (127.0.0.1). No real model runtime.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const { _probe } = require('../src/runtime')

function serve(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port
    resolve({
      base: `http://127.0.0.1:${port}`,
      close: () => new Promise((r) => server.close(r)),
    })
  }))
}

test('probe skips oversized /healthz JSON (not buffered/accepted)', async () => {
  const big = '{"ok":true,"pad":"' + 'a'.repeat(9 * 1024 * 1024) + '"}'
  const s = await serve((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(big) // all paths oversized
  })
  try {
    const r = await _probe(s.base)
    assert.equal(r.ok, false, 'oversized healthz must not be accepted as a live runtime')
    assert.deepEqual(r.models, [])
  } finally {
    await s.close()
  }
})

test('probe skips oversized /api/tags JSON (falls through, not accepted)', async () => {
  const big = '{"models":[{"name":"' + 'x'.repeat(9 * 1024 * 1024) + '"}]}'
  const s = await serve((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/healthz') { res.statusCode = 404; return res.end('no') }
    res.end(big) // tags/models oversized
  })
  try {
    const r = await _probe(s.base)
    assert.equal(r.ok, false, 'oversized models response must not be accepted')
    assert.deepEqual(r.models, [])
  } finally {
    await s.close()
  }
})

test('probe accepts normal small healthz JSON unchanged', async () => {
  const s = await serve((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/healthz') return res.end(JSON.stringify({ llmRunning: true }))
    res.statusCode = 404; res.end('no')
  })
  try {
    const r = await _probe(s.base)
    assert.equal(r.ok, true)
    assert.equal(r.appProxy, true)
    assert.equal(r.llmRunning, true)
  } finally {
    await s.close()
  }
})

test('probe accepts normal small /api/tags JSON unchanged', async () => {
  const s = await serve((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/healthz') { res.statusCode = 404; return res.end('no') }
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'lotus:latest' }, { model: 'qwen' }] }))
    res.statusCode = 404; res.end('no')
  })
  try {
    const r = await _probe(s.base)
    assert.equal(r.ok, true)
    assert.equal(r.appProxy, false)
    assert.deepEqual(r.models, ['lotus:latest', 'qwen'])
  } finally {
    await s.close()
  }
})
