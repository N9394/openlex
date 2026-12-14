"use strict"

// Direct tests for src/pack_ingest.js. Only ingestPack, deleteJurisdiction
// and dropStaleVersions are exported, so the pure logic inside (Qdrant id
// normalisation, manifest/sha256/signature gates, binary-vector unpacking,
// sparse-stream decoding, collection provisioning) is pinned through those
// entry points with three stubs, no network and no real tar/zstd:
//   - global.fetch is replaced per test (Qdrant is stubbed; calls recorded);
//   - child_process is primed in the require cache before a fresh load so
//     the module's destructured spawnSync "extracts" a staged fixture dir
//     (args only, exactly like untar's contract: status 0 = extracted);
//   - env (Qdrant URL/collection, public key) is set before each fresh
//     load because the module captures all three at require time.
// chunks.parquet rows come from test/fixtures/pack_ingest/ (see its README).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const PACK_INGEST_PATH = require.resolve('../src/pack_ingest')
const PARQUET_FIXTURE = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-string.parquet')
const PARQUET_MANY_FIXTURE = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-many.parquet')
const PARQUET_INT64_FIXTURE = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-int64.parquet')
const QDRANT_URL = 'http://stub-qdrant:16399'
const COLLECTION = 'legal_chunks_local_test'

let stagedDir = null
let spawnCalls = 0
let untarFails = false

function fakeSpawnSync(cmd, args) {
  spawnCalls++
  if (untarFails || cmd !== 'tar') return { status: 1 }
  if (args[3] !== '-C') return { status: 1 }
  const dest = args[4]
  fs.mkdirSync(dest, { recursive: true })
  if (stagedDir) fs.cpSync(stagedDir, dest, { recursive: true })
  return { status: 0 }
}

// Fresh-require pack_ingest with the child_process stub primed (the module
// destructures spawnSync at load) and env applied; both are restored after.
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
    // Evict the fresh load too: its closure holds the fake spawnSync and the
    // env constants from this load, so a later plain require must not
    // silently inherit either.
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

// Replace global.fetch; handler(url, init, callIndex) returns {status, body}
// (body object -> JSON text, string -> raw text) or throws for a network error.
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

// pack_ingest logs progress to the console; keep the TAP stream clean.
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

// Build a staged "extracted pack" dir and point the fake untar at it.
// files: { name: Buffer|string } written into the stage; the manifest lists
// each with its real size/sha256 unless overridden in manifestFiles (or
// listed but never written, via missingFiles). Returns paths for the test.
function stagePack(t, { files = {}, chunkCount = 0, manifest = {}, manifestFiles = {}, missingFiles = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-ingest-'))
  t.after(() => {
    if (stagedDir === stage) stagedDir = null
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage, { recursive: true })
  const entries = {}
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content)
    fs.writeFileSync(path.join(stage, name), buf)
    entries[name] = { size: buf.length, sha256: sha256(buf), ...(manifestFiles[name] || {}) }
  }
  for (const name of missingFiles) {
    entries[name] = { size: 4, sha256: 'f'.repeat(64), ...(manifestFiles[name] || {}) }
  }
  const m = {
    format_version: 1,
    vector_dim: 1024,
    jurisdiction: 'DE',
    pack_version: '2026.1',
    chunk_count: chunkCount,
    files: entries,
    ...manifest,
  }
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(m))
  const packPath = path.join(root, 'DE-2026.1.lvpack')
  fs.writeFileSync(packPath, 'fake-pack-bytes')
  stagedDir = stage
  spawnCalls = 0
  return {
    root,
    stage,
    manifest: m,
    packPath,
    workDir: path.join(root, 'work'),
    archiveDir: path.join(root, 'archive'),
    directoriesDir: path.join(root, 'directories'),
  }
}

function signaturePayload(manifest) {
  return Object.keys(manifest.files).sort()
    .map(name => `${name}\0${manifest.files[name].sha256}`)
    .join('\n')
}

test('ingestPack refuses a missing pack file before any extraction or HTTP', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-ingest-missing-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  stagedDir = null
  untarFails = false
  spawnCalls = 0
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  const missing = path.join(root, 'nope.lvpack')
  // Exact-message compare, not a RegExp: a tmpdir path contains backslashes
  // on Windows, which a RegExp built from it would misinterpret as escapes.
  await assert.rejects(
    quiet(() => mod.ingestPack(missing)),
    (err) => err.message === `no pack at ${missing}`
  )
  assert.equal(calls.length, 0)
  assert.equal(spawnCalls, 0)
})

test('ingestPack refuses a pack when no extraction route works', async (t) => {
  untarFails = true
  t.after(() => { untarFails = false })
  const s = stagePack(t, {})
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /failed to extract .*\(no zstd or tar in PATH\?\)/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack rejects unsupported manifest format_version', async (t) => {
  const s = stagePack(t, { manifest: { format_version: 2 } })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /unsupported pack format 2/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack rejects unexpected manifest vector_dim', async (t) => {
  const s = stagePack(t, { manifest: { vector_dim: 512 } })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /unexpected vector dim 512/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack rejects a pack missing a manifest-listed file', async (t) => {
  const s = stagePack(t, { missingFiles: ['dense.bin'] })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /missing dense\.bin from pack/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack rejects a size-mismatched file', async (t) => {
  const s = stagePack(t, {
    files: { 'dense.bin': Buffer.from('abc') },
    manifestFiles: { 'dense.bin': { size: 4 } },
  })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /dense\.bin size mismatch \(3 vs 4\)/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack rejects a checksum-mismatched file', async (t) => {
  const s = stagePack(t, {
    files: { 'dense.bin': Buffer.from('abc') },
    manifestFiles: { 'dense.bin': { sha256: '0'.repeat(64) } },
  })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /dense\.bin checksum mismatch/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack refuses a pack whose signature does not verify', async (t) => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519')
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  const s = stagePack(t, { files: { 'dummy.txt': 'hello' } })
  fs.writeFileSync(path.join(s.stage, 'signature.ed25519'), Buffer.alloc(64, 7))
  const mod = loadPackIngest({ LEXVAULT_PUBLIC_KEY_PEM: pem })
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /signature did NOT verify — refusing to ingest/
  )
  assert.equal(calls.length, 0)
})

test('ingestPack accepts a valid signature over the sorted name+NUL+sha256 payload', async (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  // Two files, inserted out of alphabetical order: the signed payload must
  // sort names and join with '\n' or this signature will not verify.
  const s = stagePack(t, { files: { 'zeta.txt': 'hello', 'alpha.txt': 'world' } })
  const sig = crypto.sign(null, Buffer.from(signaturePayload(s.manifest), 'utf8'), privateKey)
  fs.writeFileSync(path.join(s.stage, 'signature.ed25519'), sig)
  const mod = loadPackIngest({ LEXVAULT_PUBLIC_KEY_PEM: pem })
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  // No dense.bin is staged: a passing signature check proceeds to the
  // collection probe and then fails ENOENT on dense.bin. (Acceptance is
  // pinned jointly with the bad-signature test above: a valid signature
  // that is ignored looks identical to one that verifies.)
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    (err) => err.code === 'ENOENT' && /dense\.bin/.test(err.message)
  )
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`GET ${QDRANT_URL}/collections/${COLLECTION}`])
})

test('ingestPack creates the collection (binary quantization + forced HNSW) when missing', async (t) => {
  const s = stagePack(t, { files: { 'dense.bin': Buffer.alloc(10) }, chunkCount: 3 })
  const mod = loadPackIngest()
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET' ? { status: 404, body: { error: 'not found' } } : { status: 200, body: {} })
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /dense\.bin size mismatch \(got 10, expected 384\)/
  )
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [
    `GET ${QDRANT_URL}/collections/${COLLECTION}`,
    `PUT ${QDRANT_URL}/collections/${COLLECTION}`,
    `PUT ${QDRANT_URL}/collections/${COLLECTION}/index`,
    `PATCH ${QDRANT_URL}/collections/${COLLECTION}`,
  ])
  assert.deepEqual(calls[1].body, {
    vectors: { dense: { size: 1024, distance: 'Cosine', on_disk: true } },
    sparse_vectors: { sparse: {} },
    quantization_config: { binary: { always_ram: true } },
    optimizers_config: { default_segment_number: 4, indexing_threshold: 1000 },
  })
  assert.deepEqual(calls[2].body, { field_name: 'jurisdiction', field_schema: 'keyword' })
  assert.deepEqual(calls[3].body, { optimizers_config: { default_segment_number: 4, indexing_threshold: 1000 } })
})

test('ingestPack does not recreate an existing collection', async (t) => {
  const s = stagePack(t, { files: { 'dense.bin': Buffer.alloc(10) }, chunkCount: 3 })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /dense\.bin size mismatch \(got 10, expected 384\)/
  )
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`GET ${QDRANT_URL}/collections/${COLLECTION}`])
})

test('ingestPack rejects a truncated sparse.bin during the offset scan', async (t) => {
  const s = stagePack(t, {
    files: { 'dense.bin': Buffer.alloc(128), 'sparse.bin': Buffer.alloc(2) },
    chunkCount: 1,
  })
  const mod = loadPackIngest()
  stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /sparse\.bin truncated at row 0/
  )
})

test('ingestPack rejects a parquet row count that disagrees with the manifest', async (t) => {
  const s = stagePack(t, {
    files: {
      'dense.bin': Buffer.alloc(5 * 128),
      'sparse.bin': sparseBuf([{ indices: [], values: [] }, { indices: [], values: [] },
        { indices: [], values: [] }, { indices: [], values: [] }, { indices: [], values: [] }]),
      'chunks.parquet': fs.readFileSync(PARQUET_FIXTURE),
    },
    chunkCount: 5,
  })
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: {} }))
  await assert.rejects(
    quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
    /parquet rows 4 != manifest count 5/
  )
  assert.equal(calls.length, 1) // collection probe only; nothing upserted
})

test('deleteJurisdiction deletes points filtered by jurisdiction', async (t) => {
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: { result: {} } }))
  const ret = await quiet(() => mod.deleteJurisdiction('FR'))
  assert.equal(ret, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, `${QDRANT_URL}/collections/${COLLECTION}/points/delete`)
  assert.deepEqual(calls[0].body, {
    filter: { must: [{ key: 'jurisdiction', match: { value: 'FR' } }] },
  })
})

test('dropStaleVersions deletes other versions and reports the operation', async (t) => {
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 200, body: { result: { operation_id: 'op-9' } } }))
  const ret = await quiet(() => mod.dropStaleVersions('DE', '2026.1'))
  assert.equal(ret, 1)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, `${QDRANT_URL}/collections/${COLLECTION}/points/delete`)
  assert.deepEqual(calls[0].body, {
    filter: {
      must: [{ key: 'jurisdiction', match: { value: 'DE' } }],
      must_not: [{ key: 'pack_version', match: { value: '2026.1' } }],
    },
    wait: true,
  })
})

test('dropStaleVersions returns 0 when Qdrant reports no operation_id', async (t) => {
  const mod = loadPackIngest()
  stubFetch(t, () => ({ status: 200, body: { result: {} } }))
  assert.equal(await quiet(() => mod.dropStaleVersions('DE', '2026.1')), 0)
})

test('dropStaleVersions returns 0 on a non-JSON response body', async (t) => {
  const mod = loadPackIngest()
  stubFetch(t, () => ({ status: 200, body: 'not json' }))
  assert.equal(await quiet(() => mod.dropStaleVersions('DE', '2026.1')), 0)
})

test('qdrant HTTP errors are raised immediately without retry', async (t) => {
  const mod = loadPackIngest()
  const calls = stubFetch(t, () => ({ status: 400, body: 'bad filter detail' }))
  await assert.rejects(
    quiet(() => mod.deleteJurisdiction('FR')),
    /qdrant POST \/collections\/legal_chunks_local_test\/points\/delete HTTP 400: bad filter detail/
  )
  assert.equal(calls.length, 1)
})

test('qdrant transient network failures are retried', async (t) => {
  const mod = loadPackIngest()
  const calls = stubFetch(t, (url, init, i) => {
    if (i === 0) throw new TypeError('fetch failed')
    return { status: 200, body: { result: {} } }
  })
  await quiet(() => mod.deleteJurisdiction('FR'))
  assert.equal(calls.length, 2)
})

test('ingestPack upserts unpacked points with normalised ids and preserves the caller workDir', async (t) => {
  const denseRow0 = Buffer.alloc(128, 0xff)
  const denseRow1 = Buffer.alloc(128, 0x00)
  const denseRow2 = Buffer.alloc(128, 0x00); denseRow2[0] = 0x80; denseRow2[1] = 0x01
  const denseRow3 = Buffer.alloc(128, 0xaa)
  const sparse = [
    { indices: [5, 900], values: [0.5, -2.25] },
    { indices: [], values: [] },
    { indices: [1], values: [3.5] },
    { indices: [2, 3, 4], values: [1, -1, 0.25] },
  ]
  const s = stagePack(t, {
    files: {
      'dense.bin': Buffer.concat([denseRow0, denseRow1, denseRow2, denseRow3]),
      'sparse.bin': sparseBuf(sparse),
      'chunks.parquet': fs.readFileSync(PARQUET_FIXTURE),
      'directory.sqlite': 'fake-sqlite-bytes',
    },
    chunkCount: 4,
  })
  const mod = loadPackIngest()
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET'
      ? { status: 200, body: {} }
      : { status: 200, body: { result: { operation_id: 'op-upsert' } } })
  const emitted = []
  const ret = await quiet(() => mod.ingestPack(s.packPath, {
    workDir: s.workDir,
    archiveDir: s.archiveDir,
    directoriesDir: s.directoriesDir,
    emit: (e) => emitted.push(e),
  }))
  assert.deepEqual(ret, { jurisdiction: 'DE', pack_version: '2026.1', chunk_count: 4 })

  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [
    `GET ${QDRANT_URL}/collections/${COLLECTION}`,
    `PUT ${QDRANT_URL}/collections/${COLLECTION}/points?wait=false`,
  ])
  const points = calls[1].body.points
  assert.equal(points.length, 4)
  // numeric string -> number; 32-hex (upper) -> dashed lowercase UUID;
  // other strings -> md5 dashed UUID; dashed UUID -> unchanged.
  assert.deepEqual(points.map(p => p.id), [
    42,
    '01234567-89ab-cdef-0123-456789abcdef',
    '5aa5c303-90ee-cdde-5b98-1d33b1a05b06',
    '123e4567-e89b-12d3-a456-426614174000',
  ])
  // Payloads come from the parquet rows (jurisdictions differ per row),
  // except pack_version, which comes from the manifest.
  assert.deepEqual(points.map(p => p.payload), [
    { chunk_id: '42', content: 'alpha text', source_name: 'src-a', source_type: 'caselaw', jurisdiction: 'DE', pack_version: '2026.1' },
    { chunk_id: '0123456789ABCDEF0123456789ABCDEF', content: 'bravo text', source_name: 'src-b', source_type: 'statute', jurisdiction: 'AT', pack_version: '2026.1' },
    { chunk_id: 'chunk-alpha-1', content: 'charlie text', source_name: 'src-c', source_type: 'caselaw', jurisdiction: 'DE', pack_version: '2026.1' },
    { chunk_id: '123e4567-e89b-12d3-a456-426614174000', content: 'delta text', source_name: 'src-d', source_type: 'statute', jurisdiction: 'FR', pack_version: '2026.1' },
  ])
  // dense.bin bits unpack MSB-first to {+1,-1} floats.
  assert.equal(points[0].vector.dense.length, 1024)
  assert.ok(points[0].vector.dense.every(v => v === 1))
  assert.ok(points[1].vector.dense.every(v => v === -1))
  const v2 = points[2].vector.dense
  assert.equal(v2[0], 1)   // 0x80, bit 7
  assert.equal(v2[7], -1)  // 0x80, bit 0
  assert.equal(v2[15], 1)  // 0x01, bit 0 of the second byte
  assert.equal(v2.filter(v => v === 1).length, 2)
  const v3 = points[3].vector.dense // 0xAA = 10101010
  assert.equal(v3[0], 1)
  assert.equal(v3[1], -1)
  assert.equal(v3.filter(v => v === 1).length, 512)
  // sparse stream decodes per row.
  assert.deepEqual(points[0].vector.sparse, { indices: [5, 900], values: [0.5, -2.25] })
  assert.deepEqual(points[1].vector.sparse, { indices: [], values: [] })
  assert.deepEqual(points[2].vector.sparse, { indices: [1], values: [3.5] })
  assert.deepEqual(points[3].vector.sparse, { indices: [2, 3, 4], values: [1, -1, 0.25] })
  assert.deepEqual(emitted, [{
    kind: 'pack-ingest-progress', code: 'DE', version: '2026.1', inserted: 4, total: 4,
  }])
  // Original pack archived; citation directory copied under the lowercased code.
  assert.equal(fs.readFileSync(path.join(s.archiveDir, 'DE-2026.1.lvpack'), 'utf8'), 'fake-pack-bytes')
  assert.equal(
    fs.readFileSync(path.join(s.directoriesDir, 'de-directory.sqlite'), 'utf8'),
    'fake-sqlite-bytes'
  )
  // Caller-supplied workDir is caller-owned: it must survive the ingest.
  assert.ok(fs.existsSync(path.join(s.workDir, 'manifest.json')))
})

test('ingestPack slices dense/sparse correctly across the 64-row batch boundary', async (t) => {
  const denseRows = Array.from({ length: 70 }, () => Buffer.alloc(128))
  denseRows[64][0] = 0xff
  denseRows[69].fill(0xff)
  const sparseRows = Array.from({ length: 70 }, () => ({ indices: [], values: [] }))
  sparseRows[64] = { indices: [64], values: [64.5] }
  sparseRows[69] = { indices: [69], values: [-0.5] }
  const s = stagePack(t, {
    files: {
      'dense.bin': Buffer.concat(denseRows),
      'sparse.bin': sparseBuf(sparseRows),
      'chunks.parquet': fs.readFileSync(PARQUET_MANY_FIXTURE),
    },
    chunkCount: 70,
  })
  const mod = loadPackIngest()
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET'
      ? { status: 200, body: {} }
      : { status: 200, body: { result: { operation_id: 'op-many' } } })
  const emitted = []
  const ret = await quiet(() => mod.ingestPack(s.packPath, {
    workDir: s.workDir,
    emit: (e) => emitted.push(e),
  }))
  assert.deepEqual(ret, { jurisdiction: 'DE', pack_version: '2026.1', chunk_count: 70 })
  const puts = calls.filter(c => c.method === 'PUT')
  assert.deepEqual(puts.map(c => c.body.points.length), [64, 6])
  const points = puts.flatMap(c => c.body.points)
  assert.equal(points.length, 70)
  assert.equal(points[0].id, '16ee3129-09a3-3e40-d7b6-a0b2bd29a6e6') // md5("chunk-0")
  assert.equal(points[64].id, 'c5cf1d23-bb95-4582-9f8f-aaaaced499c7') // md5("chunk-64")
  assert.equal(points[69].id, 'd01614f1-a675-0dd3-f388-f8dfc2cb06b4') // md5("chunk-69")
  assert.deepEqual(points[64].payload, {
    chunk_id: 'chunk-64', content: 'text 64', source_name: 'src-1',
    source_type: 'caselaw', jurisdiction: 'DE', pack_version: '2026.1',
  })
  assert.ok(points[63].vector.dense.every(v => v === -1))
  assert.equal(points[64].vector.dense[0], 1) // row 64 byte 0 is 0xff
  assert.equal(points[64].vector.dense[7], 1)
  assert.equal(points[64].vector.dense[8], -1) // row 64 byte 1 is 0x00
  assert.ok(points[69].vector.dense.every(v => v === 1))
  assert.deepEqual(points[64].vector.sparse, { indices: [64], values: [64.5] })
  assert.deepEqual(points[69].vector.sparse, { indices: [69], values: [-0.5] })
  assert.deepEqual(emitted, [{
    kind: 'pack-ingest-progress', code: 'DE', version: '2026.1', inserted: 70, total: 70,
  }])
})

test('ingestPack upserts int64 chunk_ids (hyparquet BigInt) as JSON-safe string ids', async (t) => {
  // Regression: a pack written with an int64 chunk_id column makes hyparquet
  // return BigInt values. The first upsert then threw "Do not know how to
  // serialize a BigInt" at JSON.stringify in qdrant() — after ensureCollection
  // had already run, so ingest died mid-flight with partial state. BigInt
  // chunk ids are normalised to decimal strings at the read boundary, so they
  // take exactly the path string ids take downstream.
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
  const mod = loadPackIngest()
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET'
      ? { status: 200, body: {} }
      : { status: 200, body: { result: { operation_id: 'op-int64' } } })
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
  // Same shapes string ids produce: safe-integer ids become numeric point
  // ids; 9007199254740993 > Number.MAX_SAFE_INTEGER, so — like the same id as
  // a string — it takes the deterministic md5-UUID fallback. Payload ids keep
  // their full decimal text.
  assert.deepEqual(points.map(p => p.id), [
    42,
    0,
    '322d1e02-970a-2dea-af67-1adaf4e026c7', // md5("9007199254740993")
  ])
  assert.deepEqual(points.map(p => p.payload.chunk_id), ['42', '0', '9007199254740993'])
  assert.deepEqual(points.map(p => p.payload.content), ['alpha int64', 'bravo int64', 'charlie int64'])
  assert.ok(points.every(p => typeof p.payload.chunk_id === 'string'))
  // The fetch stub JSON.parse()s request bodies, so reaching it proves the
  // upsert body was JSON-safe: qdrant() stringifies before calling fetch,
  // which is where the pre-fix BigInt throw happened. Pin JSON-safety here
  // too, so a future parsed-body matcher cannot mask a regression.
  assert.doesNotThrow(() => JSON.stringify(points))
  assert.deepEqual(points[0].vector.sparse, { indices: [7], values: [1.5] })
  assert.ok(points[0].vector.dense.every(v => v === 1))
  assert.deepEqual(emitted, [{
    kind: 'pack-ingest-progress', code: 'DE', version: '2026.1', inserted: 3, total: 3,
  }])
})
