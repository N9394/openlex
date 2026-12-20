#!/usr/bin/env node
"use strict"
/**
 * NSIS installer flake rate: N independent attempts per launch route.
 *
 * The v0.3.4 windows-x64 NSIS stub crashed once in 4 windows-latest
 * Start-Process attempts (0xC0000005, faulting module System.dll) and the smoke
 * harness's single retry hid it. This harness measures the rate instead:
 *
 *   for attempt 1..N, for each route in an interleaved order:
 *     clean state (uninstall leftovers, kill the app)
 *     run the installer silently (/S /currentuser) through the route
 *     record exit code (decimal + hex), duration, installed files, crash flag
 *     collect the Application Error / WER events since the attempt started
 *     uninstall again so the attempts are independent
 *
 * Routes:
 *   start-process  PowerShell Start-Process -PassThru; WaitForExit; ExitCode
 *                  (the invocation scripts/install.ps1 uses)
 *   node-spawn     direct child_process.spawnSync of the exe (known to crash)
 *
 * Verdict rule, fixed before the run:
 *   NOT-REPRODUCED      no crash in any route
 *   ROUTE-DEPENDENT     some route crashed every time and some route did not
 *   FLAKY               some route has both a crash and a success
 *   DETERMINISTIC-CRASH every route crashed every time
 * (in that order: the first matching rule wins). Per-route crash rates carry a
 * Wilson 95% interval so N=6 is not over-read.
 *
 * Usage (Windows only):
 *   node desktop/electron/scripts/nsis-flake-rate.js \
 *     --installer=<setup.exe> --sha256=<64 hex> [--attempts=6] \
 *     [--routes=start-process,node-spawn] [--out=flake-out]
 *   node desktop/electron/scripts/nsis-flake-rate.js --self-test   (any OS)
 *
 * Read-only on the product: it installs and uninstalls the pinned build on the
 * runner and writes only under --out. No network except what the installer does.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const { spawn, spawnSync } = require("child_process")

const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`))
  if (eq !== undefined) return eq.slice(name.length + 3)
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}
const INSTALLER = path.resolve(arg("installer", ""))
const EXPECTED = String(arg("sha256", "")).toLowerCase()
const ATTEMPTS = Number(arg("attempts", "6"))
const ROUTES = String(arg("routes", "start-process,node-spawn")).split(",").map((s) => s.trim()).filter(Boolean)
const OUT = path.resolve(arg("out", "flake-out"))
const ROUTE_RUNNERS = { "start-process": runStartProcess, "node-spawn": runNodeSpawn }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PROGRAMS = path.join(process.env.LOCALAPPDATA || "", "Programs")
const CANDIDATES = [path.join(PROGRAMS, "lexvault-app"), path.join(PROGRAMS, "OpenLex"), path.join(process.env.LOCALAPPDATA || "", "OpenLex")]

function sha256File(p) {
  const h = crypto.createHash("sha256")
  const fd = fs.openSync(p, "r")
  const buf = Buffer.allocUnsafe(1 << 20)
  try {
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest("hex")
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`

/** Run a PowerShell command; returns { status, stdout, stderr, error }. */
function ps(script, timeout = 600000) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout, windowsHide: true })
  return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim(), error: r.error ? r.error.message : null }
}

const findInstall = () => {
  for (const dir of CANDIDATES) {
    const exe = path.join(dir, "OpenLex.exe")
    if (fs.existsSync(exe)) return { dir, exe }
  }
  return null
}

const killApp = () => spawnSync("taskkill", ["/im", "OpenLex.exe", "/T", "/F"], { stdio: "ignore", windowsHide: true })

/** Uninstall leftovers and wait for the directory to disappear. */
async function cleanState() {
  const rec = { found: null, uninstall_exit: null, forced: false, gone: true }
  killApp()
  let found = findInstall()
  if (!found) return rec
  rec.found = found.dir
  const uninstaller = fs.readdirSync(found.dir).find((f) => /^Uninstall .*\.exe$/i.test(f)) || null
  if (uninstaller) {
    const r = ps(`$p = Start-Process -FilePath ${psQuote(path.join(found.dir, uninstaller))} -ArgumentList '/S' -PassThru; $null = $p.Handle; $p.WaitForExit(); Write-Output ("EXITCODE=" + $p.ExitCode)`, 180000)
    const m = r.stdout.match(/EXITCODE=(-?\d+)/)
    rec.uninstall_exit = m ? Number(m[1]) : null
  }
  for (let i = 0; i < 30 && findInstall(); i++) await sleep(2000)
  found = findInstall()
  if (found) {
    killApp()
    try { fs.rmSync(found.dir, { recursive: true, force: true }) } catch { /* recorded below */ }
    rec.forced = true
    rec.gone = !findInstall()
  }
  return rec
}

/** Start-Process route, interleaved with the direct spawn route. */
function runStartProcess(exe) {
  const script = [
    `$p = Start-Process -FilePath ${psQuote(exe)} -ArgumentList '/S','/currentuser' -PassThru`,
    `$null = $p.Handle`,
    `$p.WaitForExit()`,
    `Write-Output ("EXITCODE=" + $p.ExitCode)`,
  ].join("; ")
  const r = ps(script)
  const m = r.stdout.match(/EXITCODE=(-?\d+)/)
  return { code: m ? Number(m[1]) : null, detail: { ps_status: r.status, stdout: r.stdout.slice(-400), stderr: r.stderr.slice(-400), error: r.error } }
}

/** Direct Node spawn route. */
function runNodeSpawn(exe) {
  const r = spawnSync(exe, ["/S", "/currentuser"], { timeout: 600000, windowsHide: true })
  return { code: r.status, detail: { signal: r.signal, error: r.error ? r.error.message : null } }
}

/** Application Error (1000) and WER (1001) events since an epoch-ms time. */
function eventsSince(epochMs) {
  const script = [
    `$start = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(epochMs)}).LocalDateTime`,
    `Get-WinEvent -FilterHashtable @{LogName='Application'; Id=1000; StartTime=$start} -ErrorAction SilentlyContinue | ForEach-Object { "===EVENT id=1000==="; $_.Message }`,
    `Get-WinEvent -FilterHashtable @{LogName='Application'; Id=1001; StartTime=$start} -ErrorAction SilentlyContinue | ForEach-Object { "===EVENT id=1001==="; $_.Message }`,
  ].join("\n")
  const r = ps(script, 120000)
  const events = []
  for (const chunk of r.stdout.split(/^===EVENT /m).slice(1)) {
    const id = (chunk.match(/^id=(\d+)===/) || [])[1] || "?"
    const message = chunk.replace(/^id=\d+===\r?\n/, "")
    events.push({ id: Number(id), message: message.slice(0, 3000) })
  }
  return { events, query: { status: r.status, error: r.error } }
}

function parseCrash(message) {
  const pick = (re) => (message.match(re) || [])[1] || null
  return {
    exception_code: pick(/Exception code: (0x[0-9a-fA-F]+)/),
    faulting_application: pick(/Faulting application name: ([^,\r\n]+)/),
    faulting_module: pick(/Faulting module name: ([^,\r\n]+)/),
    faulting_module_version: pick(/Faulting module name: [^,]+, version: ([^,\r\n]+)/),
    fault_offset: pick(/Fault offset: (0x[0-9a-fA-F]+)/),
    report_id: pick(/Report Id: ([^\r\n]+)/),
  }
}

/** Wilson score interval for k/n at 95% (z = 1.959963984540054). */
function wilson(k, n) {
  if (!n) return [null, null]
  const z = 1.959963984540054
  const p = k / n
  const den = 1 + (z * z) / n
  const centre = (p + (z * z) / (2 * n)) / den
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den
  return [Math.max(0, centre - half), Math.min(1, centre + half)]
}

/** The preregistered verdict rule; pure so it can be self-tested off Windows. */
function computeVerdict(perRoute) {
  const anyMixed = perRoute.some((r) => r.crashes > 0 && r.crashes < r.attempts)
  const anyAllCrash = perRoute.some((r) => r.attempts > 0 && r.crashes === r.attempts)
  const anyClean = perRoute.some((r) => r.crashes < r.attempts)
  const noCrash = perRoute.every((r) => r.crashes === 0)
  const verdict = noCrash ? "NOT-REPRODUCED" : anyAllCrash && anyClean ? "ROUTE-DEPENDENT" : anyMixed ? "FLAKY" : "DETERMINISTIC-CRASH"
  return { verdict, flaky: anyMixed, route_dependent: anyAllCrash && anyClean }
}

function selfTest() {
  const assert = require("assert")
  const v = (counts) => computeVerdict(counts.map((crashes, i) => ({ route: `r${i}`, attempts: 6, crashes })))
  assert.equal(v([0, 0]).verdict, "NOT-REPRODUCED")
  assert.equal(v([6, 0]).verdict, "ROUTE-DEPENDENT")
  assert.equal(v([1, 0]).verdict, "FLAKY")
  assert.equal(v([6, 6]).verdict, "DETERMINISTIC-CRASH")
  assert.equal(v([6, 1]).verdict, "ROUTE-DEPENDENT") // route rule before flake
  assert.deepEqual(v([6, 1]).flaky, true)
  const [lo, hi] = wilson(1, 6)
  assert.ok(lo > 0.02 && lo < 0.04 && hi > 0.55 && hi < 0.57, `wilson(1,6) = ${lo}, ${hi}`)
  const parsed = parseCrash("Faulting application name: OpenLex-0.3.4-windows-x64-setup.exe, version: 0.0.0.0\r\nFaulting module name: System.dll, version: 4.8.0.0, time stamp: 0x1\r\nException code: 0xc0000005\r\nFault offset: 0x00001581\r\n")
  assert.equal(parsed.faulting_module, "System.dll")
  assert.equal(parsed.fault_offset, "0x00001581")
  assert.equal(parsed.exception_code, "0xc0000005")
  console.log("self-test: ok")
}

async function main() {
  if (process.platform !== "win32") throw new Error("runs on Windows only (the NSIS installer is a Windows exe)")
  if (!fs.existsSync(INSTALLER)) throw new Error(`no installer at ${INSTALLER}`)
  if (!/^[a-f0-9]{64}$/.test(EXPECTED)) throw new Error("--sha256=<64 hex chars> is required")
  if (!ATTEMPTS || ATTEMPTS < 1) throw new Error("--attempts must be >= 1")
  for (const r of ROUTES) if (!ROUTE_RUNNERS[r]) throw new Error(`unknown route ${r} (known: ${Object.keys(ROUTE_RUNNERS).join(", ")})`)

  fs.mkdirSync(OUT, { recursive: true })
  const actual = sha256File(INSTALLER)
  if (actual !== EXPECTED) throw new Error(`sha256 ${actual} != pinned ${EXPECTED}`)

  const attempts = []
  // Interleaved, supported route first: attempt 1 is the cold first installer run.
  for (let i = 1; i <= ATTEMPTS; i++) {
    for (const route of ROUTES) {
      const cleanup = await cleanState()
      const startMs = Date.now() - 2000
      const t0 = Date.now()
      const r = ROUTE_RUNNERS[route](INSTALLER)
      const seconds = Math.round((Date.now() - t0) / 1000)
      killApp()
      const installed = !!findInstall()
      const u32 = r.code === null ? null : r.code >>> 0
      const ev = eventsSince(startMs)
      const crashEvents = ev.events.filter((e) => /OpenLex|setup|lexvault/i.test(e.message)).map((e) => ({ id: e.id, ...parseCrash(e.message), message: e.message }))
      const crash = u32 !== null && (u32 === 0xc0000005 || u32 >= 0x80000000)
      const record = {
        route,
        attempt: i,
        exit_code: r.code,
        exit_hex: u32 === null ? null : `0x${u32.toString(16).toUpperCase().padStart(8, "0")}`,
        seconds,
        installed,
        outcome: installed ? "installed" : r.code === 0 ? "exit0-no-files" : "failed",
        crash,
        route_detail: r.detail,
        error_events: crashEvents,
        event_count_since_start: ev.events.length,
        cleanup,
      }
      attempts.push(record)
      console.log(`${route} #${i}: exit ${record.exit_hex} ${record.outcome} ${seconds}s${crashEvents.length ? ` crash ${crashEvents[0].faulting_module || "?"} ${crashEvents[0].fault_offset || ""}` : ""}`)
      if (installed) {
        const after = await cleanState()
        record.cleanup_after_install = after
      }
    }
  }

  const perRoute = ROUTES.map((route) => {
    const rows = attempts.filter((a) => a.route === route)
    const crashes = rows.filter((a) => a.crash).length
    const installed = rows.filter((a) => a.installed).length
    const modules = {}
    // Only a crashed attempt's events count as faulting modules: a WER write
    // can land after the next attempt starts, so a successful attempt may see
    // a neighbour's event. The exit code is the authoritative crash signal.
    for (const a of rows) if (a.crash) for (const e of a.error_events) if (e.faulting_module) modules[e.faulting_module] = (modules[e.faulting_module] || 0) + 1
    return { route, attempts: rows.length, crashes, installed, failed: rows.filter((a) => a.outcome === "failed").length, exit0_no_files: rows.filter((a) => a.outcome === "exit0-no-files").length, crash_rate: rows.length ? crashes / rows.length : null, wilson95: wilson(crashes, rows.length), faulting_modules_on_crash: modules, error_events_on_successful_attempts: rows.filter((a) => !a.crash).reduce((n, a) => n + a.error_events.length, 0) }
  })
  const { verdict, flaky, route_dependent } = computeVerdict(perRoute)

  const result = {
    measurement: "openlex-nsis-install-flake-rate",
    version: 1,
    installer: { file: path.basename(INSTALLER), bytes: fs.statSync(INSTALLER).size, sha256: actual, pinned: EXPECTED, match: actual === EXPECTED },
    host: { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, cpus: os.cpus().length, totalmem: os.totalmem(), image: process.env.ImageOS || null, image_version: process.env.ImageVersion || null },
    design: {
      attempts_per_route: ATTEMPTS,
      routes: ROUTES,
      order: "interleaved, routes in the order given (supported route first), attempts 1..N",
      crash_definition: "exit code 0xC0000005 or any NTSTATUS >= 0x80000000 (unsigned 32-bit)",
      verdict_rule: "NOT-REPRODUCED if no route crashed; else ROUTE-DEPENDENT if some route crashed every time and some route did not; else FLAKY if some route has both a crash and a success; else DETERMINISTIC-CRASH. First matching rule wins.",
      installer_args: "/S /currentuser",
    },
    summary: { per_route: perRoute, total_attempts: attempts.length, total_crashes: attempts.filter((a) => a.crash).length },
    verdict,
    flags: { flaky, route_dependent },
    attempts,
  }
  const jsonPath = path.join(OUT, "nsis-flake-rate.json")
  fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`\ncrash rate: ${perRoute.map((r) => `${r.route} ${r.crashes}/${r.attempts} (95% CI ${r.wilson95.map((x) => (x === null ? "-" : `${Math.round(x * 100)}%`)).join("-")})`).join(", ")}`)
  console.log(`verdict: ${verdict}`)
  console.log(`json: ${jsonPath}`)
}

if (argv.includes("--self-test")) {
  // Pure-function check, runnable on any OS (no installer, no Windows).
  selfTest()
} else {
  main().catch((err) => {
    console.error(`nsis-flake-rate: ${err.message}`)
    process.exit(2)
  })
}
