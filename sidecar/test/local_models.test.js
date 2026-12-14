"use strict"
/**
 * Pure/env logic of src/local_models.js: the Ollama loopback address
 * (ollamaBase), the RAM sizing override (ramGb), the model tier table
 * and recommendation (MODELS/recommend), and the size blurb (goodFor).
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

test('MODELS: the tier table is exactly the four shipped sizes', () => {
  assert.deepEqual(lm.MODELS, [
    { minGb: 0, name: 'qwen3:4b', title: 'Qwen3 4B', sizeGb: 2.5, gguf: 'Qwen/Qwen3-4B-GGUF:Q4_K_M' },
    { minGb: 12, name: 'qwen3:8b', title: 'Qwen3 8B', sizeGb: 5.2, gguf: 'Qwen/Qwen3-8B-GGUF:Q4_K_M' },
    { minGb: 24, name: 'qwen3:14b', title: 'Qwen3 14B', sizeGb: 9.3, gguf: 'Qwen/Qwen3-14B-GGUF:Q4_K_M' },
    { minGb: 48, name: 'qwen3:32b', title: 'Qwen3 32B', sizeGb: 20, gguf: 'Qwen/Qwen3-32B-GGUF:Q4_K_M' },
  ])
})

test('recommend: picks the largest tier whose minGb the machine meets (boundaries inclusive)', () => {
  const cases = [
    [-1, 'qwen3:4b'], [0, 'qwen3:4b'], [1, 'qwen3:4b'], [11.9, 'qwen3:4b'],
    [12, 'qwen3:8b'], [23.9, 'qwen3:8b'],
    [24, 'qwen3:14b'], [47.9, 'qwen3:14b'],
    [48, 'qwen3:32b'], [1000, 'qwen3:32b'],
    [NaN, 'qwen3:4b'],
  ]
  for (const [gb, want] of cases) {
    assert.equal(lm.recommend(gb).name, want, String(gb))
  }
  // The pick is a copy: mutating it must not corrupt the tier table.
  const pick = lm.recommend(48)
  pick.name = 'mutated'
  assert.equal(lm.MODELS[3].name, 'qwen3:32b')
})

test('recommend: without an argument it sizes from ramGb() (env override path)', () => {
  withEnv({ OPENLEX_RAM_GB: '8' }, () => assert.equal(lm.recommend().name, 'qwen3:4b'))
  withEnv({ OPENLEX_RAM_GB: '16' }, () => assert.equal(lm.recommend().name, 'qwen3:8b'))
  withEnv({ OPENLEX_RAM_GB: '32' }, () => assert.equal(lm.recommend().name, 'qwen3:14b'))
  withEnv({ OPENLEX_RAM_GB: '64' }, () => assert.equal(lm.recommend().name, 'qwen3:32b'))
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
