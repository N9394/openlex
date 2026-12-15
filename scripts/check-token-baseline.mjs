#!/usr/bin/env node
/**
 * Token-benchmark regression gate.
 *
 * Runs benchmarks/tokens/run.js (offline fake model, deterministic, ~2s),
 * then compares per-profile/per-stage promptTokens against the pinned
 * baseline in benchmarks/tokens/baseline.json. Fails (exit 1) if any stage
 * grows by more than the baseline threshold (10%), if a baselined stage
 * disappears, or if a new stage appears that is not in the baseline.
 *
 *   node scripts/check-token-baseline.mjs            # check (CI)
 *   node scripts/check-token-baseline.mjs --update   # rewrite baseline.json
 *
 * Tokens are ceil(chars/4) over exact fake-model bytes (see run.js);
 * prompt-token counts only — no quality claim.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_PATH = path.join(ROOT, 'benchmarks', 'tokens', 'baseline.json')
const RUNNER = path.join(ROOT, 'benchmarks', 'tokens', 'run.js')
const UPDATE = process.argv.includes('--update')

/** Run the bench runner and return its profiles map (prompt tokens per stage). */
function runBench() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-bench-')), 'latest.json')
  execFileSync(process.execPath, [RUNNER, '--out', out], { cwd: ROOT, stdio: 'pipe' })
  const data = JSON.parse(fs.readFileSync(out, 'utf8'))
  const profiles = {}
  for (const [profile, p] of Object.entries(data.profiles || {})) {
    profiles[profile] = {}
    for (const [stage, s] of Object.entries(p.stages || {})) {
      if (s.error) throw new Error(`bench stage ${profile}/${stage} errored: ${s.error}`)
      profiles[profile][stage] = s.promptTokens
    }
  }
  return { profiles, estimator: data.estimator || '' }
}

const { profiles, estimator } = runBench()

if (UPDATE) {
  const baseline = { version: 1, threshold: 0.1, estimator, updated_from: 'scripts/check-token-baseline.mjs --update', profiles }
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n')
  console.log(`baseline rewritten: ${BASELINE_PATH}`)
  process.exit(0)
}

if (!fs.existsSync(BASELINE_PATH)) {
  console.error(`FAIL: no baseline at ${BASELINE_PATH} (run with --update)`)
  process.exit(1)
}
const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
const threshold = typeof baseline.threshold === 'number' ? baseline.threshold : 0.1
let failures = 0

for (const [profile, stages] of Object.entries(baseline.profiles || {})) {
  for (const [stage, base] of Object.entries(stages)) {
    const cur = profiles[profile]?.[stage]
    if (cur === undefined) {
      console.error(`FAIL ${profile}/${stage}: missing from bench run (baselined at ${base})`)
      failures++
      continue
    }
    const delta = base === 0 ? (cur === 0 ? 0 : Infinity) : (cur - base) / base
    if (delta > threshold) {
      console.error(`FAIL ${profile}/${stage}: ${base} -> ${cur} (${(delta * 100).toFixed(1)}% over, threshold ${(threshold * 100).toFixed(0)}%)`)
      failures++
    } else {
      console.log(`ok   ${profile}/${stage}: ${base} -> ${cur} (${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)}%)`)
    }
  }
}
for (const [profile, stages] of Object.entries(profiles)) {
  for (const stage of Object.keys(stages)) {
    if (baseline.profiles?.[profile]?.[stage] === undefined) {
      console.error(`FAIL ${profile}/${stage}: stage not in baseline (run --update to pin it)`)
      failures++
    }
  }
}

if (failures) {
  console.error(`token baseline gate: ${failures} failure(s)`)
  process.exit(1)
}
console.log('token baseline gate: PASS')
