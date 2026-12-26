"use strict"
/**
 * connectors/http.js + connectors/mcp_http.js — direct unit tests (offline).
 * Both modules guard the remote-egress surface for law connectors (shared
 * error map, header/redirect pass-through, MCP Bearer + session-id handling,
 * SSE/JSON-RPC id matching) and had zero direct tests on main. All fetch
 * calls are stubbed and recorded; no network.
 * Run: node --test sidecar/test/connectors_http.test.js
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const http = require(path.resolve(__dirname, '../src/connectors/http.js'))
const mcpHttp = require(path.resolve(__dirname, '../src/connectors/mcp_http.js'))
const { request, getJson, getText, strip, SourceError, UA } = http
const { McpSession, pickResponse, resultText, resultJson, PROTOCOL } = mcpHttp

const realFetch = global.fetch
let calls = []
let handler = null

function fakeRes({ ok = true, status = 200, body = '', jsonVal, jsonErr = null, headers = {} } = {}) {
  const lower = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  const textBody = (jsonVal !== undefined && body === '' && !jsonErr) ? JSON.stringify(jsonVal) : body
  return {
    ok,
    status,
    headers: { get: (n) => (n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) },
    text: async () => textBody,
    json: async () => {
      if (jsonErr) throw jsonErr
      return jsonVal !== undefined ? jsonVal : JSON.parse(body)
    },
  }
}

function installFetch(fn) {
  calls = []
  handler = fn
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    return handler(url, opts)
  }
}

before(() => {})
after(() => {
  global.fetch = realFetch
})

describe('connectors/http request', () => {
  it('sends UA + caller headers, default redirect follow, and an abort signal', async () => {
    installFetch(async () => fakeRes({ body: 'ok' }))
    const res = await request('https://example.test/x', { method: 'POST', body: 'B', headers: { Authorization: 'Bearer T' } })
    assert.equal(res.ok, true)
    assert.equal(calls.length, 1)
    const { opts } = calls[0]
    assert.equal(opts.method, 'POST')
    assert.equal(opts.body, 'B')
    assert.equal(opts.headers['User-Agent'], UA)
    assert.equal(opts.headers.Authorization, 'Bearer T')
    assert.equal(opts.redirect, 'follow')
    assert.ok(opts.signal instanceof AbortSignal)
  })

  it('passes an explicit redirect option through', async () => {
    installFetch(async () => fakeRes({}))
    await request('https://example.test/x', { redirect: 'manual' })
    assert.equal(calls[0].opts.redirect, 'manual')
  })

  it('maps HTTP statuses to lawyer-readable SourceError codes', async () => {
    const table = [
      [401, 'key', /did not accept the key/],
      [403, 'key', /did not accept the key/],
      [404, 'notfound', /has no such document/],
      [429, 'limit', /limit of searches is reached/],
      [500, 'down', /is not answering right now/],
      [503, 'down', /is not answering right now/],
      [400, 'bad', /refused the request/],
    ]
    for (const [status, code, re] of table) {
      installFetch(async () => fakeRes({ ok: false, status }))
      await assert.rejects(
        request('https://example.test/x', { label: 'The register' }),
        (e) => e instanceof SourceError && e.code === code && re.test(e.message) && e.message.startsWith('The register'),
        `status ${status} -> ${code}`,
      )
    }
  })

  it('maps network failures to an offline SourceError (cause code and generic throw)', async () => {
    installFetch(async () => {
      const e = new Error('fetch failed')
      e.cause = { code: 'ENOTFOUND' }
      throw e
    })
    await assert.rejects(request('https://example.test/x', { label: 'The register' }), (e) => e instanceof SourceError && e.code === 'offline' && /could not be reached/.test(e.message) && /no internet connection/.test(e.message))
    installFetch(async () => {
      throw new Error('boom')
    })
    await assert.rejects(request('https://example.test/x'), (e) => e instanceof SourceError && e.code === 'offline')
  })

  it('getJson sends Accept: application/json, keeps caller headers, and rejects non-JSON as bad', async () => {
    installFetch(async () => fakeRes({ jsonVal: { a: 1 } }))
    const v = await getJson('https://example.test/j', { headers: { Authorization: 'Bearer T' }, label: 'The register' })
    assert.deepEqual(v, { a: 1 })
    assert.equal(calls[0].opts.headers.Accept, 'application/json')
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer T')

    installFetch(async () => fakeRes({ body: '<html>', jsonErr: new SyntaxError('Unexpected token') }))
    await assert.rejects(getJson('https://example.test/j', { label: 'The register' }), (e) => e instanceof SourceError && e.code === 'bad' && /cannot read/.test(e.message) && /not JSON/.test(e.message))
  })

  it('getText returns the body text', async () => {
    installFetch(async () => fakeRes({ body: 'plain text' }))
    assert.equal(await getText('https://example.test/t'), 'plain text')
  })

  it('strip removes tags, collapses whitespace, and tolerates null', () => {
    assert.equal(strip('<p> a\n\t b </p>'), 'a b')
    assert.equal(strip(null), '')
    assert.equal(strip(undefined), '')
  })

  it('htmlToText extracts readable text (CRLF normalised)', () => {
    const t = http.htmlToText('<p>Hello</p>\r\n<p>world</p>')
    assert.match(t, /Hello/)
    assert.match(t, /world/)
  })
})

describe('mcp_http pickResponse', () => {
  it('JSON: single object returned as-is; array picks by id; garbage -> null', () => {
    const single = { jsonrpc: '2.0', id: 7, result: 1 }
    assert.deepEqual(pickResponse('application/json', JSON.stringify(single), 7), single)
    const arr = [{ id: 1, result: 'a' }, { id: 2, result: 'b' }]
    assert.deepEqual(pickResponse('application/json', JSON.stringify(arr), 2), arr[1])
    assert.equal(pickResponse('application/json', JSON.stringify(arr), 9), undefined)
    assert.equal(pickResponse('application/json', 'not json', 1), null)
  })

  it('SSE: picks the id-matching data block, skips malformed blocks, no match -> null', () => {
    const raw = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":"first"}',
      '',
      'data: {broken json',
      '',
      'data: {"jsonrpc":"2.0","id":2,"result":"second"}',
      '',
    ].join('\n')
    assert.deepEqual(pickResponse('text/event-stream', raw, 2), { jsonrpc: '2.0', id: 2, result: 'second' })
    assert.deepEqual(pickResponse('text/event-stream', raw, 1), { jsonrpc: '2.0', id: 1, result: 'first' })
    assert.equal(pickResponse('text/event-stream', raw, 9), null)
  })
})

describe('mcp_http resultText / resultJson', () => {
  it('structuredContent takes precedence over content blocks', () => {
    const r = { structuredContent: { x: 1 }, content: [{ type: 'text', text: 'ignored' }] }
    assert.equal(resultText(r), '{"x":1}')
    assert.deepEqual(resultJson(r), { x: 1 })
  })

  it('joins text blocks with newlines and filters non-text blocks', () => {
    const r = { content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'z' }, { type: 'text', text: 'two' }] }
    assert.equal(resultText(r), 'one\ntwo')
    assert.equal(resultJson({ content: [{ type: 'text', text: '{"a":2}' }] }).a, 2)
    assert.equal(resultJson({ content: [{ type: 'text', text: 'not json' }] }), null)
    assert.equal(resultText({}), '')
    assert.equal(resultText(null), '')
  })
})

/** Stub fetch that answers JSON-RPC by method, optionally setting a session id. */
function rpcFetch(resultsByMethod, { sid = null, contentType = 'application/json' } = {}) {
  return async (url, opts) => {
    const req = JSON.parse(opts.body)
    const hdrs = { 'content-type': contentType }
    if (sid) hdrs['mcp-session-id'] = sid
    if (contentType.includes('event-stream')) {
      const msg = { jsonrpc: '2.0', id: req.id, result: resultsByMethod[req.method] }
      return fakeRes({ body: `data: ${JSON.stringify(msg)}\n\n`, headers: hdrs })
    }
    const r = resultsByMethod[req.method]
    const msg = req.id === undefined ? {} : r && r.__error ? { jsonrpc: '2.0', id: req.id, error: r.__error } : { jsonrpc: '2.0', id: req.id, result: r }
    return fakeRes({ body: JSON.stringify(msg), headers: hdrs })
  }
}

describe('mcp_http McpSession', () => {
  it('sends Bearer only with a token, captures then replays Mcp-Session-Id, increments ids', async () => {
    installFetch(rpcFetch({ ping: {}, pong: {} }, { sid: 'sess-1' }))
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source', token: 'sekret' })
    await s.send('ping', {})
    await s.send('pong', {})
    assert.equal(calls.length, 2)
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer sekret')
    assert.equal(calls[0].opts.headers['MCP-Protocol-Version'], PROTOCOL)
    assert.equal(calls[0].opts.headers['Content-Type'], 'application/json')
    assert.equal(calls[0].opts.headers['Mcp-Session-Id'], undefined)
    assert.equal(calls[1].opts.headers['Mcp-Session-Id'], 'sess-1')
    assert.deepEqual(calls.map((c) => JSON.parse(c.opts.body).id), [1, 2])

    installFetch(rpcFetch({ ping: {} }))
    const anon = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await anon.send('ping', {})
    assert.equal(calls[0].opts.headers.Authorization, undefined)
  })

  it('open() sends initialize then notifications/initialized (no id, returns null)', async () => {
    installFetch(rpcFetch({ initialize: { serverInfo: { name: 'fake' } } }))
    const s = await new McpSession({ url: 'https://example.test/mcp', label: 'The source' }).open()
    assert.ok(s instanceof McpSession)
    const bodies = calls.map((c) => JSON.parse(c.opts.body))
    assert.deepEqual(bodies.map((b) => b.method), ['initialize', 'notifications/initialized'])
    assert.equal(bodies[0].params.protocolVersion, PROTOCOL)
    assert.equal(bodies[1].id, undefined)
  })

  it('tools() returns the tools array, or [] when the result has none', async () => {
    installFetch(rpcFetch({ 'tools/list': { tools: [{ name: 'search' }] } }))
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    assert.deepEqual(await s.tools(), [{ name: 'search' }])
    installFetch(rpcFetch({ 'tools/list': {} }))
    assert.deepEqual(await new McpSession({ url: 'https://example.test/mcp', label: 'The source' }).tools(), [])
  })

  it('call() returns the result; isError becomes bad, or notfound when asked', async () => {
    installFetch(rpcFetch({ 'tools/call': { content: [{ type: 'text', text: 'found it' }] } }))
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    assert.deepEqual(await s.call('get', { id: 1 }), { content: [{ type: 'text', text: 'found it' }] })

    installFetch(rpcFetch({ 'tools/call': { isError: true, content: [{ type: 'text', text: 'nope' }] } }))
    const s2 = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await assert.rejects(s2.call('get', {}), (e) => e instanceof SourceError && e.code === 'bad' && /nope/.test(e.message))
    installFetch(rpcFetch({ 'tools/call': { isError: true, content: [{ type: 'text', text: 'gone' }] } }))
    const s3 = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await assert.rejects(s3.call('get', {}, { notFound: true }), (e) => e instanceof SourceError && e.code === 'notfound' && /has no such document/.test(e.message))
  })

  it('unreadable answers and RPC errors map to SourceErrors; custom onError is respected', async () => {
    installFetch(async () => fakeRes({ body: 'garbage!' }))
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await assert.rejects(s.send('ping', {}), (e) => e instanceof SourceError && e.code === 'bad' && /cannot read/.test(e.message))

    installFetch(rpcFetch({ ping: { __error: { code: -32000, message: 'rate limit exceeded' } } }))
    const s2 = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await assert.rejects(s2.send('ping', {}), (e) => e instanceof SourceError && e.code === 'limit')

    installFetch(rpcFetch({ ping: { __error: { code: -32601, message: 'method missing' } } }))
    const s3 = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    await assert.rejects(s3.send('ping', {}), (e) => e instanceof SourceError && e.code === 'bad' && /could not answer/.test(e.message))

    const sentinel = new Error('sentinel')
    installFetch(rpcFetch({ ping: { __error: { code: -1, message: 'x' } } }))
    const s4 = new McpSession({ url: 'https://example.test/mcp', label: 'The source', onError: () => sentinel })
    await assert.rejects(s4.send('ping', {}), (e) => e === sentinel)
  })

  it('reads event-stream (SSE) answers through send()', async () => {
    installFetch(rpcFetch({ ping: { ok: true } }, { contentType: 'text/event-stream' }))
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source' })
    assert.deepEqual(await s.send('ping', {}), { ok: true })
  })
})
