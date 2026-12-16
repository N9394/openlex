"use strict"
const test = require('node:test')
const assert = require('assert')
const http = require('http')

test('monitors fetcher rejects oversized body (fail-before buffered, pass-after capped)', async () => {
  const big = '<rss><channel><item><title>x</title><description>' + 'A'.repeat(9 * 1024 * 1024) + '</description></item></channel></rss>'
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/rss+xml' }); res.end(big) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const guard = require('../src/web/guard')
  const orig = guard.safeFetch
  guard.safeFetch = (url, opts) => fetch(url, opts) // bypass SSRF for local probe only
  const modPath = require.resolve('../src/monitors')
  delete require.cache[modPath]
  const monitors = require('../src/monitors')
  try {
    await assert.rejects(
      () => monitors.fetchers.rss({ url: `http://127.0.0.1:${port}/feed` }),
      /response too large/
    )
    // normal small response still works
    const smallSrv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/rss+xml' }); res.end('<rss><channel><item><title>Hello</title><link>https://example.com/x</link><description>World</description></item></channel></rss>') })
    await new Promise((r) => smallSrv.listen(0, '127.0.0.1', r))
    const p2 = smallSrv.address().port
    try {
      const items = await monitors.fetchers.rss({ url: `http://127.0.0.1:${p2}/feed` })
      assert.strictEqual(items[0].title, 'Hello')
    } finally { smallSrv.close() }
  } finally {
    guard.safeFetch = orig
    delete require.cache[modPath]
    srv.close()
  }
})
