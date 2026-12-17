"use strict"

/**
 * Regression: sidecar pack_ingest (sidecar/src/pack_ingest.js) must handle
 * int64 chunk_id parquet columns. hyparquet returns int64 as BigInt, which
 * throws at JSON.stringify in the Qdrant upsert body ("Do not know how to
 * serialize a BigInt") mid-ingest after ensureCollection() — partial state.
 *
 * Desktop copy was fixed in PR #128 (see pack_ingest_desktop_bigint.test.js).
 * This pins the same boundary for the sidecar copy.
 *
 * Harness: stubbed global.fetch (Qdrant) + child_process spawnSync primed so
 * untar "extracts" a staged fixture pack. No network, no real tar/zstd.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const PACK_INGEST = path.resolve(__dirname, '..', 'src', 'pack_ingest.js')
const PARQUET_INT64_FIXTURE = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-int64-desktop.parquet')
const QDRANT_URL = 'http://stub-qdrant:16399'
const COLLECTION = 'legal_chunks_local_test'
const HYPARQUET_PRESENT = fs.existsSync(path.join(__dirname, '..', 'node_modules', 'hyparquet', 'package.json'))

let stagedPackDir = null

function stagedEntries(dir, rel = '') {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push({ name: r, dir: true, size: 0 }, ...stagedEntries(path.join(dir, e.name), r))
    else out.push({ name: r, dir: false, size: fs.statSync(path.join(dir, e.name)).size })
  }
  return out
}

// tar is faked, so it must answer every call untar now makes: listing (-t/-tv),
// one member to stdout (-xO) and extraction (-x ... -C).
function fakeSpawnSync(cmd, args) {
  if (cmd !== 'tar') return { status: 1 }
  const entries = stagedPackDir ? stagedEntries(stagedPackDir) : []
  if (args.includes('-tf') || args.includes('-tvf')) {
    const verbose = args.includes('-tvf')
    const text = entries.map((e) => (verbose ? `${e.dir ? 'd' : '-'}rw-r--r-- pod/pod ${e.size} 2026-12-17 00:00 ${e.name}` : e.name)).join('\n')
    return { status: 0, stdout: Buffer.from(text) }
  }
  if (args.includes('-xOf')) {
    const p = stagedPackDir && path.join(stagedPackDir, args[args.indexOf('-xOf') + 2])
    if (!p || !fs.existsSync(p)) return { status: 2, stderr: Buffer.from('not found') }
    return { status: 0, stdout: fs.readFileSync(p) }
  }
  if (args[3] !== '-C') return { status: 1 }
  const dest = args[4]
  fs.mkdirSync(dest, { recursive: true })
  if (stagedPackDir) fs.cpSync(stagedPackDir, dest, { recursive: true })
  return { status: 0 }
}

function loadPackIngest(t) {
  const env = {
    LEXVAULT_LOCAL_QDRANT_URL: QDRANT_URL,
    LEXVAULT_LOCAL_COLLECTION: COLLECTION,
    LEXVAULT_PUBLIC_KEY_PEM: undefined,
    LEXVAULT_ALLOW_UNSIGNED_PACKS: '1', // explicit dev opt-in for tests that don't exercise signature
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
    delete require.cache[PACK_INGEST]
    mod = require(PACK_INGEST)
  } finally {
    delete require.cache[PACK_INGEST]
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

function stagePack(t, { files = {}, chunkCount = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-ingest-sidecar-'))
  t.after(() => {
    if (stagedPackDir === stage) stagedPackDir = null
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage, { recursive: true })
  const entries = {}
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content)
    fs.writeFileSync(path.join(stage, name), buf)
    entries[name] = { size: buf.length, sha256: sha256(buf) }
  }
  const m = {
    format_version: 1,
    vector_dim: 1024,
    jurisdiction: 'DE',
    pack_version: '2026.1',
    chunk_count: chunkCount,
    files: entries,
  }
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(m))
  const packPath = path.join(root, 'DE-2026.1.lvpack')
  fs.writeFileSync(packPath, 'fake-pack-bytes')
  stagedPackDir = stage
  return { root, stage, manifest: m, packPath, workDir: path.join(root, 'work') }
}

test('sidecar pack_ingest upserts int64 chunk_ids (hyparquet BigInt) as JSON-safe string ids', { skip: !HYPARQUET_PRESENT }, async (t) => {
  const sparse = [
    { indices: [7], values: [1.5] },
    { indices: [], values: [] },
    { indices: [], values: [] },
  ]
  const s = stagePack(t, {
    files: {
      'dense.bin': Buffer.concat([Buffer.alloc(128, 0xff), Buffer.alloc(128), Buffer.alloc(128)]),
      'sparse.bin': sparseBuf(sparse),
      'chunks.parquet': fs.readFileSync(PARQUET_INT64_FIXTURE),
    },
    chunkCount: 3,
  })
  const mod = loadPackIngest(t)
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET'
      ? { status: 200, body: {} }
      : { status: 200, body: { result: { operation_id: 'op-int64-sidecar' } } })
  const emitted = []
  const ret = await quiet(() => mod.ingestPack(s.packPath, {
    workDir: s.workDir,
    emit: (e) => emitted.push(e),
  }))
  assert.deepEqual(ret, { jurisdiction: 'DE', pack_version: '2026.1', chunk_count: 3 })

  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [
    `GET ${QDRANT_URL}/collections/${COLLECTION}`,
    `PUT ${QDRANT_URL}/collections/${COLLECTION}/points?wait=false`,
  ])
  const points = calls[1].body.points
  assert.equal(points.length, 3)
  // Same shapes string ids produce (PR #128): safe integers become numeric
  // point ids; 9007199254740993 > Number.MAX_SAFE_INTEGER takes the existing
  // md5-UUID fallback. Payload ids keep their full decimal text.
  assert.deepEqual(points.map(p => p.id), [
    42,
    0,
    '322d1e02-970a-2dea-af67-1adaf4e026c7', // md5("9007199254740993")
  ])
  assert.deepEqual(points.map(p => p.payload.chunk_id), ['42', '0', '9007199254740993'])
  // Regression: upsert body must be JSON-serializable (BigInt would throw
  // "Do not know how to serialize a BigInt" before this point is reached).
  assert.equal(typeof calls[1].body, 'object')
})
