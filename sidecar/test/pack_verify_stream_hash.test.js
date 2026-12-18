"use strict"
/**
 * Pack payload hashing must stream: a real pack's parquet is multi-GB and the
 * sidecar runs in a 512 MB budget. Measured on a 128 MB file in a child
 * process, so the number is the process peak, not this test's heap.
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { sha256OfFile } = require('../src/pack_ingest')

const MOD = require.resolve('../src/pack_ingest')

function tempFile(size) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hash-')), 'payload.bin')
  fs.writeFileSync(p, '')
  fs.truncateSync(p, size) // sparse: no memory and no disk cost at creation
  return p
}

test('the digest is the ordinary sha256 of the file', async () => {
  const p = tempFile(1024)
  fs.writeFileSync(p, crypto.randomBytes(1024))
  const expected = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  assert.strictEqual(await sha256OfFile(p), expected)
  fs.rmSync(path.dirname(p), { recursive: true, force: true })
})

test('hashing a 128 MB payload keeps peak RSS well under the budget', () => {
  const p = tempFile(128 << 20)
  try {
    const child = spawnSync(process.execPath, ['-e', `
      const m = require(${JSON.stringify(MOD)})
      m.sha256OfFile(${JSON.stringify(p)}).then((h) => {
        process.stdout.write(JSON.stringify({ h, rssKb: process.resourceUsage().maxRSS }))
      })
    `], { encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stderr)
    const { h, rssKb } = JSON.parse(child.stdout)
    const expected = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    assert.strictEqual(h, expected)
    // A buffered hash holds the whole 128 MB file: ~175 MB peak. Streaming stays near the runtime.
    assert.ok(rssKb < 128 * 1024, `peak RSS ${(rssKb / 1024).toFixed(0)} MB must stay under 128 MB`)
  } finally {
    fs.rmSync(path.dirname(p), { recursive: true, force: true })
  }
})
