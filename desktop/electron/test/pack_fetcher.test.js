'use strict'
// Direct unit tests for desktop/electron/main/pack-fetcher.js.
//
// pack-fetcher orchestrates pack sync: for every jurisdiction entitlement
// it downloads the .lvpack from the license server (Range-resumable via a
// .part file), delegates ingest to ../sidecars/pack_ingest, records the
// result in <userData>/packs.json, and reaps superseded versions. The
// contract pinned here is that orchestration: fail-closed state handling
// (a failed download/ingest never advances packs.json), .part cleanup and
// retry-once semantics, idempotent up-to-date skip, stale-version reap,
// version resolution via the public /api/jurisdictions endpoint, and the
// single-flight lock. Integrity verification itself (hash/signature) is
// NOT in this module — it lives in pack_ingest.ingestPack, which is
// stubbed here; an ingest throw is the fail-closed signal this module
// reacts to, and that reaction is what these tests pin.
//
// Seams stubbed (all restored after the suite):
// - http.get / https.get: the module captures the http/https singletons
//   at load and looks up .get at call time, picking the lib by URL
//   protocol. Patched with a scriptable fake transport; no real network.
// - ../sidecars/pack_ingest: lazy-required inside syncPacks, so a fake is
//   pre-seeded into require.cache under its resolved filename before any
//   syncPacks call. No Qdrant, no real ingest.
// - fs: NOT stubbed — real temp dirs, because the .part/rename/state-file
//   behaviour on disk is part of the contract under test.
// - process.env.LEXVAULT_PUBLIC_KEY_PEM is set by the module per run and
//   restored afterwards.

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')

const { syncPacks, readState } = require('../main/pack-fetcher')

// ---------- pack_ingest fake (require-cache seam) ----------

const INGEST_PATH = require.resolve('../sidecars/pack_ingest')
let ingestImpl = async () => { throw new Error('ingestImpl not set by test') }
let dropImpl = async () => 0
const ingestCalls = []
const dropCalls = []
const fakeIngestModule = {
  ingestPack: async (dest, opts) => { ingestCalls.push([dest, opts]); return ingestImpl(dest, opts) },
  dropStaleVersions: async (code, version) => { dropCalls.push([code, version]); return dropImpl(code, version) },
  deleteJurisdiction: async () => {},
}
let savedIngestCacheEntry
let savedPemEnv

// ---------- http/https fake transport ----------

let httpCalls = []
let versionsRoute = null // (call) => route
let packRoute = null // (call) => route
// route: { status, headers, chunks } | { requestError } | { deferredRes }

function makeRes(route) {
  const res = route.deferredRes || Readable.from(route.chunks || [])
  res.statusCode = route.status === undefined ? 200 : route.status
  res.headers = route.headers || {}
  return res
}

function fakeGet(lib) {
  return (url, opts, cb) => {
    const call = { lib, url: String(url), opts }
    httpCalls.push(call)
    const { pathname } = new URL(call.url)
    const route = pathname.startsWith('/api/app/packs/') ? packRoute(call) : versionsRoute(call)
    const req = new EventEmitter()
    if (route.requestError) {
      queueMicrotask(() => req.emit('error', route.requestError))
      return req
    }
    cb(makeRes(route))
    return req
  }
}

let savedHttpGet
let savedHttpsGet

before(() => {
  savedIngestCacheEntry = require.cache[INGEST_PATH]
  require.cache[INGEST_PATH] = { id: INGEST_PATH, filename: INGEST_PATH, loaded: true, exports: fakeIngestModule }
  savedHttpGet = http.get
  savedHttpsGet = https.get
  http.get = fakeGet('http')
  https.get = fakeGet('https')
  savedPemEnv = process.env.LEXVAULT_PUBLIC_KEY_PEM
})

after(() => {
  if (savedIngestCacheEntry) require.cache[INGEST_PATH] = savedIngestCacheEntry
  else delete require.cache[INGEST_PATH]
  http.get = savedHttpGet
  https.get = savedHttpsGet
  if (savedPemEnv === undefined) delete process.env.LEXVAULT_PUBLIC_KEY_PEM
  else process.env.LEXVAULT_PUBLIC_KEY_PEM = savedPemEnv
})

beforeEach(() => {
  httpCalls = []
  ingestCalls.length = 0
  dropCalls.length = 0
  ingestImpl = async () => { throw new Error('ingestImpl not set by test') }
  dropImpl = async () => 0
  versionsRoute = () => ({ status: 200, chunks: [Buffer.from('{"jurisdictions":[]}')] })
  packRoute = () => ({ status: 200, headers: { 'content-length': '1' }, chunks: [Buffer.from('X')] })
})

// ---------- helpers ----------

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-fetcher-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return {
    root,
    packsDir: path.join(root, 'packs'),
    archiveDir: path.join(root, 'packs', 'archive'),
    stateFile: path.join(root, 'packs.json'),
  }
}

const AT_ENT = { type: 'jurisdiction', code: 'AT', version: '2026-04-01' }
const DEST_NAME = 'at-2026-04-01.lvpack'

function syncArgs(ws, overrides = {}) {
  const events = []
  const args = {
    license: { entitlements: [AT_ENT] },
    token: 'lv_live_test',
    server: 'http://127.0.0.1:9',
    packsDir: ws.packsDir,
    archiveDir: ws.archiveDir,
    stateFile: ws.stateFile,
    publicKeyPem: 'TEST-PEM',
    emit: (e) => events.push(e),
    ...overrides,
  }
  return { args, events }
}

function destOf(ws, name = DEST_NAME) {
  return path.join(ws.packsDir, name)
}

// ---------- readState ----------

test('readState: missing state file yields empty packs', (t) => {
  const ws = workspace(t)
  assert.deepEqual(readState(ws.stateFile), { packs: {} })
})

test('readState: corrupt JSON yields empty packs (fail-soft restart)', (t) => {
  const ws = workspace(t)
  fs.writeFileSync(ws.stateFile, '{not json')
  assert.deepEqual(readState(ws.stateFile), { packs: {} })
})

test('readState: valid JSON round-trips', (t) => {
  const ws = workspace(t)
  const state = { packs: { AT: { version: '2026-04-01', ingested_at: '2026-01-01T00:00:00.000Z', chunk_count: 9 } } }
  fs.writeFileSync(ws.stateFile, JSON.stringify(state))
  assert.deepEqual(readState(ws.stateFile), state)
})

// ---------- entitlement filtering / idempotent skip ----------

test('no jurisdiction entitlements: sync-complete no-op, zero HTTP', async (t) => {
  const ws = workspace(t)
  const { args, events } = syncArgs(ws, {
    license: { entitlements: [{ type: 'subscription', code: 'AT', version: '2026-04-01' }, { type: 'jurisdiction' }] },
  })
  const result = await syncPacks(args)
  assert.deepEqual(result, { synced: 0, skipped: 0 })
  assert.deepEqual(events, [{ kind: 'no-entitlements' }])
  assert.equal(httpCalls.length, 0)
  assert.equal(ingestCalls.length, 0)
})

test('up-to-date pack: pack-up-to-date skip, no HTTP, no ingest; PEM env still set', async (t) => {
  const ws = workspace(t)
  fs.writeFileSync(ws.stateFile, JSON.stringify({
    packs: { AT: { version: '2026-04-01', ingested_at: '2026-01-01T00:00:00.000Z', chunk_count: 9 } },
  }))
  const first = syncArgs(ws)
  const result = await syncPacks(first.args)
  assert.deepEqual(result, { synced: 0, skipped: 1, failed: 0 })
  assert.deepEqual(first.events.map((e) => e.kind), ['pack-up-to-date', 'sync-complete'])
  assert.deepEqual(first.events[0], { kind: 'pack-up-to-date', code: 'AT', version: '2026-04-01' })
  assert.equal(httpCalls.length, 0)
  assert.equal(ingestCalls.length, 0)
  // Module publishes the configured public key to the sidecar via env
  // before any ingest work, even on the all-up-to-date path.
  assert.equal(process.env.LEXVAULT_PUBLIC_KEY_PEM, 'TEST-PEM')

  const second = syncArgs(ws, { publicKeyPem: null })
  await syncPacks(second.args)
  assert.equal(process.env.LEXVAULT_PUBLIC_KEY_PEM, '')
})

// ---------- happy path ----------

test('happy path: downloads bytes, ingests, advances state, emits ordered events', async (t) => {
  const ws = workspace(t)
  packRoute = () => ({ status: 200, headers: { 'content-length': '9' }, chunks: [Buffer.from('PACKBYTES')] })
  let pemAtIngest
  ingestImpl = async () => {
    pemAtIngest = process.env.LEXVAULT_PUBLIC_KEY_PEM
    return { pack_version: '2026-04-01', chunk_count: 42 }
  }
  const { args, events } = syncArgs(ws)
  const result = await syncPacks(args)

  assert.deepEqual(result, { synced: 1, skipped: 0, failed: 0 })
  assert.equal(httpCalls.length, 1)
  assert.equal(httpCalls[0].lib, 'http')
  assert.equal(httpCalls[0].url, 'http://127.0.0.1:9/api/app/packs/AT/2026-04-01')
  assert.equal(httpCalls[0].opts.headers.Authorization, 'Bearer lv_live_test')
  assert.equal(httpCalls[0].opts.headers.Range, undefined)

  assert.equal(fs.readFileSync(destOf(ws), 'utf8'), 'PACKBYTES')
  assert.equal(fs.existsSync(destOf(ws) + '.part'), false)

  const state = readState(ws.stateFile)
  assert.equal(state.packs.AT.version, '2026-04-01')
  assert.equal(state.packs.AT.chunk_count, 42)
  assert.match(state.packs.AT.ingested_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

  assert.equal(pemAtIngest, 'TEST-PEM')
  assert.equal(ingestCalls.length, 1)
  assert.equal(ingestCalls[0][0], destOf(ws))
  assert.deepEqual(events.map((e) => e.kind), [
    'pack-download-start',
    'pack-download-progress',
    'pack-download-done',
    'pack-ingest-start',
    'pack-ingest-done',
    'sync-complete',
  ])
  assert.deepEqual(events[1], { kind: 'pack-download-progress', code: 'AT', version: '2026-04-01', pct: 100 })
  assert.deepEqual(events[events.length - 1], { kind: 'sync-complete', synced: 1, skipped: 0, failed: 0 })
})

test('version resolution: unpinned entitlements resolved via /api/jurisdictions (https)', async (t) => {
  const ws = workspace(t)
  versionsRoute = () => ({
    status: 200,
    chunks: [Buffer.from(JSON.stringify({
      jurisdictions: [
        { code: 'AT', current_pack_version: '2026-05-01' },
        { code: 'DE' },
        { current_pack_version: '2026-01-01' },
        { code: 'FR', current_pack_version: '2026-03-01' },
      ],
    }))],
  })
  ingestImpl = async (dest) => ({
    pack_version: path.basename(dest).match(/^[a-z]+-(.*)\.lvpack$/)[1],
    chunk_count: 1,
  })
  const { args } = syncArgs(ws, {
    server: 'https://license.example',
    license: {
      entitlements: [
        { type: 'jurisdiction', code: 'AT' },
        { type: 'jurisdiction', code: 'FR' },
        { type: 'jurisdiction', code: 'ES' },
      ],
    },
  })
  const result = await syncPacks(args)

  assert.deepEqual(result, { synced: 2, skipped: 0, failed: 0 })
  assert.equal(httpCalls[0].lib, 'https')
  assert.equal(httpCalls[0].url, 'https://license.example/api/jurisdictions')
  assert.equal(httpCalls[0].opts.headers['User-Agent'], 'OpenLex-PackFetcher/1')
  const packUrls = httpCalls.slice(1).map((c) => c.url)
  assert.deepEqual(packUrls.sort(), [
    'https://license.example/api/app/packs/AT/2026-05-01',
    'https://license.example/api/app/packs/FR/2026-03-01',
  ])
  const state = readState(ws.stateFile)
  assert.equal(state.packs.AT.version, '2026-05-01')
  assert.equal(state.packs.FR.version, '2026-03-01')
  assert.equal(state.packs.ES, undefined)
})

// ---------- download resume / restart / short-circuits ----------

test('Range resume: partial .part sends Range header, 206 appends to dest', async (t) => {
  const ws = workspace(t)
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.writeFileSync(destOf(ws) + '.part', 'PACK')
  packRoute = () => ({ status: 206, headers: { 'content-length': '5' }, chunks: [Buffer.from('BYTES')] })
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 1 })
  const { args } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.equal(result.synced, 1)
  assert.equal(httpCalls[0].opts.headers.Range, 'bytes=4-')
  assert.equal(fs.readFileSync(destOf(ws), 'utf8'), 'PACKBYTES')
})

test('Range answered with 200: stale .part discarded, dest is the full body only', async (t) => {
  const ws = workspace(t)
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.writeFileSync(destOf(ws) + '.part', 'OLDPART!')
  packRoute = () => ({ status: 200, headers: { 'content-length': '8' }, chunks: [Buffer.from('FULLBODY')] })
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 1 })
  const { args } = syncArgs(ws)
  await syncPacks(args)
  assert.equal(httpCalls[0].opts.headers.Range, 'bytes=8-')
  assert.equal(fs.readFileSync(destOf(ws), 'utf8'), 'FULLBODY')
})

test('416 on resume: treated as already-installed, ingest proceeds, .part left in place', async (t) => {
  const ws = workspace(t)
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.writeFileSync(destOf(ws) + '.part', 'PACK')
  packRoute = () => ({ status: 416, chunks: [] })
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 1 })
  const { args } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.equal(result.synced, 1)
  assert.equal(ingestCalls.length, 1)
  assert.equal(ingestCalls[0][0], destOf(ws))
  // Current behaviour pinned as-is: the 416 short-circuit does not remove
  // the .part, so the next sync resumes against it again.
  assert.equal(fs.readFileSync(destOf(ws) + '.part', 'utf8'), 'PACK')
})

test('dest already on disk: download short-circuits (no HTTP), ingest still runs', async (t) => {
  const ws = workspace(t)
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.writeFileSync(destOf(ws), 'ALREADY')
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 1 })
  const { args } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.equal(result.synced, 1)
  assert.equal(httpCalls.length, 0)
  assert.equal(ingestCalls.length, 1)
  assert.equal(fs.readFileSync(destOf(ws), 'utf8'), 'ALREADY')
})

// ---------- fail-closed paths ----------

test('HTTP 404: .part cleaned up, no state advance, pack-error emitted', async (t) => {
  const ws = workspace(t)
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.writeFileSync(destOf(ws) + '.part', 'PART')
  packRoute = () => ({ status: 404, chunks: [] })
  const { args, events } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.deepEqual(result, { synced: 0, skipped: 0, failed: 1 })
  assert.equal(httpCalls[0].opts.headers.Range, 'bytes=4-')
  assert.equal(fs.existsSync(destOf(ws) + '.part'), false)
  assert.equal(fs.existsSync(destOf(ws)), false)
  assert.deepEqual(readState(ws.stateFile), { packs: {} })
  assert.equal(ingestCalls.length, 0)
  assert.deepEqual(events.find((e) => e.kind === 'pack-error'), {
    kind: 'pack-error', code: 'AT', version: '2026-04-01', error: 'HTTP 404 for AT/2026-04-01',
  })
})

test('request error: failed count, no dest, no .part, no state advance', async (t) => {
  const ws = workspace(t)
  packRoute = () => ({ requestError: new Error('ECONNREFUSED 127.0.0.1:9') })
  const { args, events } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.deepEqual(result, { synced: 0, skipped: 0, failed: 1 })
  assert.equal(fs.existsSync(destOf(ws)), false)
  assert.equal(fs.existsSync(destOf(ws) + '.part'), false)
  assert.deepEqual(readState(ws.stateFile), { packs: {} })
  assert.match(events.find((e) => e.kind === 'pack-error').error, /ECONNREFUSED/)
})

test('ingest failure: dest removed, exactly one in-pass retry, then synced', async (t) => {
  const ws = workspace(t)
  let attempts = 0
  ingestImpl = async () => {
    attempts++
    if (attempts === 1) throw new Error('bad signature')
    return { pack_version: '2026-04-01', chunk_count: 3 }
  }
  const { args, events } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.deepEqual(result, { synced: 1, skipped: 0, failed: 0 })
  assert.equal(ingestCalls.length, 2)
  assert.equal(httpCalls.length, 2)
  assert.deepEqual(events.filter((e) => e.kind === 'pack-retry'), [
    { kind: 'pack-retry', code: 'AT', version: '2026-04-01', error: 'bad signature' },
  ])
  assert.equal(readState(ws.stateFile).packs.AT.chunk_count, 3)
})

test('ingest failure on retry too (non-transient): dest deleted, failed, state not advanced', async (t) => {
  const ws = workspace(t)
  ingestImpl = async () => { throw new Error('bad signature') }
  const { args, events } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.deepEqual(result, { synced: 0, skipped: 0, failed: 1 })
  assert.equal(ingestCalls.length, 2)
  assert.equal(fs.existsSync(destOf(ws)), false)
  assert.deepEqual(readState(ws.stateFile), { packs: {} })
  assert.deepEqual(events.find((e) => e.kind === 'pack-error'), {
    kind: 'pack-error', code: 'AT', version: '2026-04-01', error: 'bad signature',
  })
})

// ---------- superseded-version reap ----------

test('previous version: dropStaleVersions called, stale .lvpack files reaped in both dirs', async (t) => {
  const ws = workspace(t)
  fs.writeFileSync(ws.stateFile, JSON.stringify({ packs: { AT: { version: '2026-01-01', ingested_at: 'x', chunk_count: 1 } } }))
  fs.mkdirSync(ws.packsDir, { recursive: true })
  fs.mkdirSync(ws.archiveDir, { recursive: true })
  fs.writeFileSync(destOf(ws, 'at-2026-01-01.lvpack'), 'OLD')
  fs.writeFileSync(destOf(ws, 'de-2026-01-01.lvpack'), 'OTHER')
  fs.writeFileSync(path.join(ws.archiveDir, 'at-2026-01-01.lvpack'), 'OLD')
  dropImpl = async () => 3
  packRoute = () => ({ status: 200, headers: { 'content-length': '3' }, chunks: [Buffer.from('NEW')] })
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 5 })

  const { args } = syncArgs(ws)
  const result = await syncPacks(args)
  assert.equal(result.synced, 1)
  assert.deepEqual(dropCalls, [['AT', '2026-04-01']])
  assert.equal(fs.existsSync(destOf(ws, 'at-2026-01-01.lvpack')), false)
  assert.equal(fs.existsSync(path.join(ws.archiveDir, 'at-2026-01-01.lvpack')), false)
  assert.equal(fs.existsSync(destOf(ws, 'de-2026-01-01.lvpack')), true)
  assert.equal(fs.readFileSync(destOf(ws), 'utf8'), 'NEW')
  assert.equal(readState(ws.stateFile).packs.AT.version, '2026-04-01')
})

// ---------- single-flight ----------

test('single-flight: concurrent syncPacks emits sync-busy and shares the in-flight promise', async (t) => {
  const ws = workspace(t)
  const deferredRes = new Readable({ read() {} })
  packRoute = () => ({ deferredRes, headers: { 'content-length': '4' } })
  ingestImpl = async () => ({ pack_version: '2026-04-01', chunk_count: 1 })

  const first = syncArgs(ws)
  const p1 = syncPacks(first.args)
  const second = syncArgs(ws)
  const p2 = syncPacks(second.args)

  // syncPacks is async, so each call returns its own wrapper promise; the
  // contract is one shared run: sync-busy to the second caller, one download.
  assert.deepEqual(second.events, [{ kind: 'sync-busy' }])
  assert.equal(httpCalls.length, 1)

  deferredRes.push(Buffer.from('LATE'))
  deferredRes.push(null)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual(r1, { synced: 1, skipped: 0, failed: 0 })
  assert.deepEqual(r2, r1)
  assert.equal(httpCalls.length, 1)
})
