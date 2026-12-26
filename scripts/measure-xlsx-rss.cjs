#!/usr/bin/env node
"use strict"
/**
 * Peak RSS and wall time for reading .xlsx workbooks of increasing size.
 *
 *   node scripts/measure-xlsx-rss.cjs                        # default sizes, 3 runs each
 *   node scripts/measure-xlsx-rss.cjs --rows 5000,20000 --runs 3
 *   node scripts/measure-xlsx-rss.cjs --gate --budget-mb 512 # exit 1 if a median is over budget
 *
 * Each read runs in its own child process, so the reported peak belongs to
 * one readDocument() call. Workbooks are generated with the product's own
 * xlsxBuffer writer (no fixture files) and every row is 10 cells of legal
 * prose. Peak is the kernel high-water mark (process.resourceUsage().maxRSS),
 * not a sample. No network, no new dependency.
 */
const fs = require("fs")
const os = require("os")
const path = require("path")
const { spawnSync } = require("child_process")

const ROOT = path.resolve(__dirname, "..")
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : dflt
}
const has = (name) => process.argv.includes(`--${name}`)

// ── child: read one workbook, report its own peak ─────────────────────────
if (arg("read", "")) {
  const file = arg("read", "")
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xlsx-rss-"))
  process.env.LEXVAULT_DATA_DIR = dataDir
  const { readDocument } = require(path.join(ROOT, "sidecar/src/read"))
  const started = process.hrtime.bigint()
  ;(async () => {
    const buffer = await fs.promises.readFile(file)
    const doc = await readDocument({ buffer, name: path.basename(file) })
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6
    const peakMB = process.resourceUsage().maxRSS / 1024
    fs.rmSync(dataDir, { recursive: true, force: true })
    process.stdout.write(JSON.stringify({ peakMB: +peakMB.toFixed(1), wallMs: +wallMs.toFixed(0), chars: (doc.text || "").length }) + "\n")
  })().catch((e) => { console.error(e.message); process.exit(1) })
} else {
  // ── parent: generate, run, tabulate ──────────────────────────────────────
  const rowsBySize = String(arg("rows", "5000,20000,50000,100000")).split(",").map((x) => parseInt(x, 10)).filter((x) => x > 0)
  const runs = parseInt(arg("runs", "3"), 10)
  const cols = 10
  const budgetMB = parseFloat(arg("budget-mb", "512"))
  // The gate covers the sizes the product must handle today; bigger points are recorded as findings.
  const gateRows = parseInt(arg("gate-rows", "50000"), 10)
  const gate = has("gate")
  const { xlsxBuffer } = require(path.join(ROOT, "sidecar/src/xlsx_write"))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xlsx-rss-gen-"))
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
  const over = []
  const points = []
  console.log(`# xlsx reader memory, ${new Date().toISOString().slice(0, 10)} · node ${process.version} · ${cols} columns · ${runs} runs per size`)
  console.log("")
  console.log("| rows | cells | file MB | text chars | peak MB (median) | peak MB (range) | wall ms (median) |")
  console.log("|---:|---:|---:|---:|---:|---:|---:|")
  for (const rows of rowsBySize) {
    const data = []
    for (let r = 0; r < rows; r++) {
      const row = []
      for (let c = 0; c < cols; c++) row.push(c === 0 ? `Clause ${r + 1}` : `The parties agree that payment ${r + 1}.${c} is due within 30 days of invoice.`)
      data.push(row)
    }
    const file = path.join(tmp, `rows-${rows}.xlsx`)
    fs.writeFileSync(file, xlsxBuffer([{ name: "Sheet1", rows: data }]))
    const fileMB = +(fs.statSync(file).size / 1e6).toFixed(2)
    const peaks = []
    const walls = []
    let chars = 0
    for (let i = 0; i < runs; i++) {
      const out = spawnSync(process.execPath, [__filename, "--read", file], { encoding: "utf8", timeout: 300000 })
      if (out.status !== 0) { console.error(`rows=${rows} run ${i + 1} failed: ${out.stderr || out.error}`); process.exit(2) }
      const last = JSON.parse(out.stdout.trim().split("\n").pop())
      peaks.push(last.peakMB)
      walls.push(last.wallMs)
      chars = last.chars
    }
    const med = median(peaks)
    points.push({ rows, fileMB, med })
    if (med > budgetMB) over.push({ rows, med, fileMB })
    console.log(`| ${rows} | ${rows * cols} | ${fileMB} | ${chars} | ${med.toFixed(1)} | ${Math.min(...peaks).toFixed(1)}-${Math.max(...peaks).toFixed(1)} | ${median(walls).toFixed(0)} |`)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log("")
  if (points.length >= 2) {
    // Least squares over the medians: the slope is the number a limit decision needs.
    const n = points.length
    const sx = points.reduce((s, p) => s + p.rows, 0)
    const sy = points.reduce((s, p) => s + p.med, 0)
    const sxx = points.reduce((s, p) => s + p.rows * p.rows, 0)
    const sxy = points.reduce((s, p) => s + p.rows * p.med, 0)
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx) // MB per row
    const base = (sy - slope * sx) / n
    const crossRows = slope > 0 ? Math.ceil((budgetMB - base) / slope) : Infinity
    console.log(`fit: peak MB ~= ${base.toFixed(1)} + ${(slope * 1000).toFixed(2)} MB per 1000 rows; ${budgetMB} MB reached at ~${crossRows} rows`)
  }
  if (over.length) {
    console.log(`over ${budgetMB} MB budget: ${over.map((o) => `${o.rows} rows (${o.med.toFixed(1)} MB, ${o.fileMB} MB file)`).join(", ")}`)
    const gated = over.filter((o) => o.rows <= gateRows)
    if (gate && gated.length) process.exit(1)
  } else {
    console.log(`all medians at or under the ${budgetMB} MB budget`)
  }
}
