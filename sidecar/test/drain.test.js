"use strict"
/**
 * Graceful drain for the self-update handover: the listener closes at once
 * (the successor can bind) while in-flight requests finish, bounded.
 *
 *   node --test test/drain.test.js
 */

const test = require('node:test')
const assert = require('assert')
const http = require('http')

const { drainServer } = require('../src/drain')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function serve(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

function get(port, path, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, ...opts }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
  })
}

test('an in-flight request finishes while the listener is already closed', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { server, port } = await serve(async (req, res) => {
    if (req.url === '/slow') { await gate; return res.end('done') }
    res.end('ok')
  })
  const slow = get(port, '/slow')
  await sleep(50)
  const drained = drainServer(server, { timeoutMs: 2000 })
  release()
  assert.deepStrictEqual(await slow, { status: 200, body: 'done' })
  assert.deepStrictEqual(await drained, { drained: true, forced: false })
  // Fresh connection (no keep-alive reuse): the listener is closed, so connect fails.
  await assert.rejects(get(port, '/', { agent: false }), /ECONNREFUSED/, 'new connections are refused once drained')
})

test('a stuck request is cut at the timeout and reported as forced', async () => {
  const { server, port } = await serve(() => { /* never answers */ })
  const stuck = get(port, '/').catch((e) => e)
  await sleep(50)
  const drained = await drainServer(server, { timeoutMs: 100 })
  assert.deepStrictEqual(drained, { drained: false, forced: true })
  server.closeAllConnections?.()
  await stuck
})

test('nothing to drain when the server is not listening', async () => {
  assert.deepStrictEqual(await drainServer(null), { drained: true, forced: false })
  const server = http.createServer(() => {})
  assert.deepStrictEqual(await drainServer(server), { drained: true, forced: false })
})
