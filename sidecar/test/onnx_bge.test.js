"use strict"
/**
 * Direct loader-contract tests for the in-process BGE-M3 embedder
 * (onnx_bge.js), which previously had zero direct tests on main.
 *
 * Offline: no model present, no network, no hang.
 *   node --test test/onnx_bge.test.js
 *
 * Contract pinned here:
 *   - exported surface is exactly { embed, encodeOne, ready, encodeText,
 *     MODEL_PATH, TOK_DIR } plus the underscore test seams
 *     { _TOKENIZER, _downloadHfFile, _sha256File }.
 *   - ready() needs the ONNX runtime AND both asset files on disk; it is
 *     synchronous and never downloads.
 *   - encodeText is a pure token wrapper (special tokens, int64 masks,
 *     512-token truncation) driven by an injected tokenizer stub.
 *   - embed()/encodeOne() with no runtime reject promptly with
 *     ONNX_UNAVAILABLE before any download is attempted (no network,
 *     no hang) and leave no download artifacts.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-bge-'))
process.env.LEXVAULT_DATA_DIR = DATA

const runtime = require('../src/onnx_runtime')
const bge = require('../src/onnx_bge')

const missing = (name) => Object.assign(new Error(`Cannot find module '${name}'\nRequire stack:\n- /x/onnxruntime-node/dist/index.js`), { code: 'MODULE_NOT_FOUND' })
function fakeOrt() {
  return {
    Tensor: function Tensor() {},
    InferenceSession: { create: async () => { throw new Error('session create must not be reached in loader-contract tests') } },
  }
}
const fakeTokenizers = { Tokenizer: function Tokenizer() {} }
const loaderMissing = (name) => { throw missing(name) }
const loaderWith = (ort) => (name) => {
  if (name === 'onnxruntime-node') return ort
  if (name === '@huggingface/tokenizers') return fakeTokenizers
  throw missing(name)
}
const modelFile = path.join(DATA, 'models', 'bge-m3-int8.onnx')
const tokFile = path.join(DATA, 'models', 'bge-m3-tokenizer', 'tokenizer.json')
function placeFiles({ model = false, tok = false } = {}) {
  fs.mkdirSync(path.dirname(modelFile), { recursive: true })
  fs.mkdirSync(path.dirname(tokFile), { recursive: true })
  if (model) fs.writeFileSync(modelFile, 'x')
  if (tok) fs.writeFileSync(tokFile, '{}')
}
function clearFiles() {
  fs.rmSync(path.join(DATA, 'models'), { recursive: true, force: true })
}
async function rejectsWithin(promise, ms, code) {
  let timer
  const hung = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hung beyond ${ms}ms`)), ms) })
  try {
    await assert.rejects(Promise.race([promise, hung]), (err) => err && err.code === code)
  } finally {
    clearTimeout(timer)
  }
}

test.after(() => {
  runtime.setLoader(null)
  clearFiles()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('export surface is exactly the loader contract', () => {
  assert.deepStrictEqual(Object.keys(bge).sort(), ['MODEL_PATH', 'TOK_DIR', '_TOKENIZER', '_downloadHfFile', '_sha256File', 'embed', 'encodeOne', 'encodeText', 'ready'])
  for (const k of ['embed', 'encodeOne', 'ready', 'encodeText', 'MODEL_PATH', '_downloadHfFile', '_sha256File']) {
    assert.strictEqual(typeof bge[k], 'function', k)
  }
  assert.strictEqual(typeof bge._TOKENIZER, 'object')
  assert.strictEqual(typeof bge.TOK_DIR, 'string')
  assert.strictEqual(bge.MODEL_PATH(), modelFile)
  assert.strictEqual(bge.TOK_DIR, path.join(DATA, 'models', 'bge-m3-tokenizer'))
})

test('ready() needs runtime + model + tokenizer file; sync, no download', () => {
  const cases = [
    { label: 'no runtime, no files', loader: loaderMissing, model: false, tok: false, want: false },
    { label: 'no runtime, both files', loader: loaderMissing, model: true, tok: true, want: false },
    { label: 'runtime, no files', loader: loaderWith(fakeOrt()), model: false, tok: false, want: false },
    { label: 'runtime, model only', loader: loaderWith(fakeOrt()), model: true, tok: false, want: false },
    { label: 'runtime, tokenizer only', loader: loaderWith(fakeOrt()), model: false, tok: true, want: false },
    { label: 'runtime, both files', loader: loaderWith(fakeOrt()), model: true, tok: true, want: true },
  ]
  for (const c of cases) {
    clearFiles()
    placeFiles(c)
    runtime.setLoader(c.loader)
    const got = bge.ready()
    assert.strictEqual(typeof got, 'boolean', `${c.label}: boolean`)
    assert.strictEqual(got, c.want, c.label)
  }
  clearFiles()
})

test('encodeText wraps specials as int64, masks all 1s, truncates to 512', () => {
  let seenOpts = null
  let seenTexts = []
  const tokWith = (ids) => ({
    encode(text, opts) { seenOpts = opts; seenTexts.push(text); return { ids } },
  })
  // Small input: <s> body </s>
  let enc = bge.encodeText(tokWith([10, 20, 30]), 'hi')
  assert.deepStrictEqual(seenOpts, { add_special_tokens: false })
  assert.ok(enc.input_ids.data instanceof BigInt64Array)
  assert.deepStrictEqual(Array.from(enc.input_ids.data), [0n, 10n, 20n, 30n, 2n])
  assert.deepStrictEqual(Array.from(enc.attention_mask.data), [1n, 1n, 1n, 1n, 1n])
  // Empty / nullish text still yields the two special tokens (nullish -> '')
  seenTexts = []
  for (const text of ['', null, undefined]) {
    enc = bge.encodeText(tokWith([]), text)
    assert.deepStrictEqual(Array.from(enc.input_ids.data), [0n, 2n], String(text))
    assert.deepStrictEqual(Array.from(enc.attention_mask.data), [1n, 1n])
  }
  assert.deepStrictEqual(seenTexts, ['', '', ''])
  // Long input: body truncated so total is MAX_TOKENS (512), specials stay
  enc = bge.encodeText(tokWith(Array.from({ length: 600 }, (_, i) => i + 100)), 'long')
  assert.strictEqual(enc.input_ids.data.length, 512)
  assert.strictEqual(enc.input_ids.data[0], 0n)
  assert.strictEqual(enc.input_ids.data[511], 2n)
  assert.strictEqual(enc.input_ids.data[1], 100n)
  assert.strictEqual(enc.input_ids.data[510], 609n)
  assert.strictEqual(enc.attention_mask.data.length, 512)
  assert.ok(Array.from(enc.attention_mask.data).every((m) => m === 1n))
})

test('embed/encodeOne reject promptly with ONNX_UNAVAILABLE when runtime is not bundled — no download, no hang, repeatable', async () => {
  clearFiles()
  runtime.setLoader(loaderMissing)
  assert.strictEqual(bge.ready(), false)
  // First call: must reject (code ONNX_UNAVAILABLE) well inside the race,
  // and must not have created any model/tokenizer artifact (ort() throws
  // before ensureRuntime reaches the download manager).
  await rejectsWithin(bge.embed(['hello']), 3000, 'ONNX_UNAVAILABLE')
  await rejectsWithin(bge.encodeOne('hello'), 3000, 'ONNX_UNAVAILABLE')
  await rejectsWithin(bge.embed([]), 3000, 'ONNX_UNAVAILABLE')
  assert.strictEqual(fs.existsSync(modelFile), false, 'no model file downloaded')
  assert.strictEqual(fs.existsSync(bge.TOK_DIR), false, 'no tokenizer dir created')
  // Repeatable: a second failure is the same prompt rejection, not a hang
  // on a cached rejected promise.
  await rejectsWithin(bge.embed(['hello again']), 3000, 'ONNX_UNAVAILABLE')
})
