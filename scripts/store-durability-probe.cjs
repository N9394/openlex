#!/usr/bin/env node
"use strict"
/**
 * Store durability probe: for every JSON store under the data dir, measure
 * what a torn write (half the file) does to the next read and to the next
 * write. A store that reads a damaged file as absent can silently lose the
 * user's data on the following save; this probe names those stores.
 *
 *   node scripts/store-durability-probe.cjs           # markdown table
 *   node scripts/store-durability-probe.cjs --json    # machine-readable
 *   node scripts/store-durability-probe.cjs --gate    # exit 1 on a silent loss
 *
 * Runs against a throwaway LEXVAULT_DATA_DIR; never touches the real one.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lexvault-store-probe-"))
process.env.LEXVAULT_DATA_DIR = ROOT
const P = (rel) => path.join(ROOT, rel)
const SRC = "../sidecar/src/"

const safe = (fn) => {
  try { return { ok: true, value: fn() } } catch (err) { return { ok: false, error: `${err.name}: ${err.message}` } }
}
const show = (r) => (r.ok ? JSON.stringify(r.value) : `THROW ${r.error}`).slice(0, 160)
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => { try { return fs.statSync(f).isFile() } catch { return false } })

const stores = [
  {
    name: "matters.json",
    rel: "matters.json",
    marker: "PROBE-OLD-MATTER",
    read: () => require(`${SRC}matters`).list({ includeClosed: true }),
    seed: () => { require(`${SRC}matters`).create({ title: "PROBE-OLD-MATTER" }); require(`${SRC}matters`).create({ title: "PROBE-OLD-MATTER-2" }) },
    write: () => require(`${SRC}matters`).create({ title: "PROBE-NEW-MATTER" }),
  },
  {
    name: "providers.json",
    rel: "providers.json",
    marker: "PROBE-MODEL",
    read: () => require(`${SRC}providers/settings`).load(),
    seed: () => require(`${SRC}providers/settings`).update({ provider: "local", overrides: { model: "PROBE-MODEL" } }),
    write: () => require(`${SRC}providers/settings`).update({ provider: "local", overrides: { model: "SECOND-MODEL" } }),
  },
  {
    name: "record.json",
    rel: "record.json",
    marker: "6",
    read: () => require(`${SRC}record`).settings(),
    seed: () => require(`${SRC}record`).setSettings({ keepMonths: 6 }),
    write: () => require(`${SRC}record`).setSettings({ keepMonths: 3 }),
  },
  {
    name: "monitors.json",
    rel: "monitors.json",
    marker: "PROBE-OLD-MON",
    read: () => require(`${SRC}monitors`).list(),
    seed: () => require(`${SRC}monitors`).create({ title: "PROBE-OLD-MON", source: { type: "eurlex", query: "PROBE" } }),
    write: () => require(`${SRC}monitors`).create({ title: "PROBE-NEW-MON", source: { type: "eurlex", query: "PROBE2" } }),
  },
  {
    name: "openlex.json (user layer)",
    rel: "openlex.json",
    marker: "false",
    read: () => require(`${SRC}harness`).load().features,
    seed: () => require(`${SRC}harness`).setUserSection("features", { grid: false }),
    write: () => require(`${SRC}harness`).setUserSection("features", { grid: true }),
    surfaces: () => require(`${SRC}harness`).errors(),
  },
  {
    kind: "cache",
    name: "bedrock-retention.json",
    rel: "bedrock-retention.json",
    marker: "\"none\"",
    read: () => require(`${SRC}providers/bedrock_retention`).remembered("eu-central-1"),
    seed: () => fs.writeFileSync(P("bedrock-retention.json"), JSON.stringify({ "eu-central-1": { mode: "none", confirmed: true } })),
    // remember() is internal and only runs after a network check; no exported local writer.
    write: null,
  },
  {
    name: "library.json",
    rel: "library.json",
    marker: "PROBE-LIB",
    read: () => require(`${SRC}library`).status(),
    seed: () => fs.writeFileSync(P("library.json"), JSON.stringify({ folders: [{ path: "/tmp/PROBE-LIB", matterId: "", addedAt: "2026-01-01T00:00:00Z" }], files: { a: { chunks: 2 } } })),
    write: () => require(`${SRC}library`).addFolder(ROOT),
  },
  {
    name: "clauses.json",
    rel: "clauses.json",
    marker: "PROBE-CLAUSE",
    read: () => { const c = require(`${SRC}clauses`); c._reset(); return c.overview() },
    seed: () => fs.writeFileSync(P("clauses.json"), JSON.stringify({ files: { "probe.txt": { clauses: [{ type: "liability", text: "PROBE-CLAUSE" }] } } })),
    write: () => { const c = require(`${SRC}clauses`); c._reset(); return c.updateFile("new.txt", "PROBE ".repeat(40)) },
  },
  {
    name: "analyses/<id>.json",
    rel: "analyses/an_0123456789abcdef.json",
    marker: "PROBE-RISK",
    read: () => require(`${SRC}analysis`).get("an_0123456789abcdef"),
    seed: () => {
      fs.mkdirSync(P("analyses"), { recursive: true })
      fs.writeFileSync(P("analyses/an_0123456789abcdef.json"), JSON.stringify({ id: "an_0123456789abcdef", risks: [{ title: "PROBE-RISK" }], clauses: [], keyTerms: [], deadlines: [], obligations: [] }))
    },
    write: null,
  },
]

const rows = []
for (const s of stores) {
  const file = P(s.rel)
  try { fs.rmSync(file, { force: true }) } catch { /* fresh dir */ }
  const absent = safe(s.read)
  const seeded = safe(s.seed)
  const valid = safe(s.read)
  if (!seeded.ok || !valid.ok) {
    rows.push({ store: s.name, absent: show(absent), valid: seeded.ok ? show(valid) : `SEED THROW ${seeded.error}`, corrupt: "not probed", surfaces: "", afterWrite: "" })
    continue
  }
  const raw = fs.readFileSync(file, "utf8")
  fs.writeFileSync(file, raw.slice(0, Math.max(1, Math.floor(raw.length / 2))))
  const corrupt = safe(s.read)
  let verdict
  if (!corrupt.ok) verdict = /SyntaxError|Unexpected|Unterminated|JSON/.test(corrupt.error) ? `THROWS-RAW (${corrupt.error.slice(0, 60)})` : `THROWS (${corrupt.error.slice(0, 60)})`
  else if (eq(corrupt.value, absent.value)) verdict = "SILENT (reads as absent)"
  else if (JSON.stringify(corrupt.value).includes("unreadable") || JSON.stringify(corrupt.value).includes("error")) verdict = "FLAGGED (error surfaced)"
  else verdict = `OTHER (${show(corrupt)})`
  const surfaces = s.surfaces ? show(safe(s.surfaces)) : ""
  let afterWrite = ""
  if (s.write) {
    const w = safe(s.write)
    const after = safe(s.read)
    const kept = after.ok && JSON.stringify(after.value).includes(s.marker)
    const onDisk = filesUnder(ROOT).some((f) => { try { return fs.readFileSync(f, "utf8").includes(s.marker) } catch { return false } })
    afterWrite = !w.ok ? `refused (${w.error.slice(0, 50)})` : kept ? "marker kept" : onDisk ? "quarantined" : "OVERWRITES damaged content"
  }
  // A loss risk is a torn file that reads as absent with nothing surfacing it,
  // and no writer that refuses the next save (or a writer that silently wins).
  const silent = /^SILENT/.test(verdict)
  const surfaced = surfaces !== "" && !/^null$|^\[\]$|^""$/.test(surfaces)
  const lossRisk = s.kind !== "cache" && ((silent && !surfaced && !afterWrite.startsWith("refused")) || afterWrite === "OVERWRITES damaged content")
  rows.push({ store: s.name, absent: show(absent), valid: show(valid), corrupt: verdict, surfaces, afterWrite, lossRisk })
}

const out = { dataDir: ROOT, rows }
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(out, null, 2))
} else {
  console.log("| store | read when absent | read when valid | read after torn write | other surface | write after torn write | loss risk |")
  console.log("|---|---|---|---|---|---|---|")
  for (const r of rows) console.log(`| ${[r.store, r.absent, r.valid, r.corrupt, r.surfaces, r.afterWrite, r.lossRisk ? "YES" : "no"].map((c) => String(c).replace(/\|/g, "\\|")).join(" | ")} |`)
}
if (!process.argv.includes("--keep")) fs.rmSync(ROOT, { recursive: true, force: true })
if (process.argv.includes("--gate")) {
  const bad = rows.filter((r) => r.lossRisk)
  if (bad.length) { console.error(`\nGATE FAIL: ${bad.length} store(s) hide or destroy a torn write: ${bad.map((r) => r.store).join(", ")}`); process.exit(1) }
  console.error("\nGATE PASS: every probed store throws, flags, or refuses to overwrite a torn file")
}
