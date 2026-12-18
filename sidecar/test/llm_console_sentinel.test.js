// @todo: this test file was added for OPENLEX-G1G2-LLM-CONSOLE-REDACTION-FIX-V1
// (owner decision 1A/3A boundary; kodiak P1 DEFENSIBILITY)
// Planted-sentinel tests for G1 (llm.js:77) and G2 (llm.js:198) console.warn redaction.

"use strict"
const test = require('node:test')
const assert = require('assert')
const path = require('path')

// We'll test the safeErrMessage function directly first,
const { safeErrMessage } = require(path.join(__dirname, '..', 'src', 'llm.js'))

// ---------------------------------------------------------------------------
// G1: provider-fallback console.warn at llm.js:77
// ---------------------------------------------------------------------------
test('G1: safeErrMessage redacts Bearer tokens from provider error (llm.js:77)', () => {
  // Simulate the kind of error message that would be logged at llm.js:77.
  // Pattern: /(Bearer[^\s]{0,100})/gi matches "Bearer <token>"
  const errMsg = `Provider ABC failed for research (rate limit): Bearer hf-abc123def456XYZ more context here`
  const redacted = safeErrMessage(errMsg)
  assert.strictEqual(redacted.includes('Bearer hf-abc123def456XYZ'), false,
    'Bearer token sentinel must be redacted')
  assert.strictEqual(redacted.includes('[REDACTED]'), true, 'redaction placeholder must appear')
  assert.strictEqual(redacted.includes('Provider ABC failed'), true,
    'useful context must be preserved')
})

test('G1: safeErrMessage redacts sk- API key patterns (llm.js:77)', () => {
  // Pattern: /\\bsk-[a-zA-Z0-9]{20,}/g matches sk- followed by 20+ alphanumerics.
  // Use a sentinel that exactly meets that length.
  const errMsg = `Provider XYZ failed for research: sk-abc123def456ghi789jkl012 more details`
  const redacted = safeErrMessage(errMsg)
  assert.strictEqual(redacted.includes('sk-abc123def456ghi789jkl012'), false,
    'sk- API key sentinel must be redacted (20+ alphanum after sk-)')
  assert.strictEqual(redacted.includes('[REDACTED]'), true, 'redaction placeholder must appear')
  assert.strictEqual(redacted.includes('Provider XYZ failed'), true,
    'useful context must be preserved')
})

test('G1: safeErrMessage truncates long messages and redacts secrets (llm.js:77)', () => {
  const longMsg = 'A'.repeat(500) + ' Bearer hf-abc123def456XYZ more context'
  const redacted = safeErrMessage(longMsg)
  assert.strictEqual(redacted.length <= 310, true, 'must respect MAX+ellipsis')
  assert.strictEqual(redacted.includes('Bearer hf-abc123def456XYZ'), false,
    'long sentinel must be redacted')
})

// ---------------------------------------------------------------------------
// G2: spend-record console.warn at llm.js:198
// ---------------------------------------------------------------------------
test('G2: safeErrMessage redacts API key patterns from spend error (llm.js:198)', () => {
  // Pattern: /\\bapi_key=[a-zA-Z0-9._-]{20,}/g matches api_key=<20 alphanum/./_->
  const errMsg = `failed to record spend: api_key=sk_test_abc123def456ghi789jkl01 more details`
  const redacted = safeErrMessage(errMsg)
  assert.strictEqual(redacted.includes('api_key=sk_test_abc123def456ghi789jkl01'), false,
    'api_key sentinel must be redacted')
  assert.strictEqual(redacted.includes('[REDACTED]'), true, 'redaction placeholder must appear')
  assert.strictEqual(redacted.includes('failed to record spend'), true,
    'useful context must be preserved')
})

test('G2: safeErrMessage preserves short error context (llm.js:198)', () => {
  const shortMsg = 'Spend service unavailable, retry later'
  const redacted = safeErrMessage(shortMsg)
  assert.strictEqual(redacted, shortMsg, 'short messages pass through unchanged')
  assert.strictEqual(redacted.includes('[REDACTED]'), false,
    'short messages should not add redaction placeholders')
})
