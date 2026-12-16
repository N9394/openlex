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
  return {
    ok,
    status,
    headers: { get: (n) => (n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) },
    text: async () => body,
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
  it('sends UA + caller headers, follows redirects by hand (fetch sees manual), and an abort signal', async () => {
    installFetch(async () => fakeRes({ body: 'ok' }))
    const res = await request('https://example.test/x', { method: 'POST', body: 'B', headers: { Authorization: 'Bearer T' } })
    assert.equal(res.ok, true)
    assert.equal(calls.length, 1)
    const { opts } = calls[0]
    assert.equal(opts.method, 'POST')
    assert.equal(opts.body, 'B')
    assert.equal(opts.headers['User-Agent'], UA)
    assert.equal(opts.headers.Authorization, 'Bearer T')
    assert.equal(opts.redirect, 'manual')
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
    installFetch(async () => fakeRes({ body: JSON.stringify({ a: 1 }) }))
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

describe('item 229: connector fetch guard (redirect revalidation, max-bytes, MCP URL)', () => {
  const redirectTo = (location, status = 302) => async () => fakeRes({ ok: false, status, headers: { location } })

  it('refuses a redirect to a loopback/private/metadata host and never fetches it', async () => {
    for (const target of ['http://127.0.0.1:9999/secret', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/x', 'http://[::1]/x', 'http://metadata.google.com/computeMetadata/v1/', 'http://llm.local/x', 'ftp://example.test/x']) {
      installFetch(redirectTo(target))
      await assert.rejects(
        getText('https://example.test/start', { label: 'The register' }),
        (e) => e instanceof SourceError && e.code === 'bad' && /will not follow|inside this computer/.test(e.message),
        target,
      )
      assert.equal(calls.length, 1, `${target} must not be fetched`)
    }
  })

  it('refuses a private literal initial URL before any fetch', async () => {
    for (const url of ['http://127.0.0.1:9999/v1', 'http://169.254.169.254/', 'http://[::ffff:127.0.0.1]/', 'http://192.168.1.1/', 'http://localhost:11434/', 'https://user:pass@8.8.8.8/v1', 'file:///etc/passwd']) {
      installFetch(async () => fakeRes({ body: 'must not be read' }))
      await assert.rejects(request(url, { label: 'The register' }), (e) => e instanceof SourceError && e.code === 'bad', url)
      assert.equal(calls.length, 0, `${url} must not be fetched`)
    }
  })

  it('follows a same-origin redirect and strips credentials on a cross-origin hop', async () => {
    installFetch(async (url) => (String(url).endsWith('/start')
      ? fakeRes({ ok: false, status: 302, headers: { location: '/next' } })
      : fakeRes({ body: 'landed' })))
    assert.equal(await getText('https://example.test/start', { headers: { Authorization: 'Bearer T' } }), 'landed')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].opts.headers.Authorization, 'Bearer T', 'same-origin keeps the header')

    installFetch(async (url) => (String(url).includes('example.test')
      ? fakeRes({ ok: false, status: 302, headers: { location: 'https://other.test/final' } })
      : fakeRes({ body: 'elsewhere' })))
    assert.equal(await getText('https://example.test/start', { headers: { Authorization: 'Bearer T', 'X-Api-Key': 'k' } }), 'elsewhere')
    assert.equal(calls[1].opts.headers.Authorization, undefined, 'cross-origin strips Authorization')
    assert.equal(calls[1].opts.headers['X-Api-Key'], undefined, 'cross-origin strips X-Api-Key')
  })

  it('303 turns POST into a bodyless GET; 307 preserves method and body; loops stop at 5', async () => {
    installFetch(async (url) => (String(url).endsWith('/start')
      ? fakeRes({ ok: false, status: 303, headers: { location: '/final' } })
      : fakeRes({ body: 'done' })))
    await request('https://example.test/start', { method: 'POST', body: 'B' })
    assert.equal(calls.at(-1).opts.method, 'GET')
    assert.equal(calls.at(-1).opts.body, undefined)

    installFetch(async (url) => (String(url).endsWith('/start')
      ? fakeRes({ ok: false, status: 307, headers: { location: '/final' } })
      : fakeRes({ body: 'done' })))
    await request('https://example.test/start', { method: 'POST', body: 'B' })
    assert.equal(calls.at(-1).opts.method, 'POST')
    assert.equal(calls.at(-1).opts.body, 'B')

    installFetch(redirectTo('https://example.test/loop'))
    await assert.rejects(getText('https://example.test/loop', { label: 'The register' }), (e) => e.code === 'bad' && /too many redirects/.test(e.message))
    assert.equal(calls.length, 6, 'initial fetch plus 5 follows, then refusal')
  })

  it('enforces maxBytes: content-length, streamed bodies, stub text bodies, and getJson', async () => {
    installFetch(async () => fakeRes({ body: 'x'.repeat(3000), headers: { 'content-length': '3000' } }))
    await assert.rejects(getText('https://example.test/big', { label: 'The register', maxBytes: 1024 }), (e) => e.code === 'bad' && /too large/.test(e.message))

    installFetch(async () => new Response('x'.repeat(3000)))
    await assert.rejects(getText('https://example.test/big', { label: 'The register', maxBytes: 1024 }), (e) => e.code === 'bad' && /too large/.test(e.message))

    installFetch(async () => fakeRes({ body: 'x'.repeat(3000) }))
    await assert.rejects(getJson('https://example.test/big', { label: 'The register', maxBytes: 1024 }), (e) => e.code === 'bad' && /too large/.test(e.message))

    installFetch(async () => new Response('small'))
    assert.equal(await getText('https://example.test/small', { maxBytes: 1024 }), 'small')
    assert.equal(http.DEFAULT_MAX_BYTES, 10 * 1024 * 1024)
  })

  it('the test seam relaxes only the literal-private rule, never scheme/userinfo', async () => {
    try {
      http._setAllowPrivateForTest(true)
      installFetch(async () => fakeRes({ body: 'fake' }))
      assert.equal(await getText('http://127.0.0.1:9999/fake'), 'fake')
      await assert.rejects(request('https://user@8.8.8.8/v1'), (e) => e.code === 'bad' && /user name/.test(e.message))
      await assert.rejects(request('ftp://8.8.8.8/v1'), (e) => e.code === 'bad')
    } finally { http._setAllowPrivateForTest(false) }
    installFetch(async () => fakeRes({ body: 'fake' }))
    await assert.rejects(getText('http://127.0.0.1:9999/fake'), (e) => e.code === 'bad')
  })

  it('McpSession refuses a bad URL at construction and at send, before any Bearer is sent', async () => {
    installFetch(rpcFetch({ ping: {} }))
    for (const url of ['http://127.0.0.1:9999/mcp', 'http://169.254.169.254/mcp', 'ftp://example.test/mcp', 'https://user@example.test/mcp', 'not a url']) {
      assert.throws(() => new McpSession({ url, label: 'The source', token: 'sekret' }), (e) => e instanceof SourceError && e.code === 'bad', url)
    }
    assert.equal(calls.length, 0, 'no fetch (and no Bearer) for a refused URL')
    const s = new McpSession({ url: 'https://example.test/mcp', label: 'The source', token: 'sekret' })
    s.url = 'http://127.0.0.1:9999/mcp'
    await assert.rejects(s.send('ping', {}), (e) => e.code === 'bad')
    assert.equal(calls.length, 0, 'mutated URL is refused at send time, before the token header')
  })
})

describe('item 229 review fixes: arrayBuffer cap, loopback aliases, redirect edges', () => {
  it('caps arrayBuffer() readers (the PDF/ZIP callers) and lets BINARY_MAX_BYTES through', async () => {
    installFetch(async () => new Response('x'.repeat(3000)))
    const res = await request('https://example.test/pdf', { label: 'The register', maxBytes: 1024 })
    await assert.rejects(res.arrayBuffer(), (e) => e.code === 'bad' && /too large/.test(e.message))

    installFetch(async () => new Response('x'.repeat(3000)))
    const big = await request('https://example.test/pdf', { maxBytes: http.BINARY_MAX_BYTES })
    assert.equal((await big.arrayBuffer()).byteLength, 3000)
    assert.equal(http.BINARY_MAX_BYTES, 100 * 1024 * 1024)

    installFetch(async () => fakeRes({ body: 'x'.repeat(3000) }))
    const stub = await request('https://example.test/pdf', { label: 'The register', maxBytes: 1024 })
    await assert.rejects(stub.arrayBuffer(), (e) => e.code === 'bad' && /too large/.test(e.message))
  })

  it('refuses stock loopback host aliases and empty userinfo before any fetch', async () => {
    for (const url of ['http://ip6-loopback:9999/admin', 'http://ip6-localhost:9999/', 'http://localhost.localdomain:9999/', 'http://broadcasthost/', 'https://@8.8.8.8/v1', 'https://:@8.8.8.8/v1']) {
      installFetch(async () => fakeRes({ body: 'must not be read' }))
      await assert.rejects(request(url, { label: 'The register' }), (e) => e.code === 'bad', url)
      assert.equal(calls.length, 0, `${url} must not be fetched`)
    }
  })

  it('does not follow non-redirect 3xx, keeps HEAD on 303, and never echoes a bad Location', async () => {
    installFetch(async () => fakeRes({ ok: false, status: 304, headers: { location: 'http://127.0.0.1:9999/x' } }))
    await assert.rejects(request('https://example.test/x', { label: 'The register' }), (e) => e.code === 'bad' && /HTTP 304/.test(e.message))
    assert.equal(calls.length, 1)

    installFetch(async (url) => (String(url).endsWith('/start')
      ? fakeRes({ ok: false, status: 303, headers: { location: '/final' } })
      : fakeRes({ body: '' })))
    await request('https://example.test/start', { method: 'HEAD' })
    assert.equal(calls.at(-1).opts.method, 'HEAD')

    installFetch(async () => fakeRes({ ok: false, status: 302, headers: { location: 'http://user:hunter2@[::1/bad' } }))
    await assert.rejects(request('https://example.test/x', { label: 'The register' }), (e) => e.code === 'bad' && !e.message.includes('hunter2'))
  })

  it('strips session/api-access headers cross-origin; an invalid maxBytes falls back to the default cap', async () => {
    installFetch(async (url) => (String(url).includes('example.test')
      ? fakeRes({ ok: false, status: 302, headers: { location: 'https://other.test/final' } })
      : fakeRes({ body: 'elsewhere' })))
    await getText('https://example.test/start', { headers: { 'Mcp-Session-Id': 'sid', 'esel-api-access-key': 'CZKEY', 'X-Other': 'kept' } })
    assert.equal(calls[1].opts.headers['Mcp-Session-Id'], undefined)
    assert.equal(calls[1].opts.headers['esel-api-access-key'], undefined)
    assert.equal(calls[1].opts.headers['X-Other'], 'kept')

    installFetch(async () => fakeRes({ body: 'small', headers: { 'content-length': String(11 * 1024 * 1024) } }))
    await assert.rejects(request('https://example.test/x', { label: 'The register', maxBytes: 0 }), (e) => e.code === 'bad' && /too large/.test(e.message))
  })
})
