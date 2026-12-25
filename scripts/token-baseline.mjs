#!/usr/bin/env node
/**
 * Token baseline harness (slice A, offline fake-model).
 * Records prompt/completion tokens per workflow/profile and writes JSON+CSV.
 *
 * Usage:
 *   node scripts/token-baseline.mjs --out state/results/token-baseline.json --csv state/results/token-baseline.csv
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
function flag(name, def = null) { const i = args.indexOf(`--${name}`); return i >= 0 ? (args[i + 1] ?? true) : def }
const outPath = flag('out', 'state/results/token-baseline.json')
const csvPath = flag('csv', 'state/results/token-baseline.csv')
const profile = flag('profile', 'default')
const workflows = String(flag('workflow', 'analyse,review')).split(',').map(s => s.trim()).filter(Boolean)

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-token-baseline-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const replies = []
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const next = replies.length ? replies.shift() : { content: '{"ok":true}', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (next.content) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: next.content } }] })}\n\n`)
      const final = { choices: [{ delta: {}, finish_reason: 'stop' }] }
      if (next.usage) final.usage = next.usage
      res.write(`data: ${JSON.stringify(final)}\n\n`)
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: next.content || '' } }], usage: next.usage || null }))
  })
})

await new Promise(r => server.listen(0, '127.0.0.1', r))
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`

const settings = require('../sidecar/src/providers/settings.js')
settings.update({ provider: 'openai', overrides: { baseUrl, model: 'fake-gpt' } })
settings.update({ active: 'openai' })
require('../sidecar/src/workspace.js').setBase(path.join(DATA, 'workspace'))
const policy = require('../sidecar/src/policy.js')
policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
const llm = require('../sidecar/src/llm.js')
const recorder = require('../sidecar/src/token_recorder.js')

const { execSync } = await import('node:child_process')
let pinned = null
try { pinned = execSync('git rev-parse --short=12 HEAD', { cwd: process.cwd(), encoding: 'utf8' }).trim() } catch {}

const scripted = {
  analyse: [
    { content: '{"summary":"ok","key_terms":[],"dates":[],"obligations":[],"risks":[],"clauses":[]}', usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } },
  ],
  review: [
    { content: '{"issues":[{"title":"t","severity":"low"}]}', usage: { prompt_tokens: 900, completion_tokens: 220, total_tokens: 1120 } },
  ],
}

const runs = []
for (const wf of workflows) {
  const script = scripted[wf] || [{ content: '{"ok":true}', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }]
  replies.push(...script.map(x => ({ ...x })))
  recorder.start({ strict: true })
  await recorder.withWorkflow({ workflow: wf, profile }, async () => {
    await policy.withMatter('baseline-matter', async () => {
      for (let i = 0; i < script.length; i++) {
        await llm.chat([{ role: 'user', content: `${wf} step ${i + 1}` }], { phase: wf === 'review' ? 'reviewing' : 'analyzing' })
      }
    })
  })
  const session = recorder.stop()
  runs.push({
    workflow: wf,
    profile,
    model: 'fake-openai:fake-gpt',
    calls: session.rows.map(({ ts, matterId, route_reason, ...r }) => r),
    totals: recorder.summarize(session.rows),
  })
}

const json = { schema_version: 1, pinned_commit: pinned, generated_at: new Date().toISOString(), mode: 'fake-model-offline', runs }
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(json, null, 2) + '\n')

const allRows = runs.flatMap(r => r.calls)
fs.mkdirSync(path.dirname(csvPath), { recursive: true })
fs.writeFileSync(csvPath, recorder.toCSV(allRows))

server.close()
fs.rmSync(DATA, { recursive: true, force: true })

console.log(JSON.stringify({ ok: true, out: outPath, csv: csvPath, runs: runs.map(r => ({ workflow: r.workflow, ...r.totals })) }))
