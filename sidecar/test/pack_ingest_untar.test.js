"use strict"
/**
 * pack_ingest.untar() preflight containment (item36/159, b5db223830c9 @68327c3).
 *
 * Crafted tar members must be rejected BEFORE extraction: dotdot segments,
 * absolute paths, and symlink/hardlink/device entries. A good pack must still
 * extract. Pins both the sidecar and desktop copies (item46 parity).
 *
 *   node --test test/pack_ingest_untar.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const { untar, assertSafeTarEntries, assertSafePackEntryName } = require('../src/pack_ingest')
const desktop = require('../../desktop/electron/sidecars/pack_ingest')

function hasCmd(cmd) {
  const r = spawnSync('sh', ['-lc', `command -v ${cmd}`], { stdio: 'ignore' })
  return r.status === 0
}

const HAS_TAR = hasCmd('tar')
const HAS_ZSTD = hasCmd('zstd')
const HAS_PY = hasCmd('python3')

function mkd(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeTarZst(outPath, builderPy) {
  // builderPy is a python script body that receives OUT_TAR env and writes a tar.
  const tmp = mkd('pack-build-')
  const tarPath = path.join(tmp, 'pack.tar')
  const py = spawnSync('python3', ['-c', builderPy], {
    env: { ...process.env, OUT_TAR: tarPath },
    encoding: 'utf8',
  })
  assert.strictEqual(py.status, 0, `python tar build failed: ${py.stderr || py.stdout}`)
  const z = spawnSync('zstd', ['-q', '-f', '-o', outPath, '--', tarPath], { encoding: 'utf8' })
  assert.strictEqual(z.status, 0, `zstd compress failed: ${z.stderr || z.stdout}`)
  fs.rmSync(tmp, { recursive: true, force: true })
}

const GOOD_BUILDER = `
import tarfile, os, io
out = os.environ['OUT_TAR']
with tarfile.open(out, 'w') as t:
    for name, data in [('manifest.json','{"ok":true}\\n'), ('data/file.txt','hello\\n')]:
        b = data.encode()
        ti = tarfile.TarInfo(name)
        ti.size = len(b)
        t.addfile(ti, io.BytesIO(b))
`

const DOTDOT_BUILDER = `
import tarfile, os, io
out = os.environ['OUT_TAR']
with tarfile.open(out, 'w') as t:
    b = b'escape'
    ti = tarfile.TarInfo('../escape_dotdot.txt')
    ti.size = len(b)
    t.addfile(ti, io.BytesIO(b))
`

const ABS_BUILDER = `
import tarfile, os, io
out = os.environ['OUT_TAR']
with tarfile.open(out, 'w') as t:
    b = b'abs'
    ti = tarfile.TarInfo('/tmp/probe36_abs_escape.txt')
    ti.size = len(b)
    t.addfile(ti, io.BytesIO(b))
`

function symlinkBuilder(outsideDir) {
  return `
import tarfile, os, io
out = os.environ['OUT_TAR']
outside = ${JSON.stringify(outsideDir)}
with tarfile.open(out, 'w') as t:
    # symlink entry pointing outside dest
    ln = tarfile.TarInfo('linkout')
    ln.type = tarfile.SYMTYPE
    ln.linkname = outside
    t.addfile(ln)
    # file that would be written through the symlink if extraction continued
    b = b'evil'
    ti = tarfile.TarInfo('linkout/evil.txt')
    ti.size = len(b)
    t.addfile(ti, io.BytesIO(b))
`
}

const HARDLINK_BUILDER = `
import tarfile, os, io
out = os.environ['OUT_TAR']
with tarfile.open(out, 'w') as t:
    b = b'origin'
    ti = tarfile.TarInfo('origin.txt')
    ti.size = len(b)
    t.addfile(ti, io.BytesIO(b))
    hl = tarfile.TarInfo('hardlink.txt')
    hl.type = tarfile.LNKTYPE
    hl.linkname = 'origin.txt'
    t.addfile(hl)
`

test('pack_ingest untar containment (item36/159)', { skip: !(HAS_TAR && HAS_ZSTD && HAS_PY) && 'needs tar+zstd+python3' }, async (t) => {
  await t.test('good pack extracts', () => {
    const tmp = mkd('pack-good-')
    const pack = path.join(tmp, 'good.tar.zst')
    const dest = path.join(tmp, 'dest')
    makeTarZst(pack, GOOD_BUILDER)
    untar(pack, dest)
    assert.strictEqual(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), '{"ok":true}\n')
    assert.strictEqual(fs.readFileSync(path.join(dest, 'data/file.txt'), 'utf8'), 'hello\n')
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  await t.test('dotdot entry rejected before extraction', () => {
    const tmp = mkd('pack-dotdot-')
    const pack = path.join(tmp, 'dotdot.tar.zst')
    const dest = path.join(tmp, 'dest')
    const outside = path.join(tmp, 'escape_dotdot.txt')
    makeTarZst(pack, DOTDOT_BUILDER)
    assert.throws(() => untar(pack, dest), /path traversal|unsafe/i)
    assert.ok(!fs.existsSync(outside), 'dotdot must not escape dest')
    // dest may exist but must not contain the escaped file
    const walk = fs.existsSync(dest) ? fs.readdirSync(dest) : []
    assert.deepStrictEqual(walk.filter(n => n.includes('escape')), [])
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  await t.test('absolute entry rejected before extraction', () => {
    const tmp = mkd('pack-abs-')
    const pack = path.join(tmp, 'abs.tar.zst')
    const dest = path.join(tmp, 'dest')
    makeTarZst(pack, ABS_BUILDER)
    assert.throws(() => untar(pack, dest), /absolute|unsafe/i)
    assert.ok(!fs.existsSync('/tmp/probe36_abs_escape.txt'), 'absolute entry must not write outside dest')
    // also must not land inside dest (we reject, not strip)
    const inside = path.join(dest, 'tmp', 'probe36_abs_escape.txt')
    assert.ok(!fs.existsSync(inside), 'absolute entry must not be stripped-and-extracted')
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  await t.test('symlink entry rejected before extraction (no planted symlink)', () => {
    const tmp = mkd('pack-sym-')
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'marker.txt'), 'ORIGINAL')
    const pack = path.join(tmp, 'sym.tar.zst')
    const dest = path.join(tmp, 'dest')
    makeTarZst(pack, symlinkBuilder(outside))
    assert.throws(() => untar(pack, dest), /unsafe pack entry type|symlink|unsafe/i)
    // critical: no symlink planted inside dest pointing outside
    const linkPath = path.join(dest, 'linkout')
    assert.ok(!fs.existsSync(linkPath), 'symlink must not be planted inside dest')
    // and the outside marker must be untouched
    assert.strictEqual(fs.readFileSync(path.join(outside, 'marker.txt'), 'utf8'), 'ORIGINAL')
    assert.ok(!fs.existsSync(path.join(outside, 'evil.txt')), 'must not write through symlink')
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  await t.test('hardlink entry rejected before extraction', () => {
    const tmp = mkd('pack-hard-')
    const pack = path.join(tmp, 'hard.tar.zst')
    const dest = path.join(tmp, 'dest')
    makeTarZst(pack, HARDLINK_BUILDER)
    assert.throws(() => untar(pack, dest), /unsafe pack entry type|unsafe/i)
    assert.ok(!fs.existsSync(path.join(dest, 'hardlink.txt')))
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

test('assertSafePackEntryName rejects traversal/absolute', () => {
  for (const bad of ['../x', 'a/../../x', '/abs', '\\\\unc\\x', 'C:/x', 'C:\\x']) {
    assert.throws(() => assertSafePackEntryName(bad), /unsafe/i, bad)
  }
  for (const ok of ['manifest.json', 'data/file.txt', 'a/b/c.parquet']) {
    assert.doesNotThrow(() => assertSafePackEntryName(ok), ok)
  }
})

test('desktop pack_ingest copy has same untar containment (item46 parity)', () => {
  // Both copies must expose the same containment surface and reject the same names.
  assert.strictEqual(typeof desktop.untar, 'function')
  assert.strictEqual(typeof desktop.assertSafeTarEntries, 'function')
  assert.strictEqual(typeof desktop.assertSafePackEntryName, 'function')
  for (const bad of ['../x', '/abs', 'C:/x']) {
    assert.throws(() => desktop.assertSafePackEntryName(bad), /unsafe/i, bad)
  }
})
