// A test stack for the desktop client in a plain browser: a fake
// OpenAI-compatible model, the real engine (sidecar/) on spare ports with a
// throw-away data folder, and a static server for the built client
// (desktop/client/dist) with an /__engine proxy. BRIDGE stands in for the
// Electron preload (window.lexvault). No paid calls, no real keys, no local LLMs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
export const ENGINE_PORT = Number(process.env.E2E_ENGINE_PORT || 18271)
const MODEL_PORT = ENGINE_PORT + 1
export const WEB_PORT = ENGINE_PORT + 2

const ANSWER = '**Short answer:** under § 879 ABGB a two-year non-compete is enforceable only if it is reasonable.\n\n| Point | Assessment |\n|---|---|\n| Duration | two years: likely too long |\n| Territory | EU-wide: likely too wide |\n\nArbeitnehmerschutzvorschriftenumsetzungsgesetzesnovellierungsverordnung.'

/**
 * opts.answer(prompt, body) → the fake model's reply (default: a fixed answer);
 * the returned `seen` holds every prompt the fake model received.
 */
// Listen with the 'error' event handled: a port still held by a dying
// predecessor stack must fail this startStack (and thus the pass) with
// EADDRINUSE, not crash the harness with an unhandled 'error' event.
function listen(srv, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e)
    srv.once('error', onError)
    srv.listen(port, '127.0.0.1', () => { srv.removeListener('error', onError); resolve() })
  })
}

export async function startStack(opts = {}) {
  // The ports are fixed: a predecessor stack's engine may still be shutting
  // down and would answer the health poll below, so this start would talk to
  // the OLD engine (with a dead model endpoint) while listening fails. Wait
  // until nothing answers on the engine port first, bounded.
  const net = await import('node:net')
  const free = () => new Promise((resolve) => {
    const s = net.connect(ENGINE_PORT, '127.0.0.1')
    s.once('connect', () => { s.destroy(); resolve(false) })
    s.once('error', () => resolve(true))
  })
  for (let i = 0; i < 100 && !(await free()); i++) await new Promise((r) => setTimeout(r, 100))
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-e2e-'))
  const seen = []
  const model = http.createServer((req, res) => {
    // Ollama-style discovery: the App probes this to decide whether an AI
    // program "on this computer" is ready (local_models.health). Without it
    // a perfectly answering fake model reads as not installed.
    if (req.method === 'GET' && (req.url === '/api/tags' || req.url === '/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ models: [{ name: 'gpt-test', model: 'gpt-test', size: 1 }], data: [{ id: 'gpt-test' }] }))
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* empty */ }
      const prompt = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
      seen.push(prompt)
      if (process.env.E2E_VERBOSE) console.error(`[fake] ${req.method} ${req.url} messages=${(body.messages || []).length} prompt=${prompt.length}`)
      const reply = opts.answer ? opts.answer(prompt, body) : ANSWER
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const piece of reply.match(/.{1,40}/gs)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)
        res.write('data: [DONE]\n\n'); return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    })
  })
  await listen(model, MODEL_PORT)

  const env = { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(ENGINE_PORT), OPENLEX_KEY_OPENAI: 'sk-test-fake', OPENLEX_MONITORS: '0',
    ...((process.env.E2E_VERBOSE || opts.sseTrace) ? { OPENLEX_SSE_TRACE: '1' } : {}),
    LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:2', OLLAMA_HOST: 'http://127.0.0.1:3', LEXVAULT_KEEPALIVE: '1',
    OPENLEX_TRUSTED_ORIGINS: `http://127.0.0.1:${WEB_PORT}` }
  const out = execFileSync(process.execPath, ['-e', `
    const s = require('./src/providers/settings')
    s.update({ provider: 'openai', overrides: { baseUrl: 'http://127.0.0.1:${MODEL_PORT}/v1', model: 'gpt-test', nativeTools: false } })
    s.update({ active: 'openai' })
    require('./src/cloud_notice').acknowledge('openai')
    require('./src/policy').setRule(null, { mode: 'allow-list', providers: ['openai'] })
    require('./src/agent-config').save({ workspace: ${JSON.stringify(path.join(DATA, 'workspace'))} })
    const M = require('./src/matters')
    const a = M.create({ title: 'Alpine share deal', client: 'Alpine AG', number: '2026-014' })
    M.create({ title: 'Gewährleistungsansprüche aus dem Unternehmenskaufvertrag Müller-Lüdenscheidt', client: 'Müller-Lüdenscheidt Beteiligungsverwaltungsgesellschaft mbH', number: '2026-0815', privileged: true })
    M.create({ title: 'Lease renewal Vienna office', client: 'Beta Retail AG' })
    M.setActive('app', a.id)
    console.log(JSON.stringify({ a: a.id }))
  `], { cwd: path.join(ROOT, 'sidecar'), env })
  const ids = JSON.parse(String(out).trim().split('\n').pop())
  // Engine stderr is always read (never an unread pipe): the SSE trace of the
  // engine hop lands there, and the Electron harness asserts frame integrity
  // across hops. Verbose mode still prints it.
  const engineLogs = []
  const engine = spawn(process.execPath, ['src/server.js'], { cwd: path.join(ROOT, 'sidecar'), env, stdio: ['ignore', 'ignore', 'pipe'] })
  engine.stderr.on('data', (d) => {
    engineLogs.push(...String(d).split('\n').filter(Boolean))
    if (process.env.E2E_VERBOSE) process.stderr.write(d)
  })
  let up = false
  for (let i = 0; i < 300 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${ENGINE_PORT}/health`)).ok } catch { /* starting */ } if (!up) await new Promise((r) => setTimeout(r, 100)) }
  if (!up) throw new Error('the engine did not start')

  const DIST = path.join(ROOT, 'desktop', 'client', 'dist')
  // The proxy stands in for Electron's main process, whose hub-client
  // attaches the hub token to every engine call — the engine now requires
  // it on every POST /api/… (sidecar/src/server.js). Read per request so a
  // token created/rotated after startup is picked up; never widen the gate.
  const hubToken = () => { try { return fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim() || null } catch { return null } }
  // Every request the renderer makes to the test-process server lands here.
  // Empty after a failed window load means the renderer never asked at all
  // (dead/hung renderer), not that the server was unreachable.
  const webHits = []
  const webFinished = []
  // The minimal-document arm (E2E_DOC=minimal): the same server and the same
  // window, but every non-engine request gets this one fixed HTML page instead
  // of the built app. It bisects "the renderer cannot load anything here" from
  // "the app bundle stalls it" - exactly one variable changes.
  const MINIMAL_DOC = '<!doctype html><html><head><title>OpenLex minimal</title></head><body><p id="minimal-doc">OpenLex minimal document</p></body></html>'
  const web = http.createServer((req, res) => {
    const started = Date.now()
    let bytes = 0
    webHits.push(`${req.method} ${req.url}`)
    res.on('finish', () => webFinished.push(`${req.method} ${req.url}`))
    if (req.url.startsWith('/__engine/')) {
      const token = hubToken()
      const headers = { 'content-type': req.headers['content-type'] || 'application/json', 'x-openlex-client': 'app', ...(token ? { authorization: `Bearer ${token}` } : {}) }
      const upReq = http.request({ host: '127.0.0.1', port: ENGINE_PORT, path: req.url.slice('/__engine'.length), method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      upReq.on('error', () => { try { res.writeHead(502); res.end('{}') } catch { /* closed */ } })
      req.pipe(upReq); res.on('close', () => upReq.destroy())
      return
    }
    if (opts.minimalDoc) {
      if (opts.logRequests) console.log(`[web] serving minimal document for ${req.method} ${req.url}`)
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(MINIMAL_DOC)
      return
    }
    let f = path.join(DIST, decodeURIComponent(req.url.split('?')[0]))
    if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html')
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }[path.extname(f)] || 'application/octet-stream'
    const stream = fs.createReadStream(f)
    // Server-side completion of the document stream: `finished` means the whole
    // body was handed to the socket, `closed-before-finish` means the client
    // aborted it. Gated by opts.logRequests so the other suites using this
    // stack see no new output and no behaviour change.
    if (opts.logRequests) {
      const rel = path.relative(DIST, f) || f
      const size = fs.statSync(f).size
      console.log(`[web] serving ${rel} size=${size} for ${req.method} ${req.url}`)
      stream.on('data', (c) => { bytes += c.length })
      stream.on('error', (e) => console.log(`[web] read error ${rel}: ${e.message}`))
      res.on('finish', () => console.log(`[web] ${req.method} ${req.url} finished bytes=${bytes} size=${size} ms=${Date.now() - started}`))
      res.on('close', () => { if (!res.writableFinished) console.log(`[web] ${req.method} ${req.url} closed-before-finish bytes=${bytes} size=${size} ms=${Date.now() - started}`) })
    }
    res.writeHead(200, { 'Content-Type': type }); stream.pipe(res)
  })
  await listen(web, WEB_PORT)
  // Awaitable and bounded: harnesses start a fresh stack per pass and must
  // not race the next listen() on the same ports. Engine exit is awaited
  // (force-killed after 5s) and server close is bounded (connections are
  // destroyed first, then a 3s race) so one hung SSE/keep-alive socket
  // cannot hang the harness forever. Callers that ignore the promise
  // keep working (fire-and-forget close).
  const engineExited = new Promise((r) => {
    if (engine.exitCode !== null || engine.signalCode) r()
    else engine.once('exit', () => r())
  })
  const stop = async () => {
    try { engine.kill() } catch { /* gone */ }
    const exited = await Promise.race([engineExited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))])
    if (!exited) {
      try { engine.kill('SIGKILL') } catch { /* gone */ }
      await Promise.race([engineExited, new Promise((r) => setTimeout(r, 2000))])
    }
    const closeSrv = async (srv) => {
      try { srv.closeAllConnections?.() } catch { /* older Node */ }
      await Promise.race([
        new Promise((r) => { try { srv.close(() => r()) } catch { r() } }),
        new Promise((r) => setTimeout(r, 3000)),
      ])
    }
    await Promise.allSettled([closeSrv(model), closeSrv(web)])
    try { fs.rmSync(DATA, { recursive: true, force: true }) } catch { /* busy */ }
  }
  return { DATA, ids, stop, seen, webHits, webFinished, engineLogs }
}

/** Stand-in for the Electron preload: the engine through the proxy, matters, a few no-ops. */
export const BRIDGE = (activeId) => `
(() => {
  const base = '/__engine'
  const streams = new Map()
  const noop = async () => ({})
  let active = ${JSON.stringify(activeId)}
  const engine = {
    call: async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status))
      return j
    },
    stream: async (p, body, onEvent, id) => {
      const ac = new AbortController()
      if (id) streams.set(id, ac)
      try {
        const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal })
        const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = ''
        for (;;) {
          const { done, value } = await reader.read(); if (done) break
          buf += dec.decode(value, { stream: true })
          let i; while ((i = buf.indexOf('\\n\\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); for (const line of chunk.split('\\n')) if (line.startsWith('data:')) { try { onEvent(JSON.parse(line.slice(5))) } catch {} } }
        }
        return { ok: true, stopped: false }
      } catch (e) { if (ac.signal.aborted) return { ok: true, stopped: true }; throw e } finally { streams.delete(id) }
    },
    stop: async (id) => { const ac = streams.get(id); if (ac) ac.abort(); return { ok: !!ac } },
  }
  const known = {
    isElectron: true,
    getIdentity: async () => ({ account_id: null, email: null, tier: 'community', entitlements: [], community: true, canActivate: true }),
    getAppInfo: async () => ({ version: '0.0.0-test', platform: 'test', arch: 'x64', qdrant: { reachable: false, totalChunks: 0 } }),
    getDependencyStatus: async () => ({}),
    engine,
    matters: {
      list: async () => { const r = await engine.call('GET', '/api/matters'); return { matters: r.matters || [], active } },
      setActive: async (id) => { active = id || null; return { ok: true } },
      create: async (m) => (await engine.call('POST', '/api/matters', m)).matter,
      update: async (id, patch) => engine.call('POST', '/api/matters/update', { id, patch }),
    },
    hub: { status: async () => ({ connected: false }), onEvent: () => {}, onStatus: () => {}, sendToWord: noop },
    notify: noop,
  }
  window.lexvault = new Proxy(known, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && k.startsWith('on') ? () => {} : noop)) })
})()
`
