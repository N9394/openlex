/**
 * The updater with no feed (community build) and a resumed download against a
 * server that ignores Range. Both are behaviour the App relies on: the first
 * must answer honestly instead of crashing or implying an update, the second
 * must not append a full body onto partial bytes.
 *
 *   node --test desktop/electron/test/updater_no_feed.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

const Updater = require('../main/updater')

test('no feed: check() says not-configured, never reads a token, never polls', async () => {
  const events = []
  const u = new Updater({ feedBaseUrl: null, getToken: () => { throw new Error('token read with no feed') }, onEvent: (e) => events.push(e.kind) })
  const r = await u.check()
  assert.deepStrictEqual(r, { state: 'not-configured', reason: 'no update feed in this build' })
  assert.deepStrictEqual(events, ['checking', 'idle'])
  u.start()
  assert.strictEqual(u.timer, null, 'start() must not schedule polling without a feed')
  u.stop()
})

test('a trailing slash is still trimmed when a feed exists', () => {
  const u = new Updater({ feedBaseUrl: 'http://127.0.0.1:9/api/app/update/', getToken: () => null, onEvent: () => {} })
  assert.strictEqual(u.feedBaseUrl, 'http://127.0.0.1:9/api/app/update')
})

const payload = Buffer.from('resumable-payload-' + 'y'.repeat(4096))
const digest = crypto.createHash('sha512').update(payload).digest('base64')

function serve({ honorRange }) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const range = req.headers.range
      if (honorRange && range) {
        const start = parseInt(/bytes=(\d+)-/.exec(range)[1], 10)
        res.writeHead(206, { 'content-length': payload.length - start })
        res.end(payload.subarray(start))
      } else {
        res.writeHead(200, { 'content-length': payload.length })
        res.end(payload)
      }
    })
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}/app.AppImage`, close: () => s.close() }))
  })
}

for (const honorRange of [true, false]) {
  test(`resume with a half .part: server honors Range = ${honorRange}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-resume-'))
    const dest = path.join(root, 'app.AppImage')
    fs.writeFileSync(dest + '.part', payload.subarray(0, 1000))
    const srv = await serve({ honorRange })
    try {
      await Updater.downloadResumable(srv.url, {}, dest, null, digest)
      assert.ok(fs.readFileSync(dest).equals(payload), 'the promoted file is exactly the payload')
      assert.ok(!fs.existsSync(dest + '.part'), 'the .part is gone after promotion')
    } finally {
      srv.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('a checksum mismatch is refused and the .part is deleted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-resume-bad-'))
  const dest = path.join(root, 'app.AppImage')
  const srv = await serve({ honorRange: true })
  try {
    await assert.rejects(Updater.downloadResumable(srv.url, {}, dest, null, crypto.createHash('sha512').update('other').digest('base64')), /SHA512 mismatch/)
    assert.ok(!fs.existsSync(dest), 'nothing is promoted')
    assert.ok(!fs.existsSync(dest + '.part'), 'the bad bytes are removed')
  } finally {
    srv.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
