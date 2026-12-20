"use strict"
/**
 * Tokenizer asset pinning (onnx_bge.js): a HF tokenizer file is used only
 * after its SHA-256 matched, a cached file with the wrong content is
 * re-downloaded, and a mismatching download never lands at the final path.
 *
 *   node --test test/onnx_bge_tokenizer.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hfpin-'))
process.env.LEXVAULT_DATA_DIR = DATA
const bge = require('../src/onnx_bge')
const { TOK_DIR, _TOKENIZER, _downloadHfFile } = bge

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const specFor = (name, body) => ({ name, bytes: body.length, sha256: sha256(body) })

function serve(body) {
  const hits = []
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end(body) })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port })))
}
const close = (s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections?.() })

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('every tokenizer file is pinned to one HF revision and a SHA-256', () => {
  assert.match(_TOKENIZER.revision, /^[0-9a-f]{40}$/)
  assert.ok(_TOKENIZER.files.length > 0)
  for (const f of _TOKENIZER.files) {
    assert.match(f.sha256, /^[0-9a-f]{64}$/, f.name)
    assert.ok(f.bytes > 0, f.name)
    assert.match(_TOKENIZER.hfUrl(f.name), new RegExp(`/resolve/${_TOKENIZER.revision}/${f.name}$`), `${f.name}: not the mutable main branch`)
  }
})

test('a cached file with the right size but wrong content is re-downloaded', async () => {
  const body = Buffer.from('the real tokenizer bytes')
  const spec = specFor('cached.json', body)
  const dest = path.join(TOK_DIR, spec.name)
  fs.mkdirSync(TOK_DIR, { recursive: true })
  fs.writeFileSync(dest, Buffer.alloc(body.length, 0x41)) // right size, wrong content
  const { server, hits, port } = await serve(body)
  process.env.OPENLEX_HF_BASE = `http://127.0.0.1:${port}`
  try {
    await _downloadHfFile(spec)
    assert.deepEqual(fs.readFileSync(dest), body)
    assert.equal(hits.length, 1)
    await _downloadHfFile(spec) // cached and verified: no second request
    assert.equal(hits.length, 1)
  } finally {
    delete process.env.OPENLEX_HF_BASE
    await close(server)
  }
})

test('a truncated cached file is re-downloaded', async () => {
  const body = Buffer.from('complete tokenizer file')
  const spec = specFor('truncated.json', body)
  const dest = path.join(TOK_DIR, spec.name)
  fs.mkdirSync(TOK_DIR, { recursive: true })
  fs.writeFileSync(dest, body.subarray(0, 5))
  const { server, hits, port } = await serve(body)
  process.env.OPENLEX_HF_BASE = `http://127.0.0.1:${port}`
  try {
    await _downloadHfFile(spec)
    assert.deepEqual(fs.readFileSync(dest), body)
    assert.equal(hits.length, 1)
  } finally {
    delete process.env.OPENLEX_HF_BASE
    await close(server)
  }
})

test('a served file that does not match the pinned hash is rejected and the partial removed', async () => {
  const spec = specFor('mismatch.json', Buffer.from('what we expect'))
  const dest = path.join(TOK_DIR, spec.name)
  const { server, port } = await serve(Buffer.from('what the server sent'))
  process.env.OPENLEX_HF_BASE = `http://127.0.0.1:${port}`
  try {
    await assert.rejects(() => _downloadHfFile(spec), /checksum does not match/)
    assert.equal(fs.existsSync(dest), false, 'a mismatching file must never reach the final path')
    assert.equal(fs.existsSync(`${dest}.partial`), false, 'the partial file is removed')
  } finally {
    delete process.env.OPENLEX_HF_BASE
    await close(server)
  }
})
