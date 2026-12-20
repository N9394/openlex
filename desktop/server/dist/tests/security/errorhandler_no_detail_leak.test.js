"use strict";
/**
 * Regression: desktop server errorHandler must not leak stack/code/details into JSON responses.
 * Evidence: OPENLEX-ERROR-DETAIL-DIST-SRC-PARITY-CENSUS-V1 (25d9bc137580, sha256 83cfe4f2)
 * and OPENLEX-ERROR-DETAIL-REMEDIATION-MATRIX-V1 (3583e6c248b3, content_sha256 35405b61)
 * flagged errorHandler.js:31,62 dev-gated spreads exposing stack/code/details.
 * Server-side console.error logging is preserved.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

test('errorHandler does not spread stack/code/details into JSON responses', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'middleware', 'errorHandler.js'), 'utf8');
  // flagged spreads (remediation rows 1-2, pin 68327c3)
  assert.doesNotMatch(src, /stack:\s*error\.stack\s*,/, 'must not expose raw stack in JSON response');
  assert.doesNotMatch(src, /code:\s*error\.code\s*,/, 'must not expose prisma error.code in JSON response');
  assert.doesNotMatch(src, /details:\s*error\.message\s*,/, 'must not expose prisma error.message as details in JSON response');
  // preserve server-side logging and generic responses
  assert.match(src, /console\.error\('\[ERROR\]'/, 'server-side error logging must remain');
  assert.match(src, /stack:\s*process\.env\.NODE_ENV/, 'server-side stack logging guard must remain');
  assert.match(src, /'Internal Server Error'/, 'generic 500 label must remain');
  assert.match(src, /'An unexpected error occurred'/, 'generic 500 message must remain');
  assert.match(src, /'Database Error'/, 'generic DB label must remain');
  assert.match(src, /'A database error occurred'/, 'generic DB message must remain');
});
