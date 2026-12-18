"use strict"
/**
 * The parquet read must not hold the file in memory: a real pack's parquet is
 * multi-GB. fileAsyncBuffer slices the file per hyparquet request; this test
 * pins the slice contents and the child-process peak RSS.
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { fileAsyncBuffer } = require('../src/pack_ingest')

const MOD = require.resolve('../src/pack_ingest')

test('slice returns exactly the requested bytes and clamps at the end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-slice-'))
  const p = path.join(dir, 'f.bin')
  const src = Buffer.from('0123456789abcdef')
  fs.writeFileSync(p, src)
  const f = fileAsyncBuffer(p)
  assert.strictEqual(f.byteLength, src.length)
  assert.deepStrictEqual(Buffer.from(await f.slice(3, 8)), Buffer.from('34567'))
  assert.deepStrictEqual(Buffer.from(await f.slice(10)), Buffer.from('abcdef'))
  assert.deepStrictEqual(Buffer.from(await f.slice(14, 99)), Buffer.from('ef'), 'end is clamped to the file size')
  assert.strictEqual((await f.slice(99, 120)).byteLength, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('slicing a 512 MB file keeps peak RSS well under the budget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-slice-'))
  const p = path.join(dir, 'big.parquet')
  try {
    fs.writeFileSync(p, '')
    fs.truncateSync(p, 512 << 20) // sparse
    const marker = Buffer.from('MARKER-AT-400MB')
    const at = 400 << 20
    const fd = fs.openSync(p, 'r+')
    fs.writeSync(fd, marker, 0, marker.length, at)
    fs.closeSync(fd)

    const child = spawnSync(process.execPath, ['-e', `
      const m = require(${JSON.stringify(MOD)})
      const f = m.fileAsyncBuffer(${JSON.stringify(p)})
      ;(async () => {
        const got = Buffer.from(await f.slice(${at}, ${at} + ${marker.length}))
        const head = Buffer.from(await f.slice(0, 64))
        process.stdout.write(JSON.stringify({ got: got.toString(), headLen: head.length, rssKb: process.resourceUsage().maxRSS }))
      })()
    `], { encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stderr)
    const { got, headLen, rssKb } = JSON.parse(child.stdout)
    assert.strictEqual(got, 'MARKER-AT-400MB')
    assert.strictEqual(headLen, 64)
    // Reading the whole file would hold 512 MB; slices stay near the runtime.
    assert.ok(rssKb < 128 * 1024, `peak RSS ${(rssKb / 1024).toFixed(0)} MB must stay under 128 MB`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
