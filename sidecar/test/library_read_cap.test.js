"use strict"
const test = require('node:test')
const assert = require('assert')
const http = require('http')

function loadLibrary(qdrantBase) {
  const modPath = require.resolve('../src/library')
  delete require.cache[modPath]
  const lib = require('../src/library')
  lib._configure({
    qdrant: qdrantBase,
    embed: async () => [{ dense: [0.1, 0.2, 0.3], sparse: { indices: [1], values: [1] } }],
  })
  return { lib, modPath }
}

test('library.q rejects oversized qdrant body (fail-before buffers, pass-after capped)', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 0x41) // > 8MB cap
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(big)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const { lib, modPath } = loadLibrary(base)
  try {
    await assert.rejects(() => lib.search('test query', { limit: 1 }), /response too large/)
  } finally {
    srv.close()
    delete require.cache[modPath]
  }
})

test('library.q accepts normal qdrant response unchanged', async () => {
  const payload = JSON.stringify({
    result: [
      { id: 'p1', score: 0.9, payload: { path: '/tmp/a.txt', title: 'a.txt', chunk_index: 0, text: 'hello', matterId: '' } },
    ],
  })
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) })
    res.end(payload)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const { lib, modPath } = loadLibrary(base)
  try {
    const hits = await lib.search('hello', { limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].text, 'hello')
    assert.equal(hits[0].path, '/tmp/a.txt')
  } finally {
    srv.close()
    delete require.cache[modPath]
  }
})
