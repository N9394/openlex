"use strict"
/**
 * CI token gate for benchmarks/tokens/run.js.
 *
 * Compares one profile's per-stage prompt tokens against the committed
 * baseline (benchmarks/tokens/baseline.json, frontier profile — the fast
 * subset: one bench run takes seconds) and fails when any stage grows
 * beyond the named regression limit:
 *
 *   TOKEN_REGRESSION_LIMIT (2%) of the stage's baseline prompt tokens,
 *   with a floor of TOKEN_REGRESSION_FLOOR_TOKENS (50) so tiny stages do
 *   not flap on estimator jitter.
 *
 * A stage error in the bench result also fails the gate (a partial run
 * must never read as an improvement). Updating the baseline is a deliberate
 * act: re-run the bench, copy the new per-stage numbers into baseline.json,
 * and say why in the PR.
 *
 *   node benchmarks/tokens/run.js --profile frontier --out tokens.json
 *   node benchmarks/tokens/check-gate.js tokens.json [baseline.json]
 */

const fs = require('fs')
const path = require('path')

const TOKEN_REGRESSION_LIMIT = 0.02
const TOKEN_REGRESSION_FLOOR_TOKENS = 50
const GATE_PROFILE = 'frontier'

/**
 * Compare a bench result against a baseline.
 * @param {object} baseline  { profile, stages: { name: promptTokens } }
 * @param {object} result    a run.js result ({ profiles: { frontier: {...} } }) or a single profile object
 * @returns {{ profile: string, failures: string[], lines: string[] }}
 */
function compare(baseline, result, profile = GATE_PROFILE) {
  const failures = []
  const lines = []
  const prof = result?.profiles?.[profile] || result?.[profile] || result
  if (!prof || !prof.stages) return { profile, failures: [`no bench results for profile "${profile}"`], lines: [] }
  for (const [stage, base] of Object.entries(baseline.stages || {})) {
    const got = prof.stages[stage]
    if (!got) { failures.push(`${stage}: missing from bench result`); continue }
    if (got.error) { failures.push(`${stage}: bench stage errored (${got.error})`); continue }
    const allowed = base + Math.max(Math.ceil(base * TOKEN_REGRESSION_LIMIT), TOKEN_REGRESSION_FLOOR_TOKENS)
    const delta = got.promptTokens - base
    const line = `${stage}: ${got.promptTokens} prompt tok (baseline ${base}, ${delta >= 0 ? '+' : ''}${delta}, limit +${allowed - base})`
    lines.push(line)
    if (got.promptTokens > allowed) failures.push(`${line} — REGRESSION beyond ${TOKEN_REGRESSION_LIMIT * 100}%/${TOKEN_REGRESSION_FLOOR_TOKENS}-token floor`)
  }
  for (const stage of Object.keys(prof.stages)) {
    if (baseline.stages && !(stage in baseline.stages)) lines.push(`${stage}: ${prof.stages[stage].promptTokens} prompt tok (new stage, not in baseline)`)
  }
  return { profile, failures, lines }
}

function main() {
  const resultsPath = process.argv[2]
  if (!resultsPath) { console.error('usage: node benchmarks/tokens/check-gate.js <bench-results.json> [baseline.json]'); process.exit(2) }
  const baselinePath = process.argv[3] || path.join(__dirname, 'baseline.json')
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  const result = JSON.parse(fs.readFileSync(resultsPath, 'utf8'))
  const { failures, lines } = compare(baseline, result, baseline.profile || GATE_PROFILE)
  for (const l of lines) console.log(l)
  if (failures.length) {
    console.error(`\nTOKEN GATE FAILED (${failures.length}):`)
    for (const f of failures) console.error(`  ${f}`)
    console.error('If the growth is intended, update benchmarks/tokens/baseline.json deliberately and say why in the PR.')
    process.exit(1)
  }
  console.log(`\ntoken gate ok (${baseline.profile || GATE_PROFILE}; limit +${TOKEN_REGRESSION_LIMIT * 100}% per stage, floor ${TOKEN_REGRESSION_FLOOR_TOKENS} tokens)`)
}

if (require.main === module) main()

module.exports = { compare, TOKEN_REGRESSION_LIMIT, TOKEN_REGRESSION_FLOOR_TOKENS, GATE_PROFILE }
