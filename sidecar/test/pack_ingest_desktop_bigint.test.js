"use strict"

/**
 * Regression test for the DESKTOP copy of pack_ingest
 * (desktop/electron/sidecars/pack_ingest.js): an int64 `chunk_id` parquet
 * column makes hyparquet return BigInt, which throws at JSON.stringify in
 * the Qdrant upsert body ("Do not know how to serialize a BigInt") —
 * mid-ingest, after ensureCollection(). The sidecar copy was fixed in
 * PR #128; this pins the same normalisation in the desktop copy (the two
 * files are kept in sync by hand — see the NOTE at the end of
 * sidecar/src/pack_ingest.js).
 *
 * Why a staged copy: the desktop copy loads hyparquet with a dynamic
 * import(), which resolves node_modules upward from the desktop file's own
 * location. The CI test job installs only the sidecar deps (desktop/electron
 * deps are not installed there), so loading the desktop file in place would
 * fail CI with ERR_MODULE_NOT_FOUND for the wrong reason. This test therefore
 * stages a fresh byte copy of the desktop file under sidecar/test/ (removed
 * after the run), where sidecar/node_modules provides hyparquet. The copy is
 * refreshed from the real file on every run and byte-equality is asserted,
 * so the assertions always exercise the current desktop bytes.
 *
 * Harness adapted from the sidecar pack_ingest tests (PR #123/#128): stubbed
 * global.fetch (Qdrant) + child_process spawnSync primed so untar "extracts"
 * a staged fixture pack. No network, no real tar/zstd.
 *
 * Fixture: chunks-int64-desktop.parquet (pyarrow int64 chunk_id 42/0/
 * 9007199254740993, other columns strings, uncompressed; regenerate with
 * pa.array([...], pa.int64()) + pq.write_table(..., compression=None) —
 * byte-exactness not required, stagePack hashes actual bytes). The reader
 * exercised is sidecar's installed hyparquet; desktop/electron pins an
 * older hyparquet — the fix is a typeof-guarded loop, version-independent,
 * and the BigInt return for int64 columns is documented hyparquet behaviour.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const DESKTOP_PACK_INGEST = path.resolve(__dirname, '..', '..', 'desktop', 'electron', 'sidecars', 'pack_ingest.js')
const PARQUET_INT64_FIXTURE = path.join(__dirname, 'fixtures', 'pack_ingest', 'chunks-int64-desktop.parquet')
const QDRANT_URL = 'http://stub-qdrant:16399'
const COLLECTION = 'legal_chunks_local_test'
const HYPARQUET_PRESENT = fs.existsSync(path.join(__dirname, '..', 'node_modules', 'hyparquet', 'package.json'))

let stagedModuleDir = null
let stagedModulePath = null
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

// Fresh-require the staged desktop copy with the child_process stub primed
// (the module destructures spawnSync at load) and env applied; env and the
// require cache are restored after, like the sidecar pack_ingest harness.
function loadDesktopPackIngest(t) {
  if (!stagedModulePath) {
    const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-desktop-pack-'))
    stagedModuleDir = dir
    // Register cleanup before the copy so a failed copy cannot leak the dir.
    t.after(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* gone */ }
      if (stagedModuleDir === dir) stagedModuleDir = null
      stagedModulePath = null
    })
    const stagedPath = path.join(dir, 'pack_ingest.js')
    fs.copyFileSync(DESKTOP_PACK_INGEST, stagedPath)
    stagedModulePath = stagedPath
  }
  // The staged bytes must be exactly the current desktop file.
  assert.deepEqual(fs.readFileSync(stagedModulePath), fs.readFileSync(DESKTOP_PACK_INGEST))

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
    delete require.cache[stagedModulePath]
    mod = require(stagedModulePath)
  } finally {
    delete require.cache[stagedModulePath]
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-ingest-desktop-'))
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

test('desktop pack_ingest upserts int64 chunk_ids (hyparquet BigInt) as JSON-safe string ids', { skip: !HYPARQUET_PRESENT }, async (t) => {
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
  const mod = loadDesktopPackIngest(t)
  const calls = stubFetch(t, (url, init) =>
    init.method === 'GET'
      ? { status: 200, body: {} }
      : { status: 200, body: { result: { operation_id: 'op-int64-desktop' } } })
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
  assert.deepEqual(points.map(p => p.payload.content), ['alpha int64', 'bravo int64', 'charlie int64'])
  assert.ok(points.every(p => typeof p.payload.chunk_id === 'string'))
  // The fetch stub JSON.parse()s request bodies, so reaching it proves the
  // upsert body was JSON-safe: qdrant() stringifies before calling fetch —
  // that is where the pre-fix BigInt throw happened.
  assert.doesNotThrow(() => JSON.stringify(points))
  assert.deepEqual(points[0].vector.sparse, { indices: [7], values: [1.5] })
  assert.ok(points[0].vector.dense.every(v => v === 1))
  assert.ok(points[1].vector.dense.every(v => v === -1))
  assert.deepEqual(emitted, [{
    kind: 'pack-ingest-progress', code: 'DE', version: '2026.1', inserted: 3, total: 3,
  }])
})
