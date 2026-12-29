"use strict"
/**
 * Provider settings (~/.lexvault/providers.json): which provider/model is
 * active plus per-provider overrides (baseUrl, model, ctx, local flag for
 * custom endpoints). API keys are NEVER stored here — see secrets.js.
 */

const fs = require('fs')
const net = require('net')
const path = require('path')
const { DATA_DIR, LLM_BASE } = require('../config')
const { PROVIDERS, getProvider } = require('./catalog')
const { assertPublicLiteralUrl, linkLocalIp, isMetadataHost, hasUserinfo, privateIp } = require('../web/guard')

const SETTINGS_PATH = path.join(DATA_DIR, 'providers.json')

const DEFAULTS = { active: 'local', overrides: {} }

/**
 * Read the saved settings, distinguishing ABSENT from CORRUPT (item 47):
 * a missing file (ENOENT) is the normal first-run state and yields the
 * defaults; a file that exists but does not parse (or is not a JSON
 * object) yields an error. Reads keep falling back to the defaults —
 * only update() refuses, so a corrupt read can never silently overwrite
 * the saved overrides.
 */
function readSaved() {
  let raw
  try { raw = fs.readFileSync(SETTINGS_PATH, 'utf8') } catch (err) {
    return err && err.code === 'ENOENT' ? { saved: null, error: null } : { saved: null, error: err }
  }
  try {
    const saved = JSON.parse(raw)
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('must be a JSON object')
    return { saved, error: null }
  } catch (err) {
    return { saved: null, error: err }
  }
}

function fromSaved(saved) {
  if (!saved) return { ...DEFAULTS, overrides: {} }
  return {
    active: PROVIDERS[saved.active] ? saved.active : DEFAULTS.active,
    overrides: saved.overrides && typeof saved.overrides === 'object' ? saved.overrides : {},
  }
}

function load() {
  const { saved, error } = readSaved()
  const out = fromSaved(saved)
  // Item62: a corrupt providers.json keeps the defaults fallback (routing
  // never crashes) but surfaces `unreadable: true` instead of looking like
  // a fresh install — the saved config's loss was otherwise invisible
  // until update() refused. Absent/valid reads carry no flag key, and
  // update() builds from fromSaved() so the flag is never persisted.
  if (error) out.unreadable = true
  return out
}

function save(next) {
  const dir = path.dirname(SETTINGS_PATH)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* best-effort: tighten existing dir */ }
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, SETTINGS_PATH)
  try { fs.chmodSync(SETTINGS_PATH, 0o600) } catch { /* best-effort */ }
  return next
}

const OVERRIDE_FIELDS = ['baseUrl', 'model', 'ctx', 'local', 'apiVersion', 'nativeTools', 'region', 'project', 'plan', 'euProviders', 'controlUrl', 'sessionHeader']
// The model old builds saved as OpenRouter's default. It has no endpoint on
// the strict EU host list, so OpenRouter fails it with 404 "No allowed
// providers"; resolve() falls back to the current default while EU-only
// routing is on.
const LEGACY_OPENROUTER_MODELS = new Set(['qwen/qwen3.5-9b'])
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

function hostOf(raw) {
  try { return new URL(String(raw)).hostname.toLowerCase() } catch { return null }
}

// Documented cloud variants that encode the firm's own resource or region.
const CLOUD_HOST_PATTERNS = {
  azure: /^[a-z0-9][a-z0-9-]*\.openai\.azure\.com$/,
  bedrock: /^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/,
  vertex: /^[a-z0-9-]*aiplatform\.googleapis\.com$/,
}

function declaredHosts(base) {
  const hosts = new Set()
  for (const key of ['baseUrl', 'euBaseUrl']) if (base[key]) hosts.add(hostOf(base[key]))
  return hosts
}

/** The region a host itself proves, or null when it proves none. */
function regionFromHost(pid, host) {
  if (pid === 'openrouter') return host === 'eu.openrouter.ai' ? 'eu' : null
  if (pid === 'bedrock') { const m = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/.exec(host || ''); return m ? m[1] : null }
  if (pid === 'vertex') { const m = /^([a-z0-9-]+)-aiplatform\.googleapis\.com$/.exec(host || ''); return m ? m[1] : null }
  return null
}

/**
 * Strict default-deny for the host that will actually receive the request:
 * a local provider must be loopback, a cloud provider must use a host the
 * catalog declares (or a documented pattern), and an override must never
 * keep a static region it cannot prove.
 */
function assertEndpoint(pid, out, base) {
  const host = out.baseUrl ? hostOf(out.baseUrl) : null
  if (out.local === true) {
    if (!host || !LOOPBACK.has(host)) {
      // custom+local may use a private LAN address (PR 166-G1), but never a
      // public/remote host and never link-local/metadata. local-server is
      // loopback-only (it runs on this computer).
      if (pid === 'custom' && host && net.isIP(host) && privateIp(host) && !linkLocalIp(host) && !LOOPBACK.has(host)) {
        // private LAN is allowed for custom declared local
      } else {
        throw new Error(`${pid} is marked local but resolves to ${host || out.baseUrl || 'no address'}; a local AI program must use 127.0.0.1, localhost or ::1`)
      }
    }
    return
  }
  if (!out.baseUrl) return
  // A loopback endpoint cannot leave this machine: tests and local proxies may
  // point any provider at one, and the catalog region stays the intended one.
  if (host && LOOPBACK.has(host)) return
  if (pid === 'custom') return // custom without local: a server the firm names itself
  if (declaredHosts(base).has(host)) return
  const pattern = CLOUD_HOST_PATTERNS[pid]
  if (pattern && pattern.test(host)) {
    out.region = regionFromHost(pid, host)
    return
  }
  throw new Error(`${pid} endpoint ${host} is not a declared host; refusing to send data or credentials there`)
}

// Test-only seam (mirrors web/guard._setTransportForTest): the suite's
// fake provider servers listen on 127.0.0.1, which the hosted-provider
// rule below rightly refuses. Never set outside tests.
let allowPrivateBaseUrlForTest = false
function _setAllowPrivateBaseUrlForTest(on) { allowPrivateBaseUrlForTest = !!on }

// EU member-state AWS regions (no London eu-west-2, no Zurich eu-central-2).
const BEDROCK_EU = ['eu-central-1', 'eu-west-1', 'eu-west-3', 'eu-north-1', 'eu-south-1', 'eu-south-2']

/**
 * Why this baseUrl breaks the provider rules, or null when it passes
 * (item 166-G1; web/guard holds the address rules). A custom endpoint
 * the firm declares local may sit on the LAN or loopback, but never on
 * a link-local/metadata address; local-server is loopback-only; every
 * other provider must name a public host. Throws only on garbage the
 * URL parser cannot parse, as before.
 */
function baseUrlProblem(provider, rawUrl, declaredLocal) {
  const u = new URL(String(rawUrl)) // throws on garbage
  if (!['http:', 'https:'].includes(u.protocol)) return 'baseUrl must be http(s)'
  if (u.username || u.password || hasUserinfo(rawUrl)) return 'baseUrl must not contain userinfo'
  if (provider === 'local-server') {
    // An AI program "on this computer" must really be on this computer.
    return LOOPBACK.has(u.hostname) ? null : 'an AI program on this computer must use a 127.0.0.1 or localhost address'
  }
  if (declaredLocal) {
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
    if (isMetadataHost(host) || host.endsWith('.internal') || host === 'fd00:ec2::254' || host === '100.100.100.200' || (net.isIP(host) && linkLocalIp(host))) {
      return 'a local custom endpoint must not use a link-local or metadata address'
    }
    return null
  }
  if (allowPrivateBaseUrlForTest) return null
  try { assertPublicLiteralUrl(rawUrl) } catch (err) { return `baseUrl must be a public http(s) URL (${err.message})` }
  return null
}

/** Set the active provider and/or merge overrides for one provider. Refused (file untouched) while providers.json exists but cannot be read. */
function update({ active, provider, overrides } = {}) {
  const { saved, error } = readSaved()
  if (error) throw new Error(`providers.json cannot be read; fix it first (${error.message})`)
  const cur = fromSaved(saved)
  if (active !== undefined) {
    getProvider(active) // throws on unknown
    cur.active = active
  }
  if (provider && overrides) {
    getProvider(provider)
    const clean = {}
    for (const k of OVERRIDE_FIELDS) if (overrides[k] !== undefined) clean[k] = overrides[k]
    // The baseUrl carries the provider API key, so a private/metadata
    // target would leak it. A custom endpoint the firm declares local
    // (this update, or a previously saved `local: true`) may sit on the
    // LAN or loopback; every other non-local-server provider must name
    // a public host. A previously saved address is re-checked whenever
    // this provider is next saved without a new one, so an address
    // stored before these rules existed cannot ride along forever.
    const declaredLocal = provider === 'custom' && (clean.local !== undefined ? !!clean.local : !!cur.overrides[provider]?.local)
    if (clean.baseUrl !== undefined && clean.baseUrl !== null) {
      const problem = baseUrlProblem(provider, clean.baseUrl, declaredLocal)
      if (problem) throw new Error(problem)
      clean.baseUrl = clean.baseUrl.replace(/\/+$/, '')
    } else if (cur.overrides[provider]?.baseUrl) {
      const problem = baseUrlProblem(provider, cur.overrides[provider].baseUrl, declaredLocal)
      if (problem) throw new Error(`saved baseUrl is no longer accepted (${problem}); re-enter the provider address`)
    }
    // Session header name for OpenAI-compatible gateways (OpenCode Go needs
    // x-opencode-session); empty disables it.
    if (clean.sessionHeader !== undefined) {
      if (clean.sessionHeader === null || clean.sessionHeader === '') clean.sessionHeader = ''
      else if (!/^[A-Za-z0-9-]{1,64}$/.test(String(clean.sessionHeader))) throw new Error('sessionHeader must be a header name (letters, digits, dash) or empty')
      else clean.sessionHeader = String(clean.sessionHeader)
    }
    // Bedrock: called from an EU member region only, so the "eu." profile
    // stays in EU regions (London or Zurich would add themselves).
    if (provider === 'bedrock' && clean.region !== undefined && clean.region !== null && !BEDROCK_EU.includes(String(clean.region))) {
      throw new Error(`AWS Bedrock must be called from an EU region (eu-central-1 Frankfurt recommended), not ${clean.region}`)
    }
    if (clean.controlUrl !== undefined) {
      if (provider !== 'bedrock') delete clean.controlUrl
      else if (clean.controlUrl !== null) {
        const c = new URL(clean.controlUrl)
        if (c.protocol !== 'https:' && !LOOPBACK.has(c.hostname)) throw new Error('controlUrl must be https')
        clean.controlUrl = clean.controlUrl.replace(/\/+$/, '')
      }
    }
    // OpenRouter: the firm's plan decides the gateway (Business: EU).
    if (clean.plan !== undefined) {
      if (provider !== 'openrouter') delete clean.plan
      else if (!['standard', 'business'].includes(clean.plan)) throw new Error('plan must be standard or business')
    }
    if (clean.euProviders !== undefined) {
      if (provider !== 'openrouter') delete clean.euProviders
      else clean.euProviders = !!clean.euProviders
    }
    if (clean.ctx !== undefined) clean.ctx = Math.max(2048, parseInt(clean.ctx, 10) || 0)
    // Only custom endpoints may declare themselves local; a hosted API is
    // never local no matter what the settings file says.
    if (clean.local !== undefined) {
      if (provider !== 'custom') delete clean.local
      else clean.local = !!clean.local
    }
    cur.overrides[provider] = { ...(cur.overrides[provider] || {}), ...clean }
  }
  return save(cur)
}

/** Resolved descriptor for a provider: catalog defaults + user overrides. */
function resolve(id) {
  const { active, overrides } = load()
  const pid = id || active
  const base = getProvider(pid)
  const out = { ...base, ...(overrides[pid] || {}), id: pid }
  if (pid === 'openrouter') {
    // Business plan: the EU gateway (decrypted and routed in the EU, fails
    // closed). Standard plan: the US gateway, no region (an "EU only" rule
    // blocks it, which is right: requests pass through the US).
    out.plan = out.plan === 'business' ? 'business' : 'standard'
    if (out.plan === 'business') {
      if (!overrides[pid]?.baseUrl) out.baseUrl = base.euBaseUrl
    }
    // The region is the one the endpoint proves, not the plan's default:
    // an overridden baseUrl must not stay audited as 'eu'.
    out.region = hostOf(out.baseUrl) === hostOf(base.euBaseUrl) ? 'eu' : null
    out.euProviders = out.euProviders !== false
    if (out.euProviders && LEGACY_OPENROUTER_MODELS.has(String(out.model || '').toLowerCase())) out.model = base.defaultModel
  }
  if (pid === 'local') out.baseUrl = LLM_BASE
  assertEndpoint(pid, out, base)
  return out
}

module.exports = { load, update, resolve, SETTINGS_PATH, BEDROCK_EU, _setAllowPrivateBaseUrlForTest }
