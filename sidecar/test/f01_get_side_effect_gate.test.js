"use strict"
/**
 * F01: the four GET routes that do privileged work (model probe, keychain read,
 * registry fetch, update state) must refuse an unauthenticated caller before
 * any of that work happens, and keep working for a caller with the hub token.
 *
 * Logging fakes, no network beyond 127.0.0.1: a counting HTTP server for the
 * model probe (LEXVAULT_LLM_URL), Qdrant (LEXVAULT_QDRANT_URL), embeddings
 * (LEXVAULT_EMBEDDINGS_URL) and the model registry (LEXVAULT_LICENSE_URL), and
 * a `secret-tool` shim on PATH that logs each keychain spawn.
 *
 * Task 8d5b742f6782 (OPENLEX-F01-GET-SIDE-EFFECT-TOKEN-GATE-V1).
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

function call(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const b = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(b ? { 'Content-Length': b.length, 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw }))
    })
    r.on('error', reject)
    if (b) r.write(b)
    r.end()
  })
}

/** A 127.0.0.1 HTTP server that counts every request it receives. */
async function countingServer() {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end("{}")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) }
}

async function startEngine(env) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-f01-"))
  const port = 19950 + Math.floor(Math.random() * 40)
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      OPENLEX_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_SIDECAR_CERT: "/nonexistent",
      LEXVAULT_SIDECAR_KEY: "/nonexistent",
      OPENLEX_MONITORS: "0",
      LEXVAULT_KEEPALIVE: "1",
      OPENLEX_TRUSTED_ORIGINS: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let up = false
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await call(port, "/health")).status === 200 } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(up, "engine started")
  const token = fs.readFileSync(path.join(DATA, "run", "hub.token"), "utf8").trim()
  return {
    port, token,
    stop: async () => { child.kill(); await new Promise((r) => setTimeout(r, 200)); fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) },
  }
}

test("F01: privileged GETs refuse an unauthenticated caller before doing the work", async () => {
  const llm = await countingServer()
  const qdrant = await countingServer()
  const emb = await countingServer()
  const license = await countingServer()
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-f01-shims-"))
  const secretLog = path.join(shimDir, "secret-tool.log")
  fs.writeFileSync(path.join(shimDir, "secret-tool"), `#!/bin/bash\necho "$@" >> ${JSON.stringify(secretLog)}\nexit 1\n`, { mode: 0o755 })
  const secretCalls = () => (fs.existsSync(secretLog) ? fs.readFileSync(secretLog, "utf8").split("\n").filter(Boolean).length : 0)
  const e = await startEngine({
    LEXVAULT_LLM_URL: llm.url,
    LEXVAULT_QDRANT_URL: qdrant.url,
    LEXVAULT_EMBEDDINGS_URL: emb.url,
    LEXVAULT_LICENSE_URL: license.url,
    PATH: `${shimDir}:${process.env.PATH}`,
  })
  try {
    const routes = [
      { path: "/api/status", dep: () => llm.hits.length + qdrant.hits.length + emb.hits.length, name: "model probe" },
      { path: "/api/providers", dep: secretCalls, name: "keychain" },
      { path: "/api/setup/status", dep: () => license.hits.length, name: "registry" },
      { path: "/api/update/status", dep: null, name: "update state" },
    ]
    for (const route of routes) {
      const before = route.dep ? route.dep() : 0
      const res = await call(e.port, route.path)
      assert.strictEqual(res.status, 401, `${route.path} must refuse without a token`)
      assert.match(res.raw, /hub token required/, `${route.path} says why`)
      if (route.dep) assert.strictEqual(route.dep(), before, `${route.path} must not touch the ${route.name} without a token`)
      else assert.strictEqual(res.raw.trim(), JSON.stringify({ error: "hub token required" }), `${route.path} leaks no update state`)
    }
    const auth = { Authorization: `Bearer ${e.token}` }
    for (const route of routes) {
      const before = route.dep ? route.dep() : 0
      const res = await call(e.port, route.path, { headers: auth })
      assert.strictEqual(res.status, 200, `${route.path} works with the hub token`)
      if (route.dep) assert.ok(route.dep() > before, `${route.path} reaches the ${route.name} with the hub token`)
      else assert.ok(JSON.parse(res.raw).status, `${route.path} returns update state with the hub token`)
    }
  } finally {
    await e.stop()
    await Promise.all([llm.close(), qdrant.close(), emb.close(), license.close()])
    fs.rmSync(shimDir, { recursive: true, force: true })
  }
})
