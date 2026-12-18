"use strict"
/**
 * Hub auth residual: Sec-Fetch-Site same-origin GET bypass (documents residual, not desired policy).
 *
 * Task: 82fc2d298003 (OPENLEX-HUB-SEC-FETCH-SITE-BYPASS-TEST-V1)
 * Evidence: projects/openlex/hub-auth-boundary-evidence-2026-12-18.md (d7402b39, medium residual)
 * Baseline audited: a978649 (origin/main at time of test authoring)
 *
 * RESIDUAL (not desired policy): server.js grants hub "pane" access for a GET /api/hub/*
 * request when Sec-Fetch-Site is "same-origin" WITHOUT requiring an Origin header and WITHOUT
 * requiring the bearer hub token. request_guard.js does not block Sec-Fetch-Site: same-origin
 * (it only blocks cross-site/same-site). A local non-pane process can therefore spoof
 * `Sec-Fetch-Site: same-origin` + loopback Host and reach GET /api/hub/* routes (e.g. /api/hub/info,
 * /api/hub/events) without ~/.lexvault/run/hub.token. POST /api/hub/* routes are NOT bypassed by
 * this header alone because the GET-only guard requires method===GET; POSTs fall back to isPaneRequest
 * which requires a trusted Origin.
 *
 * This test pins the current behavior so a future policy change is deliberate and reviewed.
 * It does NOT assert the behavior is correct or desired.
 *
 *   node --test sidecar/test/hub_sec_fetch_bypass_invariant.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const serverPath = path.join(__dirname, '..', 'src', 'server.js')
const guardPath = path.join(__dirname, '..', 'src', 'request_guard.js')
const hubPath = path.join(__dirname, '..', 'src', 'hub.js')
const server = fs.readFileSync(serverPath, 'utf8')
const guard = fs.readFileSync(guardPath, 'utf8')
const hub = fs.readFileSync(hubPath, 'utf8')

function lineOf(src, needle) {
  const idx = src.indexOf(needle)
  assert.notStrictEqual(idx, -1, `expected to find: ${needle}`)
  return src.slice(0, idx).split('\n').length
}

test('documents residual, not desired policy: hub GET pane bypass accepts spoofable Sec-Fetch-Site same-origin without bearer token (server.js)', () => {
  // server.js hub gate (around line 463-466 on a978649): the pane decision for /api/hub/*
  // treats GET + Sec-Fetch-Site: same-origin as pane, bypassing hub.tokenOk(req).
  const gateNeedle = "if (p.startsWith('/api/hub/')) {"
  const paneNeedle = "const pane = isPaneRequest(req) || (req.method === 'GET' && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin')"
  const tokenNeedle = "if (!pane && !hub.tokenOk(req)) return sendJson(res, 401, { error: 'hub token required' })"

  const gateLine = lineOf(server, gateNeedle)
  const paneLine = lineOf(server, paneNeedle)
  const tokenLine = lineOf(server, tokenNeedle)

  // Pin the structural ordering: gate -> pane classification -> token enforcement.
  assert.ok(gateLine < paneLine && paneLine < tokenLine,
    `expected hub gate ordering gate<pane<token, got ${gateLine},${paneLine},${tokenLine}`)

  // Residual: the GET same-origin branch does NOT require req.headers.origin and does NOT
  // require hub.tokenOk. It is keyed only on method===GET and Sec-Fetch-Site header value.
  const paneExpr = server.slice(server.indexOf(paneNeedle), server.indexOf(paneNeedle) + paneNeedle.length)
  assert.match(paneExpr, /req\.method === 'GET'/, 'residual is scoped to GET only (POSTs not bypassed by this branch)')
  assert.match(paneExpr, /sec-fetch-site/, 'residual keyed on Sec-Fetch-Site header')
  assert.match(paneExpr, /same-origin/, 'residual keyed on same-origin value')
  assert.doesNotMatch(paneExpr, /hub\.tokenOk/, 'residual branch must not require bearer token (that is the point)')
  // The weak branch itself does not require Origin; isPaneRequest does, but the OR bypasses it.
  const weakBranch = "req.method === 'GET' && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin'"
  assert.ok(paneExpr.includes(weakBranch), 'weak GET same-origin branch present verbatim')
  assert.doesNotMatch(weakBranch, /headers\.origin|originOk/, 'weak branch does not require Origin (documents residual, not desired policy)')

  // Cite actual lines for the audit trail (main/a978649 baseline expected ~463-465).
  assert.ok(gateLine >= 400 && gateLine <= 500, `hub gate line moved unexpectedly: ${gateLine} (update evidence if intentional)`)
  assert.strictEqual(paneLine, gateLine + 1, `pane line should follow gate: gate=${gateLine} pane=${paneLine}`)
  assert.strictEqual(tokenLine, gateLine + 2, `token line should follow pane: gate=${gateLine} token=${tokenLine}`)
})

test('documents residual, not desired policy: request_guard allows same-origin Sec-Fetch-Site through (enabling condition, request_guard.js)', () => {
  // request_guard.js only blocks cross-site/same-site Sec-Fetch-Site (line ~72-75 on a978649).
  // It does NOT block same-origin. That means a spoofed Sec-Fetch-Site: same-origin passes the
  // gate as long as Host is loopback and no foreign Origin is present.
  const crossSiteNeedle = "if ((site === 'cross-site' || site === 'same-site') && !paneFile && !(origin !== undefined && originOk(origin, port, trusted))) {"
  const crossSiteLine = lineOf(guard, crossSiteNeedle)

  // The check targets cross-site and same-site only — same-origin is absent (the enabling condition).
  assert.match(crossSiteNeedle, /cross-site/, 'request_guard blocks cross-site')
  assert.match(crossSiteNeedle, /same-site/, 'request_guard blocks same-site')
  assert.doesNotMatch(crossSiteNeedle, /'same-origin'/, 'request_guard does NOT block same-origin (enabling condition for the hub residual)')

  // Contrast: a real pane same-origin request is also accepted by the positive path (hostOk/originOk).
  const hostNeedle = "if (!hostOk(req, port)) return { ok: false, status: 421, error: 'wrong host' }"
  const hostLine = lineOf(guard, hostNeedle)
  assert.ok(hostLine < crossSiteLine, `host gate should precede fetch-metadata gate: host=${hostLine} cross=${crossSiteLine}`)

  // Cite lines for audit trail (a978649 baseline expected ~67 host, ~72 cross-site).
  assert.ok(crossSiteLine >= 60 && crossSiteLine <= 90, `request_guard cross-site line moved unexpectedly: ${crossSiteLine}`)
})

test('documents residual, not desired policy: isPaneRequest requires Origin so it is NOT the weak path (server.js)', () => {
  // server.js isPaneRequest (around line 179-182 on a978649) requires Origin + originOk + same-origin/same-site.
  // This is the STRONGER pane check. The residual exists because line 464 ORs it with a weaker GET-only
  // Sec-Fetch-Site check that has no Origin requirement.
  const fnNeedle = "const isPaneRequest = (req) => {"
  const bodyNeedle = "return !!req.headers.origin && requestGuard.originOk(req.headers.origin, config.PORT, TRUSTED_ORIGINS) && (site === 'same-origin' || site === 'same-site')"
  const fnLine = lineOf(server, fnNeedle)
  const bodyLine = lineOf(server, bodyNeedle)
  assert.strictEqual(bodyLine, fnLine + 2, `isPaneRequest body should be 2 lines after fn: fn=${fnLine} body=${bodyLine}`)
  assert.match(bodyNeedle, /!!req\.headers\.origin/, 'strong pane check requires Origin')
  assert.match(bodyNeedle, /originOk/, 'strong pane check requires trusted origin')
})

test('hub token compare is timing-safe (hub.js) — token boundary exists but is bypassed by the residual above', () => {
  // The token mechanism itself is sound; the residual is that the hub route gate skips it for
  // GET same-origin. Pin the token mechanism so the test names the full picture.
  const tokNeedle = "function tokenOk(req) {"
  const cmpNeedle = "crypto.timingSafeEqual(given, want)"
  const tokLine = lineOf(hub, tokNeedle)
  const cmpLine = lineOf(hub, cmpNeedle)
  assert.ok(cmpLine > tokLine, `tokenOk compare should follow definition: def=${tokLine} cmp=${cmpLine}`)
  assert.match(hub, /Bearer /, 'token expects Bearer scheme')
  // Also pin the length guard that makes timingSafeEqual safe to call.
  const lenGuard = "given.length === want.length && crypto.timingSafeEqual(given, want)"
  assert.ok(hub.includes(lenGuard), 'tokenOk checks length before timingSafeEqual (hub.js:' + lineOf(hub, lenGuard) + ')')
})
