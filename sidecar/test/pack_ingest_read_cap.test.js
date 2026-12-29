"use strict"
const test = require('node:test')
const assert = require('assert')
const http = require('http')

function loadPackIngest(qdrantBase) {
  const modPath = require.resolve('../src/pack_ingest')
  delete require.cache[modPath]
  process.env.LEXVAULT_LOCAL_QDRANT_URL = qdrantBase
  const mod = require('../src/pack_ingest')
  return { mod, modPath }
}

test('pack_ingest.qdrant rejects oversized Qdrant body (fail-before buffers)', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 0x41) // > 8MB cap
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(big)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const { mod, modPath } = loadPackIngest(base)
  try {
    await assert.rejects(() => mod.dropStaleVersions('AT', 'v2'), /response too large/)
  } finally {
    srv.close()
    delete require.cache[modPath]
    delete process.env.LEXVAULT_LOCAL_QDRANT_URL
  }
})

test('pack_ingest.qdrant accepts normal Qdrant response unchanged', async () => {
  const payload = JSON.stringify({ result: { operation_id: 123 } })
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) })
    res.end(payload)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const { mod, modPath } = loadPackIngest(base)
  try {
    const n = await mod.dropStaleVersions('AT', 'v2')
    assert.equal(n, 1)
  } finally {
    srv.close()
    delete require.cache[modPath]
    delete process.env.LEXVAULT_LOCAL_QDRANT_URL
  }
})
