"use strict"
/**
 * General LLM call + plan/workflow/panel route catches must not leak
 * provider error secrets (spec 7d51ca195b10, defense in depth over 513).
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { redactSecrets } = require('../src/providers/common')
const SENTINEL = 'sk-test-SENTINEL-GEN-DO-NOT-LEAK-99999'

test('llm general-call catch redacts sentinel (functional, same shape as runtime)', () => {
  // Mirrors the patched llm.js catch: compute safeMessage, audit it, sanitize err.message, rethrow.
  const audits = []
  const policy = { audit: (e) => audits.push(e) }
  const err = Object.assign(new Error(`upstream said Authorization: Bearer ${SENTINEL} body={"error":"bad key"}`), { status: 401 })
  const sent = true
  const matter = 'm1'
  const p = { id: 'openai', model: 'gpt-test' }
  const call = 'chat'
  const out = { messages: [], mode: 'cloud' }
  const chars = () => 0
  const t0 = Date.now()
  try {
    try { throw err } catch (e) {
      const safeMessage = redactSecrets(String(e && e.message || ''))
      if (sent) policy.audit({ provider: p.id, model: p.model || null, matter, call, mode: out.mode, decision: 'allowed', ok: false, ms: Date.now() - t0, inChars: chars(out.messages), error: safeMessage.slice(0, 200) })
      if (e && typeof e === 'object') e.message = safeMessage
      throw e
    }
  } catch (e) {
    assert.ok(!String(e.message).includes(SENTINEL), 'thrown message leaks sentinel')
    assert.ok(String(e.message).includes('[REDACTED]'), 'thrown message missing redaction marker')
  }
  const failAudit = audits.find((a) => a.call === 'chat' && a.ok === false)
  assert.ok(failAudit, 'audit entry captured')
  assert.ok(!JSON.stringify(failAudit).includes(SENTINEL), 'audit leaks sentinel')
  assert.ok(String(failAudit.error).includes('[REDACTED]'))
})

test('server.js route catches redact err.message before out/rec.finish (source+functional)', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  const llmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'llm.js'), 'utf8')

  // llm general-call audit uses redactSecrets
  assert.match(llmSrc, /const safeMessage = redactSecrets\(String\(err && err\.message \|\| ''\)\)/, 'llm general call computes safeMessage')
  assert.match(llmSrc, /if \(sent\) policy\.audit\([\s\S]*?error: safeMessage\.slice\(0, 200\)/, 'llm general call audits safeMessage')

  // server imports redactSecrets (from PR 513)
  assert.match(serverSrc, /const \{ redactSecrets \} = require\('\.\/providers\/common'\)/)

  // panel/workflow/plan catches use safe redacted message
  const catches = [
    /const safe = redactSecrets\(String\(err && err\.message \|\| 'error'\)\)\.slice\(0, 300\)\s+out\(\{ type: 'error', message: safe \}\)\s+rec\.finish\(\{ error: safe \}\)/g,
  ]
  const m = serverSrc.match(catches[0])
  assert.ok(m && m.length >= 3, `expected >=3 redacted out/rec.finish catches, got ${m ? m.length : 0}`)

  // plan outer catch redacts both SSE and JSON responses
  assert.match(serverSrc, /const safe = redactSecrets\(String\(err && err\.message \|\| 'error'\)\)\.slice\(0, 300\)\s+if \(res\.headersSent\) \{ sendSse\(res, \{ type: 'error', message: safe \}\); return res\.end\(\) \}\s+return sendJson\(res, err\.code === 'POLICY_BLOCKED' \? 403 : 400, \{ error: safe \}\)/)

  // functional: redaction removes sentinel
  const err = new Error(`provider failed: ${SENTINEL}`)
  const sanitized = redactSecrets(String(err.message), [SENTINEL])
  assert.ok(!sanitized.includes(SENTINEL))
})
