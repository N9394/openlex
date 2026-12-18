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
