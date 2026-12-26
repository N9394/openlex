#!/usr/bin/env node
"use strict"
/**
 * Outbound-call timeout audit: every fetch / http(s).request / http(s).get in
 * sidecar/src is one row (file:line) with the timeout mechanism it carries.
 * `--gate` exits 1 when a call has no timeout and no caller-supplied signal.
 *
 *   node scripts/audit-outbound-timeouts.cjs           # markdown table
 *   node scripts/audit-outbound-timeouts.cjs --json
 *   node scripts/audit-outbound-timeouts.cjs --gate
 *
 * Static scan: it reads the call expression, not the runtime. The blackhole
 * probe in sidecar/test/outbound_timeout.test.js measures the mechanisms.
 */

const fs = require("fs")
const path = require("path")

const SRC = path.join(__dirname, "..", "sidecar", "src")
const CALL = /\b(?:fetch|https?\.(?:request|get))\(/g
const OK = [
  [/timeout:\s/, "timeout option"],
  [/\.setTimeout\(/, "socket setTimeout"],
  [/AbortSignal\.timeout\(/, "AbortSignal.timeout"],
  [/timeoutSignal\(/, "timeoutSignal"],
  [/idleSignal\(/, "idleSignal"],
  [/idle\.signal/, "idle signal"],
  [/setTimeout\(/, "own timer"],
]
const CALLER = [
  [/signal:\s*[^,}]*\b(?:opts|init|ctrl|ac|idle|outer|signal|abort)\b/, "caller signal"],
  [/signal\s*[,}]/, "caller signal"],
  [/\.\.\.init\b/, "caller init"],
]

const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith(".js")).sort()

function snippet(src, open) {
  let depth = 0
  for (let i = open; i < src.length && i < open + 4000; i++) {
    if (src[i] === "(") depth++
    else if (src[i] === ")" && --depth === 0) return src.slice(open, i + 1)
  }
  return src.slice(open, open + 4000)
}

const rows = []
for (const rel of files) {
  const file = path.join(SRC, rel)
  const src = fs.readFileSync(file, "utf8")
  for (const m of src.matchAll(CALL)) {
    // Skip comments and prose (a call name inside a comment has no code after it on the line).
    const lineStart = src.lastIndexOf("\n", m.index) + 1
    const line = src.slice(lineStart, src.indexOf("\n", m.index))
    const before = line.slice(0, m.index - lineStart)
    if (/^\s*(?:\*|\/\/)/.test(line) || /\/\/|\*\s*$/.test(before)) continue
    const open = m.index + m[0].length - 1
    const code = snippet(src, open)
    const own = OK.find(([re]) => re.test(code))
    const caller = CALLER.find(([re]) => re.test(code))
    const kind = own ? `ok (${own[1]})` : caller ? `caller (${caller[1]})` : "NONE"
    const lineNo = src.slice(0, m.index).split("\n").length
    rows.push({ site: `${rel}:${lineNo}`, kind, call: code.replace(/\s+/g, " ").slice(0, 90) })
  }
}

if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 2))
else {
  console.log("| call site | timeout | call |")
  console.log("|---|---|---|")
  for (const r of rows) console.log(`| ${r.site} | ${r.kind} | \`${r.call.replace(/\|/g, "\\|")}\` |`)
}

if (process.argv.includes("--gate")) {
  const none = rows.filter((r) => r.kind === "NONE")
  if (none.length) { console.error(`\nGATE FAIL: ${none.length} outbound call(s) with no timeout: ${none.map((r) => r.site).join(", ")}`); process.exit(1) }
  console.error(`\nGATE PASS: ${rows.length} outbound call(s), each with a timeout or a caller signal`)
}
