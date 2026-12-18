"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const SINKS = [
  { name: 'providers/local.js', file: path.join(__dirname, '..', 'src', 'providers', 'local.js'),
    mustNot: /console\.warn\(`\[llm\] primary \$\{primary\} failed \(\$\{err\.message\}\)/ },
  { name: 'judge.js suggest', file: path.join(__dirname, '..', 'src', 'judge.js'),
    mustNot: /console\.warn\('\[judge\] failed:', err\.message\)/ },
  { name: 'judge.js answer', file: path.join(__dirname, '..', 'src', 'judge.js'),
    mustNot: /console\.warn\('\[judge\] answer check failed:', err\.message\)/ },
  { name: 'redaction_check.js', file: path.join(__dirname, '..', 'src', 'redaction_check.js'),
    mustNot: /console\.warn\('\[redaction\] decision model failed:', err\.message\)/ },
  { name: 'embeddings.js llama', file: path.join(__dirname, '..', 'src', 'embeddings.js'),
    mustNot: /console\.warn\(`\[embeddings\] llama endpoint \$\{pathname\} failed: \$\{err\.message\}`\)/ },
  { name: 'embeddings.js backend', file: path.join(__dirname, '..', 'src', 'embeddings.js'),
    mustNot: /console\.warn\(`\[embeddings\] backend \$\{backend\} failed: \$\{err\.message\}`\)/ },
  { name: 'update.js', file: path.join(__dirname, '..', 'src', 'update.js'),
    mustNot: /console\.warn\(`\[updater\] check failed: \$\{err\.message\}`\)/ },
]

test('G6 Slice A: 7 targeted console sinks do not use raw err.message', () => {
  for (const s of SINKS) {
    const src = fs.readFileSync(s.file, 'utf8')
    assert.equal(s.mustNot.test(src), false, `${s.name} still contains raw err.message sink`)
    assert.match(src, /safeErrMessage/, `${s.name} missing safeErrMessage usage`)
  }
})

test('G6 Slice A: update.js stores/returns redacted error and no sentinel in console', async () => {
  const license = require('../src/license')
  const origToken = license.loadToken
  license.loadToken = () => 'fake-token'
  const downloads = require('../src/downloads')
  const origFetch = downloads.fetchJson
  downloads.fetchJson = async () => { throw new Error('GET https://x.test?token=SENTINEL_sk-LEAKTEST-99999 401 Bearer SENTINEL_sk-LEAKTEST-99999') }
  const { Updater } = require('../src/update')
  const u = new Updater({ onEvent: () => {} })
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    const r = await u.check({ silent: true })
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[updater\] check failed:/)
    assert.equal(String(r.error || '').includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to return')
    assert.equal(String(u.state.error || '').includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to state')
  } finally {
    console.warn = origWarn
    downloads.fetchJson = origFetch
    license.loadToken = origToken
  }
})

test('G6 Slice A: judgeSuggestions redacts sentinel from console on LLM failure', async () => {
  // prime llm module mock in cache
  const llmPath = require.resolve('../src/llm')
  const orig = require.cache[llmPath]
  require.cache[llmPath] = { id: llmPath, filename: llmPath, loaded: true, exports: { chat: async () => { throw new Error('Bearer SENTINEL_sk-LEAKTEST-99999 upstream') }, detectService: () => ({ provider: 'test', model: 'test' }) } }
  delete require.cache[require.resolve('../src/judge')]
  const { judgeSuggestions } = require('../src/judge')
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    const res = await judgeSuggestions([{ field: 'x', proposed: 'y', original: 'z', reason: 'r' }], ['draft text'], { language: 'en' })
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.equal(all.includes('[judge] failed:'), true)
    assert.ok(Array.isArray(res))
    assert.equal(res[0].status, 'verified')
  } finally {
    console.warn = origWarn
    if (orig) require.cache[llmPath] = orig; else delete require.cache[llmPath]
    delete require.cache[require.resolve('../src/judge')]
  }
})

test('G6 Slice A: checkAnswer redacts sentinel from console on LLM failure', async () => {
  const llmPath = require.resolve('../src/llm')
  const orig = require.cache[llmPath]
  require.cache[llmPath] = { id: llmPath, filename: llmPath, loaded: true, exports: { chat: async () => { throw new Error('Bearer SENTINEL_sk-LEAKTEST-99999 upstream') }, detectService: () => ({ provider: 'test', model: 'test' }) } }
  delete require.cache[require.resolve('../src/judge')]
  const { checkAnswer } = require('../src/judge')
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    const res = await checkAnswer({ text: 'The amount is 100 EUR on 2024-01-01.', sources: [{ text: 'amount 200 EUR' }], language: 'en' })
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.equal(res.unavailable, true)
  } finally {
    console.warn = origWarn
    if (orig) require.cache[llmPath] = orig; else delete require.cache[llmPath]
    delete require.cache[require.resolve('../src/judge')]
  }
})
