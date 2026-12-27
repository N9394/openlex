"use strict"
/**
 * Provider model scraper (providers/model_catalog.js): normalises the
 * provider's model list, marks free OpenRouter endpoints, merges friendly
 * catalog labels and caches the result.
 *
 *   node --test test/model_scraper.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-model-catalog-'))
process.env.LEXVAULT_DATA_DIR = DATA

const catalog = require('../src/providers/model_catalog')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

const OR_PAYLOAD = {
  data: [
    { id: 'anthropic/claude-sonnet-4.5', name: 'Anthropic: Claude Sonnet 4.5', context_length: 1000000, pricing: { prompt: '0.000003', completion: '0.000015' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
    { id: 'google/gemma-4-31b-it:free', name: 'Google: Gemma 4 31B  (free)', context_length: 262144, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
    { id: 'openrouter/free', name: 'Free Models Router', context_length: 200000, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
    // Not free: Lyria charges per request even though token prices are zero.
    { id: 'google/lyria-4', name: 'Google: Lyria 4', context_length: 1000000, pricing: { prompt: '0', completion: '0', request: '0.1' }, architecture: { input_modalities: ['text'], output_modalities: ['text', 'audio'] } },
    // Non-text output: not a chat model.
    { id: 'vendor/image-only', name: 'Image only', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
  ],
}

test('scrapes OpenRouter models, marks free endpoints, merges friendly labels and caches', async () => {
  let fetched = null
  const fakeFetch = async (url, opts) => {
    fetched = { url, opts }
    return { ok: true, status: 200, json: async () => OR_PAYLOAD }
  }
  const r = await catalog.list('openrouter', { refresh: true, fetchImpl: fakeFetch })
  assert.match(fetched.url, /\/models$/)
  assert.strictEqual(r.provider, 'openrouter')
  assert.strictEqual(r.cached, false)
  assert.strictEqual(r.source, 'openrouter')
  const gemma = r.models.find((m) => m.id === 'google/gemma-4-31b-it:free')
  assert.strictEqual(gemma.free, true)
  assert.strictEqual(gemma.context, 262144)
  assert.strictEqual(gemma.label, 'Google: Gemma 4 31B (free)', 'whitespace collapsed in provider name')
  assert.strictEqual(r.models.find((m) => m.id === 'openrouter/free').free, true)
  assert.strictEqual(r.models.find((m) => m.id === 'google/lyria-4').free, false, 'request-priced model is not free')
  assert.ok(!r.models.some((m) => m.id === 'vendor/image-only'), 'non-text models are filtered out')
  const sonnet = r.models.find((m) => m.id === 'anthropic/claude-sonnet-4.5')
  assert.strictEqual(sonnet.free, false)
  assert.strictEqual(sonnet.label, 'Claude Sonnet 4.5', 'static catalog friendly label merged')
  assert.ok(sonnet.note && sonnet.note.en, 'static note kept')
  assert.strictEqual(sonnet.priceIn, 3)
  assert.strictEqual(sonnet.priceOut, 15)
  assert.ok(fs.existsSync(path.join(catalog.CACHE_DIR, 'openrouter.json')))

  // Fresh cache: no network call needed.
  const cached = await catalog.list('openrouter', { fetchImpl: async () => { throw new Error('must not fetch') } })
  assert.strictEqual(cached.cached, true)
  assert.strictEqual(cached.models.length, r.models.length)
  assert.strictEqual(cached.models.find((m) => m.id === 'google/gemma-4-31b-it:free').free, true)
})

test('falls back to saved catalog choices when a provider cannot be scraped', async () => {
  const r = await catalog.list('bedrock', { fetchImpl: async () => { throw new Error('must not fetch') } })
  assert.match(r.error, /no model list API/)
  assert.deepStrictEqual(r.models.map((m) => m.id), ['eu.anthropic.claude-sonnet-5-5', 'eu.anthropic.claude-opus-5-5'])
  assert.strictEqual(r.models[0].label, 'Claude Sonnet 5.5')
  assert.strictEqual(r.models[0].free, false)
})

test('normalizeOpenAICompatible accepts arrays, data lists and model maps', () => {
  assert.deepStrictEqual(catalog.normalizeOpenAICompatible({ data: [{ id: 'gpt-5.1', name: 'GPT-5.1' }] })[0], { id: 'gpt-5.1', label: 'GPT-5.1', free: false, context: null })
  assert.strictEqual(catalog.normalizeOpenAICompatible(['a', 'b']).length, 2)
  assert.strictEqual(catalog.normalizeOpenAICompatible({ models: [{ name: 'llama' }] })[0].id, 'llama')
})

test('listAll calls every provider endpoint and labels each model with its provider', async () => {
  const seen = []
  const fakeFetch = async (url) => {
    seen.push(url)
    if (/openrouter\.ai/.test(url)) return { ok: true, status: 200, json: async () => OR_PAYLOAD }
    return { ok: false, status: 500, json: async () => ({}) }
  }
  const r = await catalog.listAll({ refresh: true, fetchImpl: fakeFetch })
  assert.strictEqual(r.provider, 'all')
  assert.ok(seen.some((u) => /openrouter\.ai.*\/models/.test(u)), 'OpenRouter models endpoint called')
  const free = r.models.filter((m) => m.free)
  assert.ok(free.some((m) => m.provider === 'openrouter' && m.id === 'google/gemma-4-31b-it:free'))
  const gemma = r.models.find((m) => m.id === 'google/gemma-4-31b-it:free' && m.provider === 'openrouter')
  assert.deepStrictEqual(gemma.providerLabel, { en: 'OpenRouter', de: 'OpenRouter' })
  // A provider that could not be scraped (no key, unsupported API) is not
  // shown as available in the all-services list.
  assert.ok(!r.models.some((m) => m.provider === 'bedrock'), 'unavailable endpoints stay out of the all-services list')
  assert.strictEqual(r.models.every((m) => m.provider === 'openrouter'), true)
})
