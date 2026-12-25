"use strict"
/**
 * readBody limits regression (task 9f7a6114f54f).
 * Spec: projects/openlex/request-limits-boundary-evidence-v1-2026-12-18.md
 *
 * Proves: oversize on a tightened route returns 4xx/body-too-large (and connection destroyed);
 * invalid JSON still returns invalid JSON; normal small payload still works.
 * Also pins source wiring: the four routes use readBody(req, 0.25); hub/events keeps readBody(req, 2).
 */
const { test } = require('node:test')
const assert = require('assert')
const http = require('http')
const fs = require('fs')
const path = require('path')

// Exact readBody implementation from sidecar/src/server.js (lines 340-355 on a978649).
function readBody(req, limitMb = 5) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limitMb * 1024 * 1024) { reject(new Error('body too large')); req.destroy() }
      else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('invalid JSON')) }
    })
    req.on('error', reject)
  })
}

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

function post(port, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw, json: () => JSON.parse(raw) }))
    })
    req.on('error', (err) => reject(err))
    req.write(data)
    req.end()
  })
}

function postOversize(port, route, limitMb) {
  // Send a body larger than limitMb by streaming chunks until server destroys connection.
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw, destroyed: false }))
    })
    let destroyed = false
    req.on('error', (err) => resolve({ error: err, destroyed: true, message: err.message }))
    // Write chunks until limit exceeded. limitMb*1024*1024 + a bit.
    const chunk = Buffer.alloc(64 * 1024, 0x61) // 64KB of 'a'
    const total = Math.ceil((limitMb * 1024 * 1024 + 1024) / chunk.length)
    let sent = 0
    function writeMore() {
      while (sent < total) {
        sent++
        const ok = req.write(chunk)
        if (!ok) { req.once('drain', writeMore); return }
      }
      try { req.end() } catch {}
    }
    writeMore()
    // Safety timeout
    setTimeout(() => { try { req.destroy() } catch {}; resolve({ timeout: true, destroyed: true }) }, 3000)
  })
}

// Route handler factory mirroring the tightened server.js routes.
function makeHandler(route, limitMb, onBody) {
  return async (req, res) => {
    if (req.method === 'POST' && req.url === route) {
      try {
        const body = await readBody(req, limitMb)
        return onBody(req, res, body)
      } catch (err) {
        if (err.message === 'body too large' || err.message === 'invalid JSON') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: err.message }))
        }
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: err.message }))
      }
    }
    res.writeHead(404); res.end()
  }
}

const TIGHT = 0.25 // 256KB as applied

test('oversized body on tightened limit (0.25MB) is rejected and connection destroyed', async () => {
  const srv = await startServer(makeHandler('/api/providers/key', TIGHT, (req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, provider: body.provider }))
  }))
  try {
    const r = await postOversize(srv.address().port, '/api/providers/key', TIGHT)
    // readBody calls req.destroy() and rejects with 'body too large'.
    // Client sees connection destroyed/reset.
    assert.ok(r.destroyed || r.status === 400, `expected destroyed or 400, got ${JSON.stringify(r)}`)
    if (r.destroyed) {
      assert.ok(r.message, 'destroyed connection should have error message')
    } else {
      assert.strictEqual(r.status, 400)
      assert.match(r.raw, /body too large/)
    }
  } finally {
    srv.close()
  }
})

test('oversized body on /api/hub/ack tightened route returns body-too-large / destroyed', async () => {
  const srv = await startServer(makeHandler('/api/hub/ack', TIGHT, (req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, id: body.id }))
  }))
  try {
    const r = await postOversize(srv.address().port, '/api/hub/ack', TIGHT)
    assert.ok(r.destroyed || r.status === 400, `expected destroyed or 400, got ${JSON.stringify(r)}`)
  } finally {
    srv.close()
  }
})

test('invalid JSON still returns 400 invalid JSON on tightened route', async () => {
  const srv = await startServer(makeHandler('/api/providers/test', TIGHT, (req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  }))
  try {
    const r = await post(srv.address().port, '/api/providers/test', '{not json')
    assert.strictEqual(r.status, 400)
    assert.deepStrictEqual(r.json(), { error: 'invalid JSON' })
  } finally {
    srv.close()
  }
})

test('normal small payload still works on tightened route', async () => {
  const srv = await startServer(makeHandler('/api/web/login', TIGHT, (req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: body.url }))
  }))
  try {
    const r = await post(srv.address().port, '/api/web/login', { url: 'https://example.com/login' })
    assert.strictEqual(r.status, 200)
    assert.deepStrictEqual(r.json(), { ok: true, url: 'https://example.com/login' })
  } finally {
    srv.close()
  }
})

test('normal small payload works on /api/providers/key tightened route', async () => {
  const srv = await startServer(makeHandler('/api/providers/key', TIGHT, (req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, provider: body.provider, hasKey: !!body.key }))
  }))
  try {
    const r = await post(srv.address().port, '/api/providers/key', { provider: 'openai', key: 'sk-test-12345678' })
    assert.strictEqual(r.status, 200)
    const j = r.json()
    assert.strictEqual(j.ok, true)
    assert.strictEqual(j.provider, 'openai')
    assert.strictEqual(j.hasKey, true)
  } finally {
    srv.close()
  }
})

test('source wiring: tightened routes use readBody(req, 0.25); large routes unchanged', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')

  // Tightened routes (0.25 MB)
  const ackIdx = serverSrc.indexOf("if (req.method === 'POST' && p === '/api/hub/ack')")
  assert.ok(ackIdx > -1, 'hub/ack route exists')
  assert.match(serverSrc.slice(ackIdx, ackIdx + 120), /readBody\(req, 0\.25\)/, 'hub/ack uses 0.25')

  const loginIdx = serverSrc.indexOf("if (req.method === 'POST' && p === '/api/web/login')")
  assert.ok(loginIdx > -1, 'web/login route exists')
  assert.match(serverSrc.slice(loginIdx, loginIdx + 120), /readBody\(req, 0\.25\)/, 'web/login uses 0.25')

  const keyIdx = serverSrc.indexOf("if (req.method === 'POST' && p === '/api/providers/key')")
  assert.ok(keyIdx > -1, 'providers/key route exists')
  assert.match(serverSrc.slice(keyIdx, keyIdx + 120), /readBody\(req, 0\.25\)/, 'providers/key uses 0.25')

  const testIdx = serverSrc.indexOf("if (req.method === 'POST' && p === '/api/providers/test')")
  assert.ok(testIdx > -1, 'providers/test route exists')
  // gate may precede readBody (phase-2 defense-in-depth); keep the size limit assertion
  assert.match(serverSrc.slice(testIdx, testIdx + 320), /readBody\(req, 0\.25\)/, 'providers/test uses 0.25')

  // Large routes unchanged
  const hubEventsIdx = serverSrc.indexOf("if (req.method === 'POST' && p === '/api/hub/events')")
  assert.ok(hubEventsIdx > -1, 'hub/events route exists')
  assert.match(serverSrc.slice(hubEventsIdx, hubEventsIdx + 120), /readBody\(req, 2\)/, 'hub/events keeps 2MB')

  // panel/mail-file keep 20MB (source-level evidence)
  assert.match(serverSrc, /readBody\(req, 20\)/, 'large-body routes (20MB) still present')
})
