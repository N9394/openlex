"use strict"
/**
 * Doctor: a local health check for OpenLex installs.
 *
 * Catches the common "it doesn't work" cases (engine, port, disk, model/key,
 * cert/proxy) and produces a redacted diagnostics bundle a firm can send to
 * support. Never includes secrets, keys, tokens, document content or matter
 * names — only presence/absence and safe system facts.
 *
 * Pure checks (no network calls) except probeProvider/probePort which do
 * bounded local/network probes and never return secrets.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const http = require("http")
const https = require("https")
const net = require("net")
const { execFileSync } = require("child_process")

const config = require("./config")

const MB = 1024 * 1024
const GB = 1024 * MB

function safe(fn, fallback = null) { try { return fn() } catch { return fallback } }
function exists(p) { return !!p && fs.existsSync(p) }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return null } }
function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return null
  const gib = n / GB
  if (gib >= 1) return `${gib.toFixed(1)} GiB`
  return `${(n / MB).toFixed(0)} MiB`
}

function hostnameHash() {
  return crypto.createHash("sha256").update(os.hostname() || "unknown").digest("hex").slice(0, 12)
}

function supportCode(facts) {
  // Non-secret: hash(hostname hash + version + platform + day). Lets support
  // match a report without exposing the real hostname or any content.
  const day = new Date().toISOString().slice(0, 10)
  const raw = [facts.hostnameHash || "", facts.version || "", facts.platform || "", facts.arch || "", day].join("|")
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12).toUpperCase()
}

function checkNode() {
  const major = Number(process.versions.node.split(".")[0])
  const ok = major >= 20
  return {
    id: "node",
    label: "Node.js",
    ok,
    severity: ok ? "ok" : "error",
    message: ok ? `Node ${process.version} (>= 20 required)` : `Node ${process.version} is too old; OpenLex needs Node 20 or newer.`,
    detail: { version: process.version, major, required: ">=20" },
    fix: ok ? null : "Install Node.js 20 or newer (https://nodejs.org), then run the installer again.",
  }
}

function checkOs() {
  return {
    id: "os",
    label: "System",
    ok: true,
    severity: "info",
    message: `${process.platform} ${process.arch} (${os.release()})`,
    detail: { platform: process.platform, arch: process.arch, release: os.release(), cpus: os.cpus()?.length || null, hostnameHash: hostnameHash() },
  }
}

function checkRam() {
  const total = os.totalmem()
  const free = os.freemem()
  const ok = total >= 2 * GB
  const severity = total >= 4 * GB ? "ok" : total >= 2 * GB ? "warn" : "error"
  return {
    id: "ram",
    label: "Memory",
    ok,
    severity,
    message: `${bytes(total)} total, ${bytes(free)} available`,
    detail: { totalBytes: total, freeBytes: free, total: bytes(total), free: bytes(free) },
    fix: total >= 4 * GB ? null : "Low memory. Use a cloud model provider, or a smaller local model. 4 GiB+ recommended.",
  }
}

function diskFree(target) {
  const stat = safe(() => fs.statfsSync(target))
  if (stat) return { freeBytes: stat.bavail * stat.bsize, totalBytes: stat.blocks * stat.bsize }
  const df = safe(() => execFileSync("df", ["-kP", target], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }))
  if (df) {
    const lines = df.trim().split("\n")
    const parts = (lines[lines.length - 1] || "").trim().split(/\s+/)
    const availKb = Number(parts[3]); const totalKb = Number(parts[1])
    if (Number.isFinite(availKb)) return { freeBytes: availKb * 1024, totalBytes: Number.isFinite(totalKb) ? totalKb * 1024 : null }
  }
  return null
}

function checkDisk() {
  const target = safe(() => { fs.mkdirSync(config.DATA_DIR, { recursive: true }); return config.DATA_DIR }) || config.DATA_DIR || os.homedir()
  const d = diskFree(target)
  if (!d) return { id: "disk", label: "Disk space", ok: true, severity: "info", message: `Could not measure free space for ${target}.`, detail: { path: target } }
  const ok = d.freeBytes >= 1 * GB
  const severity = d.freeBytes >= 2 * GB ? "ok" : d.freeBytes >= 512 * MB ? "warn" : "error"
  return {
    id: "disk",
    label: "Disk space",
    ok,
    severity,
    message: `${bytes(d.freeBytes)} free${d.totalBytes ? ` of ${bytes(d.totalBytes)}` : ""} (${target})`,
    detail: { path: target, freeBytes: d.freeBytes, totalBytes: d.totalBytes },
    fix: ok ? null : "Free disk space. Local models/indexes need several GB; cloud-only use needs at least 1 GB free.",
  }
}

function checkDataDir() {
  const dir = config.DATA_DIR
  const okDir = safe(() => { fs.mkdirSync(dir, { recursive: true }); return true }, false)
  const writable = okDir && safe(() => { const t = path.join(dir, `.write-test-${process.pid}`); fs.writeFileSync(t, "ok"); fs.unlinkSync(t); return true }, false)
  return {
    id: "data_dir",
    label: "Data folder",
    ok: !!writable,
    severity: writable ? "ok" : "error",
    message: writable ? `${dir} (writable)` : `${dir} is not writable`,
    detail: { path: dir, exists: exists(dir), writable: !!writable },
    fix: writable ? null : "Make sure the data folder exists and is writable, or set OPENLEX_DATA_DIR/LEXVAULT_DATA_DIR.",
  }
}

function checkPort(port) {
  const p = Number(port || config.PORT || 18001)
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once("error", (err) => {
      const inUse = err && err.code === "EADDRINUSE"
      resolve({
        id: "port",
        label: "Engine port",
        ok: !inUse, // in use means our engine may be running (ok) OR something else blocks it; we clarify below
        severity: inUse ? "warn" : "ok",
        message: inUse ? `Port ${p} is already in use (an OpenLex engine may already be running, or another app is using it).` : `Port ${p} is free.`,
        detail: { port: p, inUse: !!inUse, code: err && err.code || null },
        fix: inUse ? `If OpenLex is not running, stop the other app using port ${p} or set LEXVAULT_SIDECAR_PORT/OPENLEX_SIDECAR_PORT.` : null,
      })
    })
    srv.once("listening", () => srv.close(() => resolve({
      id: "port",
      label: "Engine port",
      ok: true,
      severity: "ok",
      message: `Port ${p} is available.`,
      detail: { port: p, inUse: false },
      fix: null,
    })))
    srv.listen(p, "127.0.0.1")
  })
}

function checkCert() {
  const cert = config.HTTPS_CERT
  const key = config.HTTPS_KEY
  const certExists = exists(cert)
  const keyExists = exists(key)
  const ok = certExists && keyExists
  return {
    id: "cert",
    label: "Local HTTPS certificate",
    ok,
    severity: ok ? "ok" : "warn",
    message: ok ? `Found (${path.basename(cert)})` : "No local HTTPS certificate found; the engine will fall back to plain HTTP.",
    detail: { certPath: cert, keyPath: key, certExists, keyExists },
    fix: ok ? null : "Run scripts/gen-cert.sh then trust it (scripts/trust-cert-mac.sh or scripts/trust-cert-win.ps1) for the Word add-in. The desktop app and CLI still work without it.",
  }
}

function redactProxyValue(v) {
  if (!v) return null
  try {
    const u = new URL(v)
    if (u.username || u.password) { u.username = u.username ? "***" : ""; u.password = u.password ? "***" : "" }
    return u.toString()
  } catch { return "<set>" }
}

function checkProxy() {
  const keys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"]
  const env = {}
  for (const k of keys) if (process.env[k]) env[k] = redactProxyValue(process.env[k])
  const has = Object.keys(env).length > 0
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || ""
  const loopbackNoProxy = /(^|,|\s)(localhost|127\.0\.0\.1|\*)(\s|,|$)/i.test(noProxy)
  const severity = !has ? "ok" : (loopbackNoProxy ? "ok" : "warn")
  return {
    id: "proxy",
    label: "Proxy / TLS environment",
    ok: !has || loopbackNoProxy,
    severity,
    message: !has ? "No proxy environment variables detected." : `Proxy variables set${loopbackNoProxy ? " (localhost excluded)" : " (localhost NOT excluded)"}."`,
    detail: { detected: has, vars: env, localhostExcluded: loopbackNoProxy, nodeExtraCaCerts: process.env.NODE_EXTRA_CA_CERTS ? "<set>" : null },
    fix: !has || loopbackNoProxy ? null : "If local engine connections fail, add localhost,127.0.0.1 to NO_PROXY. For corporate TLS inspection, set NODE_EXTRA_CA_CERTS to your CA bundle.",
  }
}

function which(cmd) {
  const r = safe(() => execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }))
  return r ? r.trim().split(/\r?\n/)[0] : null
}

function checkWord() {
  const found = []
  if (process.platform === "darwin") {
    const apps = ["/Applications/Microsoft Word.app", path.join(os.homedir(), "Applications/Microsoft Word.app"), "/Applications/Microsoft Outlook.app"]
    for (const a of apps) if (exists(a)) found.push(path.basename(a, ".app"))
  } else if (process.platform === "win32") {
    // Best-effort: look for common Office install paths; no registry read to keep it safe/fast.
    const roots = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["LOCALAPPDATA"]].filter(Boolean)
    for (const root of roots) {
      for (const p of ["Microsoft Office/root/Office16/WINWORD.EXE", "Microsoft Office/Office16/WINWORD.EXE"]) {
        if (exists(path.join(root, p))) { found.push("Microsoft Word"); break }
      }
    }
  } else {
    const lo = which("libreoffice") || which("soffice")
    if (lo) found.push("LibreOffice (Word add-in requires Microsoft Word)")
  }
  const ok = found.length > 0
  return {
    id: "word",
    label: "Microsoft Word / Office",
    ok,
    severity: ok ? "ok" : "info",
    message: ok ? `Detected: ${[...new Set(found)].join(", ")}` : "Microsoft Word not detected (Word add-in is optional; CLI and desktop app work without it).",
    detail: { detected: [...new Set(found)], platform: process.platform },
    fix: ok ? null : "Install Microsoft Word if you want the Word add-in. Otherwise ignore this.",
  }
}

function checkLogs() {
  const dir = path.join(config.DATA_DIR, "logs")
  const engineLog = path.join(dir, "engine.log")
  const existsDir = exists(dir)
  const logFiles = existsDir ? safe(() => fs.readdirSync(dir).filter(f => !f.startsWith(".")).slice(0, 20), []) : []
  return {
    id: "logs",
    label: "Logs",
    ok: true,
    severity: "info",
    message: existsDir ? `Log folder: ${dir} (${logFiles.length} file(s))` : `No log folder yet (${dir})`,
    detail: { dir, exists: existsDir, files: logFiles, engineLog: exists(engineLog) ? engineLog : null },
  }
}

function checkProviderConfig() {
  // No secrets: only presence/absence and provider/model names.
  let active = null
  let configured = []
  try {
    const settings = require("./providers/settings")
    const catalog = require("./providers/catalog")
    const activeId = settings.getActiveProviderId ? settings.getActiveProviderId() : safe(() => settings.load()?.active)
    active = activeId || null
    const list = Array.isArray(catalog.PROVIDERS) ? catalog.PROVIDERS : Object.values(catalog.PROVIDERS || {})
    const providers = list.map(p => {
      const hasKey = safe(() => settings.hasKey ? settings.hasKey(p.id) : false, false)
      const cfg = safe(() => settings.getProviderConfig ? settings.getProviderConfig(p.id) : null, null)
      return { id: p.id, local: !!p.local, needsKey: !!p.needsKey, hasKey: !!hasKey, configuredModel: cfg?.model || null }
    })
    configured = providers
  } catch (e) {
    return { id: "provider", label: "Model provider", ok: false, severity: "warn", message: `Could not read provider config: ${e.message}`, detail: { error: e.message } }
  }
  const activeInfo = configured.find(p => p.id === active) || null
  const ok = !!activeInfo && (activeInfo.local || activeInfo.hasKey || !activeInfo.needsKey)
  const severity = ok ? "ok" : "warn"
  let message
  if (!activeInfo) message = `No active provider configured${active ? ` (active: ${active})` : ""}.`
  else if (activeInfo.local) message = `Active provider: ${activeInfo.id} (local).`
  else if (activeInfo.needsKey && !activeInfo.hasKey) message = `Active provider: ${activeInfo.id} — API key not set.`
  else message = `Active provider: ${activeInfo.id}.`
  return {
    id: "provider",
    label: "Model provider",
    ok,
    severity,
    message,
    detail: { active, providers: configured.map(p => ({ id: p.id, local: p.local, needsKey: p.needsKey, hasKey: p.hasKey, configuredModel: p.configuredModel })) },
    fix: ok ? null : "Set up a model: run `openlex use local` (local) or `openlex use <provider>` and `openlex key <provider>`. You can also try the demo without a model.",
  }
}

function checkLocalModel() {
  const modelPath = safe(() => { const r = require("./runtime"); return r.resolveModelPath ? r.resolveModelPath() : null }, null)
  const name = safe(() => { const lm = require("./local_models"); return lm.currentName ? lm.currentName() : null }, null)
  if (!modelPath) return { id: "local_model", label: "Local model file", ok: true, severity: "info", message: "No local model file resolved (fine if using a cloud provider).", detail: { path: null, name } }
  const st = safe(() => fs.statSync(modelPath))
  const ok = !!st && st.size > 0
  return {
    id: "local_model",
    label: "Local model file",
    ok,
    severity: ok ? "ok" : "warn",
    message: ok ? `${path.basename(modelPath)} (${bytes(st.size)})` : `Model path not found: ${modelPath}`,
    detail: { path: modelPath, name, exists: !!st, sizeBytes: st?.size || null },
    fix: ok ? null : "Download a local model from the desktop app, or use a cloud provider with `openlex use <provider>`.",
  }
}

async function probeEngine(url, timeoutMs = 1500) {
  // Local-only probe; returns no secrets.
  return new Promise((resolve) => {
    try {
      const u = new URL(url)
      const lib = u.protocol === "https:" ? https : http
      const req = lib.request(u, { method: "GET", path: "/health", timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
        let raw = ""
        res.setEncoding("utf8")
        res.on("data", c => { raw += c; if (raw.length > 8000) req.destroy() })
        res.on("end", () => {
          let j = null; try { j = JSON.parse(raw) } catch {}
          resolve({ ok: res.statusCode === 200, status: res.statusCode, body: j })
        })
      })
      req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }) })
      req.on("error", (e) => resolve({ ok: false, error: e.code || e.message }))
      req.end()
    } catch (e) {
      resolve({ ok: false, error: e.message })
    }
  })
}

function readEngineRegistry() {
  const dataDir = config.DATA_DIR
  const reg = readJson(path.join(dataDir, "run", "sidecar.json"))
  if (!reg) return null
  // Return only safe fields.
  return { url: reg.url || null, port: reg.port || null, pid: reg.pid || null, version: reg.version || null, hasCa: !!reg.ca, caPath: reg.ca ? path.basename(String(reg.ca)) : null }
}

function checkEngineRegistry() {
  const reg = readEngineRegistry()
  if (!reg) return { id: "engine_registry", label: "Engine registry", ok: true, severity: "info", message: "No running engine registered (engine may not be started).", detail: { found: false } }
  let pidAlive = null
  if (reg.pid) {
    try { process.kill(reg.pid, 0); pidAlive = true } catch (e) { pidAlive = e.code === "EPERM" ? true : false }
  }
  return {
    id: "engine_registry",
    label: "Engine registry",
    ok: pidAlive !== false,
    severity: pidAlive === false ? "warn" : "ok",
    message: pidAlive === false ? `Registry points to pid ${reg.pid} but it is not running (stale).` : `Engine registered at ${reg.url || "(unknown url)"}${reg.pid ? ` (pid ${reg.pid})` : ""}.`,
    detail: { found: true, ...reg, pidAlive },
    fix: pidAlive === false ? "Remove the stale registry or run `openlex serve`." : null,
  }
}

async function checkEngineLive() {
  const reg = readEngineRegistry()
  const url = reg?.url || `http://127.0.0.1:${config.PORT}`
  const r = await probeEngine(url, 1500)
  return {
    id: "engine_live",
    label: "Engine reachable",
    ok: !!r.ok,
    severity: r.ok ? "ok" : "warn",
    message: r.ok ? `Engine responded at ${url} (${r.body?.sidecar ? `v${r.body.sidecar}` : "ok"}).` : `Engine not reachable at ${url} (${r.error || `HTTP ${r.status}`}).`,
    detail: { url, reachable: !!r.ok, status: r.status || null, error: r.error || null, version: r.body?.sidecar || null },
    fix: r.ok ? null : "Start the engine: `openlex serve` (CLI) or open the desktop app / Word add-in.",
  }
}

function topFailureModes(checks) {
  // The five most common "it doesn't work" cases, in priority order.
  const byId = Object.fromEntries(checks.map(c => [c.id, c]))
  const modes = [
    { id: "node", name: "Node.js missing or too old", check: byId.node, hint: "Install Node 20+." },
    { id: "engine", name: "Engine not running / not reachable", check: byId.engine_live, hint: "Run `openlex serve` or open the desktop app." },
    { id: "port", name: "Port conflict (18001)", check: byId.port_conflict || byId.port, hint: "Free port 18001 or set OPENLEX_SIDECAR_PORT." },
    { id: "disk", name: "Disk space too low", check: byId.disk, hint: "Free at least 1 GiB." },
    { id: "provider", name: "No model/provider configured or key missing", check: byId.provider, hint: "Set a provider/key, or use local model." },
    { id: "cert_proxy", name: "TLS/cert/proxy problem", check: byId.cert_proxy || byId.proxy, hint: "Trust local cert / set NO_PROXY / set NODE_EXTRA_CA_CERTS." },
  ]
  // pick the ones that are actually failing/warn
  return modes.map(m => {
    const c = m.check
    const isFail = c ? c.severity === "error" : false
    const isWarn = c ? c.severity === "warn" : false
    return { id: m.id, name: m.name, status: !c ? "unknown" : isFail ? "fail" : isWarn ? "warn" : "ok", detail: c?.message || null, fix: (c?.fix || (isFail || isWarn ? m.hint : null)) }
  })
}

function summarize(checks) {
  const errors = checks.filter(c => c.severity === "error")
  const warns = checks.filter(c => c.severity === "warn")
  const failed = checks.filter(c => c.ok === false && c.severity !== "info")
  return {
    ok: errors.length === 0,
    errors: errors.length,
    warnings: warns.length,
    failed: failed.length,
    passed: checks.filter(c => c.ok === true).length,
    total: checks.length,
  }
}

async function run(opts = {}) {
  const version = safe(() => require("../package.json").version, null) || opts.version || null
  const checks = []
  checks.push(checkOs())
  checks.push(checkNode())
  checks.push(checkRam())
  checks.push(checkDisk())
  checks.push(checkDataDir())

  const portCheck = await checkPort(config.PORT)
  // Reframe port: in-use is only a problem if engine is NOT reachable.
  const reg = readEngineRegistry()
  const live = await probeEngine(reg?.url || `http://127.0.0.1:${config.PORT}`, 1200)
  const portConflict = {
    ...portCheck,
    id: "port",
    ok: !(portCheck.detail.inUse && !live.ok),
    severity: portCheck.detail.inUse ? (live.ok ? "ok" : "error") : "ok",
    message: portCheck.detail.inUse
      ? (live.ok ? `Port ${portCheck.detail.port} is in use by a running OpenLex engine.` : `Port ${portCheck.detail.port} is in use by something else (engine not reachable).`)
      : portCheck.message,
    fix: portCheck.detail.inUse && !live.ok ? `Stop the other process using port ${portCheck.detail.port}, or set OPENLEX_SIDECAR_PORT.` : null,
  }
  checks.push(portConflict)

  const cert = checkCert()
  const proxy = checkProxy()
  // combined cert/proxy signal for "top 5"
  const certProxy = {
    id: "cert_proxy",
    label: "TLS / certificate / proxy",
    ok: cert.ok && proxy.ok,
    severity: (!cert.ok || !proxy.ok) ? "warn" : "ok",
    message: [cert.message, proxy.message].filter(Boolean).join(" "),
    detail: { cert: cert.detail, proxy: proxy.detail },
    fix: [cert.fix, proxy.fix].filter(Boolean).join(" ") || null,
  }
  checks.push(cert)
  checks.push(proxy)
  checks.push(certProxy)

  checks.push(checkWord())
  checks.push(checkProviderConfig())
  checks.push(checkLocalModel())
  checks.push(checkEngineRegistry())
  checks.push({
    id: "engine_live",
    label: "Engine reachable",
    ok: !!live.ok,
    severity: live.ok ? "ok" : "warn",
    message: live.ok ? `Engine responded at ${reg?.url || `http://127.0.0.1:${config.PORT}`} (${live.body?.sidecar ? `v${live.body.sidecar}` : "ok"}).` : `Engine not reachable at ${reg?.url || `http://127.0.0.1:${config.PORT}`} (${live.error || `HTTP ${live.status}`}).`,
    detail: { url: reg?.url || `http://127.0.0.1:${config.PORT}`, reachable: !!live.ok, status: live.status || null, error: live.error || null, version: live.body?.sidecar || null },
    fix: live.ok ? null : "Start the engine: `openlex serve` (CLI) or open the desktop app / Word add-in.",
  })
  checks.push(checkLogs())

  const facts = { version, platform: process.platform, arch: process.arch, hostnameHash: hostnameHash() }
  const report = {
    ok: summarize(checks).ok,
    version,
    timestamp: new Date().toISOString(),
    supportCode: supportCode(facts),
    summary: summarize(checks),
    topFailures: topFailureModes(checks),
    checks,
  }
  return report
}

function redactReport(report) {
  // Deep-copy and remove anything that might be sensitive. The report already
  // contains no secrets; this is a defence-in-depth pass.
  const r = JSON.parse(JSON.stringify(report))
  const sensitiveKey = /key|token|secret|password|cookie|authorization|prompt|content|matter|client|email/i
  function walk(v) {
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      const out = {}
      for (const [k, val] of Object.entries(v)) {
        if (sensitiveKey.test(k) && typeof val === "string" && val.length > 0 && !["hasKey","needsKey","apiKey"].includes(k)) {
          out[k] = "<redacted>"
        } else {
          out[k] = walk(val)
        }
      }
      return out
    }
    return v
  }
  return walk(r)
}

function toBundle(report, extra = {}) {
  const redacted = redactReport(report)
  return {
    kind: "openlex-diagnostics",
    generatedAt: new Date().toISOString(),
    supportCode: redacted.supportCode,
    report: redacted,
    notes: "This bundle contains no API keys, tokens, document content, or matter names. It includes OS/version, paths, and health-check results only.",
    ...extra,
  }
}

function formatText(report) {
  const lines = []
  lines.push(`OpenLex doctor — ${report.timestamp}`)
  lines.push(`Version: ${report.version || "unknown"}   Support code: ${report.supportCode}`)
  lines.push(`Result: ${report.summary.ok ? "OK" : "ISSUES FOUND"} (${report.summary.errors} error(s), ${report.summary.warnings} warning(s))`)
  lines.push("")
  lines.push("Top failure modes:")
  for (const m of report.topFailures) {
    const mark = m.status === "ok" ? "OK " : m.status === "warn" ? "WARN" : m.status === "fail" ? "FAIL" : "?? "
    lines.push(`  [${mark}] ${m.name}${m.detail ? ` — ${m.detail}` : ""}`)
  }
  lines.push("")
  lines.push("Checks:")
  for (const c of report.checks) {
    if (c.id === "cert_proxy") continue // shown via components
    const mark = c.severity === "error" ? "ERR " : c.severity === "warn" ? "WARN" : c.ok ? "OK  " : "INFO"
    lines.push(`  [${mark}] ${c.label}: ${c.message}`)
    if (c.fix) lines.push(`         fix: ${c.fix}`)
  }
  lines.push("")
  lines.push("No secrets, keys, tokens, or document content are included.")
  return lines.join("\n")
}

module.exports = { run, toBundle, redactReport, formatText, supportCode, checkNode, checkDisk, checkPort, checkProxy, checkCert }
