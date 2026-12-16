"use strict";
/**
 * oauth.js token-endpoint response reads must be capped (8MB).
 * Fail-before (ced50d3): oversized body fully buffered, no size guard.
 * Pass-after: oversized rejected with clear error; bad-JSON/null contract preserved.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { ReadableStream } = require('node:stream/web')

function makeBigStream(bytes) {
  let sent = 0
  return new ReadableStream({
    pull(controller) {
      const n = Math.min(1024 * 1024, bytes - sent)
      if (n <= 0) { controller.close(); return }
      sent += n
      controller.enqueue(Buffer.alloc(n, 0x61))
    }
  })
}

function loadOauthWithRequest(requestImpl) {
  const httpPath = require.resolve('../src/connectors/http')
  const oauthPath = require.resolve('../src/connectors/oauth')
  // Clear cached oauth so it re-binds request.
  delete require.cache[oauthPath]
  const httpMod = require(httpPath)
  const orig = httpMod.request
  httpMod.request = requestImpl
  const oauth = require(oauthPath)
  return { oauth, restore() { httpMod.request = orig; delete require.cache[oauthPath]; } }
}

test('oauth: oversized discovery response is rejected (not buffered, not swallowed)', async () => {
  const { oauth, restore } = loadOauthWithRequest(async () => new Response(makeBigStream(9 * 1024 * 1024), { status: 200, headers: { 'content-type': 'application/json' } }))
  oauth._reset()
  try {
    await assert.rejects(
      () => oauth.discover('https://issuer.example/resource', { label: 'Test', fresh: true }),
      (err) => /response too large/.test(err.message)
    )
  } finally {
    restore()
  }
})

test('oauth: bad JSON (normal size) keeps getJsonOrNull null contract', async () => {
  const { oauth, restore } = loadOauthWithRequest(async () => new Response('not json at all', { status: 200, headers: { 'content-type': 'application/json' } }))
  oauth._reset()
  try {
    // bad JSON => getJsonOrNull returns null => discover sees no issuer => unavailable (same as before)
    await assert.rejects(
      () => oauth.discover('https://issuer.example/resource', { label: 'Test', fresh: true }),
      (err) => err.code === 'unavailable' && /no authorization server/.test(err.message)
    )
  } finally {
    restore()
  }
})

test('oauth: normal discovery JSON still works', async () => {
  const { oauth, restore } = loadOauthWithRequest(async (url) => {
    url = String(url)
    if (url.includes('oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://issuer.example'], resource: 'https://issuer.example/resource' }), { status: 200 })
    }
    if (url.includes('oauth-authorization-server') || url.includes('openid-configuration')) {
      return new Response(JSON.stringify({ issuer: 'https://issuer.example', token_endpoint: 'https://issuer.example/token', authorization_endpoint: 'https://issuer.example/auth' }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  })
  oauth._reset()
  try {
    const meta = await oauth.discover('https://issuer.example/resource', { label: 'Test', fresh: true })
    assert.equal(meta.token_endpoint, 'https://issuer.example/token')
    assert.equal(meta.issuer, 'https://issuer.example')
  } finally {
    restore()
  }
})

test('oauth: oversized POST token response is rejected with clear error', async () => {
  // post() uses global fetch
  delete require.cache[require.resolve('../src/connectors/oauth')]
  const oauth = require('../src/connectors/oauth')
  oauth._reset()
  const origFetch = global.fetch
  global.fetch = async () => new Response(makeBigStream(9 * 1024 * 1024), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(
      () => oauth.refresh({ token_endpoint: 'https://issuer.example/token' }, { refresh_token: 'rt', client_id: 'cid', resource: 'https://issuer.example/resource' }),
      (err) => /response too large/.test(err.message)
    )
  } finally {
    global.fetch = origFetch
  }
})

test('oauth: normal POST token response still works', async () => {
  delete require.cache[require.resolve('../src/connectors/oauth')]
  const oauth = require('../src/connectors/oauth')
  oauth._reset()
  const origFetch = global.fetch
  global.fetch = async () => new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, token_type: 'Bearer' }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const tok = await oauth.refresh({ token_endpoint: 'https://issuer.example/token' }, { refresh_token: 'rt', client_id: 'cid', resource: 'https://issuer.example/resource' })
    assert.equal(tok.access_token, 'at')
    assert.equal(tok.refresh_token, 'rt2')
  } finally {
    global.fetch = origFetch
  }
})
