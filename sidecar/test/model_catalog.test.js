"use strict"
/**
 * 681f: versioned model catalog + hardware/task-aware ranking +
 * legacy GGUF detection. Offline: temp data/home dirs, sparse fake
 * GGUFs, env overrides for RAM/VRAM. No downloads, no GPU, no network
 * beyond refused loopback probes inside detect().
 *
 *   node --test test/model_catalog.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-catalog-'))
const DATA = path.join(ROOT, 'data')
const HOME = path.join(ROOT, 'home')
fs.mkdirSync(path.join(DATA, 'models'), { recursive: true })
fs.mkdirSync(HOME, { recursive: true })
process.env.LEXVAULT_DATA_DIR = DATA
process.env.HOME = HOME
process.env.USERPROFILE = HOME // Windows os.homedir() ignores HOME
process.env.OPENLEX_RAM_GB = '24'
process.env.OPENLEX_VRAM_GB = '12'
delete process.env.LEXVAULT_LLM_MODEL
delete process.env.OPENLEX_LLM_MODEL

const lm = require('../src/local_models')

function fakeGguf(name, gib) {
  const f = path.join(DATA, 'models', name)
  fs.writeFileSync(f, 'GGUF')
  fs.truncateSync(f, Math.round(gib * 1024 ** 3))
  return f
}

test('loadCatalog: unreadable file falls back to the built-in mini-catalog, loudly', () => {
  const bad = path.join(ROOT, 'broken.json')
  fs.writeFileSync(bad, '{not json')
  const cat = lm.loadCatalog(bad)
  assert.equal(cat.source, 'builtin')
  assert.equal(cat.version, 0)
  assert.ok(cat.entries.length >= 4)
  assert.ok(cat.entries.some((e) => e.id === 'lotus-2'))
  assert.equal(lm.loadCatalog(path.join(ROOT, 'missing.json')).source, 'builtin')
  const dup = path.join(ROOT, 'dup.json')
  fs.writeFileSync(dup, JSON.stringify({ catalogVersion: 9, models: [{ id: 'x', title: 'X' }, { id: 'x', title: 'X again' }] }))
  assert.equal(lm.loadCatalog(dup).source, 'builtin', 'duplicate ids are rejected loudly')
})

test('parseVramMiB: nvidia-smi CSV (MiB) to GB, garbage to null', () => {
  assert.equal(lm.parseVramMiB('12282\n'), 12)
  assert.equal(lm.parseVramMiB('  8192  \n4096'), 8)
  assert.equal(lm.parseVramMiB(''), null)
  assert.equal(lm.parseVramMiB('garbage'), null)
  assert.equal(lm.parseVramMiB(null), null)
})

test('vramGb: env override wins', () => {
  assert.equal(lm.vramGb(), 12)
})

test('legacyModelDirs: win32 adds the lexvault-test box and AppData installs; linux adds home only', () => {
  const win = lm.legacyModelDirs('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, 'C:\\Users\\x')
  assert.ok(win.includes('C:\\lexvault-test\\models'), win.join(' | '))
  assert.ok(win.some((d) => d.includes('AppData') && d.includes('lexvault') && d.includes('models')), win.join(' | '))
  assert.ok(win.some((d) => d.includes('AppData') && d.includes('OpenLex') && d.includes('models')), win.join(' | '))
  const lin = lm.legacyModelDirs('linux', {}, '/home/x')
  assert.deepEqual(lin, [path.join('/home/x', '.lexvault', 'models')])
})

test('fitFor: gpu / spill / too-slow / too-big / cpu boundaries (heuristic, no quality claims)', () => {
  const e = (paramsB, sizeGb) => ({ paramsB, sizeGb })
  assert.equal(lm.fitFor(e(14, 9.3), 9.3, 24, 12).fitNote, 'gpu') // 9.3*1.25=11.6 <= 12
  assert.equal(lm.fitFor(e(27, 17), 17, 24, 12).fitNote, 'spill') // 21.25 > 12 but 17 <= 19.2
  assert.equal(lm.fitFor(e(32, 20), 20, 24, 12).fitNote, 'too-slow') // 32B on a 12 GB card
  assert.equal(lm.fitFor(e(32, 20), 20, 24, 64).fitNote, 'gpu')
  assert.equal(lm.fitFor(e(27, 17), 17, 24, null).fitNote, 'cpu')
  assert.equal(lm.fitFor(e(27, 21), 21, 24, null).fitNote, 'too-big') // 21 > 19.2
  assert.equal(lm.fitFor({ paramsB: null, sizeGb: null }, null, 24, 12).fitNote, 'unknown-size')
})

test('detect: GGUFs in the models folder (incl. Lotus 2) are found, measured, and ranked', async () => {
  fakeGguf('lotus-2-reasoning-q4_k_m.gguf', 5.2)
  fakeGguf('qwen3.5-9b-q4_k_m.gguf', 5.4)
  const det = await lm.detect('legal')
  assert.equal(det.ramGb, 24)
  assert.equal(det.vramGb, 12)
  assert.equal(det.catalog.source, 'file')
  assert.ok(det.gguf.some((g) => g.name === 'lotus-2-reasoning-q4_k_m'), JSON.stringify(det.gguf))
  const lotusOpt = det.options.find((o) => o.id === 'lotus-2')
  assert.equal(lotusOpt.installed, true)
  assert.equal(lotusOpt.installedVia, 'gguf')
  assert.ok(Math.abs(lotusOpt.sizeGb - 5.2) < 0.15, `measured size, got ${lotusOpt.sizeGb}`)
  assert.equal(det.recommended.id, 'lotus-2', 'legal task: installed Lotus 2 wins')
  assert.equal(det.recommended.legal, true)
  assert.equal(det.recommended.installed, true)
  assert.match(det.recommended.why.en, /legal model/)
  const general = await lm.detect()
  assert.equal(general.recommended.installed, true, 'general task prefers an installed model over downloading')
  assert.equal(general.recommended.fitNote, 'gpu')
})

test('detect: unknown task falls back to general ranking', async () => {
  const det = await lm.detect('nonsense')
  assert.equal(det.task, 'general')
})

test('catalogMatch: lookalike GGUFs never crown the wrong model (Spectacled major 1)', () => {
  const lotus = { id: 'lotus-2', ollama: null, match: ['lotus-2', 'lotus2'] }
  assert.equal(lm.catalogMatch(lotus, [], ['lotus-1-7b-q4_k_m.gguf']), null)
  assert.equal(lm.catalogMatch(lotus, [], ['not-lotus-backup.gguf']), null)
  assert.equal(lm.catalogMatch(lotus, [], ['lotus-2-reasoning-q4_k_m.gguf']), 'gguf')
  const mistral = { id: 'mistral-small-3.2', ollama: 'mistral-small3.2', match: ['mistral-small3.2', 'mistral-small-3.2'] }
  assert.equal(lm.catalogMatch(mistral, [], ['mistral_small_7b_v0.gguf']), null)
  assert.equal(lm.catalogMatch(mistral, [], ['mistral-small-3.2-24b-instruct-q4_k_m.gguf']), 'gguf')
  assert.equal(lm.catalogMatch(mistral, ['mistral-small3.2:latest'], []), 'ollama')
})

test('rankModels: big machines can reach larger picks; nothing-fits why is honest (majors 2+3)', () => {
  const big = lm.recommend(64, 32)
  assert.notEqual(big.name, 'qwen3:14b', '64 GB RAM / 32 GB VRAM must not be capped at 14B')
  assert.ok((big.paramsB || 0) >= 24, `expected a >=24B pick, got ${big.id}`)
  assert.equal(lm.recommend(64, null).name, 'gpt-oss:20b')
  const tiny = lm.rankModels({ ram: 1, vram: null })
  assert.equal(tiny.pick.id, 'qwen3.5-4b')
  assert.match(tiny.pick.why.en, /does not fit/)
  const lowRam = lm.rankModels({ ram: 2, vram: 12 })
  assert.doesNotMatch(lowRam.pick.why.en, /and memory/)
  const legalTiny = lm.rankModels({ ram: 1, vram: null, task: 'legal' })
  assert.match(legalTiny.pick.why.en, /not found on this computer and has no download source yet — suggesting .* instead, but it does not fit/)
  assert.match(legalTiny.pick.why.de, /passt nicht in den Arbeitsspeicher/)
})

test('detect: llama.cpp command names the installed GGUF file, never a placeholder (major 4)', async () => {
  const det = await lm.detect('legal')
  assert.match(det.llamacpp.command, /llama-server -m/)
  assert.match(det.llamacpp.command, /lotus-2-reasoning/)
  assert.doesNotMatch(det.llamacpp.command, /<model-repo>/)
})

test('legacy dirs: GGUFs under ~/.lexvault/models are detected but remove() refuses them (major 5)', async () => {
  const dir = path.join(HOME, '.lexvault', 'models')
  fs.mkdirSync(dir, { recursive: true })
  const f = path.join(dir, 'legacy-qwen3-8b-q4_k_m.gguf')
  fs.writeFileSync(f, 'GGUF')
  fs.truncateSync(f, Math.round(0.2 * 1024 ** 3))
  const det = await lm.detect()
  assert.ok(det.gguf.some((g) => g.name === 'legacy-qwen3-8b-q4_k_m'), JSON.stringify(det.gguf))
  await assert.rejects(lm.remove('gguf:legacy-qwen3-8b-q4_k_m.gguf'), /older OpenLex folder/)
  assert.ok(fs.existsSync(f), 'legacy file must survive the refused remove')
})
