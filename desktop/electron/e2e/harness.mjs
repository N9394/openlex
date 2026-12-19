// Electron harness for the desktop App's journey tests.
//
// It starts the same test stack the browser checks use (desktop/client/e2e/
// stack.mjs): a fake OpenAI-compatible model, the real OpenLex engine on spare
// ports with a throw-away data folder, and a static server for the built
// client. Electron then runs the real App against it in dev mode
// (LEXVAULT_DEV_BACKEND / LEXVAULT_DEV_FRONTEND): real main process, real
// preload, real renderer, real IPC. Only the model and the save dialog are
// stand-ins.
//
// Each test gets a fresh userData folder (the per-OS appData directory points
// into a temporary root) and a fresh engine data folder (startStack). On
// failure the screenshot, video and trace stay in the test's output folder.
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect, _electron as electron } from '@playwright/test'
import { startStack, ENGINE_PORT, WEB_PORT } from '../../client/e2e/stack.mjs'
import { stage } from './stage.mjs'
import { checkSseIntegrity, describeSseFailure } from './sse-integrity.mjs'
import { procReport, formatProcReport, threadReport, formatThreadReport } from './proc-state.mjs'

export { expect }

/** Sentinel a bounded teardown stage returns when its timeout wins the race. */
const TEARDOWN_TIMEOUT = Symbol('teardown timeout')

/** The fake model's replies: valid analysis JSON for /analyse, prose for chat. */
const ANALYSIS_JSON = {
  summary: {
    type: 'service agreement',
    what: 'A synthetic service agreement used as a test fixture.',
    parties: [{ name: 'Alpha Beispiel GmbH', role: 'customer' }, { name: 'Beta Test AG', role: 'provider' }],
    purpose: 'Exercises the analysis pipeline without real client data.',
    key_points: ['two-year term', 'Austrian governing law'],
    governing_law: 'Austria',
  },
  key_terms: [{ term: 'term', value: 'two years', quote: 'Term: two years from signing.', location: '1.' }],
  dates: [],
  obligations: [],
  risks: [{ title: 'Long term', level: 'low', why: 'Two years may bind the client longer than needed.', fix: 'Consider a one-year term with renewal.', law_query: '', quote: 'Term: two years from signing.', location: '1.' }],
  clauses: [],
  glossary: [],
}

export const fakeAnswer = (prompt) => {
  if (/Reply with JSON only, one object/.test(prompt)) return JSON.stringify(ANALYSIS_JSON)
  if (/Reply with JSON only: \[/.test(prompt)) return '[]'
  if (process.env.E2E_VERBOSE) console.error('[fake] unmatched prompt:', prompt.slice(-500).replace(/\n/g, ' | '))
  return '**Short answer:** the fixture has a two-year term, governed by Austrian law.'
}

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const engine = `http://127.0.0.1:${ENGINE_PORT}`
const model = `http://127.0.0.1:${ENGINE_PORT + 1}/v1`
const web = `http://127.0.0.1:${WEB_PORT}`

// The engine requires the hub token on every POST /api/... (the Electron hub
// attaches it itself; this fixture talks to the engine directly).
const hubToken = (data) => {
  try { return fs.readFileSync(path.join(data, 'run', 'hub.token'), 'utf8').trim() } catch { return '' }
}
const post = async (data, p, body) => {
  const token = hubToken(data)
  const r = await fetch(engine + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error(`engine ${p} answered ${r.status}: ${await r.text()}`)
}

export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use) => {
    console.log('[harness] starting the local stack')
    const stack = await startStack({ answer: fakeAnswer, logRequests: !!(process.env.CI || process.env.E2E_VERBOSE), sseTrace: true, minimalDoc: process.env.E2E_DOC === 'minimal' })
    // Offer the fake model as the local AI too, but leave OpenAI active: the
    // journey itself chooses the local one in /model.
    await post(stack.DATA, '/api/providers', { provider: 'local-server', overrides: { baseUrl: model, model: 'gpt-test' } })
    console.log('[harness] stack ready')
    await use(stack)
    stack.stop()
  },

  app: async ({ stack }, use, testInfo) => {
    const userDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-electron-'))
    // Forced-failure arm: the window points at a closed port so the journey
    // fails on a page that never loads. The preflights below still check the
    // real stack, so a failure here is the window's, not the stack's. It only
    // exercises the failure path (teardown, artifacts) locally.
    const frontend = process.env.E2E_DEAD_WEB ? `http://127.0.0.1:${WEB_PORT + 100}` : web
    const env = {
      ...process.env,
      LEXVAULT_DATA_DIR: stack.DATA,
      OPENLEX_DATA_DIR: stack.DATA,
      LEXVAULT_DEV_BACKEND: engine,
      LEXVAULT_DEV_FRONTEND: frontend,
      OPENLEX_MONITORS: '0',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      // Always on in the journey: the harness reads the per-hop SSE trace and
      // fails the test when a forwarded frame never reaches the renderer.
      OPENLEX_SSE_TRACE: '1',
    }
    // main.js puts userData under appData/LexVault; move appData into a fresh
    // folder so no test sees another test's settings, models or caches.
    if (process.platform === 'linux') env.XDG_CONFIG_HOME = path.join(userDataRoot, '.config')
    else if (process.platform === 'darwin') env.HOME = userDataRoot
    else env.APPDATA = path.join(userDataRoot, 'AppData', 'Roaming')

    console.log('[harness] launching Electron')
    const hits = () => `web requests: ${stack.webHits.length} finished: ${stack.webFinished.length}${stack.webHits.length ? ` (first: ${stack.webHits[0]})` : ''}`
    console.log(`[harness] before launch - ${hits()}`)
    // The window loads the static server: prove both ports answer before
    // Electron starts, so a runner where one is unreachable says so here
    // instead of surfacing as ERR_FAILED only when the window is closed.
    for (const [name, url] of [['preflight web', web], ['preflight engine', engine]]) {
      await stage(name, fetch(url).then((r) => `HTTP ${r.status}`), 10_000)
    }
    // Diagnostic arms: E2E_NO_SANDBOX=1 runs the same journey with the
    // Chromium sandbox off; E2E_DISABLE_GPU=1 runs it with the GPU process
    // off. If the page commits/loads only in one arm, that arm names the
    // block (sandbox/renderer startup vs GPU), not the app bundle or network.
    // E2E_LAUNCH_FLAGS carries extra fixed flags for a one-factor experiment.
    const armArgs = [
      ...(process.env.E2E_NO_SANDBOX ? ['--no-sandbox'] : []),
      ...(process.env.E2E_DISABLE_GPU ? ['--disable-gpu'] : []),
      ...(process.env.E2E_LAUNCH_FLAGS ? process.env.E2E_LAUNCH_FLAGS.split(/\s+/).filter(Boolean) : []),
      ...(process.env.E2E_ENABLE_VERBOSE_LOG ? ['--enable-logging=stderr', '--v=1'] : []),
    ]
    console.log(`[harness] launch arm: ${armArgs.join(' ') || 'default'}`)
    const app = await electron.launch({
      // Direct connections only: a runner's system proxy would otherwise
      // intercept the App's requests to its own 127.0.0.1 backend (the load
      // never finished on macOS/Windows/Linux runners).
      args: ['.', '--no-proxy-server', ...armArgs],
      cwd: APP_ROOT,
      env,
      recordVideo: { dir: testInfo.outputPath('video') },
      tracesDir: testInfo.outputDir,
    })
    console.log('[harness] Electron launched')
    // SSE frame integrity: each hop prints frame ordinals under
    // OPENLEX_SSE_TRACE - main process (hub, ipc) to stderr, preload to the
    // renderer console, engine to stack.engineLogs. Checked at teardown.
    const sseLines = []
    const collectSse = (line) => { for (const l of String(line).split('\n')) if (l.trim()) sseLines.push(l) }
    const verboseLines = []
    const collectVerbose = (d) => { for (const l of String(d).split('\n')) if (l.trim()) verboseLines.push(l) }
    app.process().stderr?.on('data', (d) => collectSse(d))
    // Both streams and the exit line from the moment of launch: a launch arm
    // that dies before the first window otherwise leaves no stderr behind.
    app.process().on('exit', (code, signal) => console.log(`[harness] app process exit code=${code} signal=${signal}`))
    if (process.env.CI || process.env.E2E_VERBOSE) {
      app.process().stdout?.on('data', (d) => process.stdout.write(`[app] ${d}`))
      app.process().stderr?.on('data', (d) => process.stderr.write(`[electron] ${d}`))
    }
    // Verbose Chromium capture for E2E_ENABLE_VERBOSE_LOG runs: keep the tail
    // so the last Chromium lines before the stall survive the stdout race.
    if (process.env.E2E_ENABLE_VERBOSE_LOG) {
      app.process().stdout?.on('data', collectVerbose)
      app.process().stderr?.on('data', collectVerbose)
    }
    const page = await app.firstWindow()
    page.on('console', (m) => collectSse(m.text()))
    console.log('[harness] first window:', page.url())
    // Renderer identity and death: "never created", "crashed" and "alive but not
    // answering" are three different findings. getOSProcessId() is 0 before the
    // renderer exists; child-process-gone carries the exit code. Both land in
    // the main-process lifecycle ring, which survives the stdout-pipe race.
    await app.evaluate(({ app, webContents }) => {
      const log = (line) => {
        if (Array.isArray(globalThis.__openlexLifecycle)) globalThis.__openlexLifecycle.push(line)
        console.log(line)
      }
      app.on('child-process-gone', (_e, d) => log(`[harness-child] type=${d.type} reason=${d.reason} exitCode=${d.exitCode}${d.type === 'Renderer' ? ' RENDERER' : ''}`))
      for (const wc of webContents.getAllWebContents()) {
        log(`[harness-renderer] webContents osPid=${wc.getOSProcessId()} url=${wc.getURL()}`)
        wc.on('render-process-gone', (_e, d) => log(`[harness-renderer] render-process-gone reason=${d.reason} exitCode=${d.exitCode}`))
        wc.on('unresponsive', () => log('[harness-renderer] unresponsive'))
        wc.on('responsive', () => log('[harness-renderer] responsive'))
      }
    })
    // Crash vs stall: 'crash' fires when the renderer dies; the exit line
    // separates "renderer exited" from "renderer alive but not answering CDP".
    let crashed = false
    page.on('crash', () => { crashed = true; console.log('[harness] page crashed') })
    page.on('requestfailed', (r) => console.log(`[harness] request failed: ${r.url()} ${r.failure()?.errorText || ''}`))
    page.on('response', (r) => { if (r.status() >= 400) console.log(`[harness] response ${r.status()}: ${r.url()}`) })
    page.on('pageerror', (e) => console.log(`[harness] page error: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') console.log(`[harness] console error: ${m.text()}`) })
    if (process.env.E2E_VERBOSE) {
      // stdout/stderr are already piped above when E2E_VERBOSE is set; only the
      // renderer console needs the verbose listeners here (no double lines).
      page.on('console', (m) => console.log(`[renderer:${m.type()}] ${m.text()}`))
      page.on('pageerror', (e) => console.log(`[renderer:error] ${e.message}`))
    }
    // A trace is kept on failure when the runner supports it; a hanging
    // tracing.start (seen on CI) must not hold the journey. The timeout is
    // fixed at 60 s; E2E_PAGE_LOAD_TIMEOUT_MS only exists to exercise the
    // failure probes locally.
    const loadTimeout = Number(process.env.E2E_PAGE_LOAD_TIMEOUT_MS || 60_000)
    const load = await stage('page load', page.waitForLoadState('domcontentloaded', { timeout: loadTimeout }).then(() => page.url()), loadTimeout)
    console.log(`[harness] after page load - ${hits()}`)
    // The main-process lifecycle ring survives the stdout-pipe race: a line
    // emitted before the pipe attached is otherwise lost, and on a hung load
    // these lines are the evidence. The main process answers over CDP even
    // when the renderer does not, and the read is bounded.
    const ring = await Promise.race([
      app.evaluate(() => (globalThis.__openlexLifecycle || []).join('\n')).catch(() => ''),
      new Promise((resolve) => { const t = setTimeout(() => resolve(''), 10_000); t.unref?.() }),
    ])
    console.log(`[harness] main-process lifecycle (${ring ? ring.split('\n').length : 0} lines):\n${ring}`)
    if (load !== 'ok') {
      // Proc-state at the timeout: busy JS, a blocked main thread and a
      // missing renderer need different fixes. getAppMetrics gives pid/cpu;
      // /proc gives state/wchan/stack; the tree below main finds the zygote.
      const metrics = await Promise.race([
        app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu?.percentCPUUsage ?? null })))
          .catch((e) => ({ error: String(e.message || e).split('\n')[0] })),
        new Promise((resolve) => { const t = setTimeout(() => resolve({ error: 'timeout' }), 10_000); t.unref?.() }),
      ])
      if (Array.isArray(metrics)) {
        const report = procReport({ metrics, mainPid: app.process().pid })
        // Thread enumeration at the timeout, before teardown: the Tab process's
        // threads (or the Browser process when --single-process leaves no Tab)
        // name what the renderer waits on. Two snapshots 500 ms apart give CPU.
        const hosts = metrics.filter((m) => m.pid && (m.type === 'Tab' || m.type === 'Browser'))
        report.threads = []
        for (const m of hosts) {
          // 5 samples × 200 ms: distinguishes one blocking futex wait from a
          // loop that re-arms with fresh deadlines (uaddr/timeout pointer change).
          const tr = await threadReport(m.pid, { sampleMs: 200, samples: 5 })
          report.threads.push({ host: m.type, ...tr })
          for (const line of formatThreadReport(tr, m.type)) console.log(line)
        }
        // gdb backtrace of the stalled renderer main thread at the timeout.
        // Names the calling function that issued the blocking futex wait.
        // Best-effort: gdb may be absent or ptrace restricted; recorded either way.
        for (const m of hosts) {
          const btLines = []
          try {
            const out = execFileSync('gdb', ['-batch', '-ex', 'set pagination off', '-ex', 'thread apply all bt', '-p', String(m.pid)], { timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            btLines.push(...out.split('\n'))
          } catch (e) {
            const msg = (e.stderr || e.message || String(e)).split('\n')[0]
            btLines.push(`[gdb-error] ${msg}`)
          }
          report.gdbBacktrace = report.gdbBacktrace || {}
          report.gdbBacktrace[m.type] = btLines
          fs.writeFileSync(testInfo.outputPath(`gdb-backtrace-${m.type.toLowerCase()}.txt`), btLines.join('\n'))
          console.log(`[harness-gdb] host=${m.type} pid=${m.pid} lines=${btLines.length}`)
          for (const l of btLines.slice(0, 40)) console.log(`[harness-gdb] ${l}`)
        }
        // Liveness probes after the dump (so the dump cannot be influenced by
        // them): can the renderer main thread execute anything, and does a
        // second navigation commit? Each probe is bounded by stage and logs
        // exactly one outcome: ok <value> / failed: <first line> / hung.
        report.probes = {
          evaluate: await stage('renderer evaluate 1+1', page.evaluate(() => 1 + 1), 10_000),
          goto: await stage(`second goto ${page.url() || web}`, page.goto(page.url() || web, { timeout: 19_000, waitUntil: 'domcontentloaded' }).then(() => page.url()), 20_000),
        }
        // Verbose Chromium log tail at the timeout (not after teardown), so the
        // last renderer lines before the park are captured while the process lives.
        if (process.env.E2E_ENABLE_VERBOSE_LOG) {
          const tail = verboseLines.slice(-40)
          report.verboseLogTail = tail
          fs.writeFileSync(testInfo.outputPath('verbose-log-tail.json'), JSON.stringify(tail, null, 2))
          console.log(`[harness-verbose] tail lines=${tail.length}`)
          for (const l of tail) console.log(`[harness-verbose] ${l}`)
        }
        fs.writeFileSync(testInfo.outputPath('proc-state.json'), JSON.stringify(report, null, 2))
        for (const line of formatProcReport(report)) console.log(line)
      } else {
        console.log(`[harness-proc] metrics unreadable: ${metrics.error}`)
      }
      // Capture the state while the window is still open: on timeout the
      // teardown screenshot below fails with "target closed".
      await page.screenshot({ path: testInfo.outputPath('load-failure.png') })
        .then(() => console.log('[harness] load-failure.png written'))
        .catch((e) => console.log('[harness] screenshot failed:', e.message.split('\n')[0]))
      const html = await Promise.race([page.content(), new Promise((r) => setTimeout(() => r(''), 5000))])
      fs.writeFileSync(testInfo.outputPath('load-failure.html'), html || '')
      console.log('[harness] load-failure.html written, final url:', page.url())
    }
    const trace = await stage('tracing.start', app.context().tracing.start({ screenshots: true, snapshots: true }), 10_000)
    const tracing = trace === 'ok'

    await use({ app, page })

    // The stream is over when the journey is: compare every hop's frames per
    // stream. A lost frame fails a journey that otherwise passed; a journey
    // that already failed keeps its own error.
    const sse = checkSseIntegrity([...(stack.engineLogs || []), ...sseLines])
    fs.writeFileSync(testInfo.outputPath('sse-integrity.json'), JSON.stringify(sse, null, 2))
    console.log(`[harness] SSE integrity: ok=${sse.ok} streams=${sse.streams} counts=${JSON.stringify(sse.counts)}`)
    if (!sse.ok && testInfo.status === testInfo.expectedStatus) throw new Error(describeSseFailure(sse))

    console.log(`[harness] at teardown - ${hits()} crashed: ${crashed}`)
    const failed = testInfo.status !== testInfo.expectedStatus
    // Teardown is bounded stage by stage: a hung renderer must cost seconds,
    // not the job's timeout, and every failure is one logged line - never a
    // silent catch. The artifacts that matter (screenshot, html, trace) are
    // captured before app.close(), while the window still answers.
    const bounded = async (name, fn, ms) => {
      const t0 = Date.now()
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(TEARDOWN_TIMEOUT), ms); timer.unref?.() })
      try {
        const r = await Promise.race([Promise.resolve().then(fn), timeout])
        if (r === TEARDOWN_TIMEOUT) { console.log(`[harness-teardown] ${name} timed out after ${ms} ms`); return { ok: false } }
        console.log(`[harness-teardown] ${name} ok in ${Date.now() - t0} ms`)
        return { ok: true, value: r }
      } catch (e) {
        console.log(`[harness-teardown] ${name} failed after ${Date.now() - t0} ms: ${String(e.message || e).split('\n')[0]}`)
        return { ok: false }
      } finally { clearTimeout(timer) }
    }
    if (failed) {
      await bounded('failure screenshot', () => page.screenshot({ path: testInfo.outputPath('failure.png') }), 10_000)
    }
    if (tracing) {
      await bounded(failed ? 'tracing.stop (failure trace)' : 'tracing.stop', () => (failed ? app.context().tracing.stop({ path: testInfo.outputPath('trace.zip') }) : app.context().tracing.stop()), 15_000)
    }
    const video = page.video()
    const closed = await bounded('app.close', () => app.close(), 10_000)
    if (!closed.ok) {
      // The app outlived its close budget: kill it so the run cannot hang.
      try { app.process().kill('SIGKILL'); console.log('[harness-teardown] app killed (SIGKILL) after the close timeout') } catch (e) { console.log('[harness-teardown] kill failed:', String(e.message || e).split('\n')[0]) }
    }
    if (video) {
      if (failed) await bounded('video.saveAs', () => video.saveAs(testInfo.outputPath('video.webm')), 15_000)
      else await bounded('video.delete', () => video.delete(), 15_000)
    }
    await bounded('userData cleanup', async () => fs.rmSync(userDataRoot, { recursive: true, force: true }), 5_000)
  },
})
