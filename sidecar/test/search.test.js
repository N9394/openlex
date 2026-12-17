"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { EventEmitter } = require('events')

function withEnv(patch, fn) {
  const keys = Object.keys(patch)
  const saved = {}
  for (const k of keys) saved[k] = process.env[k]
  try {
    for (const k of keys) {
      if (patch[k] === undefined) delete process.env[k]
      else process.env[k] = patch[k]
    }
    return fn()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

function loadSearch(env = {}) {
  // Fresh-require so module captures QDRANT_BASE/COLLECTION at load time.
  const modPath = require.resolve('../src/search')
  const cfgPath = require.resolve('../src/config')
  const qPath = require.resolve('../src/qdrant') // not used, but be safe
  delete require.cache[modPath]
  delete require.cache[cfgPath]
  let mod
  withEnv({ LEXVAULT_QDRANT_URL: env.LEXVAULT_QDRANT_URL }, () => {
    mod = require('../src/search')
  })
  return mod
}

function mockHttp(responses) {
  // responses: array or function(call) -> spec
  // spec: { status, json, text } | { error } | { timeout }
  const calls = []
  const orig = http.request
  http.request = (opts, cb) => {
    const call = { opts: { ...opts }, body: null }
    calls.push(call)
    const req = new EventEmitter()
    req.write = (chunk) => { call.body = (call.body || '') + chunk }
    req.destroy = (err) => {
      req.destroyed = true
      if (err) process.nextTick(() => req.emit('error', err))
    }
    req.end = () => {
      const spec = typeof responses === 'function' ? responses(call) : responses[calls.length - 1]
      if (!spec) {
        process.nextTick(() => req.emit('error', new Error('no mock response')))
        return
      }
      if (spec.timeout) {
        process.nextTick(() => req.emit('timeout'))
        return
      }
      if (spec.error) {
        const err = spec.error instanceof Error ? spec.error : new Error(spec.error)
        process.nextTick(() => req.emit('error', err))
        return
      }
      const res = new EventEmitter()
      res.statusCode = spec.status ?? 200
      const payload = spec.text ?? JSON.stringify(spec.json ?? {})
      process.nextTick(() => {
        cb(res)
        res.emit('data', Buffer.from(payload))
        res.emit('end')
      })
    }
    return req
  }
  return { calls, restore() { http.request = orig } }
}

async function withMock(responses, fn) {
  const m = mockHttp(responses)
  try {
    return await fn(m)
  } finally {
    m.restore()
  }
}

function bodyOf(call) {
  return call.body ? JSON.parse(call.body) : null
}

test('ping: true on 200, false on connection error or timeout', async () => {
  const { ping } = loadSearch()
  await withMock([{ status: 200, json: { title: 'qdrant' } }], async (m) => {
    const ok = await ping()
    assert.equal(ok, true)
    assert.equal(m.calls.length, 1)
    assert.deepEqual(
      { method: m.calls[0].opts.method, path: m.calls[0].opts.path, host: m.calls[0].opts.host, port: m.calls[0].opts.port },
      { method: 'GET', path: '/', host: '127.0.0.1', port: '16333' }
    )
  })
  await withMock([{ error: new Error('ECONNREFUSED') }], async () => {
    assert.equal(await ping(), false)
  })
  await withMock([{ timeout: true }], async () => {
    assert.equal(await ping(), false)
  })
})

test('ping: uses configured QDRANT_BASE host/port', async () => {
  const { ping } = loadSearch({ LEXVAULT_QDRANT_URL: 'http://127.0.0.1:19999' })
  await withMock([{ status: 200, json: {} }], async (m) => {
    assert.equal(await ping(), true)
    assert.equal(m.calls[0].opts.host, '127.0.0.1')
    assert.equal(m.calls[0].opts.port, '19999')
  })
})

test('hybridSearch: RRF fuses dense+sparse, dedupes by id, ranks by accumulated 1/(k+rank+1)', async () => {
  const { hybridSearch } = loadSearch()
  // Dense: A best, B second, C third. Sparse: C best, A second, D third.
  // RRF k=60: A = 1/61 + 1/62, C = 1/63 + 1/61, B = 1/62, D = 1/63
  // So A = (62+61)/(61*62) > C = (61+63)/(63*61)? compute:
  // A = 1/61+1/62 = 0.016393 + 0.016129 = 0.032522
  // C = 1/63+1/61 = 0.015873 + 0.016393 = 0.032266
  // B = 1/62 = 0.016129
  // D = 1/63 = 0.015873
  // Expected order: A, C, B, D
  const denseRes = { result: [{ id: 'A', payload: { t: 'a' } }, { id: 'B', payload: { t: 'b' } }, { id: 'C', payload: { t: 'c' } }] }
  const sparseRes = { result: [{ id: 'C', payload: { t: 'c' } }, { id: 'A', payload: { t: 'a' } }, { id: 'D', payload: { t: 'd' } }] }
  await withMock((call) => {
    const b = bodyOf(call)
    if (b.vector.name === 'dense') return { json: denseRes }
    if (b.vector.name === 'sparse') return { json: sparseRes }
    return { status: 500, text: 'unexpected' }
  }, async (m) => {
    const out = await hybridSearch({ dense: [0.1, 0.2], sparse: { indices: [1, 7], values: [0.5, 0.3] } }, { limit: 10 })
    assert.deepEqual(out.results.map((r) => r.id), ['A', 'C', 'B', 'D'])
    // No duplicates (A and C appear in both lists).
    assert.equal(out.results.length, 4)
    // Payload comes from the byId map (dense inserted first, then sparse overwrites).
    assert.deepEqual(out.results[0].payload, { t: 'a' })
    assert.equal(out.error, undefined)
    assert.equal(m.calls.length, 2)
  })
})

test('hybridSearch: skips sparse leg when sparse indices are missing/empty (dense-only backend)', async () => {
  const { hybridSearch } = loadSearch()
  const denseRes = { result: [{ id: 'X', payload: { t: 'x' } }] }
  for (const sparse of [undefined, null, { indices: [], values: [] }, { indices: null, values: [] }, { values: [1] }]) {
    await withMock([{ json: denseRes }], async (m) => {
      const out = await hybridSearch({ dense: [0.1], sparse }, { limit: 5 })
      assert.deepEqual(out.results.map((r) => r.id), ['X'], JSON.stringify(sparse))
      assert.equal(m.calls.length, 1, 'only dense call for ' + JSON.stringify(sparse))
      const b = bodyOf(m.calls[0])
      assert.equal(b.vector.name, 'dense')
    })
  }
})

test('hybridSearch: sends correct bodies, limit*2, filter, and collection path', async () => {
  const { hybridSearch } = loadSearch({ LEXVAULT_QDRANT_URL: 'http://127.0.0.1:16333' })
  await withMock((call) => {
    const b = bodyOf(call)
    if (b.vector.name === 'dense') return { json: { result: [{ id: 1, payload: { p: 1 } }] } }
    return { json: { result: [{ id: 2, payload: { p: 2 } }] } }
  }, async (m) => {
    const out = await hybridSearch(
      { dense: [1, 2, 3], sparse: { indices: [9], values: [0.4] } },
      { limit: 3, jurisdiction: 'EE' }
    )
    assert.deepEqual(out.results.map((r) => r.id), [1, 2]) // RRF of disjoint lists preserves order by rank
    assert.equal(m.calls.length, 2)
    for (const call of m.calls) {
      assert.equal(call.opts.method, 'POST')
      assert.equal(call.opts.path, '/collections/legal_chunks_local/points/search')
      const b = bodyOf(call)
      assert.equal(b.limit, 6) // limit * 2
      assert.equal(b.with_payload, true)
      assert.deepEqual(b.filter, { must: [{ key: 'jurisdiction', match: { value: 'EE' } }] })
    }
    const dense = bodyOf(m.calls.find((c) => bodyOf(c).vector.name === 'dense'))
    const sparse = bodyOf(m.calls.find((c) => bodyOf(c).vector.name === 'sparse'))
    assert.deepEqual(dense.vector, { name: 'dense', vector: [1, 2, 3] })
    assert.deepEqual(sparse.vector, { name: 'sparse', vector: { indices: [9], values: [0.4] } })
  })
})

test('hybridSearch: no jurisdiction filter when not specified; default limit 10 slices to 10', async () => {
  const { hybridSearch } = loadSearch()
  const denseRes = { result: Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, payload: { i } })) }
  const sparseRes = { result: [] }
  await withMock((call) => {
    const b = bodyOf(call)
    return b.vector.name === 'dense' ? { json: denseRes } : { json: sparseRes }
  }, async (m) => {
    const out = await hybridSearch({ dense: [0], sparse: { indices: [1], values: [1] } })
    assert.equal(out.results.length, 10)
    assert.deepEqual(out.results.map((r) => r.id), ['d0','d1','d2','d3','d4','d5','d6','d7','d8','d9'])
    for (const call of m.calls) {
      const b = bodyOf(call)
      assert.equal(b.limit, 20) // default 10 * 2
      assert.deepEqual(b.filter, {}) // no jurisdiction -> empty filter object
    }
  })
})

test('hybridSearch: returns empty results + error on HTTP/connection failure (never throws, never fake data)', async () => {
  const { hybridSearch } = loadSearch()
  await withMock([{ error: new Error('ECONNREFUSED') }], async () => {
    const out = await hybridSearch({ dense: [1], sparse: { indices: [1], values: [1] } })
    assert.deepEqual(out.results, [])
    assert.match(out.error, /ECONNREFUSED/)
  })
  // Non-2xx status also surfaces as error.
  await withMock([{ status: 500, text: 'boom' }], async () => {
    const out = await hybridSearch({ dense: [1] })
    assert.deepEqual(out.results, [])
    assert.match(out.error, /HTTP 500/)
  })
})

test('getChunk: returns payload on success, null on error or missing result', async () => {
  const { getChunk } = loadSearch()
  await withMock([{ json: { result: [{ id: 42, payload: { text: 'hello', law: 'BGB' } }] } }], async (m) => {
    const out = await getChunk(42)
    assert.deepEqual(out, { text: 'hello', law: 'BGB' })
    assert.equal(m.calls.length, 1)
    assert.equal(m.calls[0].opts.method, 'POST')
    assert.equal(m.calls[0].opts.path, '/collections/legal_chunks_local/points')
    assert.deepEqual(bodyOf(m.calls[0]), { ids: [42], with_payload: true })
  })
  // Missing result -> null
  await withMock([{ json: { result: [] } }], async () => {
    assert.equal(await getChunk('nope'), null)
  })
  // HTTP error -> null (never throws)
  await withMock([{ error: new Error('timeout') }], async () => {
    assert.equal(await getChunk(1), null)
  })
})
