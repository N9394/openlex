"use strict"
/**
 * Server route-catch redaction (spec: research/openlex-server-route-catch-redaction-spec-v1-2026-12-18.md).
 * Named plan/workflow/panel catches (P1-P4,W1-W3,L1-L5) must not leak raw err.message.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const { safeErrMessage } = require('../src/providers/common')

const SENTINEL = 'sk-test-SENTINEL-SERVER-ROUTE-99999'

test('safeErrMessage redacts sentinel/key-like text but preserves benign context', () => {
  const err = new Error(`upstream said Authorization: Bearer ${SENTINEL} body={"error":"bad key"}`)
  const out = safeErrMessage(err, [SENTINEL])
  assert.ok(!out.includes(SENTINEL), 'sentinel must not leak')
  assert.ok(!out.includes('DO-NOT-LEAK'), 'sentinel fragment must not leak')
  assert.ok(out.includes('[REDACTED]') || out.includes('upstream said'), 'safe context preserved')
  const benign = safeErrMessage(new Error('Folder not found'))
  assert.equal(benign, 'Folder not found')
})

test('named plan/workflow/panel catches use safeErrMessage; POLICY_BLOCKED preserved (source)', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  assert.match(serverSrc, /const \{ redactSecrets, safeErrMessage \} = require\('\.\/providers\/common'\)/)

  // P2: panel estimate catch
  assert.match(serverSrc, /panel\.estimate\(spec\)\) \} catch \(err\) \{ sendSse\(res, \{ type: 'error', message: safeErrMessage\(err\) \}\); return res\.end\(\) \}/)

  // P3/P4, W2/W3, L2/L3: out()+rec.finish() use safeErrMessage
  const paired = serverSrc.match(/const safe = safeErrMessage\(err\)\s+out\(\{ type: 'error', message: safe \}\)\s+rec\.finish\(\{ error: safe \}\)/g) || []
  assert.ok(paired.length >= 3, `expected >=3 paired panel/workflow/plan catches, got ${paired.length}`)

  // L4/L5: outer catch preserves POLICY_BLOCKED and uses safe message
  assert.match(serverSrc, /const safe = safeErrMessage\(err\)\s+if \(res\.headersSent\) \{ sendSse\(res, \{ type: 'error', message: safe \}\); return res\.end\(\) \}\s+return sendJson\(res, err\.code === 'POLICY_BLOCKED' \? 403 : 400, \{ error: safe \}\)/)

  // P1/W1/L1 (+ others): folderFor pre-setup catches wrapped
  const folderCatches = serverSrc.match(/try \{ folderDir = folderFor\(body\) \} catch \(err\) \{ sendSse\(res, \{ type: 'error', message: safeErrMessage\(err\) \}\); return res\.end\(\) \}/g) || []
  assert.ok(folderCatches.length >= 3, `expected >=3 wrapped folderFor catches (P1/W1/L1), got ${folderCatches.length}`)
})

test('no raw err.message in server.js JSON/SSE response emissions (source guard)', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  const lines = serverSrc.split('\n')
  const allowed = new Set([
    "console.warn('[sidecar] tasklist failed:', err.message)",
    "gowa.install().catch((err) => console.warn('[gowa] download failed:', err.message))",
    "ner.install().catch((err) => console.warn('[redaction] model download failed:', err.message))",
    "} catch (err) { console.warn('[record] startup failed:', err.message) }",
    "}).catch((err) => console.warn('[mcp] connect failed:', err.message))",
    "runLibrarySync().then(logLibrarySync).catch((err) => console.warn('[library] startup sync failed:', err.message))",
    "return sendJson(res, 200, { ok: false, error: redactSecrets(String(err && err.message || ''), [key]) })",
    "return sendJson(res, 413, { error: /too large/.test(err.message) ? limits.tooLargeMessage('This file', +(req.headers['content-length'] || 0) / 1.37) : safeErrMessage(err), code: 'FILE_TOO_LARGE' })",
    "try { retryable = require('./llm').retryable(err.message) } catch { /* keep true */ }",
  ])
  const raw = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.includes('err.message')) continue
    const trimmed = line.trim()
    if (allowed.has(trimmed)) continue
    raw.push(`${i + 1}: ${trimmed}`)
  }
  assert.deepEqual(raw, [], `raw err.message remains:\n${raw.join('\n')}`)
})

test('safeErrMessage keeps POLICY_BLOCKED code on error object (caller contract)', () => {
  const err = new Error('POLICY_BLOCKED: online AI is not allowed')
  err.code = 'POLICY_BLOCKED'
  const msg = safeErrMessage(err)
  assert.equal(typeof msg, 'string')
  assert.ok(msg.includes('POLICY_BLOCKED'))
  assert.equal(err.code, 'POLICY_BLOCKED')
})
