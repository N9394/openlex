"use strict"
/**
 * Provider error sanitization (residual #1): redact known secret values from
 * provider test/retention error paths before audit + HTTP response.
 *
 * Spec: projects/openlex/provider-error-redaction-spec-v1-2026-12-18.md (face57b45c32)
 * Task: ac732c2141d4 (OPENLEX-PROVIDER-ERROR-SANITIZE-V1)
 *
 * Contract: exact configured key (len>=8) -> [REDACTED]; plus targeted
 * credential-pattern scrubbing (Bearer/sk-* / secret-named JSON fields) so
 * provider bodies are safe even when the key is not in scope. No new deps.
 *
 *   node --test sidecar/test/provider_error_redaction.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { redactSecrets } = require('../src/providers/common')

const SENTINEL = 'sk-test-SENTINEL-DO-NOT-LEAK-12345'

test('redactSecrets: exact key replaced, useful context preserved, no-op on empty/short', () => {
  const msg = `upstream said Authorization: Bearer ${SENTINEL} body={"error":"bad key"}`
  const out = redactSecrets(msg, [SENTINEL])
  assert.ok(!out.includes(SENTINEL), 'sentinel must not remain')
  assert.ok(!out.includes('DO-NOT-LEAK'), 'sentinel fragment must not remain')
  assert.ok(out.includes('[REDACTED]'), 'redaction marker present')
  assert.ok(out.includes('upstream said'), 'useful context preserved')
  assert.ok(out.includes('bad key'), 'non-secret body context preserved')
  // exact replacement covers the Bearer form too (same exact-key match)
  assert.ok(out.includes('Authorization: Bearer [REDACTED]'))

  // no-op cases for secret-arg handling (empty/short/null do not trigger exact-match replacement)
  const plain = 'upstream said body={"error":"bad key"}'
  assert.strictEqual(redactSecrets(plain, ['']), plain)
  assert.strictEqual(redactSecrets(plain, ['short']), plain)
  assert.strictEqual(redactSecrets(plain, [null, undefined, 123]), plain)
  assert.strictEqual(redactSecrets('plain error', [SENTINEL]), 'plain error')
  assert.strictEqual(redactSecrets(null, [SENTINEL]), '')
  assert.strictEqual(redactSecrets(undefined, [SENTINEL]), '')
})

test('redactSecrets: replaces all occurrences, no regex special-char issues', () => {
  const key = 'ab+cd?efg.*(secret)[1]'
  const out = redactSecrets(`a ${key} b ${key} c`, [key])
  assert.strictEqual(out, 'a [REDACTED] b [REDACTED] c')
})

test('llm.testProvider: sentinel key absent from thrown error and audit entry when adapter throws', async () => {
  // Isolated temp data dir so secrets/audit don't touch real state.
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-prov-redact-'))
  process.env.LEXVAULT_DATA_DIR = DATA
  process.env.LEXVAULT_AUDIT_PATH = path.join(DATA, 'audit.jsonl')
  process.env.OPENLEX_NO_CLOUD = '0'
  // Ensure no real key leaks in from env; we will mock secrets.getKey.
  delete process.env.OPENLEX_KEY_OPENAI

  // Fresh module graph for config/policy/secrets/settings/llm.
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/')) delete require.cache[k]
  }

  const secrets = require('../src/secrets')
  const policy = require('../src/policy')
  const settings = require('../src/providers/settings')
  const openaiAdapter = require('../src/providers/openai')

  // Mock: settings resolve returns an openai-shaped provider; secrets returns sentinel.
  const origResolve = settings.resolve
  const origGetKey = secrets.getKey
  const origAudit = policy.audit
  const origTest = openaiAdapter.test

  const audits = []
  settings.resolve = () => ({
    id: 'openai', kind: 'openai', label: 'OpenAI', needsKey: true,
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-test', defaultModel: 'gpt-test',
  })
  secrets.getKey = async () => SENTINEL
  policy.audit = (entry) => { audits.push(entry); return origAudit.call(policy, entry) }
  openaiAdapter.test = async () => {
    const err = new Error(`upstream said Authorization: Bearer ${SENTINEL} body={"error":"bad key"}`)
    err.status = 401
    err.body = `{"error":"bad key","echo":"${SENTINEL}"}`
    throw err
  }

  try {
    const { testProvider } = require('../src/llm')
    await assert.rejects(() => testProvider('openai'), (err) => {
      // Response-path evidence: server.js returns err.message; it must be sanitized.
      assert.ok(!String(err.message).includes(SENTINEL), `thrown message leaks sentinel: ${err.message}`)
      assert.ok(!String(err.message).includes('DO-NOT-LEAK'), 'thrown message leaks sentinel fragment')
      assert.ok(String(err.message).includes('[REDACTED]'), 'thrown message missing redaction marker')
      assert.ok(String(err.message).includes('upstream said'), 'useful context lost')
      assert.strictEqual(err.status, 401, 'status preserved')
      assert.strictEqual(err.code, undefined, 'no spurious code added')
      // err.body is not scrubbed by minimal fix (documented residual) — but not returned by route.
      return true
    })

    const failAudit = audits.find((a) => a.call === 'test' && a.ok === false)
    assert.ok(failAudit, 'audit entry for failed test call captured')
    assert.ok(!JSON.stringify(failAudit).includes(SENTINEL), `audit leaks sentinel: ${JSON.stringify(failAudit)}`)
    assert.ok(String(failAudit.error).includes('[REDACTED]'), 'audit error missing redaction marker')
    assert.ok(String(failAudit.error).includes('upstream said'), 'audit error lost useful context')
    assert.strictEqual(failAudit.provider, 'openai')
    assert.strictEqual(failAudit.decision, 'allowed')
  } finally {
    settings.resolve = origResolve
    secrets.getKey = origGetKey
    policy.audit = origAudit
    openaiAdapter.test = origTest
  }
})

test('server.js retention catch: redacts sentinel in error path (source+functional pin)', () => {
  // The retention route is wired inside the monolithic server handler (server.js),
  // which starts side effects on require. We prove the wiring two ways:
  // 1) source-level: the catch uses redactSecrets with the key in scope.
  // 2) functional: the same redactSecrets call removes a sentinel-shaped retention error.
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  const llmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'llm.js'), 'utf8')
  const commonSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'providers', 'common.js'), 'utf8')

  // common.js exports redactSecrets
  assert.match(commonSrc, /function redactSecrets/, 'redactSecrets helper exists in common.js')
  assert.match(commonSrc, /redactSecrets\s*[,}]/, 'redactSecrets exported')

  // server.js wires redactSecrets in retention catch and key is in scope.
  assert.match(serverSrc, /const \{ redactSecrets, safeErrMessage \} = require\('\.\/providers\/common'\)/, 'server.js imports redactSecrets+safeErrMessage')
  assert.match(serverSrc, /let key = ''/, 'retention key hoisted for catch scope')
  assert.match(serverSrc, /key = await secrets\.getKey\('bedrock'\)/, 'retention reads bedrock key')
  assert.match(serverSrc, /redactSecrets\(String\(err && err\.message \|\| ''\), \[key\]\)/, 'retention catch redacts with key')

  // llm.js wires redactSecrets before audit+rethrow.
  assert.match(llmSrc, /redactSecrets/, 'llm.js uses redactSecrets')
  assert.match(llmSrc, /const safeMessage = redactSecrets\(String\(err && err\.message \|\| ''\), \[key\]\)/, 'llm.testProvider redacts with key')
  assert.match(llmSrc, /error: safeMessage\.slice\(0, 200\)/, 'llm.testProvider audits sanitized message')
  assert.match(llmSrc, /err\.message = safeMessage/, 'llm.testProvider rethrows sanitized message')

  // Functional proof for retention-shaped error (same operation as server.js catch).
  const err = new Error(`AWS Bedrock data retention → HTTP 403: {"Message":"denied for ${SENTINEL}"}`)
  const sanitized = redactSecrets(String(err && err.message || ''), [SENTINEL])
  assert.ok(!sanitized.includes(SENTINEL), 'retention-shaped error leaks sentinel')
  assert.ok(sanitized.includes('[REDACTED]'), 'retention-shaped error missing marker')
  assert.ok(sanitized.includes('AWS Bedrock data retention'), 'retention context preserved')
  assert.ok(sanitized.includes('HTTP 403'), 'status context preserved')
})

test('httpError redacts secrets from message and body (spec Option A)', async () => {
  const { httpError } = require('../src/providers/common')
  const secret = 'sk-test-SECRET123456'
  const body = JSON.stringify({ error: { message: 'invalid key', key: secret, token: 'Bearer abc.def.ghi' } })
  const res = new Response(body, { status: 401, headers: { 'Content-Type': 'application/json' } })

  const err = await httpError(res, 'OpenAI')
  assert.strictEqual(err.status, 401)
  assert.ok(!String(err.message).includes(secret), 'message must not leak secret')
  assert.ok(!String(err.body).includes(secret), 'body must not leak secret')
  assert.ok(!String(err.message).includes('abc.def.ghi'), 'message must not leak bearer token')
  assert.ok(!String(err.body).includes('abc.def.ghi'), 'body must not leak bearer token')
  assert.ok(String(err.message).includes('OpenAI'), 'label preserved')
  assert.ok(String(err.message).includes('401'), 'status preserved')
  assert.ok(String(err.body).length <= 2000, 'body bounded')
})

test('httpError preserves temperature/reasoning keyword detectability (openai retry)', async () => {
  const { httpError } = require('../src/providers/common')
  const body = JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } })
  const res = new Response(body, { status: 400 })
  const err = await httpError(res, 'OpenAI')
  assert.match(String(err.body), /temperature/i)
  assert.match(String(err.message), /temperature/i)

  const body2 = JSON.stringify({ error: { message: 'unsupported reasoning_effort value' } })
  const res2 = new Response(body2, { status: 400 })
  const err2 = await httpError(res2, 'OpenAI')
  assert.match(String(err2.body), /reasoning/i)
})
