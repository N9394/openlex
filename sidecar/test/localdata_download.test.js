"use strict"
/**
 * localdata.downloadFile: a published SHA-256 (GitHub release asset digest)
 * is verified while streaming; a mismatch leaves nothing on disk.
 *
 *   node --test test/localdata_download.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { downloadFile } = require('../src/connectors/localdata')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-localdata-'))
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

function serve(body) {
  const server = http.createServer((req, res) => { res.writeHead(200); res.end(body) })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/file` })))
}
const close = (s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections?.() })

test('a matching SHA-256 is accepted, a mismatch keeps no file', async () => {
  const body = Buffer.from('community data')
  const { server, url } = await serve(body)
  try {
    const dest = path.join(tmp, 'ok.parquet')
    await downloadFile(url, dest, { expectedSha256: sha256(body) })
    assert.deepEqual(fs.readFileSync(dest), body)

    const bad = path.join(tmp, 'bad.parquet')
    await assert.rejects(
      () => downloadFile(url, bad, { expectedSha256: sha256(Buffer.from('something else')) }),
      /does not match its published SHA-256/
    )
    assert.equal(fs.existsSync(bad), false)
    assert.equal(fs.existsSync(`${bad}.part`), false)
  } finally {
    await close(server)
  }
})
