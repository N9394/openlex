"use strict";
/**
 * Regression: desktop server-fixes 404 must not reflect request method/path.
 * Evidence: OPENLEX-ERROR-DETAIL-DIST-SRC-PARITY-CENSUS-V1 (25d9bc137580, sha256 83cfe4f2)
 * showed server-fixes/server.js:132 parity with dist 404 reflection. PR #561 fixed dist only.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

test('desktop server-fixes 404 handler does not reflect method/path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.doesNotMatch(src, /Cannot\s*\$\{req\.method\}/, '404 must not reflect req.method');
  assert.doesNotMatch(src, /Cannot\s*\$\{req\.path\}/, '404 must not reflect req.path');
  assert.match(src, /status\(404\)\.json\(\{/, '404 handler must exist');
  assert.match(src, /error:\s*'Not Found'/, '404 handler must return static error');
});
