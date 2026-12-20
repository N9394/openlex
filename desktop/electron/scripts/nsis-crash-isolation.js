#!/usr/bin/env node
"use strict"
/**
 * NSIS stub crash isolation: one cell per process, N attempts, same records.
 *
 * v1 measured 6/24 silent installs of the pinned v0.3.4 windows-x64 setup
 * crashing 0xC0000005 with faulting module System.dll at offset 0x00001581,
 * before any file was written. The retry in the smoke harness hides it. This
 * script runs one preregistered cell at a time so the trigger can be narrowed:
 *
 *   baseline      run the pinned setup.exe through Start-Process (supported route)
 *   extract-only  unpack the same setup.exe with 7z, never execute it: does the
 *                 crash live in stub/payload extraction or in executing the code?
 *   defender-off  turn Defender real-time monitoring off (record whether it
 *                 actually applied) and repeat the baseline attempts
 *   alternate-stub run a different release's setup.exe (older stub) if provided
 *
 * Fixing the cell split into separate runners keeps the cells independent; the
 * verdict is computed on the baseline cell of the SAME run, never across runs.
 *
 * Preregistered verdict for a manipulation cell vs the baseline cell:
 *   INCONCLUSIVE     cell not applied/available, or baseline crashed 0 times
 *   TRIGGER-CONFIRMED cell 0 crashes while baseline crashed >= 2 times
 *   NOT-CONFIRMED    cell crash rate >= baseline crash rate
 *   INCONCLUSIVE     otherwise (a partial reduction proves nothing at N=6)
 * N=6 is small: a 25% baseline has an 18% chance of 0/6 by luck, so
 * TRIGGER-CONFIRMED is a lead that needs a larger N, not proof.
 *
 * Usage (Windows only):
 *   node desktop/electron/scripts/nsis-crash-isolation.js \
 *     --installer=<setup.exe> --sha256=<64 hex> --cell=baseline [--attempts=6] \
 *     [--alternate-installer=<older setup.exe> --alternate-sha256=<64 hex>] \
 *     [--out=isolation-out]
 *   node desktop/electron/scripts/nsis-crash-isolation.js --self-test   (any OS)
 *
 * Read-only on the product: it installs/uninstalls on the runner and writes
 * only under --out.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const { spawnSync } = require("child_process")

const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`))
  if (eq !== undefined) return eq.slice(name.length + 3)
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}
const INSTALLER = path.resolve(arg("installer", ""))
const EXPECTED = String(arg("sha256", "")).toLowerCase()
const ALTERNATE = arg("alternate-installer", "") ? path.resolve(arg("alternate-installer", "")) : null
const ALTERNATE_EXPECTED = String(arg("alternate-sha256", "")).toLowerCase()
const ATTEMPTS = Number(arg("attempts", "6"))
const CELL = String(arg("cell", "baseline"))
const OUT = path.resolve(arg("out", "isolation-out"))
const CELLS = ["baseline", "extract-only", "defender-off", "alternate-stub"]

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

/** Start-Process route, the invocation scripts/install.ps1 uses. */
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

/** The preregistered cell verdict; pure so it can be self-tested off Windows. */
function computeCellVerdict(baseline, cell) {
  if (!cell.applied || !cell.attempts) return "INCONCLUSIVE"
  if (baseline.crashes === 0) return "INCONCLUSIVE"
  if (cell.crashes === 0 && baseline.crashes >= 2) return "TRIGGER-CONFIRMED"
  if (cell.crashes / cell.attempts >= baseline.crashes / baseline.attempts) return "NOT-CONFIRMED"
  return "INCONCLUSIVE"
}

/** Merge the per-cell JSONs into the matrix with the preregistered verdicts. */
function mergeCells(dir) {
  const cells = {}
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/^isolation-.*\.json$/.test(e.name) && e.name !== "isolation-matrix.json") {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8"))
        cells[parsed.cell] = parsed
      }
    }
  }
  walk(dir)
  const baseline = cells.baseline
  if (!baseline) throw new Error(`no isolation-baseline.json in ${dir}`)
  const rows = Object.entries(cells).map(([name, d]) => {
    const s = d.summary
    const row = {
      cell: name,
      applied: d.applied,
      attempts: s.attempts,
      crashes: s.crashes,
      crash_rate: s.crash_rate,
      wilson95: s.wilson95,
      installed: s.installed,
      extracted: s.extracted,
      failed: s.failed,
      exit0_no_files: s.exit0_no_files,
      faulting_modules_on_crash: s.faulting_modules_on_crash,
      fault_offsets_on_crash: s.fault_offsets_on_crash,
      image: d.host.image,
      image_version: d.host.image_version,
    }
    row.verdict = name === "baseline" ? "BASELINE" : computeCellVerdict({ attempts: baseline.summary.attempts, crashes: baseline.summary.crashes }, { attempts: s.attempts, crashes: s.crashes, applied: d.applied })
    return row
  })
  const matrix = {
    measurement: "openlex-nsis-crash-isolation",
    version: 1,
    baseline: { attempts: baseline.summary.attempts, crashes: baseline.summary.crashes, crash_rate: baseline.summary.crash_rate, wilson95: baseline.summary.wilson95 },
    verdict_rule: "per manipulation cell vs the baseline cell of the same matrix: INCONCLUSIVE if not applied/available or baseline 0 crashes; TRIGGER-CONFIRMED if cell 0 crashes and baseline >= 2; NOT-CONFIRMED if cell rate >= baseline rate; else INCONCLUSIVE. N=6: a 25% baseline has an 18% chance of 0/6 by luck, so TRIGGER-CONFIRMED is a lead, not proof.",
    cells: rows,
  }
  const p = path.join(dir, "isolation-matrix.json")
  fs.writeFileSync(p, `${JSON.stringify(matrix, null, 2)}\n`)
  console.log(rows.map((r) => `${r.cell}: ${r.crashes}/${r.attempts} ${r.verdict}`).join("\n"))
  console.log(`matrix: ${p}`)
}

function selfTest() {
  const assert = require("assert")
  const v = (base, crashes, applied = true) => computeCellVerdict({ attempts: 6, crashes: base }, { attempts: 6, crashes, applied })
  assert.equal(v(2, 0), "TRIGGER-CONFIRMED")
  assert.equal(v(1, 0), "INCONCLUSIVE") // baseline too weak
  assert.equal(v(0, 0), "INCONCLUSIVE") // nothing to suppress
  assert.equal(v(2, 2), "NOT-CONFIRMED")
  assert.equal(v(2, 3), "NOT-CONFIRMED")
  assert.equal(v(2, 1), "INCONCLUSIVE") // partial reduction
  assert.equal(v(3, 0, false), "INCONCLUSIVE") // not applied
  const [lo, hi] = wilson(1, 6)
  assert.ok(lo > 0.02 && lo < 0.04 && hi > 0.55 && hi < 0.57, `wilson(1,6) = ${lo}, ${hi}`)
  const parsed = parseCrash("Faulting application name: OpenLex-0.3.4-windows-x64-setup.exe, version: 0.3.4.0\r\nFaulting module name: System.dll, version: 0.0.0.0, time stamp: 0x1\r\nException code: 0xc0000005\r\nFault offset: 0x00001581\r\n")
  assert.equal(parsed.faulting_module, "System.dll")
  assert.equal(parsed.fault_offset, "0x00001581")
  console.log("self-test: ok")
}

/** One install attempt for a setup.exe, with the records v1 established. */
async function installAttempt(exe, route = runStartProcess) {
  const cleanup = await cleanState()
  const startMs = Date.now() - 2000
  const t0 = Date.now()
  const r = route(exe)
  const seconds = Math.round((Date.now() - t0) / 1000)
  killApp()
  const installed = !!findInstall()
  const u32 = r.code === null ? null : r.code >>> 0
  const ev = eventsSince(startMs)
  const crashEvents = ev.events.filter((e) => /OpenLex|setup|lexvault/i.test(e.message)).map((e) => ({ id: e.id, ...parseCrash(e.message), message: e.message }))
  const crash = u32 !== null && (u32 === 0xc0000005 || u32 >= 0x80000000)
  const record = {
    attempt: attempts.length + 1,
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
  if (installed) record.cleanup_after_install = await cleanState()
  return record
}

let attempts = []

/** 7z extraction of the setup.exe, never executed. */
function extractAttempt() {
  const sevenZip = ["C:\\Program Files\\7-Zip\\7z.exe", "C:\\Program Files (x86)\\7-Zip\\7z.exe"].find((p) => fs.existsSync(p))
  if (!sevenZip) return { available: false }
  const dest = path.join(OUT, `extract-${attempts.length + 1}`)
  fs.mkdirSync(dest, { recursive: true })
  const startMs = Date.now() - 2000
  const t0 = Date.now()
  const r = spawnSync(sevenZip, ["x", "-y", `-o${dest}`, INSTALLER], { encoding: "utf8", timeout: 300000, windowsHide: true })
  const seconds = Math.round((Date.now() - t0) / 1000)
  const files = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else files.push(p)
    }
  }
  walk(dest)
  const u32 = r.status === null ? null : r.status >>> 0
  const ev = eventsSince(startMs)
  const crashEvents = ev.events.filter((e) => /OpenLex|setup|lexvault|7z/i.test(e.message)).map((e) => ({ id: e.id, ...parseCrash(e.message), message: e.message }))
  return {
    attempt: attempts.length + 1,
    tool: sevenZip,
    exit_code: r.status,
    exit_hex: u32 === null ? null : `0x${u32.toString(16).toUpperCase().padStart(8, "0")}`,
    seconds,
    files: files.length,
    system_dll: files.filter((f) => /(^|[\\/])System\.dll$/i.test(f)).map((f) => path.relative(dest, f)),
    crash: u32 !== null && u32 >= 0x80000000,
    error_events: crashEvents,
    stderr: String(r.stderr || "").slice(-400),
    cleanup: { removed: true },
  }
}

async function main() {
  if (process.platform !== "win32") throw new Error("runs on Windows only (the NSIS installer is a Windows exe)")
  if (!CELLS.includes(CELL)) throw new Error(`unknown cell ${CELL} (known: ${CELLS.join(", ")})`)
  if (!fs.existsSync(INSTALLER)) throw new Error(`no installer at ${INSTALLER}`)
  if (!/^[a-f0-9]{64}$/.test(EXPECTED)) throw new Error("--sha256=<64 hex chars> is required")
  if (!ATTEMPTS || ATTEMPTS < 1) throw new Error("--attempts must be >= 1")

  fs.mkdirSync(OUT, { recursive: true })
  const actual = sha256File(INSTALLER)
  if (actual !== EXPECTED) throw new Error(`sha256 ${actual} != pinned ${EXPECTED}`)

  let exe = INSTALLER
  let alternate = null
  let applied = true
  let appliedDetail = null

  if (CELL === "alternate-stub") {
    if (!ALTERNATE || !fs.existsSync(ALTERNATE)) {
      applied = false
      appliedDetail = "no --alternate-installer given"
    } else {
      const altActual = sha256File(ALTERNATE)
      if (altActual !== ALTERNATE_EXPECTED) throw new Error(`alternate sha256 ${altActual} != pinned ${ALTERNATE_EXPECTED}`)
      exe = ALTERNATE
      alternate = { file: path.basename(ALTERNATE), sha256: altActual, pinned: ALTERNATE_EXPECTED }
    }
  }

  if (CELL === "defender-off" && applied) {
    const r = ps([
      `$before = (Get-MpPreference).DisableRealtimeMonitoring`,
      `Set-MpPreference -DisableRealtimeMonitoring $true -ErrorAction Stop`,
      `$after = (Get-MpPreference).DisableRealtimeMonitoring`,
      `Write-Output ("BEFORE=" + $before)`,
      `Write-Output ("AFTER=" + $after)`,
    ].join("; "))
    const before = (r.stdout.match(/BEFORE=(\w+)/) || [])[1] || null
    const after = (r.stdout.match(/AFTER=(\w+)/) || [])[1] || null
    // Only a false->true transition is a manipulation; if it was already off the
    // cell is just another baseline sample and cannot test the Defender trigger.
    applied = /^false$/i.test(before || "") && /^true$/i.test(after || "")
    appliedDetail = { before, after, status: r.status, stderr: r.stderr.slice(-400), error: r.error, reason: applied ? null : "real-time monitoring was not off->on changed by this cell" }
  }

  if (CELL === "extract-only") {
    const first = extractAttempt()
    if (first.available === false) {
      applied = false
      appliedDetail = "7z.exe not found on the runner"
    } else {
      attempts.push(first)
      for (let i = 1; i < ATTEMPTS; i++) attempts.push(extractAttempt())
      for (let i = 1; i <= ATTEMPTS; i++) fs.rmSync(path.join(OUT, `extract-${i}`), { recursive: true, force: true })
    }
  } else {
    for (let i = 0; i < ATTEMPTS && applied; i++) attempts.push(await installAttempt(exe))
    if (CELL === "defender-off") ps(`Set-MpPreference -DisableRealtimeMonitoring $false -ErrorAction SilentlyContinue`)
  }

  const crashes = attempts.filter((a) => a.crash).length
  const modules = {}
  const offsets = {}
  for (const a of attempts) {
    if (!a.crash) continue
    for (const e of a.error_events) {
      if (e.faulting_module) modules[e.faulting_module] = (modules[e.faulting_module] || 0) + 1
      if (e.fault_offset) offsets[e.fault_offset] = (offsets[e.fault_offset] || 0) + 1
    }
  }
  const summary = {
    cell: CELL,
    attempts: attempts.length,
    crashes,
    crash_rate: attempts.length ? crashes / attempts.length : null,
    wilson95: wilson(crashes, attempts.length),
    installed: attempts.filter((a) => a.installed).length,
    extracted: attempts.filter((a) => a.outcome === undefined && a.files > 0).length,
    failed: attempts.filter((a) => a.outcome === "failed").length,
    exit0_no_files: attempts.filter((a) => a.outcome === "exit0-no-files").length,
    faulting_modules_on_crash: modules,
    fault_offsets_on_crash: offsets,
  }
  const result = {
    measurement: "openlex-nsis-crash-isolation",
    version: 1,
    cell: CELL,
    applied,
    applied_detail: appliedDetail,
    installer: { file: path.basename(INSTALLER), bytes: fs.statSync(INSTALLER).size, sha256: actual, pinned: EXPECTED, match: actual === EXPECTED },
    alternate,
    host: { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, cpus: os.cpus().length, totalmem: os.totalmem(), image: process.env.ImageOS || null, image_version: process.env.ImageVersion || null },
    design: { attempts_per_cell: ATTEMPTS, cells: CELLS, route: CELL === "extract-only" ? "7z x (no execution)" : "start-process", installer_args: "/S /currentuser" },
    summary,
    attempts,
  }
  fs.writeFileSync(path.join(OUT, `isolation-${CELL}.json`), `${JSON.stringify(result, null, 2)}\n`)
  console.log(`cell ${CELL}: ${crashes}/${attempts.length} crashes${attempts.length ? ` (95% CI ${summary.wilson95.map((x) => (x === null ? "-" : `${Math.round(x * 100)}%`)).join("-")})` : ""}${applied ? "" : ` not applied: ${JSON.stringify(appliedDetail)}`}`)
}

if (argv.includes("--self-test")) {
  selfTest()
} else if (arg("merge", "")) {
  mergeCells(path.resolve(arg("merge", "")))
} else {
  main().catch((err) => {
    console.error(`nsis-crash-isolation: ${err.message}`)
    process.exit(2)
  })
}
