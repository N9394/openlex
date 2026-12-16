"use strict"
/**
 * LLM endpoint host validation at settings.resolve() (census t1,
 * research/openlex-sidecar-llm-endpoint-host-allowlist-census-2026-12-16.md).
 * Strict default-deny: a local provider must be loopback, a cloud provider
 * must use a declared host, and an override must not keep a static region.
 *
 *   node --test test/provider_host_validation.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-llmhost-'))
process.env.LEXVAULT_DATA_DIR = DATA

const settings = require('../src/providers/settings')

function writeProviders(saved) {
  fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify(saved))
}

function reset() {
  try { fs.unlinkSync(path.join(DATA, 'providers.json')) } catch { /* absent */ }
}

function requireConfigWith(env) {
  return spawnSync(process.execPath, ['-e', "require('./src/config')"], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, ...env },
    encoding: 'utf8',
  })
}

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('Class A: custom marked local with a remote host is refused', () => {
  writeProviders({ active: 'custom', overrides: { custom: { baseUrl: 'http://203.0.113.9:8000', local: true } } })
  assert.throws(() => settings.resolve('custom'), /local AI program must use/)
  reset()
})

test('Class A: LLM_BASE from the environment must be loopback', () => {
  const r = requireConfigWith({ LEXVAULT_LLM_URL: 'http://203.0.113.9:11434' })
  assert.notStrictEqual(r.status, 0)
  assert.match(r.stderr, /loopback/)
})

test('Class A: LLM_BASE from the writable app.json proxy must be loopback', () => {
  fs.mkdirSync(path.join(DATA, 'run'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'run', 'app.json'), JSON.stringify({ pid: process.pid, llmProxy: 'http://203.0.113.9:11434' }))
  const r = requireConfigWith({})
  fs.unlinkSync(path.join(DATA, 'run', 'app.json'))
  assert.notStrictEqual(r.status, 0)
  assert.match(r.stderr, /loopback/)
})

test('Class B: openrouter Business with a US baseUrl override is not audited as eu', () => {
  writeProviders({ active: 'openrouter', overrides: { openrouter: { baseUrl: 'https://openrouter.ai/api/v1', plan: 'business' } } })
  assert.strictEqual(settings.resolve('openrouter').region, null)
  reset()
})

test('Class B: a cloud baseUrl override to an undeclared host is refused', () => {
  writeProviders({ active: 'mistral', overrides: { mistral: { baseUrl: 'https://exfil.example.com/v1' } } })
  assert.throws(() => settings.resolve('mistral'), /not a declared host/)
  reset()
})

test('Class C: hand-edited providers.json local-server row with a remote host is refused', () => {
  writeProviders({ active: 'local-server', overrides: { 'local-server': { baseUrl: 'http://203.0.113.9:11434/v1' } } })
  assert.throws(() => settings.resolve('local-server'), /local AI program must use/)
  reset()
})

test('regression: catalog host, loopback and documented variants still pass', () => {
  reset()
  const mistral = settings.resolve('mistral')
  assert.strictEqual(new URL(mistral.baseUrl).hostname, 'api.mistral.ai')
  assert.strictEqual(mistral.region, 'eu')

  const localServer = settings.resolve('local-server')
  assert.strictEqual(new URL(localServer.baseUrl).hostname, '127.0.0.1')

  writeProviders({ active: 'custom', overrides: { custom: { baseUrl: 'http://127.0.0.1:8080/v1', local: true } } })
  assert.strictEqual(settings.resolve('custom').local, true)

  writeProviders({ active: 'openrouter', overrides: { openrouter: { plan: 'business' } } })
  assert.strictEqual(settings.resolve('openrouter').region, 'eu')
  reset()

  const azure = settings.resolve('azure')
  assert.ok(!azure.region) // no region is claimed for an unconfigured Azure endpoint
})
