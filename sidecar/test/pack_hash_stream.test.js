"use strict"
/**
 * Pack verification hash is streamed, not slurped: the pack's parquet is
 * multi-GB and the trust check runs before ingest, so reading the whole file
 * (readFileSync, which also throws past 2 GiB) can OOM on the exact artefact it
 * is meant to verify.
 *
 *   node --test test/pack_hash_stream.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const pack = require('../src/pack_ingest')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-pack-hash-'))
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }))

/** 3 MB of deterministic bytes - several 1 MB read chunks. */
function fixture(name) {
  const buf = Buffer.alloc(3 * 1024 * 1024)
  for (let i = 0; i < buf.length; i++) buf[i] = i % 251
  const p = path.join(DIR, name)
  fs.writeFileSync(p, buf)
  return { p, buf }
}

test('the streamed digest equals the one-shot digest', () => {
  const { p, buf } = fixture('digest.bin')
  const expected = crypto.createHash('sha256').update(buf).digest('hex')
  assert.equal(pack.sha256OfFile(p), expected)
})

test('hashing never reads the whole file into memory', () => {
  const { p } = fixture('stream.bin')
  const origReadFile = fs.readFileSync
  const origRead = fs.readSync
  let readFileCalls = 0
  let readCalls = 0
  fs.readFileSync = (...args) => { readFileCalls++; return origReadFile(...args) }
  fs.readSync = (...args) => { readCalls++; return origRead(...args) }
  try {
    pack.sha256OfFile(p)
  } finally {
    fs.readFileSync = origReadFile
    fs.readSync = origRead
  }
  assert.equal(readFileCalls, 0, 'readFileSync must not be used for the verification hash')
  assert.ok(readCalls >= 3, `expected chunked reads, got ${readCalls}`)
})
