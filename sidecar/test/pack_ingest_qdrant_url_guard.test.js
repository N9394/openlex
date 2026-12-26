"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const PACK_INGEST_PATH = require.resolve('../src/pack_ingest')

function load(envPatch = {}) {
  const env = {
    LEXVAULT_LOCAL_QDRANT_URL: undefined,
    LEXVAULT_LOCAL_COLLECTION: 'legal_chunks_local_test',
    LEXVAULT_PUBLIC_KEY_PEM: undefined,
    LEXVAULT_ALLOW_UNSIGNED_PACKS: '1',
    ...envPatch,
  }
  const saved = {}
  for (const k of Object.keys(env)) saved[k] = process.env[k]
  // prime child_process stub like pack_ingest.test.js does
  const cpKey = 'child_process'
  const hadCp = cpKey in require.cache
  const prevCp = require.cache[cpKey]
  let mod
  try {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    require.cache[cpKey] = { id: cpKey, filename: cpKey, loaded: true, exports: { spawnSync: () => ({ status: 1 }) } }
    delete require.cache[PACK_INGEST_PATH]
    mod = require('../src/pack_ingest')
  } finally {
    delete require.cache[PACK_INGEST_PATH]
    if (hadCp) require.cache[cpKey] = prevCp
    else delete require.cache[cpKey]
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return mod
}

test('resolveQdrantUrl: defaults to loopback when unset/empty/invalid', () => {
  const { resolveQdrantUrl, DEFAULT_QDRANT_LOCAL_URL } = load()
  for (const bad of [undefined, '', '   ', 'not-a-url', 'ftp://127.0.0.1:6333', 'file:///etc/passwd']) {
    assert.equal(resolveQdrantUrl(bad), DEFAULT_QDRANT_LOCAL_URL, String(bad))
  }
})

test('resolveQdrantUrl: rejects non-loopback hosts (SSRF surface)', () => {
  const { resolveQdrantUrl, DEFAULT_QDRANT_LOCAL_URL } = load()
  const blocked = [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/',
    'http://192.168.1.10:6333',
    'http://10.0.0.5:6333',
    'http://172.16.0.1:6333',
    'http://[fd00::1]:6333',
    'http://example.com:6333',
    'http://127.0.0.1@169.254.169.254/',
  ]
  for (const url of blocked) {
    assert.equal(resolveQdrantUrl(url), DEFAULT_QDRANT_LOCAL_URL, url)
  }
})

test('resolveQdrantUrl: allows loopback forms and maps 0.0.0.0 to 127.0.0.1', () => {
  const { resolveQdrantUrl } = load()
  assert.equal(resolveQdrantUrl('http://127.0.0.1:16333'), 'http://127.0.0.1:16333')
  assert.equal(resolveQdrantUrl('http://localhost:6333'), 'http://localhost:6333')
  assert.equal(resolveQdrantUrl('http://[::1]:6333'), 'http://[::1]:6333')
  assert.equal(resolveQdrantUrl('http://0.0.0.0:6333'), 'http://127.0.0.1:6333')
  assert.equal(resolveQdrantUrl('https://127.0.0.1:6333'), 'https://127.0.0.1:6333')
})

test('module load pins QDRANT_LOCAL_URL to default when env is private/metadata', () => {
  // Prove the captured module constant is safe even if env is hostile.
  const mod = load({ LEXVAULT_LOCAL_QDRANT_URL: 'http://169.254.169.254/latest/' })
  assert.equal(mod.QDRANT_LOCAL_URL, mod.DEFAULT_QDRANT_LOCAL_URL)
})

test('qdrant() does not follow redirects (redirect:error)', async (t) => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const calls = []
  const orig = global.fetch
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect })
    // Simulate a redirect being blocked by fetch when redirect:'error'.
    // We throw a redirect-shaped error to prove qdrant() passed redirect:'error'.
    // (qdrant() treats HTTP-shaped errors as non-retryable, which keeps this fast.)
    if (init.redirect === 'error') {
      throw new Error('HTTP 302 redirect blocked (redirect:error)')
    }
    return { ok: true, status: 200, text: async () => '{"result":"followed"}' }
  }
  t.after(() => { global.fetch = orig })

  // Load module and expose internal qdrant() for a direct probe.
  let src = fs.readFileSync(PACK_INGEST_PATH, 'utf8')
  if (!src.includes('module.exports.__qdrant')) src += '\nmodule.exports.__qdrant = qdrant;\n'
  const tmp = path.join(os.tmpdir(), 'pack_ingest_redirect_probe.js')
  fs.writeFileSync(tmp, src)
  const saved = {}
  const env = { LEXVAULT_LOCAL_QDRANT_URL: 'http://127.0.0.1:16399', LEXVAULT_LOCAL_COLLECTION: 'legal_chunks_local_test', LEXVAULT_ALLOW_UNSIGNED_PACKS: '1' }
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k] }
  const cpKey = 'child_process'
  const hadCp = cpKey in require.cache
  const prevCp = require.cache[cpKey]
  let mod
  try {
    require.cache[cpKey] = { id: cpKey, filename: cpKey, loaded: true, exports: { spawnSync: () => ({ status: 1 }) } }
    delete require.cache[tmp]
    mod = require(tmp)
  } finally {
    delete require.cache[tmp]
    if (hadCp) require.cache[cpKey] = prevCp; else delete require.cache[cpKey]
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }

  await assert.rejects(() => mod.__qdrant('GET', '/collections/test'), /redirect/)
  assert.ok(calls.length >= 1, 'fetch was called')
  for (const c of calls) assert.equal(c.redirect, 'error', 'redirect mode must be error')
  // No call went to any redirect target (only the original URL).
  assert.ok(calls.every((c) => c.url === 'http://127.0.0.1:16399/collections/test'))
})
