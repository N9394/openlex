"use strict"
const test = require('node:test')
const assert = require('assert')
const http = require('http')

function loadOauth() {
  const modPath = require.resolve('../src/connectors/oauth')
  delete require.cache[modPath]
  return { oauth: require('../src/connectors/oauth'), modPath }
}

test('oauth.getJsonOrNull rejects oversized body (not silently null)', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 0x41)
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(big) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { oauth, modPath } = loadOauth()
  try {
    await assert.rejects(() => oauth.discover(`http://127.0.0.1:${srv.address().port}/mcp`, { fresh: true }), /response too large/)
  } finally { srv.close(); delete require.cache[modPath] }
})

test('oauth.post rejects oversized body (not silently parsed as {})', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 0x41)
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(big) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { oauth, modPath } = loadOauth()
  try {
    // drive post() via startDevice which posts to device_authorization_endpoint
    await assert.rejects(() => oauth.startDevice(
      { device_authorization_endpoint: `http://127.0.0.1:${srv.address().port}/device`, token_endpoint: `http://127.0.0.1:${srv.address().port}/token`, resource: `http://127.0.0.1:${srv.address().port}/mcp` },
      { clientId: 'cid' }
    ), /response too large/)
  } finally { srv.close(); delete require.cache[modPath] }
})

test('oauth.post reads normal small JSON unchanged', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ device_code: 'dc', user_code: 'UC', verification_uri: 'http://127.0.0.1/verify', expires_in: 60, interval: 1 }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { oauth, modPath } = loadOauth()
  try {
    const out = await oauth.startDevice(
      { device_authorization_endpoint: `http://127.0.0.1:${srv.address().port}/device`, token_endpoint: `http://127.0.0.1:${srv.address().port}/token`, resource: `http://127.0.0.1:${srv.address().port}/mcp` },
      { clientId: 'cid' }
    )
    assert.equal(out.user_code, 'UC')
    assert.equal(out.device_code, 'dc')
  } finally { srv.close(); delete require.cache[modPath] }
})
