"use strict";
/**
 * Regression: desktop server 404 must not reflect request method/path.
 * Evidence: OPENLEX-404-REFLECTION-SRC-TARGET-MAP-V1 (desktop dist secondary).
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

test('desktop server 404 handler does not reflect method/path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
  assert.doesNotMatch(src, /Cannot\s*\$\{req\.method\}/, '404 must not reflect req.method');
  assert.doesNotMatch(src, /Cannot\s*\$\{req\.path\}/, '404 must not reflect req.path');
  assert.match(src, /status\(404\)\.json\(\{/, '404 handler must exist');
  assert.match(src, /error:\s*'Not Found'/, '404 handler must return static error');
});
