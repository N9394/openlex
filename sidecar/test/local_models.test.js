"use strict"
/**
 * Pure/env logic of src/local_models.js: the Ollama loopback address
 * (ollamaBase), the RAM sizing override (ramGb), the versioned model
 * catalog + hardware/task-aware recommendation (681f), and the size
 * blurb (goodFor).
 * Network/process paths (detect/pull/installed/use/remove) are covered
 * by model_picker.test.js e2e and are out of scope here. Offline: env
 * vars are saved/restored around every case.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')

const lm = require('../src/local_models')

const DEFAULT_BASE = 'http://127.0.0.1:11434'

function withEnv(patch, fn) {
  const keys = Object.keys(patch)
  const saved = {}
  for (const k of keys) saved[k] = process.env[k]
  try {
    for (const k of keys) {
      if (patch[k] === undefined) delete process.env[k]
      else process.env[k] = patch[k]
    }
    return fn()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

test('ollamaBase: defaults to loopback Ollama when OLLAMA_HOST is unset/blank', () => {
  for (const v of [undefined, '', '   ']) {
    withEnv({ OLLAMA_HOST: v }, () => assert.equal(lm.ollamaBase(), DEFAULT_BASE, JSON.stringify(v)))
  }
})

test('ollamaBase: accepts loopback hosts (bare, with port, with scheme/trailing slash/query)', () => {
  const cases = [
    ['127.0.0.1', 'http://127.0.0.1:11434'],
    ['127.0.0.1:11435', 'http://127.0.0.1:11435'],
    ['http://127.0.0.1:11435/', 'http://127.0.0.1:11435'],
    ['localhost', 'http://localhost:11434'],
    ['localhost:9999', 'http://localhost:9999'],
    ['https://localhost:8443', 'https://localhost:8443'],
    ['http://[::1]:11434', 'http://[::1]:11434'],
    ['[::1]', 'http://[::1]:11434'],
    ['http://localhost:11434/path?x=1', 'http://localhost:11434'],
  ]
  for (const [input, want] of cases) {
    withEnv({ OLLAMA_HOST: input }, () => assert.equal(lm.ollamaBase(), want, input))
  }
})

test('ollamaBase: bind-all 0.0.0.0 is dialled via loopback', () => {
  for (const v of ['0.0.0.0', '0.0.0.0:11434']) {
    withEnv({ OLLAMA_HOST: v }, () => assert.equal(lm.ollamaBase(), DEFAULT_BASE, v))
  }
})

test('ollamaBase: any non-loopback host is refused and falls back to the loopback default', () => {
  const cases = [
    '192.168.1.20:11434',
    'evil.example.com:11434',
    'http://127.0.0.1@evil.com:11434', // userinfo trick: real host is evil.com
    '127.0.0.1.evil.com',
    '::1', // unbracketed IPv6 is not a parseable URL host here
    'ftp://127.0.0.1:11434', // non-http scheme with a host:port is not an Ollama URL
  ]
  for (const v of cases) {
    withEnv({ OLLAMA_HOST: v }, () => assert.equal(lm.ollamaBase(), DEFAULT_BASE, v))
  }
})

test('ollamaBase: unparseable values fall back to the loopback default', () => {
  for (const v of ['http://:11434', 'http://127.0.0.1:99999', 'http://127.0.0.1:abc']) {
    withEnv({ OLLAMA_HOST: v }, () => assert.equal(lm.ollamaBase(), DEFAULT_BASE, v))
  }
})

test('ramGb: OPENLEX_RAM_GB positive override wins; zero/negative/garbage falls back to total memory', () => {
  const fallback = Math.round(os.totalmem() / 1024 ** 3)
  withEnv({ OPENLEX_RAM_GB: undefined }, () => assert.equal(lm.ramGb(), fallback))
  for (const v of ['0', '-2', 'abc', '']) {
    withEnv({ OPENLEX_RAM_GB: v }, () => assert.equal(lm.ramGb(), fallback, JSON.stringify(v)))
  }
  withEnv({ OPENLEX_RAM_GB: '16.5' }, () => assert.equal(lm.ramGb(), 16.5))
  withEnv({ OPENLEX_RAM_GB: ' 24 ' }, () => assert.equal(lm.ramGb(), 24))
})

test('catalog: the shipped model_catalog.json loads and carries the expected entries', () => {
  const cat = lm.loadCatalog()
  assert.equal(cat.source, 'file')
  assert.ok(cat.version >= 1)
  const ids = cat.entries.map((e) => e.id)
  assert.equal(new Set(ids).size, ids.length, 'ids unique')
  for (const id of ['lotus-2', 'qwen3.5-9b', 'qwen3-14b', 'gpt-oss-20b', 'mistral-small-3.2', 'gemma3-27b', 'mistral-medium-3.5', 'qwen3-32b']) {
    assert.ok(ids.includes(id), id)
  }
  const lotus = cat.entries.find((e) => e.id === 'lotus-2')
  assert.equal(lotus.legal, true)
  assert.equal(lotus.ollama, null, 'Lotus is a GGUF/distribution model, not an Ollama download')
})

test('recommend: RAM-only picks the largest model inside the 80%-of-RAM fit rule', () => {
  // 8 GB RAM -> downloads up to 6.4 GB fit; largest fitting is Qwen3.5 9B (5.4).
  assert.equal(lm.recommend(8).name, 'qwen3.5:9b')
  // 24 GB RAM, VRAM unknown -> up to 19.2 GB fit; 32B (20 GB) does not;
  // the params tie-break picks GPT-OSS 20B over Qwen3 14B at the size cap.
  assert.equal(lm.recommend(24).name, 'gpt-oss:20b')
  // Tiny/degenerate RAM still yields a pick (smallest fallback).
  // With the Qwen3.5 4B default, the smallest downloadable model is now Qwen3.5 4B.
  assert.equal(lm.recommend(1).name, 'qwen3.5:4b')
  assert.equal(lm.recommend(NaN).name, 'qwen3.5:4b')
})

test('recommend: 12 GB VRAM / 24 GB RAM (owner box) picks a fully-fitting 14B, never 32B', () => {
  const pick = lm.recommend(24, 12)
  assert.equal(pick.name, 'qwen3:14b')
  assert.equal(pick.fitNote, 'gpu')
  const ranked = lm.rankModels({ ram: 24, vram: 12 })
  const b32 = ranked.options.find((o) => o.id === 'qwen3-32b')
  assert.equal(b32.fitNote, 'too-slow')
  assert.equal(b32.fits, false)
  const gemma = ranked.options.find((o) => o.id === 'gemma3-27b')
  assert.equal(gemma.fitNote, 'spill', '27B spills on a 12 GB card: fits RAM, warns')
  assert.equal(gemma.spill, true)
})

test('recommend: installed beats downloadable; legal task prefers installed Lotus 2', () => {
  const installedQwen = lm.recommend(24, 12, { ollama: [{ name: 'qwen3.5:9b', sizeGb: 5.4 }] })
  assert.equal(installedQwen.name, 'qwen3.5:9b')
  assert.equal(installedQwen.installed, true)
  const legal = lm.recommend(24, 12, { gguf: [{ name: 'lotus-2-reasoning-q4_k_m', sizeGb: 5.2 }] }, 'legal')
  assert.equal(legal.id, 'lotus-2')
  assert.equal(legal.legal, true)
  assert.match(legal.why.en, /legal model/)
  const noLotus = lm.recommend(24, 12, {}, 'legal')
  assert.notEqual(noLotus.id, 'lotus-2')
  assert.match(noLotus.why.en, /not found on this computer/)
})

test('recommend: returns a copy; mutating the pick cannot corrupt the catalog', () => {
  const pick = lm.recommend(24, 12)
  pick.name = 'mutated'
  assert.equal(lm.recommend(24, 12).name, 'qwen3:14b')
})

test('recommend: without an argument it sizes from ramGb() (env override path)', () => {
  withEnv({ OPENLEX_RAM_GB: '8' }, () => assert.equal(lm.recommend().name, 'qwen3.5:9b'))
  withEnv({ OPENLEX_RAM_GB: '32' }, () => assert.equal(lm.recommend().name, 'gpt-oss:20b'))
})

test('goodFor: size blurbs switch at 3.5 / 7 / 13 GB', () => {
  assert.match(lm.goodFor(2.5).en, /^Quick questions/)
  assert.match(lm.goodFor(3.5).en, /^Everyday questions/)
  assert.match(lm.goodFor(5).en, /^Everyday questions/)
  assert.match(lm.goodFor(0).en, /^Everyday questions/)
  assert.match(lm.goodFor(7).en, /^Longer documents/)
  assert.match(lm.goodFor(12.9).en, /^Longer documents/)
  assert.match(lm.goodFor(13).en, /^The most careful answers/)
  assert.match(lm.goodFor(20).en, /^The most careful answers/)
  // German line is always present alongside the English one.
  assert.ok(lm.goodFor(2.5).de.length > 0)
})
