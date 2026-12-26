"use strict"
/**
 * OpenLex rename: OPENLEX_* settings alias the LEXVAULT_* ones.
 *
 *   node --test test/config.test.js
 */

const test = require('node:test')
const assert = require('assert')
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const port = (env) => execFileSync(process.execPath, ['-e', "process.stdout.write(String(require('./src/config').PORT))"], {
  cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
}).toString()

// Item57 pin (Polar 3ea9cccec25f measured @5c52a07): readLayer cached on
// (mtimeMs, size) only, so a same-size rewrite stamped with the same mtime
// served the stale parse indefinitely — valid→corrupt hiding corruption,
// corrupt→valid resurrecting the stale error, and same-size valid edits
// (cap 25→99) never applying. The scratch dirs bind before harness loads;
// the firm file stays absent, so every arm drives the user layer through
// the same readLayer cache. T0 is pinned with utimes — no sleeps.
const DATA57 = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-cfg57-'))
const WS57 = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-cfg57ws-'))
process.env.LEXVAULT_DATA_DIR = DATA57
process.env.OPENLEX_WORKSPACE = WS57
const harness = require('../src/harness')
const USER57 = harness.USER_PATH
const T0 = new Date(1700000000000)
const stamp = (text, when = T0) => { fs.writeFileSync(USER57, text); fs.utimesSync(USER57, when, when) }

test.after(() => { fs.rmSync(DATA57, { recursive: true, force: true }); fs.rmSync(WS57, { recursive: true, force: true }) })

test('config cache: same-size/same-mtime rewrites are re-read (item57)', () => {
  const valid25 = '{"spending":{"cap":25},"judge":{"answers":false}}'
  stamp(valid25)
  assert.strictEqual(harness.layers().user.data.spending.cap, 25, 'seed warms the cache')
  assert.deepStrictEqual(harness.errors(), [], 'seed clean')

  // valid→corrupt, same size, same mtime: corruption must surface.
  stamp('x' + valid25.slice(1))
  assert.strictEqual(harness.layers().user.data, null, 'corrupt rewrite is re-read, not the stale valid parse')
  assert.strictEqual(harness.errors().length, 1, 'the corrupt user layer is reported')

  // corrupt→valid, same size, same mtime (also a same-size valid edit 25→99):
  // the stale error must clear and the edit must apply.
  stamp(valid25.replace('"cap":25', '"cap":99'))
  assert.deepStrictEqual(harness.errors(), [], 'repaired file clears the stale error')
  assert.strictEqual(harness.layers().user.data.spending.cap, 99, 'same-size valid edit applies')
  assert.strictEqual(harness.load().spending.cap, 99, 'merged load() sees the edit')

  // valid→valid same-size edit again, same mtime stamp.
  stamp(valid25.replace('"cap":25', '"cap":42'))
  assert.strictEqual(harness.layers().user.data.spending.cap, 42, 'second same-size edit applies')
})

test('config cache controls: different mtime or different size re-read (item57)', () => {
  const valid25 = '{"spending":{"cap":25},"judge":{"answers":false}}'
  stamp(valid25)
  assert.strictEqual(harness.layers().user.data.spending.cap, 25, 'self-seeded warm read')
  // diff-mtime control: same-size corrupt rewrite with a later stamp re-reads.
  stamp('x' + valid25.slice(1), new Date(T0.getTime() + 5000))
  assert.strictEqual(harness.layers().user.data, null, 'diff-mtime corrupt rewrite re-reads')
  assert.strictEqual(harness.errors().length, 1)
  // diff-size control: restore a longer valid file at the original stamp.
  stamp('{"spending":{"cap":100},"judge":{"answers":false}}')
  assert.strictEqual(harness.layers().user.data.spending.cap, 100, 'diff-size valid rewrite re-reads')
  assert.deepStrictEqual(harness.errors(), [])
  // identical-content rewrite: same bytes, any stamp — same data by definition.
  stamp('{"spending":{"cap":100},"judge":{"answers":false}}', new Date(T0.getTime() + 9000))
  assert.strictEqual(harness.layers().user.data.spending.cap, 100, 'identical bytes serve identical data')
})

test('config cache: a read failure surfaces an error entry, not absent (round-2)', () => {
  stamp('{"spending":{"cap":25},"judge":{"answers":false}}')
  assert.strictEqual(harness.layers().user.data.spending.cap, 25, 'seed warms the cache')
  // Replace the file with a directory: stat succeeds, the read fails
  // (EISDIR on Linux, EPERM/EISDIR on Windows) — an unreadable layer,
  // which must surface as an error, never as an absent file.
  fs.rmSync(USER57)
  fs.mkdirSync(USER57)
  try {
    assert.strictEqual(harness.layers().user.data, null, 'no data from an unreadable layer')
    assert.strictEqual(harness.errors().length, 1, 'the read failure is reported, not treated as absent')
    assert.ok(harness.errors()[0].includes('openlex.json'), 'the error names the layer file')
  } finally {
    fs.rmSync(USER57, { recursive: true })
  }
  stamp('{"spending":{"cap":26},"judge":{"answers":false}}')
  assert.deepStrictEqual(harness.errors(), [], 'readable again: error clears')
  assert.strictEqual(harness.layers().user.data.spending.cap, 26, 'readable again: data returns')
})

test('OPENLEX_* names work, LEXVAULT_* still work and win when both are set', () => {
  assert.strictEqual(port({}), '18001')
  assert.strictEqual(port({ OPENLEX_SIDECAR_PORT: '19001' }), '19001')
  assert.strictEqual(port({ LEXVAULT_SIDECAR_PORT: '19002' }), '19002')
  assert.strictEqual(port({ LEXVAULT_SIDECAR_PORT: '19002', OPENLEX_SIDECAR_PORT: '19001' }), '19002')
})
