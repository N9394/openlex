"use strict"
/**
 * Provider baseUrl must not point at this computer or the office network
 * (item 166-G1): the baseUrl carries the provider API key, so a hosted
 * provider aimed at a loopback/private/link-local/metadata address would
 * leak the key (and matter text) there. local-server stays loopback-only;
 * a custom endpoint the firm declares local may use the LAN/loopback but
 * never a link-local/metadata address. URLs with userinfo never pass.
 *
 *   node --test test/provider_baseurl.test.js
 *
 * Offline: settings validation only, no server is contacted.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-baseurl-'))
process.env.LEXVAULT_DATA_DIR = DATA

const settings = require('../src/providers/settings')
const guard = require('../src/web/guard')

const savedFile = () => {
  try { return fs.readFileSync(settings.SETTINGS_PATH, 'utf8') } catch { return null }
}

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true }) })

test('hosted and non-local custom providers refuse private/metadata baseUrls', () => {
  // Reset custom to non-local first so this test does not depend on
  // running before the declared-local test below.
  settings.update({ provider: 'custom', overrides: { local: false, baseUrl: 'https://api.example.com/v1' } })
  const cases = [
    ['custom', 'http://169.254.169.254/latest/'],
    ['custom', 'http://127.0.0.1:9999/'],
    ['custom', 'https://127.0.0.1:8080/'],
    ['custom', 'http://2130706433/'],
    ['custom', 'http://0x7f000001/'],
    ['custom', 'http://0177.0.0.1/'],
    ['custom', 'http://127.1/'],
    ['custom', 'http://0.0.0.0/'],
    ['custom', 'http://[::1]:9999/'],
    ['custom', 'http://[::]/'],
    ['custom', 'http://224.0.0.1/'],
    ['custom', 'http://[64:ff9b::a00:1]/'],
    ['custom', 'http://[64:ff9b:1:a9fe:a9fe:0:808:808]/'],
    ['custom', 'http://[2002:7f00:1::1]/'],
    ['custom', 'http://[2001::1]/'],
    ['custom', 'http://[::ffff:127.0.0.1]/'],
    ['custom', 'http://[::ffff:0:7f00:1]/'],
    ['custom', 'http://localhost:11434/v1'],
    ['custom', 'http://LOCALHOST:9999/v1'],
    ['custom', 'http://localhost./v1'],
    ['custom', 'http://127.0.0.1../v1'],
    ['custom', 'http://llm-server.local:8000/v1'],
    ['custom', 'http://metadata.google.internal/'],
    ['custom', 'http://metadata.google.com/'],
    ['custom', 'http://metadata/'],
    ['custom', 'http://instance-data/'],
    ['openrouter', 'http://127.0.0.1:9999/'],
    ['openrouter', 'http://169.254.169.254/'],
    ['openai', 'http://127.0.0.1:9999/v1'],
    ['anthropic', 'http://192.168.1.10/'],
    ['azure', 'http://10.0.0.5/v1'],
    ['mistral', 'http://172.16.0.1/v1'],
    ['bedrock', 'http://100.64.0.1/'],
  ]
  const resolvedBefore = new Map([...new Set(cases.map(([p]) => p))].map((p) => [p, settings.resolve(p).baseUrl]))
  for (const [provider, baseUrl] of cases) {
    const before = savedFile()
    assert.throws(() => settings.update({ provider, overrides: { baseUrl } }), /public http\(s\)|private|local address/, `${provider} ${baseUrl}`)
    assert.strictEqual(savedFile(), before, `${provider} ${baseUrl} must not be stored`)
  }
  for (const [provider, baseUrl] of resolvedBefore) assert.strictEqual(settings.resolve(provider).baseUrl, baseUrl, `${provider} override was not stored`)
})

test('baseUrls with userinfo are refused for every provider', () => {
  for (const [provider, baseUrl] of [
    ['custom', 'https://user:pass@api.example.com/v1'],
    ['openai', 'https://user@8.8.8.8/v1'],
    ['local-server', 'http://user@127.0.0.1:11434/v1'],
    ['custom', 'http://127.0.0.1%2f@example.com/'],
    ['custom', 'https://@8.8.8.8/v1'],
    ['local-server', 'http://:@127.0.0.1:11434/v1'],
  ]) {
    const before = savedFile()
    assert.throws(() => settings.update({ provider, overrides: { baseUrl } }), /userinfo/, `${provider} ${baseUrl}`)
    assert.strictEqual(savedFile(), before, `${provider} ${baseUrl} must not be stored`)
  }
})

test('legitimate public baseUrls are still accepted', () => {
  settings.update({ provider: 'custom', overrides: { baseUrl: 'https://api.example.com/v1' } })
  assert.strictEqual(settings.resolve('custom').baseUrl, 'https://api.example.com/v1')
  settings.update({ provider: 'openai', overrides: { baseUrl: 'https://api.openai.com/v1' } })
  assert.strictEqual(settings.resolve('openai').baseUrl, 'https://api.openai.com/v1')
  settings.update({ provider: 'openrouter', overrides: { baseUrl: 'https://eu.openrouter.ai/api/v1' } })
  assert.strictEqual(settings.resolve('openrouter').baseUrl, 'https://eu.openrouter.ai/api/v1')
  settings.update({ provider: 'mistral', overrides: { baseUrl: 'https://api.mistral.ai/v1' } })
  assert.strictEqual(settings.resolve('mistral').baseUrl, 'https://api.mistral.ai/v1')
})

test('local-server stays loopback-only', () => {
  for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://localhost:8080/v1', 'http://[::1]:8080/v1']) {
    settings.update({ provider: 'local-server', overrides: { baseUrl } })
    assert.strictEqual(settings.resolve('local-server').baseUrl, baseUrl.replace(/\/+$/, ''))
  }
  assert.throws(() => settings.update({ provider: 'local-server', overrides: { baseUrl: 'https://ai.example.com/v1' } }), /127\.0\.0\.1 or localhost/)
  assert.throws(() => settings.update({ provider: 'local-server', overrides: { baseUrl: 'http://169.254.169.254/' } }), /127\.0\.0\.1 or localhost/)
})

test('a custom endpoint declared local may use the LAN, never link-local/metadata', () => {
  settings.update({ provider: 'custom', overrides: { local: true, baseUrl: 'http://10.0.0.5:8000/v1' } })
  assert.strictEqual(settings.resolve('custom').local, true)
  // The saved declaration carries later baseUrl-only updates.
  settings.update({ provider: 'custom', overrides: { baseUrl: 'http://192.168.1.20:8000/v1' } })
  assert.strictEqual(settings.resolve('custom').baseUrl, 'http://192.168.1.20:8000/v1')
  settings.update({ provider: 'custom', overrides: { baseUrl: 'http://127.0.0.1:8000/v1' } })
  assert.strictEqual(settings.resolve('custom').baseUrl, 'http://127.0.0.1:8000/v1')
  for (const baseUrl of ['http://169.254.169.254/latest/', 'http://169.254.169.254../', 'http://[fe80::1]/', 'http://[::ffff:169.254.169.254]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[2002:a9fe:a9fe::1]/', 'http://100.100.100.200/', 'http://metadata.google.internal/', 'http://metadata.google.com/', 'http://instance-data/', 'http://[fd00:ec2::254]/']) {
    const before = savedFile()
    assert.throws(() => settings.update({ provider: 'custom', overrides: { local: true, baseUrl } }), /link-local or metadata/, baseUrl)
    assert.strictEqual(savedFile(), before, `${baseUrl} must not be stored`)
  }
  // The saved declaration alone does not open link-local either, and
  // switching the declaration off in the same update applies the
  // hosted rule again.
  assert.throws(() => settings.update({ provider: 'custom', overrides: { baseUrl: 'http://169.254.169.254/' } }), /link-local or metadata/)
  assert.throws(() => settings.update({ provider: 'custom', overrides: { local: false, baseUrl: 'http://127.0.0.1:9999/' } }), /public http\(s\)/)
  settings.update({ provider: 'custom', overrides: { local: true, baseUrl: 'http://10.0.0.5:8000/v1' } })
  assert.strictEqual(settings.resolve('custom').baseUrl, 'http://10.0.0.5:8000/v1')
})

test('the shared literal-host guard and link-local predicate', () => {
  assert.ok(guard.assertPublicLiteralUrl('https://api.example.com/v1'))
  assert.throws(() => guard.assertPublicLiteralUrl('http://127.0.0.1:9999/'), /private network/)
  assert.throws(() => guard.assertPublicLiteralUrl('https://user@8.8.8.8/'), /userinfo/)
  assert.throws(() => guard.assertPublicLiteralUrl('https://@8.8.8.8/'), /userinfo/)
  assert.strictEqual(guard.hasUserinfo('https://api.example.com/@deals'), false, '@ in the path is not userinfo')
  assert.ok(guard.isMetadataHost('metadata.google.com') && guard.isMetadataHost('instance-data') && !guard.isMetadataHost('api.example.com'))
  for (const ip of ['169.254.169.254', '169.254.170.2', 'fe80::1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '::ffff:0:a9fe:a9fe', '64:ff9b:1:a9fe:a9fe::1']) assert.ok(guard.linkLocalIp(ip), ip)
  for (const ip of ['127.0.0.1', '10.0.0.5', '8.8.8.8', '2606:4700:4700::1111', 'fd12::1']) assert.ok(!guard.linkLocalIp(ip), ip)
  for (const ip of ['2001::1', '64:ff9b:1:a9fe:a9fe::1', '::ffff:0:7f00:1']) assert.ok(guard.privateIp(ip), ip)
})

test('the test seam is off by default and only relaxes the hosted rule', () => {
  settings._setAllowPrivateBaseUrlForTest(true)
  try {
    settings.update({ provider: 'openai', overrides: { baseUrl: 'http://127.0.0.1:9999/v1' } })
    assert.strictEqual(settings.resolve('openai').baseUrl, 'http://127.0.0.1:9999/v1')
    assert.throws(() => settings.update({ provider: 'openai', overrides: { baseUrl: 'https://user@8.8.8.8/v1' } }), /userinfo/)
    assert.throws(() => settings.update({ provider: 'local-server', overrides: { baseUrl: 'https://ai.example.com/v1' } }), /127\.0\.0\.1 or localhost/)
  } finally {
    settings._setAllowPrivateBaseUrlForTest(false)
  }
  assert.throws(() => settings.update({ provider: 'openai', overrides: { baseUrl: 'http://127.0.0.1:9999/v1' } }), /public http\(s\)/)
})

test('a previously saved private baseUrl is refused on the next save of that provider', () => {
  // Simulates a providers.json written before these rules existed.
  fs.writeFileSync(settings.SETTINGS_PATH, JSON.stringify({
    active: 'openai',
    overrides: {
      openai: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'gpt-x' },
      custom: { local: true, baseUrl: 'http://169.254.169.254/', model: 'm' },
    },
  }))
  const before = savedFile()
  assert.throws(() => settings.update({ provider: 'openai', overrides: { model: 'gpt-y' } }), /saved baseUrl/)
  assert.throws(() => settings.update({ provider: 'custom', overrides: { model: 'm2' } }), /saved baseUrl.*link-local/)
  assert.strictEqual(savedFile(), before, 'refused saves leave the file untouched')
  settings.update({ provider: 'openai', overrides: { baseUrl: 'https://api.openai.com/v1' } })
  assert.strictEqual(settings.resolve('openai').baseUrl, 'https://api.openai.com/v1')
})
