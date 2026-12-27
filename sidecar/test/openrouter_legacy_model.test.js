"use strict"
/**
 * Upgrades kept the old OpenRouter default qwen/qwen3.5-9b as a saved model
 * override. It has no endpoint on the strict EU-host list, so chat failed with
 * OpenRouter 404 "No allowed providers are available for the selected model".
 * The strict preset now falls back to the catalog default; turning EU-only
 * routing off keeps an explicit qwen/qwen3.5-9b choice.
 *
 *   node --test test/openrouter_legacy_model.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-or-legacy-'))
process.env.LEXVAULT_DATA_DIR = DATA

const settings = require('../src/providers/settings')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

const write = (saved) => fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify(saved))

test('saved old OpenRouter default falls back to the current default under strict EU routing', () => {
  write({ active: 'openrouter', overrides: { openrouter: { model: 'qwen/qwen3.5-9b' } } })
  const p = settings.resolve('openrouter')
  assert.strictEqual(p.model, 'anthropic/claude-sonnet-4.5')
  assert.strictEqual(p.euProviders, true)
})

test('with EU-only routing off, an explicit qwen/qwen3.5-9b choice is kept', () => {
  write({ active: 'openrouter', overrides: { openrouter: { model: 'qwen/qwen3.5-9b', euProviders: false } } })
  const p = settings.resolve('openrouter')
  assert.strictEqual(p.model, 'qwen/qwen3.5-9b')
  assert.strictEqual(p.euProviders, false)
})
