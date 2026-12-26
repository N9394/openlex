"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

function makeTar(dir, out, entries) {
  fs.mkdirSync(dir, { recursive: true })
  for (const [p, c] of Object.entries(entries)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c) }
  try { fs.rmSync(out, { force: true }) } catch {}
  execFileSync('tar', ['-cf', path.basename(out), '-C', dir, '.'], { cwd: path.dirname(out) })
}
function countTemps() {
  const names = fs.readdirSync(os.tmpdir())
  return { up: names.filter((n) => n.startsWith('openlex-update-')).length, back: names.filter((n) => n.startsWith('openlex-rollback-')).length }
}
function loadApply() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-leak-'))
  const install = path.join(tmp, 'install')
  fs.mkdirSync(path.join(install, 'sidecar', 'src'), { recursive: true })
  fs.mkdirSync(path.join(install, 'add-in'), { recursive: true })
  fs.writeFileSync(path.join(install, 'sidecar', 'src', 'server.js'), '// OLD')
  fs.writeFileSync(path.join(install, 'add-in', 'taskpane.html'), '<old>')
  fs.rmSync(path.join(install, 'sidecar', 'src'), { recursive: true, force: true })
  fs.cpSync(path.join(__dirname, '..', 'src'), path.join(install, 'sidecar', 'src'), { recursive: true })
  fs.writeFileSync(path.join(install, 'sidecar', 'package.json'), JSON.stringify({ name: 'openlex-sidecar', version: '0.0.0' }))
  const mod = require(path.join(install, 'sidecar', 'src', 'update.js'))
  return { mod, tmp, install }
}

test('applyUpdate leaves no temp dirs (success + failure arms)', async () => {
  const { mod, tmp, install } = loadApply()
  const payloadDir = path.join(tmp, 'payload')
  makeTar(payloadDir, path.join(tmp, 'good.tar'), { 'sidecar/src/server.js': '// NEW', 'add-in/taskpane.html': '<new>' })
  makeTar(path.join(tmp, 'empty'), path.join(tmp, 'empty.tar'), { 'readme.txt': 'hi' })
  fs.writeFileSync(path.join(tmp, 'bad.tar'), 'not a tar')

  const arms = [
    { name: 'success', arg: path.join(tmp, 'good.tar'), expectErr: false },
    { name: 'extract-throw', arg: path.join(tmp, 'bad.tar'), expectErr: true },
    { name: 'empty-payload', arg: path.join(tmp, 'empty.tar'), expectErr: true },
  ]
  for (const arm of arms) {
    fs.mkdirSync(path.join(install, 'sidecar', 'src'), { recursive: true })
    fs.mkdirSync(path.join(install, 'add-in'), { recursive: true })
    fs.writeFileSync(path.join(install, 'sidecar', 'src', 'server.js'), '// OLD')
    fs.writeFileSync(path.join(install, 'add-in', 'taskpane.html'), '<old>')
    const before = countTemps()
    let err = null
    try { await mod.applyUpdate.call({ pendingVersion: '0.9.9' }, arm.arg, () => {}) } catch (e) { err = e }
    const after = countTemps()
    assert.strictEqual(!!err, arm.expectErr, `${arm.name}: err=${err && err.message}`)
    assert.strictEqual(after.up - before.up, 0, `${arm.name}: leaked update dirs`)
    assert.strictEqual(after.back - before.back, 0, `${arm.name}: leaked rollback dirs`)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('sweepStaleUpdateTemps removes only old openlex temp dirs', () => {
  const { mod, tmp } = loadApply()
  const old = path.join(os.tmpdir(), 'openlex-update-stale-test-' + process.pid)
  const oldBack = path.join(os.tmpdir(), 'openlex-rollback-stale-test-' + process.pid)
  const fresh = path.join(os.tmpdir(), 'openlex-update-fresh-test-' + process.pid)
  fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'x'), 'x')
  fs.mkdirSync(oldBack, { recursive: true }); fs.writeFileSync(path.join(oldBack, 'x'), 'x')
  fs.mkdirSync(fresh, { recursive: true }); fs.writeFileSync(path.join(fresh, 'x'), 'x')
  const past = new Date(Date.now() - 25 * 3600 * 1000)
  fs.utimesSync(old, past, past); fs.utimesSync(oldBack, past, past)
  try {
    const removed = mod.sweepStaleUpdateTemps(Date.now())
    assert.ok(!fs.existsSync(old), 'old update dir swept')
    assert.ok(!fs.existsSync(oldBack), 'old rollback dir swept')
    assert.ok(fs.existsSync(fresh), 'fresh dir kept')
    assert.ok(removed.includes(path.basename(old)))
  } finally {
    fs.rmSync(old, { recursive: true, force: true })
    fs.rmSync(oldBack, { recursive: true, force: true })
    fs.rmSync(fresh, { recursive: true, force: true })
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
