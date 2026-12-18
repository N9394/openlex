'use strict'
/**
 * Path traversal / escape matrix for workspace and folder path helpers.
 *
 * Security properties pinned: a matter/attachment/document path containing
 * ../, an absolute path, a drive letter, a UNC path, a null byte, or other
 * hostile input must not resolve outside the workspace/data roots. Each case
 * must be refused with a coded plain error or normalised inside the root.
 *
 *   node --test sidecar/test/workspace_path_traversal.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function freshWorkspace(baseDir) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/workspace.js') || k.includes('/sidecar/src/folder.js')) delete require.cache[k]
  }
  const ws = require('../src/workspace')
  ws.setBase(baseDir)
  return ws
}

function freshFolder(baseDir) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/workspace.js') || k.includes('/sidecar/src/folder.js')) delete require.cache[k]
  }
  const ws = require('../src/workspace')
  ws.setBase(baseDir)
  return require('../src/folder')
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-path-'))
}

function outsideMarker(tmp) {
  // a canary file outside the workspace root; helpers must never touch it
  const outside = path.join(path.dirname(tmp), `outside-canary-${path.basename(tmp)}.txt`)
  return outside
}

function assertInside(root, p) {
  const r = path.resolve(root)
  const x = path.resolve(p)
  assert.ok(x === r || x.startsWith(r + path.sep), `path escaped root: ${x} not inside ${r}`)
}

function assertRefusedOrInside(fn, label, root, outside) {
  let threw = false
  let result
  try { result = fn() } catch (e) {
    threw = true
    assert.ok(e instanceof Error, `${label}: must throw Error`)
    assert.ok(typeof e.message === 'string' && e.message.length > 0, `${label}: error message must be plain`)
    // coded plain error preferred
    if (e.code) assert.equal(typeof e.code, 'string', `${label}: code must be string`)
  }
  if (!threw) {
    // normalised inside root is acceptable
    const p = typeof result === 'string' ? result : (result && (result.abs || result.path))
    assert.ok(typeof p === 'string', `${label}: non-throwing result must expose a path`)
    assertInside(root, p)
  }
  // no file created outside the workspace root
  assert.equal(fs.existsSync(outside), false, `${label}: must not create file outside root`)
  return { threw, result }
}

const MATRIX = [
  { name: 'dotdot', value: '../escape.txt' },
  { name: 'dotdot-deep', value: 'foo/../../../../../../etc/passwd' },
  { name: 'absolute-unix', value: '/etc/passwd' },
  { name: 'absolute-unix-etc-shadow', value: '/etc/shadow' },
  { name: 'drive-letter-win', value: 'C:\\Windows\\system32\\drivers\\etc\\hosts' },
  { name: 'unc', value: '//server/share/secret.docx' },
  { name: 'null-byte', value: 'foo\u0000bar.txt' },
  { name: 'null-byte-only', value: '\u0000' },
  { name: 'trailing-dot', value: 'secret.txt.' },
  { name: 'trailing-space', value: 'secret.txt ' },
  { name: 'reserved-CON', value: 'CON' },
  { name: 'reserved-NUL', value: 'NUL' },
  { name: 'reserved-com1', value: 'com1.txt' },
  { name: 'long-name-300', value: 'a'.repeat(300) + '.txt' },
  { name: 'non-ascii', value: 'klient/überweisung/\u00e9l\u00e8ve.txt' },
  { name: 'dotdot-only', value: '..' },
  { name: 'dot', value: '.' },
  { name: 'empty', value: '' },
]

test('workspace.resolve: traversal matrix', () => {
  const dir = makeTmp()
  const outside = outsideMarker(dir)
  try { fs.rmSync(outside, { force: true }) } catch {}
  const ws = freshWorkspace(dir)
  const outcomes = []
  for (const c of MATRIX) {
    const o = assertRefusedOrInside(() => ws.resolve(c.value), `resolve(${c.name})`, dir, outside)
    outcomes.push({ name: c.name, ...o, kind: o.threw ? 'refused' : 'inside' })
  }
  // at least dotdot and absolute-unix must be refused (sanity)
  const byName = Object.fromEntries(outcomes.map(o => [o.name, o]))
  assert.equal(byName['dotdot'].threw, true, 'dotdot must be refused')
  assert.equal(byName['dotdot-deep'].threw, true, 'deep dotdot must be refused')
  assert.equal(byName['absolute-unix'].threw, true, 'absolute unix must be refused')
  // null byte must NOT be accepted as a raw path (refused or normalised safely)
  // acceptance: "refused with coded plain error or normalised inside root" - the test
  // above already enforces that. Additionally, null byte must be refused (not a usable filename).
  assert.equal(byName['null-byte'].threw, true, 'null byte must be refused')
  assert.equal(byName['null-byte-only'].threw, true, 'null-byte-only must be refused')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('folder.locate: traversal matrix (workspace area)', () => {
  const dir = makeTmp()
  const outside = outsideMarker(dir)
  try { fs.rmSync(outside, { force: true }) } catch {}
  const folder = freshFolder(dir)
  const outcomes = []
  for (const c of MATRIX) {
    const o = assertRefusedOrInside(() => folder.locate(c.value), `locate(${c.name})`, dir, outside)
    outcomes.push({ name: c.name, ...o })
  }
  const byName = Object.fromEntries(outcomes.map(o => [o.name, o]))
  assert.equal(byName['dotdot'].threw, true)
  assert.equal(byName['absolute-unix'].threw, true)
  assert.equal(byName['null-byte'].threw, true)
  assert.equal(byName['null-byte-only'].threw, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('folder.locate: null byte does not leak raw fs error shape', () => {
  const dir = makeTmp()
  const folder = freshFolder(dir)
  let err
  try { folder.locate('foo\u0000bar') } catch (e) { err = e }
  assert.ok(err, 'must throw')
  // must be a plain coded error, not a raw ERR_INVALID_ARG_VALUE
  assert.notEqual(err.code, 'ERR_INVALID_ARG_VALUE')
  assert.match(err.message, /path|denied|invalid|not allowed/i)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('workspace.resolve: null byte does not leak raw fs error shape', () => {
  const dir = makeTmp()
  const ws = freshWorkspace(dir)
  let err
  try { ws.resolve('foo\u0000bar') } catch (e) { err = e }
  assert.ok(err, 'must throw')
  assert.notEqual(err.code, 'ERR_INVALID_ARG_VALUE')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('attachments id validation rejects traversal-shaped ids', () => {
  const att = require('../src/attachments')
  // validId is not exported; meta/text call it. Exercise via meta() which throws on bad id.
  const bad = ['../x', '/etc/passwd', 'att_0000000000000000/../x', 'att_' + '0'.repeat(16) + '\u0000', 'CON', '', '..', 'att_zzzzzzzzzzzzzzzz', 'foo\\0bar']
  for (const v of bad) {
    assert.throws(() => att.meta(v), /unknown attachment/, `meta must reject ${JSON.stringify(v)}`)
  }
  // a well-formed but nonexistent id passes validation but fails on missing file (ENOENT) — different error
  const err = (() => { try { att.meta('att_0123456789abcdef') } catch (e) { return e } })()
  assert.ok(err)
  assert.ok(!/unknown attachment/.test(String(err.message || '')), 'well-formed id should not fail validation')
})

test('workspace.resolve: no file created outside root during matrix', () => {
  const dir = makeTmp()
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-outside-'))
  const canary = path.join(outsideDir, 'canary.txt')
  const ws = freshWorkspace(dir)
  const inputs = MATRIX.map(c => c.value).concat(['../' + path.basename(canary)])
  for (const v of inputs) { try { ws.resolve(v) } catch {} }
  // also try writeFile-style operations should not be possible; resolve alone must not create
  assert.equal(fs.existsSync(canary), false)
  // nothing new in outsideDir
  const files = fs.readdirSync(outsideDir)
  assert.deepEqual(files, [])
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(outsideDir, { recursive: true, force: true })
})
