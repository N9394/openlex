"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')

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

function loadDist(envPatch = {}) {
  // Fresh-require: distribution.js caches the first load() result at module scope.
  // Candidates (incl. $OPENLEX_DISTRIBUTION) are built inside load(), so wrap
  // each load/community call in the patched env.
  const modPath = require.resolve('../src/distribution')
  delete require.cache[modPath]
  const mod = require('../src/distribution')
  const stored = envPatch.OPENLEX_DISTRIBUTION
  const innerLoad = mod.load
  const innerCommunity = mod.community
  mod.load = (dataDir) => withEnv({ OPENLEX_DISTRIBUTION: stored }, () => innerLoad(dataDir))
  mod.community = () => withEnv({ OPENLEX_DISTRIBUTION: stored }, () => innerCommunity())
  return mod
}

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-distribution-'))
  const file = path.join(dir, name)
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  return { dir, file }
}

test('load: null + community() true when no distribution file exists (community build)', () => {
  const { load, community } = loadDist({ OPENLEX_DISTRIBUTION: undefined })
  assert.equal(load(), null)
  assert.equal(community(), true)
})

test('load: parses env distribution file, strips trailing server slashes, derives defaults', () => {
  const { file } = tmpFile('distribution.json', {
    name: 'Acme Legal OpenLex',
    server: 'https://downloads.example.com///',
  })
  const { load, community } = loadDist({ OPENLEX_DISTRIBUTION: file })
  assert.deepEqual(load(), {
    file,
    name: 'Acme Legal OpenLex',
    server: 'https://downloads.example.com',
    licenseUrl: 'https://downloads.example.com/api/app/license',
    accountUrl: 'https://downloads.example.com/account',
    downloadUrl: 'https://downloads.example.com/download',
    supportUrl: null,
  })
  assert.equal(community(), false)
})

test('load: explicit urls win over derived defaults; missing server stays null', () => {
  const { file } = tmpFile('distribution.json', {
    name: 'Custom',
    server: 'https://srv.example.com/',
    licenseUrl: 'https://custom.example.com/lic',
    accountUrl: 'https://custom.example.com/acc',
    downloadUrl: 'https://custom.example.com/dl',
    supportUrl: 'https://custom.example.com/support',
  })
  const { load } = loadDist({ OPENLEX_DISTRIBUTION: file })
  const d = load()
  assert.equal(d.server, 'https://srv.example.com')
  assert.equal(d.licenseUrl, 'https://custom.example.com/lic')
  assert.equal(d.accountUrl, 'https://custom.example.com/acc')
  assert.equal(d.downloadUrl, 'https://custom.example.com/dl')
  assert.equal(d.supportUrl, 'https://custom.example.com/support')

  const bare = tmpFile('distribution.json', { name: 'NoServer' })
  const { load: load2 } = loadDist({ OPENLEX_DISTRIBUTION: bare.file })
  const d2 = load2()
  assert.equal(d2.server, null)
  assert.equal(d2.licenseUrl, null)
  assert.equal(d2.accountUrl, null)
  assert.equal(d2.downloadUrl, null)
  assert.equal(d2.supportUrl, null)
})

test('load: invalid JSON falls through to next candidate', () => {
  const bad = tmpFile('bad.json', '{not json')
  const good = tmpFile('distribution.json', { name: 'Good', server: 'https://good.example.com' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-distribution-'))
  // dataDir candidate is checked after env; bad env file must be skipped, good dataDir picked up
  fs.writeFileSync(path.join(dir, 'distribution.json'), JSON.stringify({ name: 'Good', server: 'https://good.example.com' }), 'utf8')
  const { load } = loadDist({ OPENLEX_DISTRIBUTION: bad.file })
  const d = load(dir)
  assert.equal(d.file, path.join(dir, 'distribution.json'))
  assert.equal(d.name, 'Good')
  assert.equal(d.server, 'https://good.example.com')
})

test('load: missing env file falls through to dataDir; env wins when both exist', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-distribution-'))
  fs.writeFileSync(path.join(dataDir, 'distribution.json'), JSON.stringify({ name: 'FromData', server: 'https://data.example.com' }), 'utf8')

  // env missing -> dataDir used
  const { load: l1 } = loadDist({ OPENLEX_DISTRIBUTION: path.join(dataDir, 'nope.json') })
  assert.equal(l1(dataDir).name, 'FromData')

  // env present -> env wins over dataDir (candidate order)
  const envFile = tmpFile('distribution.json', { name: 'FromEnv', server: 'https://env.example.com' }).file
  const { load: l2 } = loadDist({ OPENLEX_DISTRIBUTION: envFile })
  const d = l2(dataDir)
  assert.equal(d.name, 'FromEnv')
  assert.equal(d.file, envFile)
})

test('load: result is cached — second load does not re-read files', () => {
  const { file } = tmpFile('distribution.json', { name: 'Cached', server: 'https://c.example.com' })
  const { load } = loadDist({ OPENLEX_DISTRIBUTION: file })
  const first = load()
  fs.writeFileSync(file, JSON.stringify({ name: 'Changed' }), 'utf8')
  const second = load()
  assert.equal(second, first) // same object identity
  assert.equal(second.name, 'Cached')
})

test('load: coerces name/server to string; absent fields null; empty-string server -> null', () => {
  const { file } = tmpFile('distribution.json', { name: 42, server: 12345 })
  const { load } = loadDist({ OPENLEX_DISTRIBUTION: file })
  const d = load()
  assert.equal(d.name, '42')
  assert.equal(d.server, '12345')

  const empty = tmpFile('distribution.json', { server: '' })
  const { load: l2 } = loadDist({ OPENLEX_DISTRIBUTION: empty.file })
  const d2 = l2()
  assert.equal(d2.name, null)
  assert.equal(d2.server, null)
  assert.equal(d2.licenseUrl, null)
})

test('community: true only when no licenseUrl (null build or server-less file)', () => {
  // no file -> community
  assert.equal(loadDist({ OPENLEX_DISTRIBUTION: undefined }).community(), true)
  // file without server/licenseUrl -> still community
  const noLic = tmpFile('distribution.json', { name: 'X' })
  assert.equal(loadDist({ OPENLEX_DISTRIBUTION: noLic.file }).community(), true)
  // file with only explicit licenseUrl (no server) -> not community
  const licOnly = tmpFile('distribution.json', { licenseUrl: 'https://lic.example.com/check' })
  const mod = loadDist({ OPENLEX_DISTRIBUTION: licOnly.file })
  assert.equal(mod.load().licenseUrl, 'https://lic.example.com/check')
  assert.equal(mod.load().server, null)
  assert.equal(mod.community(), false)
})
