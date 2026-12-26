"use strict"
/**
 * Broken-symlink-leaf write escape: a symlink inside the workspace whose
 * target is outside (and does not exist) must NOT be followed by write APIs.
 * existsSync() is false for a broken symlink, so the containment check must
 * lstat/readlink the leaf instead of walking past it.
 *
 *   node --test test/workspace_broken_symlink_write.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-broken-symlink-'))
process.env.LEXVAULT_DATA_DIR = DATA
const WS = path.join(DATA, 'workspace')
const OUTSIDE = path.join(DATA, 'outside')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

function fresh() {
  fs.rmSync(WS, { recursive: true, force: true })
  fs.rmSync(OUTSIDE, { recursive: true, force: true })
  fs.mkdirSync(WS, { recursive: true })
  fs.mkdirSync(OUTSIDE, { recursive: true })
  const ws = require('../src/workspace')
  ws.setBase(WS)
  return ws
}

function assertDeniedOutside(fn, outsideTarget) {
  let err = null
  try { fn() } catch (e) { err = e }
  assert.ok(err, 'expected deny, got success')
  assert.match(String(err.message || err), /outside the OpenLex workspace|denied|outside the working folder/i)
  assert.strictEqual(fs.existsSync(outsideTarget), false, 'outside target must not be created: ' + outsideTarget)
}

test('writeFile denies broken symlink leaf pointing outside', () => {
  const ws = fresh()
  const target = path.join(OUTSIDE, 'pwned.txt')
  fs.symlinkSync(target, path.join(WS, 'broken'))
  assertDeniedOutside(() => ws.writeFile('broken', 'PWNED'), target)
})

test('writeFileBinary denies broken symlink leaf pointing outside', () => {
  const ws = fresh()
  const target = path.join(OUTSIDE, 'pwned.bin')
  fs.symlinkSync(target, path.join(WS, 'broken'))
  assertDeniedOutside(() => ws.writeFileBinary('broken', Buffer.from('PWNED')), target)
})

test('appendFile denies broken symlink leaf pointing outside', () => {
  const ws = fresh()
  const target = path.join(OUTSIDE, 'pwned.log')
  fs.symlinkSync(target, path.join(WS, 'broken'))
  assertDeniedOutside(() => ws.appendFile('broken', 'PWNED'), target)
})

test('restoreVersion denies broken symlink leaf pointing outside', () => {
  const ws = fresh()
  fs.writeFileSync(path.join(WS, 'doc.txt'), 'v1')
  ws.writeFile('doc.txt', 'v2')
  const versions = ws.versions('doc.txt')
  assert.ok(versions.length > 0, 'need a version to restore')
  fs.unlinkSync(path.join(WS, 'doc.txt'))
  const target = path.join(OUTSIDE, 'restored.txt')
  fs.symlinkSync(target, path.join(WS, 'doc.txt'))
  assertDeniedOutside(() => ws.restoreVersion('doc.txt', versions[0].version), target)
})

test('writeFile denies relative-path broken symlink leaf pointing outside', () => {
  const ws = fresh()
  fs.mkdirSync(path.join(WS, 'sub'), { recursive: true })
  const target = path.join(OUTSIDE, 'rel.txt')
  fs.symlinkSync(target, path.join(WS, 'sub', 'broken'))
  assertDeniedOutside(() => ws.writeFile(path.join('sub', 'broken'), 'PWNED'), target)
})

test('broken symlink leaf whose target resolves inside workspace is allowed', () => {
  const ws = fresh()
  const target = path.join(WS, 'future.txt')
  fs.symlinkSync(target, path.join(WS, 'link'))
  const p = ws.writeFile('link', 'INSIDE')
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'INSIDE')
  assert.ok(p.endsWith('link'))
})

test('folder.write denies broken symlink leaf pointing outside the working folder', () => {
  const ws = fresh()
  const matter = path.join(DATA, 'matter')
  fs.mkdirSync(matter, { recursive: true })
  const folder = require('../src/folder')
  const target = path.join(OUTSIDE, 'folder-pwned.txt')
  fs.symlinkSync(target, path.join(matter, 'broken'))
  let err = null
  try { folder.run(matter, () => { folder.write('broken', 'PWNED') }) } catch (e) { err = e }
  assert.ok(err, 'expected deny')
  assert.match(String(err.message || err), /outside|denied|may not/i)
  assert.strictEqual(fs.existsSync(target), false, 'outside target must not be created')
})

test('legitimate workspace write still works', () => {
  const ws = fresh()
  const p = ws.writeFile('ok.txt', 'hello')
  assert.strictEqual(fs.readFileSync(path.join(WS, 'ok.txt'), 'utf8'), 'hello')
  assert.ok(p)
})
