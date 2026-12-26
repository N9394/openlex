"use strict"
/**
 * Workspace history: a delete purges the kept versions by default, keeping
 * them for restore is an explicit opt-in, and history stays owner-only.
 *
 *   node --test test/workspace_history.test.js
 *
 * writeFile keeps the previous content under .openlex/history before every
 * overwrite; without a purge path the app showed the document gone while up
 * to 20 full copies stayed on disk (H1 census:
 * research/openlex-workspace-history-residue-2026-12-16.md). POSIX only.
 */

const { test, after } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const skipPosix = process.platform === 'win32' ? 'POSIX file modes only (Windows: user-profile ACLs)' : false
const WS = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ws-history-'))
fs.chmodSync(WS, 0o755) // a real workspace (Documents) is made under the default umask
process.env.OPENLEX_WORKSPACE = WS
process.umask(0o022)

const ws = require('../src/workspace')
ws.setBase(WS)

const CANARY = 'CANARY-client-text-7f3a9'
const REL = path.join('Matter One', 'canary.md')
const HIST = path.join(WS, '.openlex', 'history')
const histDir = () => path.join(HIST, REL)

const writeFour = () => { for (let i = 1; i <= 4; i++) ws.writeFile(REL, `${CANARY} content v${i}\n`) }
const allFiles = (dir) => {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...allFiles(p))
    else out.push(p)
  }
  return out
}
const canaryCopies = () => allFiles(HIST).filter((p) => fs.readFileSync(p, 'latin1').includes(CANARY))

test('a default delete purges the kept versions - no client text stays behind', { skip: skipPosix }, () => {
  writeFour()
  assert.strictEqual(ws.versions(REL).length, 3)
  const r = ws.remove(REL)
  assert.strictEqual(r.removed, true)
  assert.strictEqual(r.kept_versions, false)
  assert.strictEqual(r.purged, 3)
  assert.strictEqual(fs.existsSync(histDir()), false)
  assert.deepStrictEqual(canaryCopies(), [])
  assert.throws(() => ws.restoreVersion(REL), /no earlier version/)
})

test('the explicit opt-in keeps the versions and restore still works', { skip: skipPosix }, () => {
  writeFour()
  const r = ws.remove(REL, { keepVersions: true })
  assert.strictEqual(r.kept_versions, true)
  assert.strictEqual(ws.versions(REL).length, 3)
  const back = ws.restoreVersion(REL)
  assert.ok(fs.existsSync(back.path))
  assert.match(fs.readFileSync(back.path, 'utf8'), new RegExp(CANARY))
})

test('history files are 0600 in 0700 folders', { skip: skipPosix }, () => {
  for (const p of allFiles(HIST)) assert.strictEqual(fs.statSync(p).mode & 0o777, 0o600, p)
  for (let d = path.dirname(histDir()); d.startsWith(HIST) && d !== HIST; d = path.dirname(d)) {
    assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700, d)
  }
  assert.strictEqual(fs.statSync(HIST).mode & 0o777, 0o700)
})

test('deleting a path that does not exist is not an error', { skip: skipPosix }, () => {
  const r = ws.remove('never-written.md')
  assert.strictEqual(r.removed, false)
  assert.strictEqual(r.purged, 0)
})

after(() => fs.rmSync(WS, { recursive: true, force: true }))
