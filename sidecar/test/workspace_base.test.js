"use strict"
/**
 * The workspace root is the confinement boundary for every file tool:
 * setBase must refuse broad/system/data roots (item 169) — `/`, the
 * home folder, a parent of home, the temp folder itself, system
 * folders, OpenLex's own data folder, and symlinks that leave the
 * allowed area — while a dedicated folder under home or under the
 * temp folder (tests) is accepted and created.
 *
 * On pristine main setBase accepted every path (POST
 * /api/config/workspace {path:"/"} returned base "/"), so the refusal
 * tests fail there.
 *
 *   node --test test/workspace_base.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-wsbase-'))
process.env.LEXVAULT_DATA_DIR = path.join(DATA, 'data')
process.env.OPENLEX_DATA_DIR = process.env.LEXVAULT_DATA_DIR
process.env.OPENLEX_WORKSPACE = path.join(DATA, 'env-default')

const ws = require('../src/workspace')
const { DATA_DIR } = require('../src/config')

const GOOD = path.join(DATA, 'workspace')
const POSIX = process.platform !== 'win32'
const homeMade = []

function resetGood() {
  ws.setBase(GOOD)
  assert.strictEqual(ws.base(), GOOD)
}

test.after(() => {
  for (const d of homeMade) fs.rmSync(d, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('setBase refuses broad, system, temp-root and data-dir roots and keeps the current base', () => {
  resetGood()
  const cases = [
    [path.parse(GOOD).root, /specific folder/],
    [os.homedir(), /specific folder/],
    [`${os.homedir()}${path.sep}`, /specific folder/],
    ['~', /specific folder/],
    [path.dirname(os.homedir()), /specific folder/],
    [os.tmpdir(), /specific folder/],
    [DATA_DIR, /data folder/],
    [path.dirname(DATA_DIR), /data folder/],
  ]
  if (POSIX) cases.push(['/etc', /system folder/], ['/opt', /system folder/])
  for (const [candidate, re] of cases) {
    assert.throws(() => ws.setBase(candidate), re, candidate)
    assert.strictEqual(ws.base(), GOOD, `${candidate} must not become the base`)
  }
})

test('setBase refuses a symlink that leaves the allowed area (to / or a system folder)', { skip: !POSIX }, () => {
  resetGood()
  const toRoot = path.join(DATA, 'link-root')
  const toEtc = path.join(DATA, 'link-etc')
  fs.symlinkSync('/', toRoot)
  fs.symlinkSync('/etc', toEtc)
  try {
    assert.throws(() => ws.setBase(toRoot), /specific folder|inside your home folder/)
    assert.throws(() => ws.setBase(toEtc), /system folder|inside your home folder/)
    assert.strictEqual(ws.base(), GOOD)
  } finally {
    fs.unlinkSync(toRoot)
    fs.unlinkSync(toEtc)
  }
})

test('setBase refuses dangling-symlink shortcuts and keeps the current base', { skip: !POSIX }, () => {
  resetGood()
  const dangling = path.join(DATA, 'link-dangling')
  const loop = path.join(DATA, 'link-loop')
  fs.symlinkSync(path.join(os.tmpdir(), `openlex-wsbase-outside-${process.pid}`, 'nope'), dangling)
  fs.symlinkSync(loop, loop)
  try {
    assert.throws(() => ws.setBase(dangling), /broken shortcut/)
    assert.throws(() => ws.setBase(path.join(dangling, 'new')), /broken shortcut/)
    assert.throws(() => ws.setBase(loop), /broken shortcut/)
    assert.strictEqual(ws.base(), GOOD)
  } finally {
    fs.unlinkSync(dangling)
    fs.unlinkSync(loop)
  }
})

test('a mkdir failure does not move the base (existing file as candidate)', () => {
  resetGood()
  const file = path.join(DATA, 'not-a-folder')
  fs.writeFileSync(file, 'x')
  assert.throws(() => ws.setBase(file), /could not create the workspace folder/)
  assert.strictEqual(ws.base(), GOOD)
})

test('a dedicated folder under the temp folder is accepted and created', () => {
  const dir = path.join(DATA, 'new', 'nested')
  assert.strictEqual(fs.existsSync(dir), false)
  assert.strictEqual(ws.setBase(dir), dir)
  assert.ok(fs.statSync(dir).isDirectory(), 'folder was created')
  assert.throws(() => ws.resolve('../outside.csv'), /outside the OpenLex workspace/)
})

test('a dedicated folder under the home folder is accepted (incl. ~ spelling), then cleaned up', () => {
  const name = `.openlex-wsbase-test-${process.pid}`
  const dir = path.join(os.homedir(), name)
  homeMade.push(dir)
  assert.strictEqual(ws.setBase(dir), dir)
  assert.ok(fs.statSync(dir).isDirectory())
  const dir2 = path.join(os.homedir(), `${name}-2`)
  homeMade.push(dir2)
  assert.strictEqual(ws.setBase(`~/${name}-2`), dir2)
})

test('null, undefined and empty keep the current base; a non-string is refused', () => {
  resetGood()
  assert.strictEqual(ws.setBase(null), GOOD)
  assert.strictEqual(ws.setBase(undefined), GOOD)
  assert.strictEqual(ws.setBase('  '), GOOD)
  assert.throws(() => ws.setBase(123), /must be a string/)
  assert.throws(() => ws.setBase({}), /must be a string/)
  assert.strictEqual(ws.base(), GOOD)
})

test('applySavedBase falls back to the default base for a refused saved workspace, without throwing', () => {
  resetGood()
  const configPath = path.join(DATA_DIR, 'agent-config.json')
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ workspace: path.parse(GOOD).root }))
  assert.strictEqual(ws.applySavedBase(), ws.DEFAULT_BASE)
  assert.strictEqual(ws.base(), ws.DEFAULT_BASE)
  assert.match(ws.savedBaseProblem(), /saved workspace folder cannot be used/)
  fs.writeFileSync(configPath, JSON.stringify({ workspace: GOOD }))
  assert.strictEqual(ws.applySavedBase(), GOOD)
  assert.strictEqual(ws.savedBaseProblem(), null)
})

test('a successful setBase clears a stale saved-workspace problem', () => {
  const configPath = path.join(DATA_DIR, 'agent-config.json')
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ workspace: path.parse(GOOD).root }))
  ws.applySavedBase()
  assert.match(ws.savedBaseProblem(), /saved workspace folder cannot be used/)
  ws.setBase(GOOD)
  assert.strictEqual(ws.savedBaseProblem(), null)
  fs.writeFileSync(configPath, JSON.stringify({ workspace: GOOD }))
  ws.applySavedBase()
})

test('an invalid OPENLEX_WORKSPACE env default falls back instead of becoming the base', (t) => {
  if (!POSIX) { t.skip('POSIX root spelling'); return }
  const childData = path.join(DATA, 'child-data')
  const script = `const ws = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'workspace'))}); console.log(JSON.stringify({ base: ws.base(), def: ws.DEFAULT_BASE }))`
  const r = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, LEXVAULT_DATA_DIR: childData, OPENLEX_DATA_DIR: childData, OPENLEX_WORKSPACE: '/' },
  })
  assert.strictEqual(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.notStrictEqual(out.base, '/')
  assert.strictEqual(out.base, out.def)
  assert.match(out.def, /LexVault$/)

  // An env default that is an existing file is unusable too.
  const fileWs = path.join(DATA, 'env-file-ws')
  const script2 = `const fs = require('fs'); fs.writeFileSync(process.env.WSFILE, 'x'); const ws = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'workspace'))}); console.log(JSON.stringify({ base: ws.base(), def: ws.DEFAULT_BASE }))`
  const r2 = spawnSync(process.execPath, ['-e', script2], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, LEXVAULT_DATA_DIR: childData, OPENLEX_DATA_DIR: childData, OPENLEX_WORKSPACE: fileWs, WSFILE: fileWs },
  })
  assert.strictEqual(r2.status, 0, r2.stderr)
  const out2 = JSON.parse(r2.stdout.trim().split('\n').at(-1))
  assert.notStrictEqual(out2.base, fileWs)
  assert.match(out2.def, /LexVault$/)
})

test('a refused setBase does not weaken downstream confinement', () => {
  resetGood()
  assert.throws(() => ws.setBase(path.parse(GOOD).root), /specific folder/)
  assert.throws(() => ws.resolve('/etc/passwd'), /outside the OpenLex workspace/)
  assert.throws(() => ws.resolve('../../etc/passwd'), /outside the OpenLex workspace/)
  assert.strictEqual(ws.resolve('matter/file.txt'), path.join(GOOD, 'matter', 'file.txt'))
})
