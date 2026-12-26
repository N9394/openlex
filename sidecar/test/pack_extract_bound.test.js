"use strict"
/**
 * Pack extraction is screened before anything is written: plain files and
 * directories only, relative names only, and no more bytes than the manifest
 * declares. The pack is untrusted until its manifest and signature verify.
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { ingestPack } = require('../src/pack_ingest')

const TOOLS = ['tar', 'zstd'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0)

/** Relative path for tar args (Windows bsdtar treats "C:" as a remote host). */
function tarPath(cwd, abs) {
  return path.relative(cwd, abs).split(path.sep).join('/')
}

/** Recompute one 512-byte ustar header checksum after mutating name bytes. */
function fixTarChecksum(block) {
  for (let i = 148; i < 156; i++) block[i] = 0x20
  let sum = 0
  for (let i = 0; i < 512; i++) sum += block[i]
  const oct = sum.toString(8).padStart(6, '0')
  block.write(oct, 148, 6, 'ascii')
  block[154] = 0
  block[155] = 0x20
}

/** Stage a pack: files + a manifest, tarred with the system tar. */
function stagePack(t, { files = {}, manifestFiles = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpack-bound-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage)
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(stage, name)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  const manifest = { format_version: 1, vector_dim: 1024, jurisdiction: 'DE', pack_version: '2026.1', chunk_count: 0, files: manifestFiles }
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest))
  const pack = path.join(root, 'p.lvpack')
  const made = spawnSync('tar', ['--zstd', '-cf', tarPath(stage, pack), 'manifest.json', ...Object.keys(files)], { cwd: stage })
  assert.strictEqual(made.status, 0, String(made.stderr))
  const work = path.join(root, 'work')
  fs.mkdirSync(work)
  return { root, stage, pack, work }
}

test('a pack that expands far beyond its manifest is refused before extraction', { skip: !TOOLS }, async (t) => {
  const bomb = Buffer.alloc(64 << 20) // 64 MB of zeros: a few KB compressed
  const { pack, work } = stagePack(t, { files: { 'ok.txt': 'hello', 'bomb.bin': bomb }, manifestFiles: { 'ok.txt': { size: 5, sha256: 'x' } } })
  await assert.rejects(() => ingestPack(pack, { workDir: work }), /refusing pack: archive holds/)
  assert.deepStrictEqual(fs.readdirSync(work), [], 'nothing may be written before the screen passes')
})

test('a symlink entry is refused', { skip: !TOOLS }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpack-bound-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage)
  fs.symlinkSync('/etc', path.join(stage, 'link'))
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({ format_version: 1, vector_dim: 1024, files: {} }))
  const pack = path.join(root, 'p.lvpack')
  assert.strictEqual(spawnSync('tar', ['--zstd', '-cf', tarPath(stage, pack), 'manifest.json', 'link'], { cwd: stage }).status, 0)
  const work = path.join(root, 'work')
  fs.mkdirSync(work)
  await assert.rejects(() => ingestPack(pack, { workDir: work }), /refusing pack: entry is not a file or directory/)
  assert.deepStrictEqual(fs.readdirSync(work), [])
})

test('an entry with .. in its name is refused', { skip: !TOOLS }, async (t) => {
  // Build a normal tar, then rewrite one entry name to "../ok.txt" and
  // recompress. This avoids GNU-only --transform (absent on macOS bsdtar).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpack-bound-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage)
  fs.writeFileSync(path.join(stage, 'ok.txt'), 'hello')
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({ format_version: 1, vector_dim: 1024, files: {} }))
  const raw = path.join(root, 'raw.tar')
  const made = spawnSync('tar', ['-cf', tarPath(stage, raw), 'manifest.json', 'ok.txt'], { cwd: stage })
  assert.strictEqual(made.status, 0, String(made.stderr))
  const buf = fs.readFileSync(raw)
  const needle = Buffer.from('ok.txt\0')
  const pos = buf.indexOf(needle)
  assert.ok(pos >= 0 && pos % 512 === 0, 'ok.txt header not found at block boundary')
  const repl = Buffer.alloc(100) // ustar name field
  Buffer.from('../ok.txt').copy(repl)
  repl.copy(buf, pos)
  fixTarChecksum(buf.subarray(pos, pos + 512))
  fs.writeFileSync(raw, buf)
  const pack = path.join(root, 'p.lvpack')
  const zipped = spawnSync('zstd', ['-q', '-f', raw, '-o', pack])
  assert.strictEqual(zipped.status, 0, String(zipped.stderr))
  const work = path.join(root, 'work')
  fs.mkdirSync(work)
  await assert.rejects(() => ingestPack(pack, { workDir: work }), /refusing pack: unsafe entry name/)
  assert.deepStrictEqual(fs.readdirSync(work), [])
})

test('a pack within its manifest still extracts', { skip: !TOOLS }, async (t) => {
  // A wrong checksum stops the ingest right after extraction, before any Qdrant call.
  const { pack, work } = stagePack(t, { files: { 'ok.txt': 'hello' }, manifestFiles: { 'ok.txt': { size: 5, sha256: '0'.repeat(64) } } })
  await assert.rejects(() => ingestPack(pack, { workDir: work }), /checksum mismatch/)
  assert.strictEqual(fs.readFileSync(path.join(work, 'ok.txt'), 'utf8'), 'hello')
})
