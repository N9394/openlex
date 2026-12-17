"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')
const http = require('http')
const { EventEmitter } = require('events')

function withEnv(patch, fn) {
  const keys = Object.keys(patch)
  const saved = {}
  for (const k of keys) saved[k] = process.env[k]
  try {
    for (const k of keys) {
      if (patch[k] === undefined) delete process.env[k]
      else process.env[k] = patch[k]
    }
    return fn()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

function loadPackstore(home, { ingestPack } = {}) {
  // Sandbox: packstore captures REGISTRY_PATH + config.USERDATA_DIRS from
  // os.homedir() at require time. Point HOME/USERPROFILE/APPDATA at a temp
  // home and fresh-require with cleared caches so no real dirs are touched.
  const psPath = require.resolve('../src/packstore')
  const cfgPath = require.resolve('../src/config')
  const piPath = require.resolve('../src/pack_ingest')
  delete require.cache[psPath]
  delete require.cache[cfgPath]
  if (ingestPack) {
    require.cache[piPath] = { id: piPath, filename: piPath, loaded: true, exports: { ingestPack } }
  } else {
    delete require.cache[piPath]
  }
  let mod
  withEnv(
    { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata-nonexistent') },
    () => { mod = require('../src/packstore') }
  )
  return mod
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-packstore-'))
}

function registryPath(home) {
  return path.join(home, '.lexvault', 'pack-registry.json')
}

function writeRegistry(home, reg) {
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true })
  fs.writeFileSync(registryPath(home), JSON.stringify(reg), 'utf8')
}

function packsDir(home) {
  return path.join(home, '.lexvault', 'packs')
}

function writePack(home, name, content = 'data', mtime) {
  const dir = packsDir(home)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, content, 'utf8')
  if (mtime) fs.utimesSync(file, mtime, mtime)
  return file
}

function mockHttpDelete(spec, calls) {
  const orig = http.request
  http.request = (opts, cb) => {
    const call = { opts: { ...opts }, body: null }
    calls.push(call)
    const req = new EventEmitter()
    req.write = (chunk) => { call.body = (call.body || '') + chunk }
    req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)) }
    req.end = (chunk) => {
      if (chunk) call.body = (call.body || '') + chunk
      if (spec.error) {
        const err = spec.error instanceof Error ? spec.error : new Error(spec.error)
        process.nextTick(() => req.emit('error', err))
        return
      }
      const res = new EventEmitter()
      res.statusCode = spec.status ?? 200
      const payload = spec.text ?? JSON.stringify(spec.json ?? {})
      process.nextTick(() => { cb(res); res.emit('data', Buffer.from(payload)); res.emit('end') })
    }
    return req
  }
  return () => { http.request = orig }
}

test('scanPacks: empty when no packs dirs exist', () => {
  const home = tempHome()
  const { scanPacks } = loadPackstore(home)
  assert.deepEqual(scanPacks(), [])
})

test('scanPacks: parses jurisdiction/version/size, ignores non-lvpack, dedupes by filename', () => {
  const home = tempHome()
  const mtime = new Date('2026-01-02T03:04:05.000Z')
  writePack(home, 'de-1.2.3.lvpack', 'x'.repeat(100), mtime)
  writePack(home, 'FR-2.lvpack', 'y'.repeat(5), mtime)
  writePack(home, 'notes.txt', 'ignore me')
  writePack(home, 'weird.lvpack', 'z', mtime)
  const { scanPacks } = loadPackstore(home)
  const packs = scanPacks()
  const byName = Object.fromEntries(packs.map((p) => [p.filename, p]))
  assert.deepEqual(Object.keys(byName).sort(), ['FR-2.lvpack', 'de-1.2.3.lvpack', 'weird.lvpack'])
  assert.equal(byName['de-1.2.3.lvpack'].jurisdiction, 'DE')
  assert.equal(byName['de-1.2.3.lvpack'].version, '1.2.3')
  assert.equal(byName['de-1.2.3.lvpack'].size_bytes, 100)
  assert.equal(byName['de-1.2.3.lvpack'].modified, mtime.toISOString())
  assert.equal(byName['FR-2.lvpack'].jurisdiction, 'FR') // uppercased
  assert.equal(byName['weird.lvpack'].jurisdiction, '?')
  assert.equal(byName['weird.lvpack'].version, '?')
})

test('scanPacks: dedupes same filename across dirs (first USERDATA dir wins)', () => {
  const home = tempHome()
  // later dir in USERDATA_DIRS order
  writePack(home, 'de-1.lvpack', 'x'.repeat(10))
  // earlier dir (macOS app USERDATA): same filename, different size
  const earlyDir = path.join(home, 'Library', 'Application Support', 'LexVault', 'packs')
  fs.mkdirSync(earlyDir, { recursive: true })
  fs.writeFileSync(path.join(earlyDir, 'de-1.lvpack'), 'y'.repeat(20), 'utf8')
  const { scanPacks } = loadPackstore(home)
  const packs = scanPacks()
  assert.equal(packs.length, 1)
  assert.equal(packs[0].filename, 'de-1.lvpack')
  assert.equal(packs[0].size_bytes, 20)
})

test('installedJurisdictions: empty when registry missing or corrupt; maps entries when present', () => {
  const home = tempHome()
  const { installedJurisdictions } = loadPackstore(home)
  assert.deepEqual(installedJurisdictions(), [])
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true })
  fs.writeFileSync(registryPath(home), '{bad json', 'utf8')
  assert.deepEqual(installedJurisdictions(), [])
  writeRegistry(home, { installed: { DE: { version: '2.0', chunk_count: 7 }, FR: { version: '1', chunk_count: 3 } } })
  assert.deepEqual(installedJurisdictions(), [
    { code: 'DE', version: '2.0', chunk_count: 7 },
    { code: 'FR', version: '1', chunk_count: 3 },
  ])
})

test('ingest: records registry entry from pack_ingest result (pack_ingest stubbed)', async () => {
  const home = tempHome()
  const calls = []
  const fake = async (filePath, opts) => {
    calls.push({ filePath, opts })
    return { jurisdiction: 'DE', pack_version: '2.0', chunk_count: 123 }
  }
  const { ingest, installedJurisdictions } = loadPackstore(home, { ingestPack: fake })
  const result = await ingest('/fake/de-2.0.lvpack', { onProgress: () => {}, archiveDir: '/a', directoriesDir: '/d' })
  assert.deepEqual(result, { jurisdiction: 'DE', pack_version: '2.0', chunk_count: 123 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].filePath, '/fake/de-2.0.lvpack')
  assert.equal(calls[0].opts.archiveDir, '/a')
  assert.equal(calls[0].opts.directoriesDir, '/d')
  assert.equal(typeof calls[0].opts.emit, 'function')
  const reg = JSON.parse(fs.readFileSync(registryPath(home), 'utf8'))
  assert.equal(reg.installed.DE.version, '2.0')
  assert.equal(reg.installed.DE.chunk_count, 123)
  assert.equal(typeof reg.installed.DE.ingested_at, 'string')
  const inst = installedJurisdictions()
  assert.equal(inst.length, 1)
  assert.equal(inst[0].code, 'DE')
})

test('removePack: throws before any HTTP when jurisdiction not installed', async () => {
  const home = tempHome()
  const { removePack } = loadPackstore(home)
  const calls = []
  const restore = mockHttpDelete({ json: { result: 0 } }, calls)
  try {
    await assert.rejects(removePack('XX'), /pack not installed: XX/)
  } finally {
    restore()
  }
  assert.equal(calls.length, 0)
})

test('removePack: deletes points via Qdrant, removes files, clears registry', async () => {
  const home = tempHome()
  writeRegistry(home, { installed: { DE: { version: '2.0', chunk_count: 9 }, FR: { version: '1', chunk_count: 1 } } })
  writePack(home, 'de-2.0.lvpack')
  writePack(home, 'FR-1.lvpack')
  writePack(home, 'de-notes.txt')
  const dirsDir = path.join(packsDir(home), 'directories')
  fs.mkdirSync(dirsDir, { recursive: true })
  fs.writeFileSync(path.join(dirsDir, 'de-directory.sqlite'), 'db')
  fs.writeFileSync(path.join(dirsDir, 'fr-directory.sqlite'), 'db')

  const { removePack, installedJurisdictions } = loadPackstore(home)
  const calls = []
  const restore = mockHttpDelete({ json: { result: 42 } }, calls)
  let out
  try {
    out = await removePack('de') // lower-case input normalized to DE
  } finally {
    restore()
  }
  assert.deepEqual(out, { jurisdiction: 'DE', points_deleted: 42, files_deleted: ['de-2.0.lvpack', 'de-directory.sqlite'] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.method, 'POST')
  assert.match(calls[0].opts.path, /^\/collections\/legal_chunks_local\/points\/delete\?wait=true$/)
  assert.deepEqual(JSON.parse(calls[0].body), { filter: { must: [{ key: 'jurisdiction', match: { value: 'DE' } }] } })
  assert.equal(fs.existsSync(path.join(packsDir(home), 'de-2.0.lvpack')), false)
  assert.equal(fs.existsSync(path.join(packsDir(home), 'FR-1.lvpack')), true)
  assert.equal(fs.existsSync(path.join(dirsDir, 'de-directory.sqlite')), false)
  assert.equal(fs.existsSync(path.join(dirsDir, 'fr-directory.sqlite')), true)
  assert.deepEqual(installedJurisdictions().map((i) => i.code), ['FR'])
})

test('removePack: HTTP failure rejects and leaves registry/files untouched', async () => {
  const home = tempHome()
  writeRegistry(home, { installed: { DE: { version: '2.0', chunk_count: 9 } } })
  writePack(home, 'de-2.0.lvpack')
  const { removePack, installedJurisdictions } = loadPackstore(home)
  const calls = []
  const restore = mockHttpDelete({ status: 500, text: 'boom' }, calls)
  try {
    await assert.rejects(removePack('DE'), /Qdrant delete HTTP 500/)
  } finally {
    restore()
  }
  assert.equal(fs.existsSync(path.join(packsDir(home), 'de-2.0.lvpack')), true)
  assert.deepEqual(installedJurisdictions().map((i) => i.code), ['DE'])
})
