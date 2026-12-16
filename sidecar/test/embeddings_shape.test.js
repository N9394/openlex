"use strict"
/**
 * Embedding response-shape validation (item117, pins for items 96/99/100):
 * a backend that answers 200 with a malformed dense vector (missing, a
 * string, or an empty {} body) must FAIL LOUD so embedQueries falls through
 * to the next backend — never resolve and pin `preferred` on a poison
 * vector (dense=undefined / 'bad') that every later query would reuse.
 * The llama arm is symmetric: a missing embedding must not silently
 * resolve as dense=[].
 *
 * Chain-level pins via fake app/llama servers; each arm re-requires the
 * embeddings module (fresh `preferred` pin) with env pointed at the fakes.
 * The ONNX middle backend fails fast here (no runtime/model in tmp DATA),
 * as in embeddings.test.js.
 *
 *   node --test test/embeddings_shape.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-embed-shape-'))
process.env.LEXVAULT_DATA_DIR = DATA

const QUERIES = ['Austrian liability law', 'Schadenersatz']
const DENSE = Array.from({ length: 1024 }, (_, i) => i / 1024)

let appMode = 'ok'
let llamaMode = 'ok'
let appHits = 0

const appServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    appHits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (appMode === 'dense-missing') return res.end(JSON.stringify({ sparse: { indices: [1], values: [0.5] } }))
    if (appMode === 'dense-string') return res.end(JSON.stringify({ dense: 'bad', sparse: { indices: [], values: [] } }))
    if (appMode === 'empty') return res.end(JSON.stringify({}))
    if (appMode === 'sparse-bare') return res.end(JSON.stringify({ dense: DENSE, sparse: {} }))
    return res.end(JSON.stringify({ dense: DENSE, sparse: { indices: [3], values: [0.25] } }))
  })
})

const llamaServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (llamaMode === 'missing-embedding') return res.end(JSON.stringify({ data: QUERIES.map(() => ({})) }))
    return res.end(JSON.stringify({ data: QUERIES.map(() => ({ embedding: DENSE })) }))
  })
})

/** Fresh embeddings module (reset `preferred` pin) pointed at the given servers. */
function freshEmbeddings(appUrl, llamaUrl) {
  process.env.LEXVAULT_EMBEDDINGS_URL = appUrl
  process.env.LEXVAULT_LLM_URL = llamaUrl
  for (const m of ['../src/embeddings', '../src/config']) {
    try { delete require.cache[require.resolve(m)] } catch { /* not loaded yet */ }
  }
  return require('../src/embeddings')
}
const appUrl = () => `http://127.0.0.1:${appServer.address().port}`
const llamaUrl = () => `http://127.0.0.1:${llamaServer.address().port}`
const finiteDense = (vs) => vs.every((v) => Array.isArray(v.dense) && v.dense.length === 1024 && v.dense.every(Number.isFinite))

test.before(async () => {
  await Promise.all([
    new Promise((r) => appServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => llamaServer.listen(0, '127.0.0.1', r)),
  ])
})
test.after(() => {
  appServer.close()
  llamaServer.close()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('app dense-missing: falls through to llama, never pins app on undefined dense', async () => {
  appMode = 'dense-missing'; llamaMode = 'ok'; appHits = 0
  const emb = freshEmbeddings(appUrl(), llamaUrl())
  const vectors = await emb.embedQueries(QUERIES)
  assert.ok(appHits > 0, 'app backend was not tried')
  assert.strictEqual(emb.backendName(), 'llama')
  assert.ok(finiteDense(vectors), 'llama vectors must carry finite dense arrays')
})

test('app dense-string: falls through to llama, never pins app on a string dense', async () => {
  appMode = 'dense-string'; llamaMode = 'ok'
  const emb = freshEmbeddings(appUrl(), llamaUrl())
  const vectors = await emb.embedQueries(QUERIES)
  assert.strictEqual(emb.backendName(), 'llama')
  assert.ok(finiteDense(vectors))
})

test('app empty {} 200: falls through to llama, never pins app on an empty body', async () => {
  appMode = 'empty'; llamaMode = 'ok'
  const emb = freshEmbeddings(appUrl(), llamaUrl())
  const vectors = await emb.embedQueries(QUERIES)
  assert.strictEqual(emb.backendName(), 'llama')
  assert.ok(finiteDense(vectors))
})

test('llama missing-embedding (app down): embedQueries rejects loudly, no silent dense=[]', async () => {
  llamaMode = 'missing-embedding'
  const emb = freshEmbeddings('http://127.0.0.1:1', llamaUrl())
  await assert.rejects(() => emb.embedQueries(QUERIES), /shape mismatch/)
})

test('control: healthy app pins app, dense+sparse preserved', async () => {
  appMode = 'ok'; llamaMode = 'ok'
  const emb = freshEmbeddings(appUrl(), llamaUrl())
  const vectors = await emb.embedQueries(QUERIES)
  assert.strictEqual(emb.backendName(), 'app')
  assert.ok(finiteDense(vectors))
  assert.deepStrictEqual(vectors[0].sparse, { indices: [3], values: [0.25] })
})

test('control: sparse {} is still defended to empty indices/values (item99 sparse arm unchanged)', async () => {
  appMode = 'sparse-bare'; llamaMode = 'ok'
  const emb = freshEmbeddings(appUrl(), llamaUrl())
  const vectors = await emb.embedQueries(QUERIES)
  assert.strictEqual(emb.backendName(), 'app')
  assert.ok(finiteDense(vectors))
  assert.deepStrictEqual(vectors[0].sparse, { indices: [], values: [] })
})
