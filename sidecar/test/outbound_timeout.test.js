"use strict"
/**
 * Outbound timeout mechanisms against a blackhole server (accepts, never
 * answers) and a trickle server (answers slowly). This measures that each
 * mechanism used across sidecar/src actually ends a stalled call, and that
 * the idle timeout does not kill a live transfer.
 *
 * scripts/audit-outbound-timeouts.cjs is the per-call-site table; this is the
 * runtime evidence for its mechanisms.
 */

const http = require("node:http")
const test = require("node:test")
const assert = require("node:assert/strict")
const { idleSignal } = require("../src/idle_fetch")
const { timeoutSignal } = require("../src/providers/common")

function serve(handler) {
  return new Promise((resolve) => {
    const sockets = new Set()
    const server = http.createServer(handler)
    server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)) })
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${server.address().port}/`,
      close: () => new Promise((done) => { for (const s of sockets) s.destroy(); server.close(done) }),
    }))
  })
}

const ms = () => Date.now()
const within = (t0, max) => { const d = ms() - t0; assert.ok(d < max, `took ${d} ms (max ${max})`); return d }

test("plain fetch against a blackhole stays pending (the failure the timeouts prevent)", async (t) => {
  const srv = await serve(() => {})
  t.after(srv.close)
  const ac = new AbortController()
  const p = fetch(srv.url, { signal: ac.signal })
  const winner = await Promise.race([p.then(() => "resolved", () => "rejected"), new Promise((r) => setTimeout(() => r("pending"), 300))])
  assert.equal(winner, "pending")
  ac.abort()
  await p.catch(() => {})
})

test("AbortSignal.timeout ends a blackholed fetch", async (t) => {
  const srv = await serve(() => {})
  t.after(srv.close)
  const t0 = ms()
  await assert.rejects(fetch(srv.url, { signal: AbortSignal.timeout(200) }))
  within(t0, 3000)
})

test("timeoutSignal (providers/common) ends a blackholed fetch", async (t) => {
  const srv = await serve(() => {})
  t.after(srv.close)
  const t0 = ms()
  await assert.rejects(fetch(srv.url, { signal: timeoutSignal(200) }))
  within(t0, 3000)
})

test("idleSignal ends a blackholed fetch", async (t) => {
  const srv = await serve(() => {})
  t.after(srv.close)
  const idle = idleSignal(200)
  const t0 = ms()
  await assert.rejects(fetch(srv.url, { signal: idle.signal }), /no data for/)
  within(t0, 3000)
  idle.clear()
})

test("idleSignal does not abort a slow but live transfer", async (t) => {
  const srv = await serve((req, res) => {
    res.writeHead(200)
    let n = 0
    const timer = setInterval(() => { res.write("x"); if (++n === 6) { clearInterval(timer); res.end() } }, 80)
    req.on("close", () => clearInterval(timer))
  })
  t.after(srv.close)
  const idle = idleSignal(250)
  const res = await fetch(srv.url, { signal: idle.signal })
  let got = 0
  for await (const chunk of res.body) { idle.touch(); got += chunk.length }
  idle.clear()
  assert.equal(got, 6) // 6 x 80 ms > 250 ms idle, but no gap was ever 250 ms
})

test("http.request with a socket timeout ends a blackholed request", async (t) => {
  const srv = await serve(() => {})
  t.after(srv.close)
  const t0 = ms()
  const err = await new Promise((resolve) => {
    const req = http.request(srv.url, { timeout: 200 })
    req.on("timeout", () => req.destroy(new Error("socket timeout")))
    req.on("error", (e) => resolve(e.message))
    req.end()
  })
  assert.equal(err, "socket timeout")
  within(t0, 3000)
})
