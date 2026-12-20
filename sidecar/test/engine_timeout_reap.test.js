"use strict"
/**
 * Engine timeout reap: a local request that times out must reap the owned
 * llama-server child, and the stream-idle timeout must keep its typed code.
 *
 * A fake engine (node HTTP server answering the probe surface, ignoring
 * SIGTERM, hanging on request) stands in for llama-server; no model, no GPU.
 * The reap grace is shrunk to 300 ms through OPENLEX_ENGINE_REAP_GRACE_MS.
 *
 *   node --test sidecar/test/engine_timeout_reap.test.js
 */

const test = require("node:test")
const assert = require("node:assert")
const fs = require("node:fs")
const os = require("node:os")
const net = require("node:net")
const path = require("node:path")

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "engine-timeout-reap-"))
const PID_FILE = path.join(TMP, "pids.txt")
const FAKE = path.join(TMP, "fake-llama-server.js")

process.env.HOME = TMP
process.env.LEXVAULT_DATA_DIR = path.join(TMP, "data")
process.env.LEXVAULT_LLM_MODEL = "lotus-2"
process.env.OPENLEX_LLAMA_SERVER = FAKE
process.env.OPENLEX_ENGINE_REAP_GRACE_MS = "300"
process.env.OPENLEX_FIRST_TOKEN_TIMEOUT_MS = "300"
process.env.OPENLEX_STREAM_IDLE_TIMEOUT_MS = "300"
process.env.FAKE_PID_FILE = PID_FILE
process.env.FAKE_IGNORE_TERM = "1"

fs.mkdirSync(path.join(process.env.LEXVAULT_DATA_DIR, "models"), { recursive: true })
fs.writeFileSync(path.join(process.env.LEXVAULT_DATA_DIR, "models", "lotus-2.gguf"), "GGUF-fake")
fs.writeFileSync(
  FAKE,
  `#!/usr/bin/env node
"use strict"
const http = require('http'), fs = require('fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('version: 0.1.0-dev (build 10400, fake)'); process.exit(0) }
const port = Number(args[args.indexOf('--port') + 1])
fs.appendFileSync(process.env.FAKE_PID_FILE, process.pid + '\\n')
if (process.env.FAKE_IGNORE_TERM === '1') process.on('SIGTERM', () => {})
const srv = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/api/tags') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ models: [{ name: 'lotus-2' }] })) }
    let parsed = {}
    try { parsed = JSON.parse(body) } catch {}
    const text = (parsed.messages || []).map((m) => m.content).join(' ')
    if (parsed.max_tokens === 1) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })) }
    if (text.includes('HANG_FIRST')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return }
    if (text.includes('HANG_IDLE')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) + '\\n\\n'); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'PONG' } }] }) + '\\n\\n')
    res.write('data: [DONE]\\n\\n')
    res.end()
  })
})
srv.on('error', () => process.exit(3))
srv.listen(port, '127.0.0.1')
`,
  { mode: 0o755 }
)

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readPids = () => {
  try {
    return fs.readFileSync(PID_FILE, "utf8").split("\n").filter(Boolean).map(Number)
  } catch {
    return []
  }
}
const KNOWN = []
async function waitGone(pid, ms) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (!alive(pid)) return true
    await sleep(25)
  }
  return !alive(pid)
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

let runtime
let local
test.before(async () => {
  process.env.LEXVAULT_LLM_URL = `http://127.0.0.1:${await freePort()}`
  process.env.LEXVAULT_LLM_URL_STRICT = "1"
  process.env.PATH = `/opt/node22/bin:${process.env.PATH}`
  runtime = require("../src/runtime")
  local = require("../src/providers/local")
})

test.after(() => {
  try {
    runtime.stop()
  } catch {}
  for (const pid of KNOWN) {
    if (alive(pid)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  }
  fs.rmSync(TMP, { recursive: true, force: true })
})

const start = async () => {
  const current = readPids().at(-1)
  if (current && alive(current)) {
    runtime.stop()
    await waitGone(current, 3000)
  }
  const r = await runtime.ensureLlama()
  assert.equal(r.ok, true, `engine starts: ${r.reason}`)
  assert.equal(r.owned, true, "the test owns the engine")
  const pid = readPids().at(-1)
  if (pid && !KNOWN.includes(pid)) KNOWN.push(pid)
  assert.ok(pid && alive(pid), "fake engine runs")
  return pid
}

test("first-token timeout is typed and reaps the owned engine", async () => {
  const pid = await start()
  await assert.rejects(local.chatWithReasoning([{ role: "user", content: "HANG_FIRST" }]), (err) => err.code === "FIRST_TOKEN_TIMEOUT")
  assert.equal(await waitGone(pid, 3000), true, "timed-out engine must be gone within the grace")
})

test("stream-idle timeout keeps its typed code and reaps the owned engine", async () => {
  const pid = await start()
  await assert.rejects(local.chatWithReasoning([{ role: "user", content: "HANG_IDLE" }]), (err) => err.code === "STREAM_IDLE_TIMEOUT")
  assert.equal(await waitGone(pid, 3000), true, "timed-out engine must be gone within the grace")
})

test("the next request respawns the engine lazily", async () => {
  const before = readPids().at(-1)
  const pid = await start()
  assert.notEqual(pid, before, "a fresh engine after the reap")
  const res = await local.chatWithReasoning([{ role: "user", content: "hello" }])
  assert.equal(res.content, "PONG")
})

test("stop() escalates SIGTERM to SIGKILL", async () => {
  const pid = await start()
  runtime.stop()
  assert.equal(await waitGone(pid, 3000), true, "SIGTERM-ignoring child must be gone within the grace")
})
