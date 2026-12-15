#!/usr/bin/env node
/**
 * Token-benchmark regression gate (item: wire benchmarks/tokens/run.js
 * into a check against benchmarks/tokens/baseline.json).
 *
 * Runs benchmarks/tokens/run.js (offline fake model, ephemeral port),
 * strips volatile fields (generatedAt, ms, commit, worktreeDirty),
 * and compares per-profile per-stage promptTokens to the pinned
 * baseline. Fails (exit 1) if any stage or profile total exceeds
 * baseline by more than --threshold % (default 5).
 *
 * Usage:
 *   node scripts/check-token-baseline.mjs [--threshold 5] [--baseline <path>] [--out <path>]
 *
 * No new deps. Estimator: ceil(chars/4) — sidecar/src/compress.js estimateTokens.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')
const args = process.argv.slice(2)
let threshold = 5
let baselinePath = join(ROOT, 'benchmarks/tokens/baseline.json')
let outPath = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--threshold') threshold = Number(args[++i]) || 5
  else if (args[i] === '--baseline') baselinePath = args[++i]
  else if (args[i] === '--out') outPath = args[++i]
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
console.log(`[token-gate] baseline ${baselinePath} (commit ${baseline.commit}, threshold +${threshold}%)`)

// Run the bench
const tmpOut = outPath || join(ROOT, 'benchmarks/tokens/results/gate-run.json')
console.log('[token-gate] running benchmarks/tokens/run.js ...')
try {
  execFileSync(process.execPath, [join(ROOT, 'benchmarks/tokens/run.js'), '--out', tmpOut], { stdio: 'inherit', timeout: 120000 })
} catch (e) {
  console.error('[token-gate] FAIL: benchmark run failed')
  process.exit(1)
}
const current = JSON.parse(readFileSync(tmpOut, 'utf8'))

function pctDelta(cur, base) {
  if (!base) return cur > 0 ? 100 : 0
  return ((cur - base) / base) * 100
}

let failures = 0
const rows = []
for (const [profile, curProf] of Object.entries(current.profiles || {})) {
  const baseProf = baseline.profiles?.[profile]
  if (!baseProf) {
    console.warn(`[token-gate] WARN profile ${profile} not in baseline — added stage, treating as new (no fail)`)
    continue
  }
  for (const [stage, curStage] of Object.entries(curProf.stages || {})) {
    const baseStage = baseProf.stages?.[stage]
    if (!baseStage) { rows.push({ profile, stage, cur: curStage.promptTokens, base: null, delta: null }); continue }
    const d = pctDelta(curStage.promptTokens, baseStage.promptTokens)
    const fail = d > threshold && curStage.promptTokens > baseStage.promptTokens
    if (fail) failures++
    rows.push({ profile, stage, cur: curStage.promptTokens, base: baseStage.promptTokens, delta: d.toFixed(2), fail })
  }
  const tCur = curProf.totals?.promptTokens ?? 0
  const tBase = baseProf.totals?.promptTokens ?? 0
  const d = pctDelta(tCur, tBase)
  const tFail = d > threshold
  if (tFail) failures++
  rows.push({ profile, stage: '(total)', cur: tCur, base: tBase, delta: d.toFixed(2), fail: tFail })
}

console.log('\n[token-gate] stage comparison (promptTokens):')
for (const r of rows) {
  const flag = r.fail ? ' FAIL' : ''
  const deltaStr = r.delta === null ? 'new' : `${r.delta}%`
  console.log(`  ${r.profile.padEnd(12)} ${r.stage.padEnd(15)} cur=${r.cur} base=${r.base ?? '—'} delta=${deltaStr}${flag}`)
}

if (failures > 0) {
  console.error(`\n[token-gate] FAIL: ${failures} stage(s) exceed baseline by >${threshold}%`)
  process.exit(1)
}
console.log(`\n[token-gate] PASS (all stages within +${threshold}% of baseline ${baseline.commit})`)
process.exit(0)
