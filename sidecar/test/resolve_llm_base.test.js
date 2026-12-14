"use strict"
/**
 * Direct tests for config.resolveLlmBase (load-time App-proxy switch).
 * Pinned:
 *   - LEXVAULT_LLM_URL_STRICT=1 bypasses the registry entirely.
 *   - A missing/unparseable registry falls back to the pinned URL.
 *   - A dead pid (process.kill throws ESRCH) falls back to the pinned URL.
 *   - A live pid with llmProxy returns the proxy URL.
 *   - A live pid without llmProxy falls back to the pinned URL.
 *
 *   node --test sidecar/test/resolve_llm_base.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function freshConfig(env, registryContent) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-llmbase-'))
  const saved = {}
  // Write registry BEFORE requiring config: resolveLlmBase() runs at load time.
  if (registryContent !== undefined) {
    const regDir = path.join(data, 'run')
    fs.mkdirSync(regDir, { recursive: true })
    const body = typeof registryContent === 'string' ? registryContent : JSON.stringify(registryContent)
    fs.writeFileSync(path.join(regDir, 'app.json'), body)
  }
  for (const k of Object.keys(env || {})) { saved[k] = process.env[k]; process.env[k] = env[k] }
  saved.LEXVAULT_DATA_DIR = process.env.LEXVAULT_DATA_DIR
  process.env.LEXVAULT_DATA_DIR = data
  saved.LEXVAULT_LLM_URL_STRICT = process.env.LEXVAULT_LLM_URL_STRICT
  if (env && !Object.prototype.hasOwnProperty.call(env, 'LEXVAULT_LLM_URL_STRICT')) {
    delete process.env.LEXVAULT_LLM_URL_STRICT
  }
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
  }
  const config = require('../src/config')
  return { config, data, saved, restore() {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
    }
    for (const k of Object.keys(require.cache)) {
      if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
    }
    fs.rmSync(data, { recursive: true, force: true })
  } }
}

test('strict=1 ignores a live registry and returns the pinned URL', () => {
  const { config, restore } = freshConfig(
    { LEXVAULT_LLM_URL: 'http://127.0.0.1:11434', LEXVAULT_LLM_URL_STRICT: '1' },
    { pid: process.pid, llmProxy: 'http://127.0.0.1:9999' },
  )
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})

test('missing registry falls back to the pinned URL', () => {
  const { config, restore } = freshConfig({ LEXVAULT_LLM_URL: 'http://127.0.0.1:11434' })
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})

test('unparseable registry falls back to the pinned URL', () => {
  const { config, restore } = freshConfig({ LEXVAULT_LLM_URL: 'http://127.0.0.1:11434' }, '{not json')
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})

test('dead pid in registry falls back to the pinned URL', () => {
  const { config, restore } = freshConfig(
    { LEXVAULT_LLM_URL: 'http://127.0.0.1:11434' },
    { pid: 99999999, llmProxy: 'http://127.0.0.1:9999' },
  )
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})

test('live pid with llmProxy returns the proxy URL', () => {
  const { config, restore } = freshConfig(
    { LEXVAULT_LLM_URL: 'http://127.0.0.1:11434' },
    { pid: process.pid, llmProxy: 'http://127.0.0.1:9999' },
  )
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:9999')
  } finally { restore() }
})

test('live pid without llmProxy falls back to the pinned URL', () => {
  const { config, restore } = freshConfig(
    { LEXVAULT_LLM_URL: 'http://127.0.0.1:11434' },
    { pid: process.pid },
  )
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})