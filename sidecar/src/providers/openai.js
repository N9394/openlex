"use strict"
/**
 * OpenAI-compatible provider: OpenAI, Azure OpenAI, Mistral, OpenRouter
 * and any custom /chat/completions gateway (vLLM, LM Studio, LiteLLM).
 *
 * Request bodies carry only portable fields — no llama.cpp extras
 * (chat_template_kwargs, think, options), which strict APIs reject.
 * Reasoning models that refuse `temperature` get one automatic retry
 * without it.
 */

const { normalizeMessages, httpError, sseEvents, timeoutSignal } = require('./common')
const native = require('./native_tools')

function endpoint(p) {
  if (!p.baseUrl) throw new Error(`${p.label}: no endpoint URL configured (Settings → Model provider)`)
  if (p.kind === 'azure') {
    return `${p.baseUrl}/chat/completions?api-version=${encodeURIComponent(p.apiVersion || '2024-10-21')}`
  }
  return `${p.baseUrl}/chat/completions`
}

// A stable id per conversation is what OpenCode Go uses to route a session.
// Go is configured as the custom OpenAI-compatible endpoint; other
// OpenAI-compatible services ignore the header, so they only get it when the
// firm sets `sessionHeader` explicitly (Settings → Model provider, empty disables).
const DEFAULT_SESSION_HEADER = 'x-opencode-session'

function sessionHeaderFor(p) {
  if (p.sessionHeader !== undefined) return p.sessionHeader
  return p.id === 'custom' ? DEFAULT_SESSION_HEADER : ''
}

function headers(p, key, opts = {}) {
  const h = { 'Content-Type': 'application/json' }
  if (key) {
    if (p.kind === 'azure') h['api-key'] = key
    else h.Authorization = `Bearer ${key}`
  }
  if (p.id === 'openrouter') {
    h['HTTP-Referer'] = 'https://openlex.dev'
    h['X-Title'] = 'OpenLex'
  }
  const sessionHeader = sessionHeaderFor(p)
  const sessionId = opts.sessionId
  if (sessionHeader && sessionId) h[sessionHeader] = String(sessionId).slice(0, 128)
  return h
}

// OpenRouter strict preset (research: provider-selection + ZDR docs).
// Model hosts in the EU that offer zero data retention; the first-party
// Anthropic and OpenAI endpoints are not ZDR and are never used.
const OPENROUTER_EU_HOSTS = ['amazon-bedrock/eu-west-1', 'google-vertex/europe', 'google-vertex/eu', 'azure/eu', 'mistral/eu']
const OPENROUTER_NEVER = ['anthropic', 'openai']
// Bedrock keeps prompts for review for these models (aws_review): excluded.
const OPENROUTER_EXCLUDED_MODEL = /fable[-_ .]?5(?:[-_.]1)?(?![-_.]?\d)/i

/** OpenRouter free endpoints: the :free suffix and the free router. */
function isOpenRouterFreeModel(model) {
  const m = String(model || '')
  return /:free$/i.test(m) || m === 'openrouter/free'
}

/** The `provider` object every OpenRouter request carries: ZDR, no data collection, no fallbacks. */
function openrouterRouting(p) {
  // Free endpoints are hosted outside the strict EU/ZDR set (and may store or
  // train on prompts). Route to them explicitly; the picker and cloud notice
  // show that trade-off before a free model is chosen.
  if (isOpenRouterFreeModel(p.model)) {
    return { data_collection: 'allow', allow_fallbacks: true }
  }
  return {
    zdr: true,
    data_collection: 'deny',
    allow_fallbacks: false,
    ...(p.euProviders !== false ? { only: [...OPENROUTER_EU_HOSTS] } : { ignore: [...OPENROUTER_NEVER] }),
  }
}

function guard(p) {
  if (p.id === 'openrouter' && OPENROUTER_EXCLUDED_MODEL.test(String(p.model || ''))) {
    throw new Error(`${p.label}: ${p.model} is not offered with zero data retention; choose another model`)
  }
}

function buildBody(p, messages, opts, stream) {
  guard(p)
  const { system, turns } = normalizeMessages(messages)
  const body = {
    messages: system ? [{ role: 'system', content: system }, ...turns] : turns,
    stream,
  }
  if (p.kind !== 'azure' && p.model) body.model = p.model
  body[p.maxTokensField || 'max_tokens'] = opts.maxTokens || 1024
  if (opts.temperature !== undefined && !opts._noTemperature) body.temperature = opts.temperature
  // OpenRouter routes to reasoning models that otherwise spend the whole
  // token budget thinking and return no content. OpenLex budgets its own
  // thinking, so hosted reasoning is off unless a call asks for it.
  if (p.id === 'openrouter' && !opts._noReasoningParam) body.reasoning = { effort: opts.thinking === true ? 'low' : 'none' }
  if (p.id === 'openrouter') body.provider = openrouterRouting(p)
  // Token counts for the spending meter (spend.js) in the stream's last chunk.
  if (stream && (p.id === 'openai' || p.id === 'openrouter')) body.stream_options = { include_usage: true }
  if (opts.nativeTools?.tools.length) {
    body.tools = native.forOpenAI(opts.nativeTools.tools)
    body.tool_choice = 'auto'
  }
  return body
}

// Some models (OpenAI reasoning models) reject temperature; some reject a
// reasoning setting. Retry once without the parameter they name.
const isTemperatureError = (err) => err.status === 400 && /temperature/i.test(err.body || '')
const isReasoningError = (err) => err.status === 400 && /reasoning/i.test(err.body || '')
const retryOpts = (err, opts) => (isTemperatureError(err) ? { ...opts, _noTemperature: true } : isReasoningError(err) ? { ...opts, _noReasoningParam: true } : null)

async function post(p, key, body, opts) {
  const res = await fetch(endpoint(p), {
    method: 'POST',
    headers: headers(p, key, opts),
    body: JSON.stringify(body),
    signal: timeoutSignal(opts.timeoutMs || 180000, opts.signal),
  })
  if (!res.ok) throw await httpError(res, `${p.label}`)
  return res
}

/** Non-streaming completion → { content, reasoning, usage } */
async function complete(p, key, messages, opts = {}) {
  let res
  try {
    res = await post(p, key, buildBody(p, messages, opts, false), opts)
  } catch (err) {
    const again = retryOpts(err, opts)
    if (!again) throw err
    res = await post(p, key, buildBody(p, messages, again, false), opts)
  }
  const json = await res.json()
  const msg = json.choices?.[0]?.message || {}
  const call = msg.tool_calls?.[0]?.function
  return {
    // A native tool call becomes the agent's text-JSON tool call.
    content: call && opts.nativeTools ? native.asTextCall(opts.nativeTools.names, call.name, call.arguments) : (msg.content || ''),
    reasoning: msg.reasoning_content || msg.reasoning || '',
    usage: json.usage || null,
  }
}

/** Streaming completion; calls onContent/onReasoning, returns the totals. */
async function stream(p, key, messages, opts = {}) {
  let res
  try {
    res = await post(p, key, buildBody(p, messages, opts, true), opts)
  } catch (err) {
    const again = retryOpts(err, opts)
    if (!again) throw err
    res = await post(p, key, buildBody(p, messages, again, true), opts)
  }
  let content = ''
  let reasoning = ''
  let usage = null // the last chunk carries it (OpenAI with include_usage, OpenRouter, vLLM, Ollama)
  const calls = [] // native tool calls, assembled from deltas by index
  for await (const ev of sseEvents(res)) {
    if (ev.usage) usage = ev.usage
    const delta = ev.choices?.[0]?.delta || {}
    const r = delta.reasoning_content || delta.reasoning
    if (r) { reasoning += r; opts.onReasoning?.(r) }
    if (delta.content) { content += delta.content; opts.onContent?.(delta.content) }
    for (const tc of delta.tool_calls || []) {
      const i = tc.index ?? 0
      calls[i] = calls[i] || { name: '', args: '' }
      if (tc.function?.name) calls[i].name += tc.function.name
      if (tc.function?.arguments) calls[i].args += tc.function.arguments
    }
  }
  // The agent runs one tool per hop; the first call wins (prose preamble
  // is dropped — the loop treats the reply as a tool call).
  const call = calls.find((c) => c && c.name)
  if (call && opts.nativeTools) return { content: native.asTextCall(opts.nativeTools.names, call.name, call.args), reasoning, usage }
  return { content, reasoning, usage }
}

/**
 * Cheap connectivity + auth check for Settings → Test. Sends no text and
 * costs nothing where the service can say so: OpenRouter's key check
 * (GET /key), else the model list (GET /models, which also tells the
 * picker which models there are). Only when neither exists (Azure
 * deployments) one tiny "Reply with OK." call.
 */
async function test(p, key, opts = {}) {
  guard(p)
  const sessionId = opts.sessionId || 'openlex-test'
  let models = []
  if (p.kind !== 'azure' && p.baseUrl) {
    const path = p.id === 'openrouter' ? '/key' : '/models'
    const res = await fetch(`${p.baseUrl}${path}`, { headers: headers(p, key, { sessionId }), signal: timeoutSignal(20000) })
    if (res.ok) {
      let json = {}
      try { json = await res.json() } catch { /* no body */ }
      models = Array.isArray(json.data) ? json.data.map((m) => m && (m.id || m.name)).filter(Boolean).slice(0, 200) : []
      // OpenRouter's /key endpoint proves the credential on its own.
      if (path === '/key') return { ok: true, sample: null, checked: 'key', models, credential_validated: true }
      // A model list can be public (OpenCode Go answers it without a key):
      // a 200 there proves the URL, not the credential. With a key, prove it
      // on an authenticated call below; without one, say so plainly.
      if (!key) return { ok: true, sample: null, checked: 'models', models, credential_validated: false, note: 'endpoint reachable, credential not validated (no API key set)' }
    } else {
      if (res.status !== 404 && res.status !== 405) throw await httpError(res, `${p.label}`)
    }
  }
  const r = await complete(p, key, [{ role: 'user', content: 'Reply with OK.' }], { maxTokens: 16, temperature: 0, timeoutMs: 30000, sessionId })
  return { ok: true, sample: r.content.slice(0, 40), models, credential_validated: true }
}

module.exports = { complete, stream, test, buildBody, headers, openrouterRouting, isOpenRouterFreeModel, OPENROUTER_EU_HOSTS, DEFAULT_SESSION_HEADER }
