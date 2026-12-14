"use strict"

// Regression: hyparquet returns BigInt for int64 parquet chunk_id columns.
// ingestPack must not throw "Do not know how to serialize a BigInt" and must
// preserve the chunk_id value (JSON-safe) in the upsert payload.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const PACK_INGEST_PATH = require.resolve('../src/pack_ingest')
const PARQUET_INT64 = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-int64.parquet')
const QDRANT_URL = 'http://stub-qdrant:16399'
const COLLECTION = 'legal_chunks_local_test'

let stagedDir = null
let untarFails = false

function fakeSpawnSync(cmd, args) {
  if (untarFails || cmd !== 'tar') return { status: 1 }
  if (args[3] !== '-C') return { status: 1 }
  const dest = args[4]
  fs.mkdirSync(dest, { recursive: true })
  if (stagedDir) fs.cpSync(stagedDir, dest, { recursive: true })
  return { status: 0 }
}

function loadPackIngest(envPatch = {}) {
  const env = {
    LEXVAULT_LOCAL_QDRANT_URL: QDRANT_URL,
    LEXVAULT_LOCAL_COLLECTION: COLLECTION,
    LEXVAULT_PUBLIC_KEY_PEM: undefined,
    ...envPatch,
  }
  const savedEnv = {}
  for (const k of Object.keys(env)) savedEnv[k] = process.env[k]
  const cpKey = 'child_process'
  const hadCp = cpKey in require.cache
  const prevCp = require.cache[cpKey]
  let mod
  try {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    require.cache[cpKey] = { id: cpKey, filename: cpKey, loaded: true, exports: { spawnSync: fakeSpawnSync } }
    delete require.cache[PACK_INGEST_PATH]
    mod = require('../src/pack_ingest')
  } finally {
    delete require.cache[PACK_INGEST_PATH]
    if (hadCp) require.cache[cpKey] = prevCp
    else delete require.cache[cpKey]
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return mod
}

function stubFetch(t, handler) {
  const calls = []
  const orig = global.fetch
  global.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    const res = await handler(url, init, calls.length - 1)
    const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {})
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => text }
  }
  t.after(() => { global.fetch = orig })
  return calls
}

async function quiet(fn) {
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { return await fn() } finally { console.log = log; console.warn = warn }
}

function sparseBuf(rows) {
  const parts = []
  for (const r of rows) {
    const head = Buffer.alloc(4)
    head.writeUInt32LE(r.indices.length)
    parts.push(head)
    for (let i = 0; i < r.indices.length; i++) {
      const ib = Buffer.alloc(4); ib.writeUInt32LE(r.indices[i]); parts.push(ib)
      const vb = Buffer.alloc(4); vb.writeFloatLE(r.values[i]); parts.push(vb)
    }
  }
  return Buffer.concat(parts)
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makePack(dir, parquetPath) {
  fs.mkdirSync(dir, { recursive: true })
  const rows = 3
  // 3 chunks * 128 bytes dense (all-zero bits => -1.0 floats)
  const dense = Buffer.alloc(rows * 128, 0)
  const sparse = sparseBuf([
    { indices: [1, 2], values: [0.5, 0.25] },
    { indices: [3], values: [1.0] },
    { indices: [], values: [] },
  ])
  const parquet = fs.readFileSync(parquetPath)
  fs.writeFileSync(path.join(dir, 'dense.bin'), dense)
  fs.writeFileSync(path.join(dir, 'sparse.bin'), sparse)
  fs.writeFileSync(path.join(dir, 'chunks.parquet'), parquet)
  const manifest = {
    format_version: 1,
    vector_dim: 1024,
    chunk_count: rows,
    jurisdiction: 'at',
    pack_version: 'test-1',
    files: {
      'dense.bin': { size: dense.length, sha256: sha256(dense) },
      'sparse.bin': { size: sparse.length, sha256: sha256(sparse) },
      'chunks.parquet': { size: parquet.length, sha256: sha256(parquet) },
    },
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  return manifest
}

test('int64 chunk_id (BigInt from hyparquet) is JSON-safe and value-preserved', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-bigint-'))
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })
  stagedDir = path.join(tmp, 'staged')
  makePack(stagedDir, PARQUET_INT64)
  const archive = path.join(tmp, 'pack.lvpack')
  fs.writeFileSync(archive, 'not-a-real-archive')

  const { ingestPack } = loadPackIngest()
  const calls = stubFetch(t, async (url, init) => {
    const u = String(url)
    if (init.method === 'PUT' && u.includes('/points?wait=false')) return { status: 200, body: { result: { status: 'acknowledged' } } }
    if (init.method === 'PUT') return { status: 200, body: { result: true } }
    if (init.method === 'GET') return { status: 404, body: { status: { error: 'not found' } } }
    if (init.method === 'PATCH') return { status: 200, body: { result: true } }
    return { status: 200, body: { result: true } }
  })

  const res = await quiet(() => ingestPack(archive, { workDir: path.join(tmp, 'work') }))
  assert.equal(res.chunk_count, 3)
  assert.equal(res.jurisdiction, 'at')

  const upsert = calls.find((c) => c.method === 'PUT' && c.url.includes('/points?wait=false'))
  assert.ok(upsert, 'upsert call made')
  const points = upsert.body.points
  assert.equal(points.length, 3)

  // Safe-int BigInt ids: qdrant id becomes number (same as string digits), payload preserves value as string.
  assert.equal(points[0].id, 1)
  assert.equal(points[0].payload.chunk_id, '1')
  assert.equal(points[1].id, 2)
  assert.equal(points[1].payload.chunk_id, '2')

  // >MAX_SAFE_INTEGER BigInt: value preserved as decimal string; id is deterministic (UUID fallback).
  assert.equal(points[2].payload.chunk_id, '9007199254740993')
  assert.equal(typeof points[2].id, 'string')
  assert.match(points[2].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  // All payloads must be JSON-round-trippable (the original crash was JSON.stringify on BigInt).
  assert.doesNotThrow(() => JSON.stringify(upsert.body))
})
