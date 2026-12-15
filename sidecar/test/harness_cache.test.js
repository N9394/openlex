"use strict"
/**
 * Harness readLayer cache must not serve stale config when a file is rewritten
 * with the same size and same mtime (utimes/touch -r / coarse-tick FS).
 * Regression for item57 (3ea9cccec25f): ctimeMs must be part of the cache key.
 *
 *   node --test test/harness_cache.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const SIDE = path.join(__dirname, '..')

function run(script, envExtra = {}) {
  return execFileSync(process.execPath, ['-e', script], {
    cwd: SIDE,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...envExtra },
    timeout: 15000,
  }).toString()
}

const VALID = JSON.stringify({ spending: { cap: 25 }, judge: { enabled: true } }) + '\n'
function sameSizeCorrupt(valid) {
  const bad = '{"spending":{"cap":25},"judge":{"enabled":true' // missing closers
  const pad = valid.length - bad.length - 1
  assert.ok(pad >= 0, `pad=${pad}`)
  return bad + ' '.repeat(pad) + '\n'
}
const CORRUPT_SAME = sameSizeCorrupt(VALID)
assert.strictEqual(Buffer.byteLength(CORRUPT_SAME), Buffer.byteLength(VALID))
const EDIT_SAME = JSON.stringify({ spending: { cap: 99 }, judge: { enabled: true } }) + '\n'
assert.strictEqual(Buffer.byteLength(EDIT_SAME), Buffer.byteLength(VALID))

const T0 = 1700000000000

function arm(name, { beforeWrite, afterWrite, expectAfter }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcache-'))
  const user = path.join(dir, 'openlex.json')
  try {
    fs.writeFileSync(user, beforeWrite)
    fs.utimesSync(user, new Date(T0), new Date(T0))
    // single process: warm cache, then mutate file in-place (same mtime), then read again
    const script = `
      const fs = require('fs');
      const h = require('./src/harness');
      const spend = require('./src/spend');
      function snap() {
        const user = h.layers().user;
        let check = 'ok';
        try { spend.check({ estimatedCost: 30 }); } catch (e) { check = 'blocked'; }
        return { cap: spend.status().cap, check, err: user.error || null, hasData: !!user.data, judgeEnabled: (h.load().judge || {}).enabled };
      }
      const before = snap();
      // mutate: same size, same mtime
      fs.writeFileSync(${JSON.stringify(user)}, ${JSON.stringify(afterWrite)});
      fs.utimesSync(${JSON.stringify(user)}, new Date(${T0}), new Date(${T0}));
      const st = fs.statSync(${JSON.stringify(user)});
      const after = snap();
      process.stdout.write(JSON.stringify({ before, after, size: st.size, mtime: st.mtimeMs }));
    `
    const out = JSON.parse(run(script, { LEXVAULT_DATA_DIR: dir }))
    assert.strictEqual(out.mtime, T0, 'mtime must be preserved by test setup')
    return out
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('same-size + same-mtime rewrite is NOT served stale (valid->corrupt)', () => {
  const { before, after } = arm('v2c', { beforeWrite: VALID, afterWrite: CORRUPT_SAME })
  assert.strictEqual(before.cap, 25)
  assert.strictEqual(before.err, null)
  assert.strictEqual(after.cap, null, `stale cap served: ${JSON.stringify(after)}`)
  assert.ok(after.err && after.err.includes('JSON'), `error must be surfaced: ${JSON.stringify(after)}`)
  assert.strictEqual(after.hasData, false)
})

test('same-size + same-mtime rewrite is NOT served stale (corrupt->valid)', () => {
  const { before, after } = arm('c2v', { beforeWrite: CORRUPT_SAME, afterWrite: VALID })
  assert.strictEqual(before.cap, null)
  assert.ok(before.err)
  assert.strictEqual(after.cap, 25, `stale corrupt served: ${JSON.stringify(after)}`)
  assert.strictEqual(after.err, null)
  assert.strictEqual(after.hasData, true)
})

test('same-size + same-mtime valid edit is NOT served stale (cap 25->99)', () => {
  const { before, after } = arm('edit', { beforeWrite: VALID, afterWrite: EDIT_SAME })
  assert.strictEqual(before.cap, 25)
  assert.strictEqual(after.cap, 99, `stale edit served: ${JSON.stringify(after)}`)
  assert.strictEqual(after.err, null)
})

test('control: same-size but different mtime re-reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcache-'))
  const user = path.join(dir, 'openlex.json')
  try {
    fs.writeFileSync(user, VALID)
    fs.utimesSync(user, new Date(T0), new Date(T0))
    const script = `
      const fs=require('fs'); const h=require('./src/harness'); const spend=require('./src/spend');
      function snap(){ const u=h.layers().user; let check='ok'; try{spend.check({estimatedCost:30});}catch(e){check='blocked';} return {cap:spend.status().cap, err:u.error||null, hasData:!!u.data}; }
      const before=snap();
      fs.writeFileSync(${JSON.stringify(user)}, ${JSON.stringify(CORRUPT_SAME)});
      fs.utimesSync(${JSON.stringify(user)}, new Date(${T0 + 5000}), new Date(${T0 + 5000}));
      const after=snap();
      process.stdout.write(JSON.stringify({before,after,mtime:fs.statSync(${JSON.stringify(user)}).mtimeMs}));
    `
    const out = JSON.parse(run(script, { LEXVAULT_DATA_DIR: dir }))
    assert.notStrictEqual(out.mtime, T0)
    assert.strictEqual(out.before.cap, 25)
    assert.strictEqual(out.after.cap, null)
    assert.ok(out.after.err)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('control: different size but same mtime re-reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcache-'))
  const user = path.join(dir, 'openlex.json')
  const diff = JSON.stringify({ spending: { cap: 25 }, judge: { enabled: false } }) + '\n'
  assert.notStrictEqual(Buffer.byteLength(diff), Buffer.byteLength(VALID))
  try {
    fs.writeFileSync(user, VALID)
    fs.utimesSync(user, new Date(T0), new Date(T0))
    const script = `
      const fs=require('fs'); const h=require('./src/harness');
      function snap(){ const u=h.layers().user; return {cap:(h.load().spending||{}).cap, err:u.error||null, judgeEnabled:(h.load().judge||{}).enabled}; }
      const before=snap();
      fs.writeFileSync(${JSON.stringify(user)}, ${JSON.stringify(diff)});
      fs.utimesSync(${JSON.stringify(user)}, new Date(${T0}), new Date(${T0}));
      const after=snap();
      process.stdout.write(JSON.stringify({before,after,mtime:fs.statSync(${JSON.stringify(user)}).mtimeMs,size:fs.statSync(${JSON.stringify(user)}).size}));
    `
    const out = JSON.parse(run(script, { LEXVAULT_DATA_DIR: dir }))
    assert.strictEqual(out.mtime, T0)
    assert.notStrictEqual(out.size, Buffer.byteLength(VALID))
    assert.strictEqual(out.before.cap, 25)
    assert.strictEqual(out.after.cap, 25)
    assert.strictEqual(out.after.judgeEnabled, false)
    assert.strictEqual(out.after.err, null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
