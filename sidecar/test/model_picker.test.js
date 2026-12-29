"use strict"
/**
 * The model picker: EU presets, the strict OpenRouter preset, the free
 * connection test, the model label, the cloud notice (once per service)
 * and "Download a local model" (Ollama / llama.cpp detection and pull).
 *
 *   node --test test/model_picker.test.js
 *
 * Offline: a fake OpenAI-compatible server, a fake Ollama, fake programs
 * on a fake PATH, a temp data dir. No real keys, no model runs.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-picker-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENROUTER = 'sk-or-test'
process.env.OPENLEX_KEY_SCALEWAY = 'scw-test'

const seen = []
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {}
    seen.push({ method: req.method, url: req.url, headers: req.headers, body })
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (req.headers.authorization === 'Bearer wrong') return json(401, { error: { message: 'invalid api key' } })
    if (req.url === '/v1/chat/completions') return json(200, { choices: [{ message: { content: 'ok' } }] })
    if (req.url === '/v1/models') return json(200, { data: [{ id: 'gpt-oss-120b' }, { id: 'mistral-small-3.2-24b-instruct-2506' }] })
    if (req.url === '/v1/key') return json(200, { data: { label: 'test' } })
    // Fake Ollama
    if (req.url === '/api/version') return json(200, { version: '0.12.0' })
    if (req.url === '/api/tags') return json(200, { models: [{ name: 'llama3.2:3b', size: 2 * 1024 ** 3 }, { name: 'qwen3:14b', size: 9.3 * 1024 ** 3 }] })
    if (req.url === '/api/delete' && req.method === 'DELETE') return json(200, {})
    if (req.url === '/api/pull') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (body.model === 'nope:1b') { res.end(`${JSON.stringify({ error: 'pull model manifest: file does not exist' })}\n`); return }
      res.write(`${JSON.stringify({ status: 'pulling manifest' })}\n`)
      res.write(`${JSON.stringify({ status: 'pulling abc', digest: 'sha256:abc', total: 1000, completed: 250 })}\n`)
      res.write(`${JSON.stringify({ status: 'pulling abc', digest: 'sha256:abc', total: 1000, completed: 1000 })}\n`)
      res.write(`${JSON.stringify({ status: 'verifying sha256 digest' })}\n`)
      res.end(`${JSON.stringify({ status: 'success' })}\n`)
      return
    }
    json(404, {})
  })
})

let base
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${fake.address().port}`
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })

const { PROVIDERS, GROUPS } = require('../src/providers/catalog')
const settings = require('../src/providers/settings')
settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
const openai = require('../src/providers/openai')
const describe = require('../src/providers/describe')
const notice = require('../src/cloud_notice')
const policy = require('../src/policy')
const llm = require('../src/llm')

test('EU presets: OpenAI-compatible base URLs from the providers\' docs, EU regions, recommended order', () => {
  const want = {
    scaleway: 'https://api.scaleway.ai/v1',
    ovhcloud: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    stackit: 'https://api.openai-compat.model-serving.eu01.onstackit.cloud/v1',
    ionos: 'https://openai.inference.de-txl.ionos.com/v1',
    mistral: 'https://api.mistral.ai/v1',
  }
  for (const [id, url] of Object.entries(want)) {
    const p = PROVIDERS[id]
    assert.strictEqual(p.baseUrl, url, id)
    assert.strictEqual(p.kind, 'openai', id)
    assert.strictEqual(p.group, 'eu', id)
    assert.ok(/^eu/.test(p.region), `${id} has an EU region`)
    assert.ok(!p.usParent, `${id} has no US parent`)
    assert.ok(p.defaultModel && p.about.en && p.about.de && p.company.de, id)
  }
  // Catalog order = picker order: local, recommended (Bedrock EU), EU, firm cloud, OpenRouter, direct, other.
  const order = Object.values(PROVIDERS).map((p) => GROUPS.indexOf(p.group))
  assert.ok(order.every((g) => g >= 0), 'every provider has a known group')
  assert.deepStrictEqual(order, [...order].sort((a, b) => a - b))
  assert.deepStrictEqual(['azure', 'vertex'].map((id) => PROVIDERS[id].group), ['firm-cloud', 'firm-cloud'])
  assert.deepStrictEqual(Object.values(PROVIDERS).filter((p) => !p.local).map((p) => p.group)[0], 'recommended')
  assert.deepStrictEqual([PROVIDERS.bedrock.group, PROVIDERS.bedrock.region, PROVIDERS.bedrock.defaultModel], ['recommended', 'eu-central-1', 'eu.anthropic.claude-sonnet-5-5'])
  assert.ok(PROVIDERS.bedrock.models.includes('eu.anthropic.claude-opus-5-5'))
  assert.strictEqual(PROVIDERS.mistral.defaultModel, 'mistral-medium-3-5-26-04')
  assert.match(PROVIDERS.mistral.about.en, /only after Mistral approves/)
  assert.match(PROVIDERS.anthropic.about.en, /No EU option; data is stored in the US/)
  assert.strictEqual(PROVIDERS['local-server'].local, true)
})

test('model choices: friendly names for the presets, localised notes, default present', () => {
  for (const id of ['bedrock', 'mistral', 'openrouter', 'anthropic', 'openai']) {
    const p = PROVIDERS[id]
    assert.ok(Array.isArray(p.modelChoices) && p.modelChoices.length > 0, `${id} has modelChoices`)
    assert.ok(p.modelChoices.some((c) => c.id === p.defaultModel), `${id} default is one of the choices`)
    for (const c of p.modelChoices) {
      assert.ok(c.id && c.label && !/[/]/.test(c.label), `${id} choice label is friendly: ${c.label}`)
      assert.ok(c.note && c.note.en && c.note.de, `${id} choice note is localised`)
    }
  }
  const or = PROVIDERS.openrouter
  assert.deepStrictEqual(or.modelChoices.map((c) => c.id), [
    'anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5', 'mistralai/mistral-medium-3-5',
  ])
  assert.ok(or.modelChoices.every((c) => c.label !== c.id), 'OpenRouter choices show names, not slugs')
  // The selector can search the scraped provider list (including :free models); see model_catalog.test.js.
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'providers', 'model_catalog.js')))
})

test('OpenRouter strict preset: ZDR, no data collection, EU hosts only, no fallbacks, never first-party', () => {
  const p = settings.resolve('openrouter')
  assert.strictEqual(p.plan, 'standard')
  assert.strictEqual(p.baseUrl, 'https://openrouter.ai/api/v1')
  assert.strictEqual(p.region, null, 'standard plan: the US gateway, no EU region')
  const body = openai.buildBody(p, [{ role: 'user', content: 'hi' }], { maxTokens: 10 }, false)
  assert.deepStrictEqual(body.provider, {
    zdr: true, data_collection: 'deny', allow_fallbacks: false,
    only: ['amazon-bedrock/eu-west-1', 'google-vertex/europe', 'google-vertex/eu', 'azure/eu', 'mistral/eu'],
  })
  assert.ok(!body.provider.only.some((h) => /^(anthropic|openai)(\/|$)/.test(h)))
  settings.update({ provider: 'openrouter', overrides: { euProviders: false } })
  const loose = openai.buildBody(settings.resolve('openrouter'), [{ role: 'user', content: 'hi' }], {}, false)
  assert.strictEqual(loose.provider.zdr, true)
  assert.strictEqual(loose.provider.allow_fallbacks, false)
  assert.deepStrictEqual(loose.provider.ignore, ['anthropic', 'openai'])
  settings.update({ provider: 'openrouter', overrides: { euProviders: true } })
  // Models Bedrock keeps for review are refused before anything is sent.
  for (const m of ['anthropic/claude-fable-5', 'anthropic/claude-fable-5.1']) {
    assert.throws(() => openai.buildBody({ ...p, model: m }, [{ role: 'user', content: 'x' }], {}, false), /zero data retention/)
  }
  assert.doesNotThrow(() => openai.buildBody({ ...p, model: 'anthropic/claude-fable-5.5' }, [{ role: 'user', content: 'x' }], {}, false))
  // Free OpenRouter endpoints use their own relaxed route (they are outside
  // the EU/ZDR hosts) so choosing a :free model actually works.
  for (const model of ['google/gemma-4-31b-it:free', 'openrouter/free']) {
    const free = openai.buildBody({ ...p, model }, [{ role: 'user', content: 'hi' }], { maxTokens: 10 }, false)
    assert.deepStrictEqual(free.provider, { data_collection: 'allow', allow_fallbacks: true })
  }
  // Other OpenAI-compatible services get no provider block.
  assert.strictEqual(openai.buildBody(settings.resolve('scaleway'), [{ role: 'user', content: 'x' }], {}, false).provider, undefined)
})

test('OpenRouter Business plan: the EU gateway and an EU region; standard is blocked by an "EU only" rule', () => {
  assert.throws(() => settings.update({ provider: 'openrouter', overrides: { plan: 'gold' } }), /standard or business/)
  settings.update({ provider: 'openrouter', overrides: { plan: 'business' } })
  const b = settings.resolve('openrouter')
  assert.strictEqual(b.baseUrl, 'https://eu.openrouter.ai/api/v1')
  assert.strictEqual(b.region, 'eu')
  policy.setRule(null, { mode: 'allow-list', providers: ['openrouter'], regions: ['eu'] })
  assert.strictEqual(policy.check(b, null).allowed, true)
  settings.update({ provider: 'openrouter', overrides: { plan: 'standard', region: 'eu' } })
  const s = settings.resolve('openrouter')
  assert.strictEqual(s.region, null, 'a region setting cannot hide the US gateway')
  assert.strictEqual(policy.check(s, null).allowed, false)
  policy.setRule(null, { mode: 'local-only' })
})

test('the request OpenRouter receives carries the strict preset', async () => {
  settings.update({ provider: 'openrouter', overrides: { baseUrl: `${base}/v1`, model: 'anthropic/claude-sonnet-4.5' } })
  seen.length = 0
  await openai.complete(settings.resolve('openrouter'), 'sk-or-test', [{ role: 'user', content: 'hi' }], { maxTokens: 5 })
  const r = seen.find((x) => x.url === '/v1/chat/completions')
  assert.strictEqual(r.body.provider.zdr, true)
  assert.strictEqual(r.body.provider.data_collection, 'deny')
  assert.strictEqual(r.body.provider.allow_fallbacks, false)
  assert.strictEqual(r.headers.authorization, 'Bearer sk-or-test')
})

test('connection test sends no text: OpenRouter checks the key, others list their models — even under local-only', async () => {
  assert.strictEqual(policy.load().default.mode, 'local-only')
  seen.length = 0
  const or = await llm.testProvider('openrouter')
  assert.deepStrictEqual([or.ok, or.checked], [true, 'key'])
  settings.update({ provider: 'scaleway', overrides: { baseUrl: `${base}/v1` } })
  const sc = await llm.testProvider('scaleway')
  assert.strictEqual(sc.ok, true)
  assert.deepStrictEqual(sc.models, ['gpt-oss-120b', 'mistral-small-3.2-24b-instruct-2506'])
  // With a key, validation sends one tiny 'Reply with OK.' call; without a key it would not.
  assert.deepStrictEqual(seen.map((x) => x.url), ['/v1/key', '/v1/models', '/v1/chat/completions'])
  process.env.OPENLEX_KEY_SCALEWAY = 'wrong'
  await assert.rejects(() => llm.testProvider('scaleway'), /401/)
  process.env.OPENLEX_KEY_SCALEWAY = 'scw-test'
  await assert.rejects(() => llm.testProvider('ionos'), (err) => err.code === 'NO_KEY')
})

test('an AI program "on this computer" must be on this computer', () => {
  assert.throws(() => settings.update({ provider: 'local-server', overrides: { baseUrl: 'https://ai.example.com/v1' } }), /127\.0\.0\.1 or localhost/)
  settings.update({ provider: 'local-server', overrides: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3:8b' } })
  const p = settings.resolve('local-server')
  assert.strictEqual(p.local, true)
  assert.strictEqual(policy.check(p, null).allowed, true, 'local-only allows it')
  assert.strictEqual(require('../src/models').profileFor({ kind: 'local', model: p.model }).tools, 'json')
})

test('model label: which AI and where, in a few words (EN + DE)', () => {
  const L = (id, extra = {}) => describe.label({ ...settings.resolve(id), model: settings.resolve(id).model || settings.resolve(id).defaultModel, ...extra }, { localModel: 'qwen3:8b' })
  assert.deepStrictEqual([L('local').en, L('local').de], ['On this computer · Qwen3 8B', 'Auf diesem Computer · Qwen3 8B'])
  assert.strictEqual(L('bedrock').en, 'Claude · AWS Bedrock (EU)')
  assert.strictEqual(L('mistral').en, 'Mistral (EU)')
  assert.strictEqual(L('scaleway').en, 'GPT-OSS · Scaleway (EU)')
  assert.deepStrictEqual([L('openrouter').en, L('openrouter').de, L('openrouter').viaUs], ['Claude · OpenRouter (via the USA)', 'Claude · OpenRouter (über die USA)', true])
  assert.strictEqual(L('openrouter', { plan: 'business', region: 'eu' }).en, 'Claude · OpenRouter (EU)')
  assert.strictEqual(describe.prettyModel('lotus-2-reasoning-q4_k_m'), 'Lotus 2')
})

test('cloud notice: who gets the data, provider promises, CLOUD Act for US companies, BRAK, § 43e BRAO / § 9 RAO / GDPR; once per service', () => {
  assert.strictEqual(notice.notice(settings.resolve('local')), null)
  const or = notice.notice(settings.resolve('openrouter'))
  assert.match(or.de.summary, /OpenRouter, Inc\. \(New York, USA\)/)
  assert.match(or.de.summary, /OpenLex leistet keine Rechtsberatung/)
  assert.match(or.de.details.join(' '), /Zero-Data-Retention/)
  assert.match(or.de.details.join(' '), /nicht überprüfen kann/)
  assert.match(or.de.details.join(' '), /CLOUD Act/)
  assert.match(or.de.details.join(' '), /ohne Business-Plan/)
  assert.match(or.de.details.join(' '), /BRAK/)
  assert.ok(or.de.checks.some((c) => /§ 43e BRAO/.test(c)) && or.de.checks.some((c) => /§ 9 RAO/.test(c)) && or.de.checks.some((c) => /DSGVO/.test(c)))
  assert.match(or.en.usGateway, /pass through the US/)
  assert.match(or.en.summary, /not legal advice/)
  const freeOr = notice.notice({ ...settings.resolve('openrouter'), model: 'google/gemma-4-31b-it:free' })
  assert.match(freeOr.en.details.join(' '), /free OpenRouter endpoint/)
  assert.match(freeOr.de.details.join(' '), /kostenloser OpenRouter-Endpunkt/)
  const sc = notice.notice(settings.resolve('scaleway'))
  assert.ok(!/CLOUD Act/.test(sc.de.details.join(' ')), 'no CLOUD Act line for an EU company')
  assert.strictEqual(sc.de.usGateway, null)
  assert.match(sc.de.summary, /Scaleway \(Frankreich\)/)
  assert.strictEqual(notice.seen('scaleway'), false)
  notice.acknowledge('scaleway')
  assert.strictEqual(notice.seen('scaleway'), true)
  assert.strictEqual(notice.seen('openrouter'), false, 'per service')
})

test('never for client data: Claude Fable, Mistral previews, Bedrock outside the EU — blocked before anything is sent', async () => {
  const blocked = require('../src/providers/blocked')
  const R = (id, extra) => blocked.reason({ ...settings.resolve(id), ...extra })
  assert.match(R('bedrock', { model: 'eu.anthropic.claude-fable-5-1' }).en, /30 days/)
  assert.match(R('anthropic', { model: 'claude-fable-5' }).de, /bis zu 30 Tage/)
  assert.match(R('mistral', { model: 'mistral-large-4-0-26-09' }).en, /preview/)
  assert.match(R('mistral', { model: 'labs-devstral-small' }).en, /preview/)
  assert.match(R('bedrock', { model: 'global.anthropic.claude-sonnet-5-5' }).en, /outside the EU/)
  assert.match(R('bedrock', { model: 'us.anthropic.claude-opus-5-5' }).en, /outside the EU/)
  assert.match(R('bedrock', { region: 'eu-central-2' }).en, /not an EU region/)
  for (const ok of [['bedrock', { model: 'eu.anthropic.claude-sonnet-5-5' }], ['bedrock', { model: 'eu.anthropic.claude-opus-5-5' }], ['mistral', { model: 'mistral-medium-3-5-26-04' }], ['mistral', { model: 'mistral-small-4-0-26-03' }]]) assert.strictEqual(R(...ok), null, ok[1].model)
  assert.throws(() => settings.update({ provider: 'bedrock', overrides: { region: 'eu-west-2' } }), /EU region/)
  // In a real call: nothing leaves.
  settings.update({ provider: 'scaleway', overrides: { model: 'mistral-large-4-0-26-09', baseUrl: `${base}/v1` } })
  settings.update({ active: 'scaleway' })
  policy.setRule(null, { mode: 'allow-list', providers: ['scaleway'] })
  seen.length = 0
  await assert.rejects(() => policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'x' }])), (e) => e.code === 'MODEL_BLOCKED')
  assert.strictEqual(seen.length, 0)
  settings.update({ provider: 'scaleway', overrides: { model: 'gpt-oss-120b' } })
  settings.update({ active: 'local' })
  policy.setRule(null, { mode: 'local-only' })
})

test('Bedrock zero retention: read, switch on with PUT {"mode":"none"}, remembered; a key without permission gets the manual step', async () => {
  const retention = require('../src/providers/bedrock_retention')
  let mode = 'inherit'
  let allowPut = true
  const ctl = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : {} })
      if (req.url !== '/data-retention') { res.writeHead(404); return res.end() }
      if (req.method === 'PUT') {
        if (!allowPut) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"message":"not authorized to perform: bedrock:PutAccountDataRetention"}') }
        mode = JSON.parse(raw).mode
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ mode, updated_at: '2026-10-29T10:00:00Z' }))
    })
  })
  await new Promise((r) => ctl.listen(0, '127.0.0.1', r))
  try {
    settings.update({ provider: 'bedrock', overrides: { controlUrl: `http://127.0.0.1:${ctl.address().port}` } })
    const p = settings.resolve('bedrock')
    assert.strictEqual(p.region, 'eu-central-1')
    seen.length = 0
    let st = await retention.check(p, 'bedrock-api-key-test')
    assert.deepStrictEqual([st.mode, st.confirmed], ['inherit', false])
    assert.strictEqual(seen[0].headers.authorization, 'Bearer bedrock-api-key-test')
    st = await retention.setNone(p, 'bedrock-api-key-test')
    assert.deepStrictEqual([st.ok, st.mode, st.confirmed], [true, 'none', true])
    assert.deepStrictEqual(seen.find((x) => x.method === 'PUT').body, { mode: 'none' })
    assert.strictEqual(retention.remembered('eu-central-1').confirmed, true)
    // Access keys are SigV4-signed for the bedrock service in eu-central-1.
    seen.length = 0
    await retention.check(p, 'AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
    assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-central-1\/bedrock\/aws4_request/)
    allowPut = false
    mode = 'default'
    st = await retention.setNone(p, 'bedrock-api-key-test')
    assert.strictEqual(st.ok, false)
    assert.match(st.manual.command, /^curl -X PUT https:\/\/bedrock\.eu-central-1\.amazonaws\.com\/data-retention .*\{"mode":"none"\}/)
    assert.match(st.manual.de, /bedrock:PutAccountDataRetention/)
    // The free connection test reads the setting too.
    process.env.OPENLEX_KEY_BEDROCK = 'bedrock-api-key-test'
    const t = await llm.testProvider('bedrock')
    assert.deepStrictEqual([t.ok, t.checked, t.retention.mode], [true, 'data-retention', 'default'])
    assert.strictEqual(retention.remembered('eu-central-1').confirmed, false)
    delete process.env.OPENLEX_KEY_BEDROCK
  } finally { ctl.close(); settings.update({ provider: 'bedrock', overrides: { controlUrl: null } }) }
})

test('GET /api/providers/retention is read-only (no network, no state write) when Bedrock key is present', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-retention-ro-'))
  const stateFile = path.join(dataDir, 'bedrock-retention.json')
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })

  let hits = 0
  const ctl = http.createServer((req, res) => {
    hits++
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.method === 'PUT') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ mode: JSON.parse(raw || '{}').mode || 'none', updated_at: '2026-10-29T10:00:00Z' }))
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ mode: 'inherit', updated_at: '2026-10-29T10:00:00Z' }))
    })
  })
  await new Promise((r) => ctl.listen(0, '127.0.0.1', r))
  t.after(() => ctl.close())

  const eng = startEngine({
    LEXVAULT_DATA_DIR: dataDir,
    OPENLEX_KEY_BEDROCK: 'bedrock-api-key-test',
  })
  t.after(() => eng.child.kill())
  await waitUp(eng.port)

  // Point Bedrock control URL at our fake server (no real AWS).
  await call(eng.port, 'POST', '/api/providers', { provider: 'bedrock', overrides: { controlUrl: `http://127.0.0.1:${ctl.address().port}` } })

  // Precondition: no cached state file yet.
  assert.strictEqual(fs.existsSync(stateFile), false)
  hits = 0

  // GET must be read-only: no outbound network, no disk write.
  const r = await call(eng.port, 'GET', '/api/providers/retention?provider=bedrock')
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.ok, true)
  assert.strictEqual(hits, 0, 'GET /api/providers/retention must not make outbound network calls')
  assert.strictEqual(fs.existsSync(stateFile), false, 'GET /api/providers/retention must not write retention state')

  // Explicit refresh performs the live check (network + cache write).
  const ref = await call(eng.port, 'POST', '/api/providers/retention/refresh', { provider: 'bedrock' })
  assert.strictEqual(ref.status, 200)
  assert.strictEqual(ref.ok, true)
  assert.strictEqual(ref.mode, 'inherit')
  assert.ok(hits >= 1, 'refresh must make the outbound check')
  assert.strictEqual(fs.existsSync(stateFile), true, 'refresh may cache the result')

  // After refresh, GET returns cached state without another network call.
  const hitsAfterRefresh = hits
  const r2 = await call(eng.port, 'GET', '/api/providers/retention?provider=bedrock')
  assert.strictEqual(r2.status, 200)
  assert.strictEqual(r2.ok, true)
  assert.strictEqual(r2.mode, 'inherit')
  assert.strictEqual(hits, hitsAfterRefresh, 'GET must still not make outbound network calls after cache exists')
})

test('Bedrock EU preset works with the prompt-cache points (eu. profile, Frankfurt runtime)', () => {
  const bedrock = require('../src/providers/bedrock')
  const { CACHE_MARK } = require('../src/providers/common')
  const p = settings.resolve('bedrock')
  const body = bedrock.buildBody({ ...p, model: p.model || p.defaultModel }, [{ role: 'system', content: `Stable instructions and a long document${CACHE_MARK}Question-specific part` }, { role: 'user', content: 'hi' }], { maxTokens: 10 })
  assert.deepStrictEqual(body.system.map((b) => Object.keys(b)[0]), ['text', 'cachePoint', 'text'])
  const r = require('../src/providers/bedrock')
  assert.ok(typeof r.complete === 'function')
  assert.strictEqual(p.region, 'eu-central-1')
  assert.strictEqual(require('../src/providers/blocked').reason({ ...p, model: 'eu.anthropic.claude-sonnet-5-5' }), null)
})

// ── the engine's routes, with fake programs on a fake PATH and a fake Ollama ──

const ENG_TOKENS = new Map()

function startEngine(env) {
  const port = 19000 + Math.floor(Math.random() * 800)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_LLM_URL_STRICT: '1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', ...env },
    stdio: 'ignore',
  })
  const dataDir = (env && env.LEXVAULT_DATA_DIR) || process.env.LEXVAULT_DATA_DIR
  if (dataDir) ENG_TOKENS.set(port, path.join(dataDir, 'run', 'hub.token'))
  return { child, port, dataDir }
}

function call(port, method, p, body, headers) {
  const hdrs = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) }
  const tp = ENG_TOKENS.get(port)
  if (tp && !hdrs.Authorization) { try { hdrs.Authorization = `Bearer ${fs.readFileSync(tp, 'utf8').trim()}` } catch { /* engine not up yet */ } }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: hdrs }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        if (/event-stream/.test(res.headers['content-type'] || '')) return resolve(raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))))
        try { resolve({ status: res.statusCode, ...JSON.parse(raw) }) } catch { resolve({ status: res.statusCode, raw }) }
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

// Raw variant of call(): the caller controls the Authorization header
// ('valid' | 'wrong' | 'none') and the response is never SSE-parsed, so
// authz negatives can assert status + content-type (a gated pull must come
// back as a 401 JSON refusal, not an event stream).
function callRaw(port, method, p, body, auth) {
  const headers = body ? { 'Content-Type': 'application/json' } : {}
  if (auth === 'valid') {
    const tp = ENG_TOKENS.get(port)
    if (tp) { try { headers.Authorization = `Bearer ${fs.readFileSync(tp, 'utf8').trim()}` } catch { /* no token */ } }
  } else if (auth === 'wrong') {
    headers.Authorization = `Bearer ${'0'.repeat(64)}`
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch { /* event-stream or empty */ }
        resolve({ status: res.statusCode, contentType: res.headers['content-type'] || '', raw, json })
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('engine: detection with fake programs, a pull with progress, the picker data and the notice routes', async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-bin-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-picker-engine-'))
  t.after(() => { fs.rmSync(bin, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
  const exe = (name) => { const f = path.join(bin, process.platform === 'win32' ? `${name}.exe` : name); fs.writeFileSync(f, '#!/bin/sh\nexit 0\n'); fs.chmodSync(f, 0o755) }

  // 1. Nothing installed, nothing running: install steps, no pull.
  let eng = startEngine({ LEXVAULT_DATA_DIR: dataDir, OPENLEX_BIN_DIRS: bin, OLLAMA_HOST: '127.0.0.1:1', OPENLEX_RAM_GB: '16' })
  try {
    await waitUp(eng.port)
    const d = await call(eng.port, 'GET', '/api/local/detect')
    assert.deepStrictEqual([d.ollama.installed, d.ollama.running, d.llamacpp.installed], [false, false, false])
    assert.strictEqual(d.recommended.name, 'qwen3:14b', '16 GB → largest fitting model (681f ranker: Qwen3 14B at 9.3 GB within 80% of RAM)')
    assert.strictEqual(d.install.ollama, 'https://ollama.com/download')
    assert.strictEqual(d.install.brew, process.platform === 'darwin' ? 'brew install llama.cpp' : null)
    const failed = await call(eng.port, 'POST', '/api/local/pull', { model: 'qwen3:8b' })
    assert.strictEqual(failed.at(-1).type, 'error')
    assert.match(failed.at(-1).message, /Ollama is not running/)
  } finally { eng.child.kill() }

  // 2. Both programs installed, a (fake) Ollama running.
  exe('ollama'); exe('llama-server')
  eng = startEngine({ LEXVAULT_DATA_DIR: dataDir, OPENLEX_BIN_DIRS: bin, OLLAMA_HOST: base, OPENLEX_RAM_GB: '32' })
  try {
    await waitUp(eng.port)
    const d = await call(eng.port, 'GET', '/api/local/detect')
    assert.deepStrictEqual([d.ollama.installed, d.ollama.running, d.ollama.version, d.llamacpp.installed], [true, true, '0.12.0', true])
    assert.deepStrictEqual(d.ollama.models.map((m) => m.name), ['llama3.2:3b', 'qwen3:14b'])
    assert.strictEqual(d.recommended.name, 'qwen3:14b', '32 GB → Qwen3 14B')
    assert.match(d.llamacpp.command, /^llama-server -hf Qwen\/Qwen3-14B-GGUF:Q4_K_M/)

    const bad = await call(eng.port, 'POST', '/api/local/pull', { model: 'qwen3:8b; rm -rf /' })
    assert.match(bad.at(-1).message, /not a model name/)
    const gone = await call(eng.port, 'POST', '/api/local/pull', { model: 'nope:1b' })
    assert.match(gone.at(-1).message, /file does not exist/)

    const evs = await call(eng.port, 'POST', '/api/local/pull', { model: 'qwen3:14b' })
    const pct = evs.filter((e) => e.type === 'progress' && e.percent != null).map((e) => e.percent)
    assert.deepStrictEqual(pct, [25, 100, 100, 100])
    assert.deepStrictEqual(evs.at(-1), { type: 'done', model: 'qwen3:14b', active: 'local-server' })
    assert.ok(seen.some((x) => x.url === '/api/pull' && x.body.model === 'qwen3:14b' && x.body.stream === true))

    const pv = await call(eng.port, 'GET', '/api/providers', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })
    assert.strictEqual(pv.active, 'local-server')
    assert.deepStrictEqual(pv.groups, ['local', 'recommended', 'eu', 'firm-cloud', 'gateway', 'direct', 'other'])
    assert.deepStrictEqual(pv.display, { en: 'On this computer · Qwen3 14B', de: 'Auf diesem Computer · Qwen3 14B', local: true, viaUs: false })
    const ls = pv.providers.find((x) => x.id === 'local-server')
    assert.strictEqual(ls.baseUrl, `${base}/v1`)
    const or = pv.providers.find((x) => x.id === 'openrouter')
    assert.deepStrictEqual([or.group, or.plan, or.euProviders, or.noticeSeen, or.usParent], ['gateway', 'standard', true, false, true])
    assert.ok(or.about.de && or.company.en)
    assert.ok(Array.isArray(or.modelChoices) && or.modelChoices.some((c) => c.id === 'anthropic/claude-sonnet-4.5' && c.label === 'Claude Sonnet 4.5'), 'GET /api/providers returns one-click model choices')

    const n = await call(eng.port, 'GET', '/api/providers/notice?provider=bedrock', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })
    assert.strictEqual(n.seen, false)
    assert.match(n.notice.de.summary, /Amazon Web Services/)
    assert.strictEqual((await call(eng.port, 'POST', '/api/providers/notice', { provider: 'bedrock' }, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })).ok, true)
    assert.strictEqual((await call(eng.port, 'GET', '/api/providers/notice?provider=bedrock', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })).seen, true)
    assert.strictEqual((await call(eng.port, 'POST', '/api/providers/notice', { provider: 'nope' }, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })).status, 400)
    assert.strictEqual((await call(eng.port, 'GET', '/api/providers/notice?provider=local', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })).notice, null)

    // Item62: a corrupt providers.json surfaces unreadable:true on the
    // route (defaults fallback, no crash); restoring the file clears it.
    // (The spawned engine has its own data dir — corrupt ITS file.)
    const provFile = path.join(dataDir, 'providers.json')
    const savedProviders = fs.readFileSync(provFile, 'utf8')
    fs.writeFileSync(provFile, '{corrupt json')
    const pvCorrupt = await call(eng.port, 'GET', '/api/providers')
    assert.strictEqual(pvCorrupt.unreadable, true)
    assert.strictEqual(pvCorrupt.active, 'local', 'defaults fallback while unreadable')
    fs.writeFileSync(provFile, savedProviders)
    const pvRestored = await call(eng.port, 'GET', '/api/providers')
    assert.strictEqual(pvRestored.active, 'local-server')
    assert.ok(!('unreadable' in pvRestored), 'valid file carries no unreadable flag')

    // Spending meter: nothing spent yet, no limit.
    const sp = await call(eng.port, 'GET', '/api/spend')
    assert.deepStrictEqual([sp.total, sp.cap, sp.level, sp.currency], [0, null, 'ok', 'EUR'])
    assert.strictEqual((await call(eng.port, 'POST', '/api/spend/cap', { cap: 50 })).cap, 50)
    assert.strictEqual((await call(eng.port, 'POST', '/api/spend/cap', { cap: -1 })).status, 400)
  } finally { eng.child.kill() }
})

// A stand-in llama-server (no model): answers --version and /api/tags with
// the file it was started with, so the switch can be checked without an LLM.
const FAKE_LLAMA = `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('version: 0.1.0 (build 10500, commit fake)'); process.exit(0) }
const m = args[args.indexOf('-m') + 1]
const port = Number(args[args.indexOf('--port') + 1])
require('fs').writeFileSync(process.env.FAKE_LLAMA_MARKER, m)
require('http').createServer((req, res) => { res.writeHead(req.url === '/healthz' ? 404 : 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [{ name: require('path').basename(m) }] })) }).listen(port, '127.0.0.1')
setTimeout(() => process.exit(0), 30000)
`

const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })

test('engine: the models on this computer — list, switch (Ollama at once, a GGUF file restarts llama-server), remove', { skip: process.platform === 'win32' && 'the stand-in llama-server is a node script' }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-switch-'))
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-switch-bin-'))
  t.after(() => { for (const d of [dataDir, bin]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
  fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'models', 'Qwen3-8B-Q4_K_M.gguf'), Buffer.alloc(1024))
  fs.writeFileSync(path.join(dataDir, 'models', 'gemma-3-4b-it-Q4_K_M.gguf'), Buffer.alloc(2048))
  const llama = path.join(bin, 'llama-server')
  fs.writeFileSync(llama, FAKE_LLAMA)
  fs.chmodSync(llama, 0o755)
  const marker = path.join(bin, 'started-with')
  const llmPort = await freePort()
  const eng = startEngine({ LEXVAULT_DATA_DIR: dataDir, OPENLEX_BIN_DIRS: bin, OLLAMA_HOST: base, LEXVAULT_LLM_URL: `http://127.0.0.1:${llmPort}`, OPENLEX_LLAMA_SERVER: llama, FAKE_LLAMA_MARKER: marker })
  try {
    await waitUp(eng.port)
    let list = await call(eng.port, 'GET', '/api/local/models')
    assert.deepStrictEqual(list.models.map((m) => m.id), ['ollama:llama3.2:3b', 'ollama:qwen3:14b', 'gguf:gemma-3-4b-it-Q4_K_M.gguf', 'gguf:Qwen3-8B-Q4_K_M.gguf'])
    const small = list.models.find((m) => m.id === 'ollama:llama3.2:3b')
    assert.strictEqual(small.title, 'Llama3.2 3B')
    assert.match(small.goodFor.en, /Quick questions/)
    assert.match(list.models.find((m) => m.id === 'ollama:qwen3:14b').goodFor.de, /24 GB/)
    assert.ok(!list.models.some((m) => m.active))

    // Ollama: at once, no restart.
    let r = await call(eng.port, 'POST', '/api/local/use', { name: 'llama3.2' })
    assert.deepStrictEqual([r.ok, r.restarted, r.model.id], [true, false, 'ollama:llama3.2:3b'])
    assert.strictEqual((await call(eng.port, 'GET', '/api/providers', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })).display.en, 'On this computer · Llama3.2 3B')
    assert.match((await call(eng.port, 'POST', '/api/local/remove', { id: 'ollama:llama3.2:3b' })).error, /in use/)

    // A GGUF file: remembered, llama-server (the stand-in) started with it.
    r = await call(eng.port, 'POST', '/api/local/use', { id: 'gguf:Qwen3-8B-Q4_K_M.gguf' })
    assert.deepStrictEqual([r.ok, r.restarted, r.seconds], [true, true, 20], JSON.stringify(r))
    assert.strictEqual(fs.readFileSync(marker, 'utf8'), path.join(dataDir, 'models', 'Qwen3-8B-Q4_K_M.gguf'))
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'local-model.json'), 'utf8')).file, path.join(dataDir, 'models', 'Qwen3-8B-Q4_K_M.gguf'))
    const pv = await call(eng.port, 'GET', '/api/providers', null, { Authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim() })
    assert.strictEqual(pv.active, 'local')
    assert.strictEqual(pv.display.en, 'On this computer · Qwen3 8B')
    list = await call(eng.port, 'GET', '/api/local/models')
    assert.deepStrictEqual(list.models.filter((m) => m.active).map((m) => m.id), ['gguf:Qwen3-8B-Q4_K_M.gguf'])

    // Switch again: the running stand-in is stopped and restarted with the other file.
    r = await call(eng.port, 'POST', '/api/local/use', { id: 'gguf:gemma-3-4b-it-Q4_K_M.gguf' })
    assert.strictEqual(r.ok, true, JSON.stringify(r))
    assert.match(fs.readFileSync(marker, 'utf8'), /gemma-3-4b-it-Q4_K_M\.gguf$/)

    // Remove: never the one in use; the others free their space.
    assert.match((await call(eng.port, 'POST', '/api/local/remove', { id: 'gguf:gemma-3-4b-it-Q4_K_M.gguf' })).error, /in use/)
    assert.strictEqual((await call(eng.port, 'POST', '/api/local/remove', { id: 'gguf:Qwen3-8B-Q4_K_M.gguf' })).ok, true)
    assert.ok(!fs.existsSync(path.join(dataDir, 'models', 'Qwen3-8B-Q4_K_M.gguf')))
    assert.strictEqual((await call(eng.port, 'POST', '/api/local/remove', { id: 'ollama:llama3.2:3b' })).ok, true)
    assert.ok(seen.some((x) => x.method === 'DELETE' && x.url === '/api/delete' && x.body.model === 'llama3.2:3b'))
    assert.match((await call(eng.port, 'POST', '/api/local/use', { name: 'nothing-like-this' })).error, /no model called/)
  } finally { eng.child.kill() }
})

// ── authz negatives: the mutating routes refuse unauthenticated POSTs ──
// P7 (POST /api/spend/cap) and E10c (POST /api/local/use|remove|pull) are
// covered only by the engine-wide POST hub-token gate (server.js). These
// cases pin that gate per route: no credentials and a wrong Bearer both
// get 401, and nothing mutates — the persisted cap, the GGUF canary, the
// active-model state and the fake Ollama's call log are all unchanged.
// Valid-token controls prove the same gate admits authorised calls:
// spend/cap, local/use and local/remove here (fake stand-ins); a valid
// pull stays pinned by the first engine test above (fake-Ollama SSE pull),
// so it is not duplicated — the gate is route-uniform and cap/use/remove
// valid controls already prove admission over it.
test('engine: spend-cap and local/* refuse unauthenticated POSTs (401, no mutation)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-'))
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-bin-'))
  t.after(() => { for (const d of [dataDir, bin]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
  fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true })
  const canary = path.join(dataDir, 'models', 'Qwen3-8B-Q4_K_M.gguf')
  const spare = path.join(dataDir, 'models', 'gemma-3-4b-it-Q4_K_M.gguf')
  fs.writeFileSync(canary, Buffer.alloc(1024))
  fs.writeFileSync(spare, Buffer.alloc(2048))
  const marker = path.join(bin, 'started-with')
  const env = { LEXVAULT_DATA_DIR: dataDir, OPENLEX_BIN_DIRS: bin, OLLAMA_HOST: base }
  if (process.platform !== 'win32') {
    const llama = path.join(bin, 'llama-server')
    fs.writeFileSync(llama, FAKE_LLAMA)
    fs.chmodSync(llama, 0o755)
    env.OPENLEX_LLAMA_SERVER = llama
    env.FAKE_LLAMA_MARKER = marker
    env.LEXVAULT_LLM_URL = `http://127.0.0.1:${await freePort()}`
  }
  const settingsFile = path.join(dataDir, 'openlex.json')
  const eng = startEngine(env)
  try {
    await waitUp(eng.port)
    // Seed the cap through the authorised path, then snapshot persisted state.
    assert.strictEqual((await call(eng.port, 'POST', '/api/spend/cap', { cap: 50 })).cap, 50)
    const settingsBefore = fs.readFileSync(settingsFile)
    assert.strictEqual(JSON.parse(settingsBefore).spending.cap, 50)

    for (const auth of ['none', 'wrong']) {
      const cap = await callRaw(eng.port, 'POST', '/api/spend/cap', { cap: 999 }, auth)
      assert.deepStrictEqual([cap.status, cap.json && cap.json.error], [401, 'hub token required'], `spend/cap auth=${auth}`)
      const use = await callRaw(eng.port, 'POST', '/api/local/use', { id: 'gguf:Qwen3-8B-Q4_K_M.gguf' }, auth)
      assert.deepStrictEqual([use.status, use.json && use.json.error], [401, 'hub token required'], `local/use auth=${auth}`)
      const rem = await callRaw(eng.port, 'POST', '/api/local/remove', { id: 'gguf:Qwen3-8B-Q4_K_M.gguf' }, auth)
      assert.deepStrictEqual([rem.status, rem.json && rem.json.error], [401, 'hub token required'], `local/remove auth=${auth}`)
      // Delta window tightly around the pull itself: the models-list read
      // below legitimately queries Ollama, so a global delta would lie.
      const seenPrePull = seen.length
      const pull = await callRaw(eng.port, 'POST', '/api/local/pull', { model: 'qwen3:14b' }, auth)
      assert.deepStrictEqual([pull.status, pull.json && pull.json.error], [401, 'hub token required'], `local/pull auth=${auth}`)
      assert.match(pull.contentType, /application\/json/, `local/pull auth=${auth} refuses as JSON, not event-stream`)
      assert.strictEqual(seen.length, seenPrePull, `refused pull auth=${auth} never reached Ollama`)
    }

    // Nothing mutated: cap (read-back + persisted file bytes), canary file,
    // active-model state, fake-Ollama call log, llama-server spawn marker.
    assert.strictEqual((await call(eng.port, 'GET', '/api/spend')).cap, 50)
    assert.ok(fs.readFileSync(settingsFile).equals(settingsBefore), 'openlex.json spending section unchanged by refused POSTs')
    assert.ok(fs.existsSync(canary) && fs.existsSync(spare), 'both GGUF canaries survive refused remove/use')
    assert.ok(!fs.existsSync(path.join(dataDir, 'local-model.json')), 'no local-model.json written by refused use')
    const modelsNow = await call(eng.port, 'GET', '/api/local/models')
    assert.ok(!modelsNow.models.some((m) => m.active), 'no model became active')
    assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'models')).sort(), ['Qwen3-8B-Q4_K_M.gguf', 'gemma-3-4b-it-Q4_K_M.gguf'])
    if (process.platform !== 'win32') assert.ok(!fs.existsSync(marker), 'refused use never spawned llama-server')

    // Valid-token controls over the same gate.
    const capOk = await callRaw(eng.port, 'POST', '/api/spend/cap', { cap: 75 }, 'valid')
    assert.deepStrictEqual([capOk.status, capOk.json && capOk.json.cap], [200, 75])
    if (process.platform !== 'win32') {
      const useOk = await callRaw(eng.port, 'POST', '/api/local/use', { id: 'gguf:Qwen3-8B-Q4_K_M.gguf' }, 'valid')
      assert.strictEqual(useOk.status, 200, useOk.raw)
      assert.strictEqual(useOk.json.ok, true)
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), canary, 'authorised use started the stand-in with the canary')
      const remOk = await callRaw(eng.port, 'POST', '/api/local/remove', { id: 'gguf:gemma-3-4b-it-Q4_K_M.gguf' }, 'valid')
      assert.strictEqual(remOk.status, 200, remOk.raw)
      assert.strictEqual(remOk.json.ok, true)
      assert.ok(!fs.existsSync(spare) && fs.existsSync(canary), 'authorised remove deletes only its target')
    }
  } finally { eng.child.kill() }
})
