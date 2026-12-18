"use strict"
/**
 * Deterministic token/usage recorder for workflow baselines (offline harness).
 * Hooked from llm.cloudCall(); no network, no new deps.
 */
const { AsyncLocalStorage } = require('node:async_hooks')
const spend = require('./spend')

const als = new AsyncLocalStorage()
/** @type {{rows: object[], strict: boolean} | null} */
let active = null

function current() { return als.getStore() || null }

function withWorkflow(ctx, fn) {
  return als.run({ ...(current() || {}), ...(ctx || {}) }, fn)
}

/**
 * Start an in-memory recording session.
 * @param {{strict?: boolean}} [opts]
 */
function start(opts = {}) {
  active = { rows: [], strict: !!opts.strict }
  return active
}

function stop() {
  const s = active
  active = null
  return s
}

function isActive() { return !!active }

function normalizeUsage(usage) {
  const t = spend.tokens(usage)
  if (!t) return null
  return {
    prompt_tokens: t.in,
    completion_tokens: t.out,
    total_tokens: t.in + t.out,
    cache_read: t.cacheRead || 0,
    cache_write: t.cacheWrite || 0,
  }
}

/**
 * Record one LLM call. Called by llm.cloudCall().
 */
function capture(ev) {
  if (!active) return null
  const n = normalizeUsage(ev.usage)
  if (!n && active.strict) {
    const err = new Error('TOKEN_USAGE_MISSING: LLM call returned no usage and recorder is in strict mode')
    err.code = 'TOKEN_USAGE_MISSING'
    throw err
  }
  const estimated = !n
  const prompt_tokens = n ? n.prompt_tokens : Math.ceil((Number(ev.inChars) || 0) / 4)
  const completion_tokens = n ? n.completion_tokens : Math.ceil((Number(ev.outChars) || 0) / 4)
  const row = {
    ts: ev.ts || new Date().toISOString(),
    workflow: ev.workflow || current()?.workflow || null,
    profile: ev.profile || current()?.profile || null,
    call_index: active.rows.length + 1,
    kind: ev.kind || null,
    phase: ev.phase || null,
    role: ev.role || null,
    provider: ev.provider || null,
    model: ev.model || null,
    local: !!ev.local,
    region: ev.region || null,
    matterId: ev.matterId || null,
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
    estimated,
    ms: typeof ev.ms === 'number' ? ev.ms : null,
    route_reason: ev.route_reason || null,
    ok: ev.ok !== false,
  }
  active.rows.push(row)
  return row
}

function rows() { return active ? active.rows.slice() : [] }

function summarize(rs = rows()) {
  return {
    calls: rs.length,
    prompt_tokens: rs.reduce((n, r) => n + (r.prompt_tokens || 0), 0),
    completion_tokens: rs.reduce((n, r) => n + (r.completion_tokens || 0), 0),
    total_tokens: rs.reduce((n, r) => n + (r.total_tokens || 0), 0),
    estimated_calls: rs.filter((r) => r.estimated).length,
  }
}

function toJSON({ workflow, profile, model, runs, pinned_commit } = {}) {
  return {
    schema_version: 1,
    pinned_commit: pinned_commit || null,
    generated_at: new Date().toISOString(),
    mode: 'fake-model-offline',
    runs: runs || [{
      workflow: workflow || null,
      profile: profile || null,
      model: model || null,
      calls: rows().map(({ ts, matterId, route_reason, ...r }) => r),
      totals: summarize(),
    }],
  }
}

function csvEscape(v) {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function toCSV(rs = rows()) {
  const cols = ['workflow','profile','provider','model','local','call_index','kind','phase','role','prompt_tokens','completion_tokens','total_tokens','estimated','ms']
  const lines = [cols.join(',')]
  for (const r of rs) lines.push(cols.map((c) => csvEscape(r[c])).join(','))
  return lines.join('\n') + '\n'
}

module.exports = { start, stop, isActive, capture, rows, summarize, toJSON, toCSV, withWorkflow, current, normalizeUsage }
