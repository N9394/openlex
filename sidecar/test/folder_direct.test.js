"use strict"
/**
 * Direct tests for folder.js path-escape invariants.
 *
 *   node --test test/folder_direct.test.js
 *
 * Isolated DATA_DIR + workspace via env set before require.
 */

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-folder-test-'))
const ws = path.join(tmp, 'workspace')
const data = path.join(tmp, 'data')
fs.mkdirSync(ws, { recursive: true })
fs.mkdirSync(data, { recursive: true })
process.env.LEXVAULT_DATA_DIR = data
process.env.OPENLEX_WORKSPACE = ws

const f = require('../src/folder')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`) }
  catch (err) { failed++; console.error(`FAIL  ${name}\n      ${err.message}`) }
}

;(async () => {
  console.log('\nfolder_direct.test.js')

  // --- expandHome ---
  await test('expandHome: ~ -> homedir', async () => {
    assert.strictEqual(f.expandHome('~'), os.homedir())
  })
  await test('expandHome: ~/foo -> homedir/foo', async () => {
    assert.strictEqual(f.expandHome('~/foo/bar'), path.join(os.homedir(), 'foo', 'bar'))
  })
  await test('expandHome: absolute path unchanged', async () => {
    assert.strictEqual(f.expandHome('/tmp/x'), '/tmp/x')
  })
  await test('expandHome: relative path unchanged', async () => {
    assert.strictEqual(f.expandHome('foo/bar'), 'foo/bar')
  })
  await test('expandHome: null/undefined/empty -> empty', async () => {
    assert.strictEqual(f.expandHome(null), '')
    assert.strictEqual(f.expandHome(undefined), '')
    assert.strictEqual(f.expandHome(''), '')
  })

  // --- tilde ---
  await test('tilde: home prefix -> ~', async () => {
    const p = path.join(os.homedir(), 'Clients', 'Alpine')
    assert.strictEqual(f.tilde(p), '~/Clients/Alpine')
  })
  await test('tilde: non-home path keeps forward slashes', async () => {
    const out = f.tilde('/tmp/foo/bar')
    assert.ok(out.includes('/'))
    assert.ok(!out.includes('\\'))
  })

  // --- within ---
  await test('within: same path true', async () => {
    const root = path.join(tmp, 'root')
    fs.mkdirSync(root, { recursive: true })
    assert.strictEqual(f.within(root, root), true)
  })
  await test('within: subpath true', async () => {
    const root = path.join(tmp, 'root2')
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
    assert.strictEqual(f.within(path.join(root, 'sub', 'file.txt'), root), true)
  })
  await test('within: sibling false', async () => {
    const root = path.join(tmp, 'root3')
    const sibling = path.join(tmp, 'other')
    fs.mkdirSync(root, { recursive: true })
    fs.mkdirSync(sibling, { recursive: true })
    assert.strictEqual(f.within(sibling, root), false)
  })
  await test('within: parent false', async () => {
    const root = path.join(tmp, 'root4', 'sub')
    const parent = path.join(tmp, 'root4')
    fs.mkdirSync(root, { recursive: true })
    assert.strictEqual(f.within(parent, root), false)
  })
  await test('within: traversal .. escapes', async () => {
    const root = path.join(tmp, 'root5')
    fs.mkdirSync(root, { recursive: true })
    const escaped = path.resolve(root, '..')
    assert.strictEqual(f.within(escaped, root), false)
  })

  // --- realOf ---
  await test('realOf: existing path resolves (symlink)', async () => {
    const target = path.join(tmp, 'real-target')
    const link = path.join(tmp, 'link-to-target')
    fs.mkdirSync(target, { recursive: true })
    try { fs.symlinkSync(target, link) } catch { /* exists */ }
    const r = f.realOf(link)
    assert.strictEqual(r, fs.realpathSync(target))
  })
  await test('realOf: non-existent path returns nearest existing ancestor + rest', async () => {
    const parent = path.join(tmp, 'existing-parent')
    fs.mkdirSync(parent, { recursive: true })
    const nonexist = path.join(parent, 'no-such-child', 'deeper')
    const r = f.realOf(nonexist)
    assert.ok(r.includes('no-such-child'))
    assert.ok(r.includes('deeper'))
    assert.ok(r.startsWith(fs.realpathSync(parent)))
  })
  await test('realOf: missing parent returns path as-is-ish (no crash)', async () => {
    const r = f.realOf('/no/such/path/at/all')
    assert.ok(typeof r === 'string' && r.length > 0)
  })

  // --- tryLocate / locate (escape prevention) ---
  await test('tryLocate: in-workspace relative path resolves', async () => {
    const sub = path.join(ws, 'subdir')
    fs.mkdirSync(sub, { recursive: true })
    const loc = f.tryLocate('subdir', {})
    assert.ok(loc)
    assert.strictEqual(loc.area, 'workspace')
    assert.ok(loc.abs.startsWith(ws))
  })
  await test('tryLocate: absolute path outside workspace+folder returns null', async () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    const loc = f.tryLocate(outside, {})
    assert.strictEqual(loc, null)
  })
  await test('tryLocate: traversal ../ escapes workspace -> null', async () => {
    const loc = f.tryLocate('../etc/passwd', {})
    assert.strictEqual(loc, null)
  })
  await test('tryLocate: symlink escape -> null', async () => {
    const target = path.join(tmp, 'symlink-target-outside')
    const link = path.join(ws, 'escape-link')
    fs.mkdirSync(target, { recursive: true })
    try { fs.symlinkSync(target, link) } catch { /* exists */ }
    // locate resolves real path; if real path outside workspace, must refuse
    const loc = f.tryLocate('escape-link', {})
    // The symlink points outside workspace, so locate should refuse (real not within realBase)
    assert.strictEqual(loc, null)
  })
  await test('locate: throws FolderError on escape (not silent)', async () => {
    assert.throws(() => f.locate('/etc/passwd', {}), f.FolderError)
  })

  // --- run/current ---
  await test('run(null, fn) runs with no working folder', async () => {
    const r = f.run(null, () => f.current())
    assert.strictEqual(r, null)
  })
  await test('run(dir, fn) sets current() working folder', async () => {
    const dir = path.join(tmp, 'workdir')
    fs.mkdirSync(dir, { recursive: true })
    const seen = f.run(dir, () => f.current())
    assert.ok(seen)
    assert.strictEqual(seen.root, path.resolve(dir))
  })
  await test('current() is null outside run()', async () => {
    assert.strictEqual(f.current(), null)
  })

  // --- check ---
  await test('check: missing folder returns ok=false', async () => {
    const r = f.check(path.join(tmp, 'no-such-folder'))
    assert.strictEqual(r.ok, false)
    assert.match(r.error, /was not found/)
  })
  await test('check: file (not dir) returns ok=false', async () => {
    const fp = path.join(tmp, 'afile.txt')
    fs.writeFileSync(fp, 'x')
    const r = f.check(fp)
    assert.strictEqual(r.ok, false)
    assert.match(r.error, /is a file, not a folder/)
  })
  await test('check: data dir is refused', async () => {
    const r = f.check(data)
    assert.strictEqual(r.ok, false)
    assert.match(r.error, /OpenLex's own data folder/)
  })
  await test('check: home folder marked broad=home', async () => {
    const r = f.check(os.homedir())
    assert.strictEqual(r.ok, true)
    assert.strictEqual(r.broad, 'home')
  })
  await test('check: valid subfolder ok with broad=null', async () => {
    const sub = path.join(tmp, 'valid-sub')
    fs.mkdirSync(sub, { recursive: true })
    const r = f.check(sub)
    assert.strictEqual(r.ok, true)
    assert.strictEqual(r.broad, null)
  })

  // --- protectedReason via locate write (firm config) ---
  await test('locate write refuses openlex.json in workspace', async () => {
    const base = f.run(null, () => null) // ensure no folder
    const cfgPath = path.join(ws, 'openlex.json')
    fs.writeFileSync(cfgPath, '{}')
    assert.throws(() => f.locate('openlex.json', { write: true }), f.FolderError)
  })

  console.log(`\n# pass ${passed}  fail ${failed}`)
  if (failed > 0) process.exit(1)
})()
