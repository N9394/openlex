"use strict"
/**
 * Regression pin for the local-API request boundary (item 213/216).
 * request_guard.check() must reject DNS-rebinding / cross-site requests while
 * allowing the engine's own localhost and same-origin pane calls.
 *
 *   node --test test/request_guard_boundary.test.js
 */
const test = require("node:test")
const assert = require("node:assert/strict")
const rg = require("../src/request_guard")

const CASES = [
  { name: "localhost ok", req: { headers: { host: "localhost:3210" }, method: "GET" }, opts: { port: 3210 }, expect: { ok: true } },
  { name: "127.0.0.1 ok", req: { headers: { host: "127.0.0.1:3210" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: true } },
  { name: "ipv6 loopback ok", req: { headers: { host: "[::1]:3210" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: true } },
  { name: "wrong host", req: { headers: { host: "evil.com:3210" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 421, error: "wrong host" } },
  { name: "wrong port", req: { headers: { host: "localhost:9999" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 421, error: "wrong host" } },
  { name: "missing host", req: { headers: {}, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 421, error: "wrong host" } },
  { name: "foreign origin", req: { headers: { host: "localhost:3210", origin: "https://evil.com" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 403, error: "forbidden origin" } },
  { name: "same-origin pane ok", req: { headers: { host: "localhost:3210", origin: "https://localhost:3210" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: true } },
  { name: "cross-site no origin POST", req: { headers: { host: "localhost:3210", "sec-fetch-site": "cross-site" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 403, error: "cross-site request refused" } },
  { name: "same-site no origin POST", req: { headers: { host: "localhost:3210", "sec-fetch-site": "same-site" }, method: "POST" }, opts: { port: 3210 }, expect: { ok: false, status: 403, error: "cross-site request refused" } },
  { name: "cross-site GET static carveout ok", req: { headers: { host: "localhost:3210", "sec-fetch-site": "cross-site" }, method: "GET" }, opts: { port: 3210, isStatic: () => true }, expect: { ok: true } },
  { name: "cross-site GET non-static blocked", req: { headers: { host: "localhost:3210", "sec-fetch-site": "cross-site" }, method: "GET" }, opts: { port: 3210, isStatic: () => false }, expect: { ok: false, status: 403, error: "cross-site request refused" } },
]

test("request_guard boundary cases (x2 deterministic)", () => {
  for (const pass of [1, 2]) {
    for (const c of CASES) {
      const got = rg.check(c.req, c.opts)
      assert.deepEqual(got, c.expect, `pass ${pass}: ${c.name}`)
    }
  }
})

test("originOk accepts trusted origin and rejects foreign", () => {
  const port = 3210
  assert.equal(rg.originOk("https://localhost:3210", port), true)
  assert.equal(rg.originOk("http://127.0.0.1:3210", port), true)
  assert.equal(rg.originOk("https://evil.com", port), false)
  assert.equal(rg.originOk("https://localhost:9999", port), false)
})

test("hostOk pins loopback forms and rejects wrong host/port", () => {
  assert.equal(rg.hostOk({ headers: { host: "localhost:3210" } }, 3210), true)
  assert.equal(rg.hostOk({ headers: { host: "127.0.0.1:3210" } }, 3210), true)
  assert.equal(rg.hostOk({ headers: { host: "[::1]:3210" } }, 3210), true)
  assert.equal(rg.hostOk({ headers: { host: "evil.com:3210" } }, 3210), false)
  assert.equal(rg.hostOk({ headers: { host: "localhost:9999" } }, 3210), false)
  assert.equal(rg.hostOk({ headers: {} }, 3210), false)
})

test("static path guard invariant: URL.pathname normalizes dot-segments (defense-in-depth)", () => {
  // server.js uses `new URL(req.url,...).pathname` then path.normalize/join.
  // WHATWG URL parsing decodes percent-encoding and normalizes dot-segments,
  // so /%2e%2e/ collapses before the guard sees it. The guard's own prefix+
  // dotfile checks are defense-in-depth. This pins the invariant (item 213).
  const path = require("node:path")
  const ADDIN_ROOT = path.resolve("add-in-root")
  function guard(urlPath) {
    const file = urlPath === "/" ? "/taskpane.html" : urlPath
    const fp = path.normalize(path.join(ADDIN_ROOT, file))
    const root = path.resolve(ADDIN_ROOT)
    if (!fp.startsWith(root + path.sep) || /[\\/]\./.test(fp.slice(root.length))) return { ok: false, reason: "forbidden" }
    return { ok: true }
  }
  // literal traversal blocked by guard
  assert.deepEqual(guard("/../etc/passwd"), { ok: false, reason: "forbidden" })
  assert.deepEqual(guard("/../../sidecar/src/server.js"), { ok: false, reason: "forbidden" })
  // dotfiles blocked
  assert.deepEqual(guard("/.env"), { ok: false, reason: "forbidden" })
  assert.deepEqual(guard("/foo/.git/config"), { ok: false, reason: "forbidden" })
  // normal pane files allowed
  assert.deepEqual(guard("/"), { ok: true })
  assert.deepEqual(guard("/taskpane.css"), { ok: true })
  // percent-encoded dot-segments: URL parser normalizes them (not left as raw %2e%2e)
  const encoded = new URL("http://localhost/%2e%2e/%2e%2e/%2e%2e/etc/passwd").pathname
  assert.equal(encoded, "/etc/passwd") // normalized, not a literal %2e%2e segment
  // after normalization the path stays inside ADDIN_ROOT (no escape)
  const r = guard(encoded)
  assert.equal(r.ok, true)
})
