"use strict"
/**
 * Provider model catalogue ("model scraper").
 *
 * Pulls the list of models a configured provider actually offers from that
 * provider's own public/authenticated models API (OpenRouter /models, an
 * OpenAI-compatible /models, Anthropic /v1/models), normalises it to friendly
 * entries and caches it in DATA_DIR/models-cache/<provider>.json. Only public
 * model metadata is fetched; no client text or document content is sent.
 *
 *   list(id, { refresh, fetchImpl }) → { provider, models, source, fetchedAt, cached, error? }
 *
 * Entry shape: { id, label, note?, free, context?, priceIn?, priceOut? }
 *   free  — OpenRouter free endpoints (:free / openrouter/free / zero price)
 *   priceIn/priceOut — USD per 1M tokens when the provider reports pricing
 *
 * When a provider cannot be scraped (no key, unsupported API, offline) the
 * saved catalogue choices are returned instead so the picker always works.
 */

const fs = require('fs')
const path = require('path')
const { DATA_DIR } = require('../config')
const settings = require('./settings')
const secrets = require('../secrets')
const { PROVIDERS } = require('./catalog')
const describe = require('./describe')

const CACHE_DIR = path.join(DATA_DIR, 'models-cache')
const TTL_MS = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 20000

const cachePath = (id) => path.join(CACHE_DIR, `${id}.json`)

function readCache(id) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(id), 'utf8'))
    return j && Array.isArray(j.models) ? j : null
  } catch { return null }
}

function writeCache(id, entry) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
    const file = cachePath(id)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch { /* best effort */ }
}

const perMillion = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? +(n * 1e6).toFixed(4) : 0
}

/** OpenRouter free endpoints: the :free variants, the free router, or zero token price. */
function isFreeOpenRouterModel(m) {
  const id = String(m?.id || '')
  if (/:free$/i.test(id) || id === 'openrouter/free') return true
  const pr = m?.pricing || {}
  const zero = (v) => v === undefined || v === null || v === '' || Number(v) === 0
  return zero(pr.prompt) && zero(pr.completion) && zero(pr.request)
}

function isOpenRouterChatModel(m) {
  const arch = m?.architecture || {}
  const out = arch.output_modalities
  const input = arch.input_modalities
  if (Array.isArray(out) && out.length && !out.includes('text')) return false
  if (Array.isArray(input) && input.length && !input.includes('text')) return false
  return true
}

function normalizeOpenRouter(data) {
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []
  return rows.filter(isOpenRouterChatModel).map((m) => {
    const id = String(m.id || '')
    const pr = m.pricing || {}
    return {
      id,
      label: String(m.name || describe.prettyModel(id)).replace(/\s+/g, ' ').trim(),
      free: isFreeOpenRouterModel(m),
      context: Number(m.context_length) || null,
      priceIn: perMillion(pr.prompt),
      priceOut: perMillion(pr.completion),
    }
  }).filter((m) => m.id)
}

function normalizeOpenAICompatible(data) {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
  return rows.map((m) => {
    const id = String(typeof m === 'string' ? m : (m.id || m.name || m.model || '')).trim()
    if (!id) return null
    const name = typeof m === 'object' && m ? (m.name || m.display_name || id) : id
    return {
      id,
      label: String(name).replace(/\s+/g, ' ').trim() || describe.prettyModel(id),
      free: /:free$/i.test(id) || id === 'openrouter/free',
      context: Number(m?.context_length || m?.context_window || 0) || null,
    }
  }).filter(Boolean)
}

async function fetchJson(fetchImpl, url, headers = {}) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'HTTP-Referer': 'https://openlex.dev', 'X-Title': 'OpenLex', ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res || !res.ok) throw new Error(`provider model list → HTTP ${res ? res.status : 'error'}`)
  return res.json()
}

async function scrapeProvider(p, id, fetchImpl) {
  if (id === 'openrouter') {
    const data = await fetchJson(fetchImpl, `${String(p.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/models`)
    return { models: normalizeOpenRouter(data), source: 'openrouter' }
  }
  if (p.kind === 'anthropic') {
    const key = await secrets.getKey(id)
    if (p.needsKey && !key) throw new Error(`${p.label}: no key yet`)
    const data = await fetchJson(fetchImpl, `${String(p.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')}/v1/models?limit=100`, {
      'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}),
    })
    return { models: normalizeOpenAICompatible(data), source: 'anthropic' }
  }
  if (p.kind === 'openai' || p.kind === 'azure') {
    if (p.kind === 'azure') throw new Error('Azure lists deployments, not models')
    if (!p.baseUrl) throw new Error(`${p.label}: no endpoint URL configured`)
    const key = await secrets.getKey(id)
    if (p.needsKey && !key) throw new Error(`${p.label}: no key yet`)
    const data = await fetchJson(fetchImpl, `${String(p.baseUrl).replace(/\/+$/, '')}/models`, key ? { Authorization: `Bearer ${key}` } : {})
    return { models: normalizeOpenAICompatible(data), source: p.id === 'local-server' ? 'local' : 'openai' }
  }
  throw new Error(`${p.label}: no model list API`)
}

/** Saved choices from the catalog, normalised with the same shape as scraped models. */
function staticChoices(p, id) {
  const explicit = Array.isArray(p.modelChoices) && p.modelChoices.length ? p.modelChoices : null
  if (explicit) {
    return explicit.map((c) => ({
      id: c.id, label: c.label, note: c.note || null,
      free: /:free$/i.test(String(c.id)) || c.id === 'openrouter/free',
    }))
  }
  const ids = Array.isArray(p.models) && p.models.length ? p.models : (p.defaultModel ? [p.defaultModel] : [])
  return ids.map((modelId) => ({
    id: modelId, label: describe.prettyModel(modelId),
    free: /:free$/i.test(String(modelId)) || modelId === 'openrouter/free',
  }))
}

function mergeWithStatic(models, statics) {
  const byId = new Map(statics.map((c) => [c.id, c]))
  const out = models.map((m) => {
    const s = byId.get(m.id)
    return s ? { ...m, label: s.label || m.label, ...(s.note ? { note: s.note } : {}) } : m
  })
  for (const s of statics) if (!out.some((m) => m.id === s.id)) out.push(s)
  return out
}

/**
 * Scrape (or read fresh cache of) one provider's model list.
 * @param {string} id provider id
 * @param {{ refresh?: boolean, fetchImpl?: Function }} [opts]
 */
async function list(id, opts = {}) {
  if (!PROVIDERS[id]) throw new Error(`unknown provider: ${id}`)
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  let p
  try { p = settings.resolve(id) } catch (err) {
    return { provider: id, models: [], fetchedAt: null, cached: false, source: 'catalog', error: String(err.message || err).slice(0, 200) }
  }
  const statics = staticChoices(p, id)
  const cached = readCache(id)
  const cacheMatches = cached && (!cached.baseUrl || cached.baseUrl === (p.baseUrl || ''))
  if (!opts.refresh && cacheMatches && Date.now() - Date.parse(cached.fetchedAt || 0) < TTL_MS) {
    return { provider: id, models: cached.models, source: cached.source || 'cache', fetchedAt: cached.fetchedAt, cached: true }
  }
  try {
    if (id === 'local') throw new Error('local models are listed separately')
    const r = await scrapeProvider(p, id, fetchImpl)
    if (!r.models.length) throw new Error('provider returned no models')
    const models = mergeWithStatic(r.models, statics)
    const entry = { provider: id, baseUrl: p.baseUrl || null, models, source: r.source, fetchedAt: new Date().toISOString() }
    writeCache(id, entry)
    return { ...entry, cached: false }
  } catch (err) {
    const message = String(err?.message || err || 'could not load models').replace(/\s+/g, ' ').slice(0, 200)
    if (cacheMatches) return { provider: id, models: cached.models, source: cached.source || 'cache', fetchedAt: cached.fetchedAt, cached: true, stale: true, error: message }
    return { provider: id, models: statics, fetchedAt: null, cached: false, source: 'catalog', error: message }
  }
}

/**
 * Scrape every provider endpoint at once (the selector's "All AI services"
 * view): each provider's own cached/scraped model list, merged with its
 * provider id and translated label.
 */
async function listAll(opts = {}) {
  const ids = Object.keys(PROVIDERS).filter((id) => id !== 'local')
  const results = await Promise.all(ids.map(async (id) => ({ id, ...(await list(id, opts)) })))
  const models = []
  for (const r of results) {
    // Only endpoints that actually answered (or had a live cached list); a
    // provider still on its saved fallback choices is not currently callable,
    // so do not present it as an available model in the all-services view.
    if (r.source === 'catalog') continue
    const base = PROVIDERS[r.id]
    for (const m of r.models) {
      models.push({ ...m, provider: r.id, providerLabel: { en: base.label, de: base.labelDe || base.label } })
    }
  }
  return {
    provider: 'all',
    models,
    fetchedAt: new Date().toISOString(),
    cached: results.every((r) => r.cached),
    sources: Object.fromEntries(results.map((r) => [r.id, r.source])),
    errors: Object.fromEntries(results.filter((r) => r.error).map((r) => [r.id, r.error])),
  }
}

module.exports = { list, listAll, normalizeOpenRouter, normalizeOpenAICompatible, isFreeOpenRouterModel, CACHE_DIR, TTL_MS }
