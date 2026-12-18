"use strict"
/**
 * Item 232: localdata download paths are guarded own-fetch sites.
 * - every redirect hop is revalidated before it is fetched;
 * - streamed downloads are byte-capped without leaving the destination or .part;
 * - credentials do not cross origins;
 * - the private-host test seam relaxes only literal private hosts.
 * OAuth token POSTs are refused redirects and capped as well.
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-localdata-'))
process.env.LEXVAULT_DATA_DIR = DATA

const localdata = require('../src/connectors/localdata')
const oauth = require('../src/connectors/oauth')

const realFetch = global.fetch
let calls = []
let handler = null

function fakeRes({ status = 200, headers = {}, chunks = [], text = '' } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => (n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) },
    body: chunks.length ? (async function* () { for (const c of chunks) yield Buffer.isBuffer(c) ? c : Buffer.from(String(c)) })() : null,
    text: async () => text,
    json: async () => JSON.parse(text),
  }
}

function installFetch(fn) {
  calls = []
  handler = fn
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    return handler(url, opts)
  }
}

function destPath(name) {
  return path.join(DATA, name)
}

before(() => {})
after(() => {
  global.fetch = realFetch
  localdata._setAllowPrivateForTest(false)
  fs.rmSync(DATA, { recursive: true, force: true })
})

describe('item 232: localdata guarded downloads', () => {
  it('refuses a private literal initial URL before any fetch', async () => {
    installFetch(async () => fakeRes({ chunks: ['must not be read'] }))
    await assert.rejects(
      localdata.downloadFile('http://127.0.0.1:9999/file.zip', destPath('private.bin'), { label: 'Test source' }),
      (e) => e.code === 'bad' && /inside this computer or network/.test(e.message),
    )
    assert.equal(calls.length, 0)
  })

  it('refuses a public URL that redirects to loopback and never fetches the target', async () => {
    installFetch(async () => fakeRes({ status: 302, headers: { location: 'http://127.0.0.1:9999/secret' } }))
    await assert.rejects(
      localdata.downloadFile('https://example.test/start', destPath('redirect.bin'), { label: 'Test source' }),
      (e) => e.code === 'bad' && /redirect OpenLex will not follow/.test(e.message),
    )
    assert.equal(calls.length, 1)
    assert.equal(fs.existsSync(destPath('redirect.bin')), false)
  })

  it('refuses metadata and userinfo redirect targets', async () => {
    for (const location of ['http://169.254.169.254/latest/meta-data/', 'https://user:pass@example.test/file']) {
      installFetch(async () => fakeRes({ status: 302, headers: { location } }))
      await assert.rejects(
        localdata.downloadFile('https://example.test/start', destPath('bad-target.bin'), { label: 'Test source' }),
        (e) => e.code === 'bad',
        location,
      )
      assert.equal(calls.length, 1, location)
    }
  })

  it('follows a same-origin redirect and streams the file to disk', async () => {
    installFetch(async (url) => (String(url).endsWith('/start')
      ? fakeRes({ status: 302, headers: { location: '/final' } })
      : fakeRes({ chunks: ['hello ', 'world'] })))
    const dest = destPath('same-origin.txt')
    const n = await localdata.downloadFile('https://example.test/start', dest, { label: 'Test source' })
    assert.equal(n, 11)
    assert.equal(fs.readFileSync(dest, 'utf8'), 'hello world')
    assert.equal(calls.length, 2)
    assert.ok(calls.every((c) => c.opts.redirect === 'manual'))
  })

  it('strips credentials on a cross-origin redirect', async () => {
    installFetch(async (url) => (String(url).includes('example.test')
      ? fakeRes({ status: 302, headers: { location: 'https://other.test/final' } })
      : fakeRes({ chunks: ['elsewhere'] })))
    const dest = destPath('cross-origin.txt')
    await localdata.downloadFile('https://example.test/start', dest, {
      label: 'Test source',
      headers: { Authorization: 'Bearer secret', 'X-Api-Key': 'key', 'X-Auth-Token': 'tok', 'X-Other': 'kept' },
    })
    assert.equal(fs.readFileSync(dest, 'utf8'), 'elsewhere')
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer secret')
    assert.equal(calls[1].opts.headers.Authorization, undefined)
    assert.equal(calls[1].opts.headers['X-Api-Key'], undefined)
    assert.equal(calls[1].opts.headers['X-Auth-Token'], undefined)
    assert.equal(calls[1].opts.headers['X-Other'], 'kept')
  })

  it('refuses a declared content-length over the cap before streaming', async () => {
    installFetch(async () => fakeRes({ headers: { 'content-length': '2048' }, chunks: ['x'] }))
    const dest = destPath('declared.bin')
    await assert.rejects(
      localdata.downloadFile('https://example.test/big', dest, { label: 'Test source', maxBytes: 1024 }),
      (e) => e.code === 'bad' && /too large/.test(e.message),
    )
    assert.equal(fs.existsSync(dest), false)
    assert.equal(fs.existsSync(`${dest}.part`), false)
  })

  it('refuses a streamed body over the cap and leaves no destination or part file', async () => {
    installFetch(async () => fakeRes({ chunks: [Buffer.alloc(6, 'a'), Buffer.alloc(6, 'b')] }))
    const dest = destPath('streamed.bin')
    await assert.rejects(
      localdata.downloadFile('https://example.test/stream', dest, { label: 'Test source', maxBytes: 10 }),
      (e) => e.code === 'bad' && /too large/.test(e.message),
    )
    assert.equal(fs.existsSync(dest), false)
    assert.equal(fs.existsSync(`${dest}.part`), false)
  })

  it('refuses more than five redirects', async () => {
    installFetch(async () => fakeRes({ status: 302, headers: { location: '/loop' } }))
    await assert.rejects(
      localdata.downloadFile('https://example.test/loop', destPath('loop.bin'), { label: 'Test source' }),
      (e) => e.code === 'bad' && /too many redirects/.test(e.message),
    )
    assert.equal(calls.length, 6)
  })

  it('refuses a scheme-relative redirect to a private literal', async () => {
    installFetch(async () => fakeRes({ status: 302, headers: { location: '//127.0.0.1:9999/secret' } }))
    await assert.rejects(
      localdata.downloadFile('https://example.test/start', destPath('scheme-relative.bin'), { label: 'Test source' }),
      (e) => e.code === 'bad' && /redirect OpenLex will not follow/.test(e.message),
    )
    assert.equal(calls.length, 1)
  })

  it('expectedBytes derives the cap: a >100 MiB declared file passes when expected, refused by default', async () => {
    const BIG = 1115141933 // rodata documents.parquet, GitHub release 2026-12-15
    installFetch(async () => fakeRes({ headers: { 'content-length': String(BIG) }, chunks: ['x'] }))
    await assert.rejects(
      localdata.downloadFile('https://example.test/big', destPath('default-cap.bin'), { label: 'Test source' }),
      (e) => e.code === 'bad' && /too large/.test(e.message),
    )
    const dest = destPath('expected-cap.bin')
    const n = await localdata.downloadFile('https://example.test/big', dest, { label: 'Test source', expectedBytes: BIG })
    assert.equal(n, 1)
    assert.equal(fs.readFileSync(dest, 'utf8'), 'x')
  })

  it('remoteSize validates redirect hops and returns null on refusal', async () => {
    installFetch(async () => fakeRes({ status: 302, headers: { location: 'http://10.0.0.5/file.zip' } }))
    assert.equal(await localdata.remoteSize('https://example.test/file.zip', { label: 'Test source' }), null)
    assert.equal(calls.length, 1)
  })

  it('test seam relaxes only literal private hosts', async () => {
    try {
      localdata._setAllowPrivateForTest(true)
      installFetch(async () => fakeRes({ chunks: ['loopback-ok'] }))
      const dest = destPath('loopback.txt')
      const n = await localdata.downloadFile('http://127.0.0.1:34567/file.txt', dest, { label: 'Test source' })
      assert.equal(n, 11)
      assert.equal(fs.readFileSync(dest, 'utf8'), 'loopback-ok')
      // The seam does not relax userinfo or scheme checks.
      calls = []
      await assert.rejects(
        localdata.downloadFile('https://user:pass@127.0.0.1:34567/file.txt', destPath('userinfo.txt'), { label: 'Test source' }),
        (e) => e.code === 'bad' && /user name or password/.test(e.message),
      )
      assert.equal(calls.length, 0)
    } finally {
      localdata._setAllowPrivateForTest(false)
    }
  })
})

describe('item 232: oauth post disposition', () => {
  const tokenArgs = { token_endpoint: 'https://issuer.test/token', client_id: 'client', refresh_token: 'refresh', resource: 'https://resource.test' }

  it('refresh refuses a redirect instead of following it with grant data', async () => {
    installFetch(async () => fakeRes({ status: 302, headers: { location: 'https://elsewhere.test/token' } }))
    await assert.rejects(
      oauth.refresh(tokenArgs, { label: 'The source' }),
      (e) => e.code === 'bad' && /redirect OpenLex will not follow/.test(e.message),
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0].opts.method, 'POST')
    assert.equal(calls[0].opts.redirect, 'manual')
  })

  it('refresh caps a streamed token response over the OAuth cap', async () => {
    installFetch(async () => {
      const chunks = [Buffer.alloc(200 * 1024, 'a'), Buffer.alloc(100 * 1024, 'b')]
      let i = 0
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
            cancel: async () => {},
          }),
        },
        text: async () => JSON.stringify({ access_token: 'must-not-be-used' }),
      }
    })
    await assert.rejects(
      oauth.refresh(tokenArgs, { label: 'The source' }),
      (e) => e.code === 'bad' && /too large/.test(e.message),
    )
  })

  it('refresh refuses a declared content-length over the OAuth cap', async () => {
    installFetch(async () => fakeRes({ headers: { 'content-length': String(300 * 1024) }, text: '{}' }))
    await assert.rejects(
      oauth.refresh(tokenArgs, { label: 'The source' }),
      (e) => e.code === 'bad' && /too large/.test(e.message),
    )
  })

  it('refresh still returns tokens from a normal capped response', async () => {
    installFetch(async () => {
      const payload = Buffer.from(JSON.stringify({ access_token: 'tok', refresh_token: 'new', expires_in: 300 }))
      let sent = false
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true }
              sent = true
              return { done: false, value: payload }
            },
            cancel: async () => {},
          }),
        },
        text: async () => payload.toString('utf8'),
      }
    })
    const tokens = await oauth.refresh(tokenArgs, { label: 'The source' })
    assert.equal(tokens.access_token, 'tok')
    assert.equal(calls[0].opts.redirect, 'manual')
  })
})
