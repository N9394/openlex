/**
 * Regression: /uploads static mount must require authentication (D2).
 *
 * Run: node --test desktop/server/dist/tests/uploads-auth-gate.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..'); // desktop/
const DIST_SERVER = path.join(ROOT, 'server', 'dist', 'server.js');
const FIXES_SERVER = path.join(ROOT, 'server-fixes', 'server.js');

function read(p) { return fs.readFileSync(p, 'utf8'); }

test('dist server guards /uploads with authenticateToken', () => {
  const src = read(DIST_SERVER);
  assert.match(src, /app\.use\('\/uploads',\s*authMiddleware_1\.authenticateToken,\s*express_1\.default\.static/);
  assert.doesNotMatch(src, /app\.use\('\/uploads',\s*express_1\.default\.static/);
});

test('server-fixes server guards /uploads with authenticateToken', () => {
  const src = read(FIXES_SERVER);
  assert.match(src, /app\.use\('\/uploads',\s*authMiddleware_1\.authenticateToken,\s*express_1\.default\.static/);
  assert.doesNotMatch(src, /app\.use\('\/uploads',\s*express_1\.default\.static/);
});

test('server files keep loopback bind', () => {
  for (const p of [DIST_SERVER, FIXES_SERVER]) {
    const src = read(p);
    assert.match(src, /const HOST = '127\.0\.0\.1'/, p);
    assert.match(src, /app\.listen\(PORT,\s*HOST/, p);
  }
});

test('authenticateToken denies missing token (401)', async () => {
  // Minimal runtime check without external deps: load middleware with stubbed jsonwebtoken.
  const Module = require('node:module');
  const origLoad = Module.prototype.require;
  const jwtStub = {
    verify: () => { throw new Error('should not be called'); },
    TokenExpiredError: class TokenExpiredError extends Error {},
    JsonWebTokenError: class JsonWebTokenError extends Error {},
  };
  // Ensure LOCAL_MODE is off for this check.
  const saved = process.env.LEXVAULT_LOCAL_MODE;
  delete process.env.LEXVAULT_LOCAL_MODE;
  // Clear cached auth module so env is read fresh.
  const authPath = path.join(ROOT, 'server', 'dist', 'middleware', 'auth.js');
  delete require.cache[authPath];
  Module.prototype.require = function (id) {
    if (id === 'jsonwebtoken') return jwtStub;
    if (id === '@prisma/client') return { PrismaClient: class { async $disconnect() {} } };
    return origLoad.apply(this, arguments);
  };
  try {
    const { authenticateToken } = require(authPath);
    const req = { headers: {}, cookies: {} };
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    let nextCalled = false;
    await authenticateToken(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.match(res.body.message, /No token provided/);
  } finally {
    Module.prototype.require = origLoad;
    delete require.cache[authPath];
    if (saved === undefined) delete process.env.LEXVAULT_LOCAL_MODE;
    else process.env.LEXVAULT_LOCAL_MODE = saved;
  }
});

test('authenticateToken allows valid token (owner download path)', async () => {
  const Module = require('node:module');
  const origLoad = Module.prototype.require;
  const jwtStub = {
    verify: () => ({ userId: 'u1', email: 'o@example.com', sessionId: 's1' }),
    TokenExpiredError: class TokenExpiredError extends Error {},
    JsonWebTokenError: class JsonWebTokenError extends Error {},
  };
  const saved = process.env.LEXVAULT_LOCAL_MODE;
  delete process.env.LEXVAULT_LOCAL_MODE;
  const authPath = path.join(ROOT, 'server', 'dist', 'middleware', 'auth.js');
  delete require.cache[authPath];
  Module.prototype.require = function (id) {
    if (id === 'jsonwebtoken') return jwtStub;
    if (id === '@prisma/client') return { PrismaClient: class { async $disconnect() {} } };
    return origLoad.apply(this, arguments);
  };
  try {
    const { authenticateToken } = require(authPath);
    const req = { headers: { authorization: 'Bearer good' }, cookies: {} };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    let nextCalled = false;
    await authenticateToken(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.user.userId, 'u1');
  } finally {
    Module.prototype.require = origLoad;
    delete require.cache[authPath];
    if (saved === undefined) delete process.env.LEXVAULT_LOCAL_MODE;
    else process.env.LEXVAULT_LOCAL_MODE = saved;
  }
});
