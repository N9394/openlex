"use strict"

// Parity audit for the two shipped copies of pack_ingest (task 919cc64dc32d):
//   sidecar/src/pack_ingest.js                      (loaded by packstore.js)
//   desktop/electron/sidecars/pack_ingest.js        (loaded by pack-fetcher.js)
// On main 312fe77 the files differed only by a trailing sync-note comment in
// the sidecar copy (fresh diff this cycle); every security-relevant path —
// manifest/sha256/size gates (verifyFiles), Ed25519 signature verify
// (verifySignature), argv-only untar — was byte-identical. Sync between the
// copies is manual (c82d429 landed the BigInt fix sidecar-only; 330d664
// synced the desktop copy afterwards), so this file pins parity two ways:
//   1. byte-parity: the two files must be identical, full stop;
//   2. shared behaviour: the security-path scenarios below run against BOTH
//      copies through the real ingestPack entry point (stubbed fetch for
//      Qdrant, stubbed child_process spawnSync for untar, staged pack dirs).
// Harness adapted from pack_ingest.test.js. Pinned after the B-on-A pack
// signing merge (#214): default is fail-closed with the pinned trust root;
// env keys/unsigned ingest require the explicit LEXVAULT_ALLOW_UNSIGNED_PACKS=1
// dev opt-in; archive operands are relative to their directory (#210).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const COPIES = [
  { label: 'sidecar', file: require.resolve('../src/pack_ingest') },
  { label: 'desktop', file: require.resolve(path.join(__dirname, '..', '..', 'desktop', 'electron', 'sidecars', 'pack_ingest.js')) },
]
const QDRANT_URL = 'http://stub-qdrant:16399'
const COLLECTION = 'legal_chunks_local_test'

test('pack_ingest copies are byte-identical (sidecar/src vs desktop/electron/sidecars)', () => {
  const [a, b] = COPIES.map(c => fs.readFileSync(c.file))
  assert.ok(a.equals(b), `pack_ingest copies diverged (${a.length} vs ${b.length} bytes) — sync sidecar/src/pack_ingest.js with desktop/electron/sidecars/pack_ingest.js`)
})

let stagedDir = null
let spawnCalls = []
// 'ok' = first tar extracts; 'failAll' = every route fails; 'fallbackOk' =
// tar --zstd fails, zstd -d + tar succeed (the untar fallback route).
let tarBehaviour = 'ok'
let tarCalls = 0

function stagedEntries(dir, rel = '') {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push({ name: r, dir: true, size: 0 }, ...stagedEntries(path.join(dir, e.name), r))
    else out.push({ name: r, dir: false, size: fs.statSync(path.join(dir, e.name)).size })
  }
  return out
}

function fakeSpawnSync(cmd, args, opts) {
  spawnCalls.push({ cmd, args, opts })
  if (tarBehaviour === 'failAll') return { status: 1 }
  if (cmd !== 'tar') return tarBehaviour === 'fallbackOk' && cmd === 'zstd' ? { status: 0 } : { status: 1 }
  // tar is faked, so it must answer every call untar makes: listing (-t/-tv),
  // one member to stdout (-xO) and extraction (-x ... -C).
  const entries = stagedDir ? stagedEntries(stagedDir) : []
  if (args.includes('-tf') || args.includes('-tvf')) {
    const verbose = args.includes('-tvf')
    const text = entries.map((e) => (verbose ? `${e.dir ? 'd' : '-'}rw-r--r-- pod/pod ${e.size} 2026-12-17 00:00 ${e.name}` : e.name)).join('\n')
    return { status: 0, stdout: Buffer.from(text) }
  }
  if (args.includes('-xOf')) {
    const p = stagedDir && path.join(stagedDir, args[args.indexOf('-xOf') + 2])
    if (!p || !fs.existsSync(p)) return { status: 2, stderr: Buffer.from('not found') }
    return { status: 0, stdout: fs.readFileSync(p) }
  }
  tarCalls++
  if (tarBehaviour === 'fallbackOk' && tarCalls === 1) return { status: 1 }
  const ci = args.indexOf('-C')
  // Fallback tar extracts from its cwd (destDir) with a relative archive operand.
  const dest = ci !== -1 ? args[ci + 1] : (args[0] === '-xf' && opts && opts.cwd) ? opts.cwd : null
  if (!dest) return { status: 1 }
  fs.mkdirSync(dest, { recursive: true })
  if (stagedDir) fs.cpSync(stagedDir, dest, { recursive: true })
  return { status: 0 }
}

// Fresh-require the given copy with the child_process stub primed and env
// applied (the module captures Qdrant URL/collection/public key at load).
function loadPackIngest(copyFile, envPatch = {}) {
  const env = {
    LEXVAULT_LOCAL_QDRANT_URL: QDRANT_URL,
    LEXVAULT_LOCAL_COLLECTION: COLLECTION,
    LEXVAULT_PUBLIC_KEY_PEM: undefined,
    LEXVAULT_ALLOW_UNSIGNED_PACKS: '1', // explicit dev opt-in for tests that don't exercise signatures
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
    delete require.cache[copyFile]
    mod = require(copyFile)
  } finally {
    delete require.cache[copyFile]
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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function stagePack(t, { files = {}, chunkCount = 0, manifest = {}, manifestFiles = {}, missingFiles = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-parity-'))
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
  spawnCalls = []
  tarBehaviour = 'ok'
  tarCalls = 0
  return { root, stage, manifest: m, packPath, workDir: path.join(root, 'work') }
}

function signaturePayload(manifest) {
  return Object.keys(manifest.files).sort()
    .map(name => `${name}\0${manifest.files[name].sha256}`)
    .join('\n')
}

for (const copy of COPIES) {
  const L = copy.label

  test(`${L}: checksum-mismatched file is refused before any HTTP`, async (t) => {
    const s = stagePack(t, {
      files: { 'dense.bin': Buffer.from('abc') },
      manifestFiles: { 'dense.bin': { sha256: '0'.repeat(64) } },
    })
    const mod = loadPackIngest(copy.file)
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /dense\.bin checksum mismatch/
    )
    assert.equal(calls.length, 0)
  })

  test(`${L}: size-mismatched file is refused before any HTTP`, async (t) => {
    const s = stagePack(t, {
      files: { 'dense.bin': Buffer.from('abc') },
      manifestFiles: { 'dense.bin': { size: 4 } },
    })
    const mod = loadPackIngest(copy.file)
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /dense\.bin size mismatch \(3 vs 4\)/
    )
    assert.equal(calls.length, 0)
  })

  test(`${L}: invalid signature is refused when a key is configured`, async (t) => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' })
    const s = stagePack(t, { files: { 'dummy.txt': 'hello' } })
    fs.writeFileSync(path.join(s.stage, 'signature.ed25519'), Buffer.alloc(64, 7))
    const mod = loadPackIngest(copy.file, { LEXVAULT_PUBLIC_KEY_PEM: pem })
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /signature did NOT verify — refusing to ingest/
    )
    assert.equal(calls.length, 0)
  })

  test(`${L}: missing signature file is refused when a key is configured`, async (t) => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' })
    const s = stagePack(t, { files: { 'dummy.txt': 'hello' } })
    const mod = loadPackIngest(copy.file, { LEXVAULT_PUBLIC_KEY_PEM: pem })
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /missing signature\.ed25519/
    )
    assert.equal(calls.length, 0)
  })

  test(`${L}: valid signature is admitted past verification (ENOENT dense.bin discriminator)`, async (t) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' })
    const s = stagePack(t, { files: { 'zeta.txt': 'hello', 'alpha.txt': 'world' } })
    const sig = crypto.sign(null, Buffer.from(signaturePayload(s.manifest), 'utf8'), privateKey)
    fs.writeFileSync(path.join(s.stage, 'signature.ed25519'), sig)
    const mod = loadPackIngest(copy.file, { LEXVAULT_PUBLIC_KEY_PEM: pem })
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      (err) => err.code === 'ENOENT' && /dense\.bin/.test(err.message)
    )
    assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`GET ${QDRANT_URL}/collections/${COLLECTION}`])
  })

  test(`${L}: dev opt-in with no key skips signature verify (explicit unsigned dev path)`, async (t) => {
    const s = stagePack(t, { files: { 'dummy.txt': 'hello' } })
    const mod = loadPackIngest(copy.file)
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    // No signature.ed25519 staged, no key and explicit LEXVAULT_ALLOW_UNSIGNED_PACKS=1:
    // the dev-only unsigned path proceeds past the signature gate to the
    // collection probe, then the later dense.bin gate fails.
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      (err) => err.code === 'ENOENT' && /dense\.bin/.test(err.message)
    )
    assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`GET ${QDRANT_URL}/collections/${COLLECTION}`])
  })

  test(`${L}: extraction failure is refused before any HTTP`, async (t) => {
    const s = stagePack(t, {})
    tarBehaviour = 'failAll'
    t.after(() => { tarBehaviour = 'ok' })
    const mod = loadPackIngest(copy.file)
    const calls = stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /failed to extract .*\(no zstd or tar in PATH\?\)/
    )
    assert.equal(calls.length, 0)
  })

  test(`${L}: untar is argv-only (no shell, pack path is a single argv entry)`, async (t) => {
    const s = stagePack(t, { files: { 'dense.bin': Buffer.from('abc') } })
    const mod = loadPackIngest(copy.file)
    stubFetch(t, () => ({ status: 200, body: {} }))
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /dense\.bin size mismatch \(got 3, expected 0\)/
    )
    assert.ok(spawnCalls.length >= 1, 'untar must invoke tar via spawnSync')
    const first = spawnCalls.find((c) => c.cmd === 'tar' && c.args.includes('-xf'))
    assert.equal(first.cmd, 'tar')
    assert.ok(Array.isArray(first.args), 'tar args must be an argv array')
    const relPack = './' + path.basename(s.packPath)
    assert.deepEqual(first.args, ['--zstd', '-xf', relPack, '-C', s.workDir])
    assert.equal(first.opts.cwd, path.dirname(s.packPath), 'archive operand is relative to its directory')
    assert.ok(!first.opts || !first.opts.shell, 'no shell option may be passed')
  })

  test(`${L}: untar fallback (zstd -d then tar) is argv-only with end-of-options guard`, async (t) => {
    const s = stagePack(t, { files: { 'dense.bin': Buffer.from('abc') } })
    tarBehaviour = 'fallbackOk'
    t.after(() => { tarBehaviour = 'ok' })
    const mod = loadPackIngest(copy.file)
    stubFetch(t, () => ({ status: 200, body: {} }))
    // Fallback extraction succeeds, so ingest proceeds to the dense.bin
    // size gate (3 bytes staged vs chunk_count 0) — proving extraction ran.
    await assert.rejects(
      quiet(() => mod.ingestPack(s.packPath, { workDir: s.workDir })),
      /dense\.bin size mismatch \(got 3, expected 0\)/
    )
    for (const c of spawnCalls) {
      assert.ok(Array.isArray(c.args), `${c.cmd} args must be an argv array`)
      assert.ok(!c.opts || !c.opts.shell, `${c.cmd} must not be spawned through a shell`)
    }
    const relPack = './' + path.basename(s.packPath)
    const extract1 = spawnCalls.find((c) => c.cmd === 'tar' && c.args.includes('-xf'))
    assert.deepEqual(extract1.args, ['--zstd', '-xf', relPack, '-C', s.workDir])
    assert.equal(extract1.opts.cwd, path.dirname(s.packPath))
    const zstdCall = spawnCalls.find((c) => c.cmd === 'zstd')
    assert.equal(zstdCall.args[0], '-d')
    assert.equal(zstdCall.opts.cwd, path.dirname(s.packPath))
    const dd = zstdCall.args.indexOf('--')
    const pi = zstdCall.args.indexOf(relPack)
    assert.ok(dd !== -1 && pi !== -1 && dd < pi, 'zstd must get -- before the relative pack operand (end-of-options)')
    const extract2 = spawnCalls.filter((c) => c.cmd === 'tar' && c.args[0] === '-xf').pop()
    assert.deepEqual(extract2.args, ['-xf', './.openlex-pack.tar'])
    assert.equal(extract2.opts.cwd, s.workDir, 'fallback tar extracts relative to destDir')
  })
}
