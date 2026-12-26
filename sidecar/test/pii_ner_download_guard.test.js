"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const { isPrivateDownloadHost, fetchTo } = require('../src/pii_ner')

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }

function stubFetch(t, handler) {
  const calls = []
  const orig = global.fetch
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect })
    return handler(url, init, calls)
  }
  t.after(() => { global.fetch = orig })
  return calls
}

test('isPrivateDownloadHost blocks loopback/private/link-local/metadata literals', () => {
  for (const h of ['localhost', '127.0.0.1', '10.0.0.1', '192.168.1.1', '172.16.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '0.0.0.0']) {
    assert.equal(isPrivateDownloadHost(h), true, h)
  }
  for (const h of ['huggingface.co', 'cdn-lfs.huggingface.co', 'example.com', '8.8.8.8']) {
    assert.equal(isPrivateDownloadHost(h), false, h)
  }
})

test('fetchTo rejects non-https URL', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piiner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'x.bin')
  await assert.rejects(() => fetchTo('http://huggingface.co/model.bin', dest, { name: 'model.bin', bytes: 1, sha256: '00' }, () => {}), /non-https/)
})

test('fetchTo rejects redirect to private host', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piiner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'x.bin')
  const calls = stubFetch(t, async () => ({ status: 302, ok: false, headers: new Map([['location', 'https://169.254.169.254/latest/meta-data/']]), body: null }))
  await assert.rejects(() => fetchTo('https://huggingface.co/model.bin', dest, { name: 'model.bin', bytes: 1, sha256: '00' }, () => {}), /private\/local host/)
  assert.equal(calls.length, 1)
})

test('fetchTo rejects oversized streamed body before rename', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piiner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'x.bin')
  const body = Buffer.alloc(2048, 0x41)
  stubFetch(t, async () => ({
    status: 200, ok: true, headers: new Map(),
    body: (async function* () { yield body.slice(0, 1024); yield body.slice(1024); })(),
  }))
  await assert.rejects(() => fetchTo('https://huggingface.co/model.bin', dest, { name: 'model.bin', bytes: 100, sha256: sha256(body) }, () => {}), /too large/)
  assert.equal(fs.existsSync(dest), false)
  assert.equal(fs.existsSync(dest + '.partial'), false)
})

test('fetchTo accepts valid https download with matching size/hash', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piiner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'x.bin')
  const body = Buffer.from('hello-model')
  stubFetch(t, async () => ({
    status: 200, ok: true, headers: new Map(),
    body: (async function* () { yield body; })(),
  }))
  let received = 0
  await fetchTo('https://huggingface.co/model.bin', dest, { name: 'model.bin', bytes: body.length, sha256: sha256(body) }, (n) => { received += n })
  assert.equal(fs.readFileSync(dest, 'utf8'), 'hello-model')
  assert.equal(received, body.length)
})
