"use strict"
/**
 * One truthful readiness verdict for the plain CLI (F-36), shared by
 * `openlex status`, `openlex providers` and `openlex test`:
 *
 *   ready  =  the engine's one health object (model.health on /api/status,
 *             built by local_models.js — the same object the app chip and
 *             Diagnose read) says the selected model answers
 *             AND the real probe behind `openlex test`
 *             (POST /api/providers/test) passes.
 *
 * A failing probe always wins: status must never say "ready" while test
 * fails. On older engines without model.health the probe alone decides —
 * `model.loaded` by itself is config-only for some providers (it never
 * contacted the service) and must not claim readiness on its own when a
 * probe ran.
 *
 * Also here: the CLI's language resolution (app setting first, German by
 * default — F-36) and the strict-ASCII output guard behind --ascii.
 */

function healthReadyOf(health) {
  if (!health || typeof health !== 'object') return null
  if (health.state === 'ready') return true
  if (health.state === 'remote') return health.reachable === true
  if (health.state === 'installed-not-running' || health.state === 'not-installed') return false
  return typeof health.reachable === 'boolean' ? health.reachable : null
}

function localizedReason(reason) {
  if (typeof reason === 'string') return { en: reason, de: reason }
  if (reason && typeof reason === 'object') {
    return { en: reason.en || reason.de || '', de: reason.de || reason.en || '' }
  }
  return null
}

/**
 * The verdict from the health object, the legacy loaded flag and the probe
 * result ({ok, error} from POST /api/providers/test, or null when no probe
 * ran). Returns {ready, state, reasonCode, reason:{en,de}}.
 */
function assessReadiness({ health, loaded, error, probe } = {}) {
  const healthState = health && typeof health === 'object' ? health.state || null : null
  const probeOk = probe ? probe.ok === true : null
  const probeError = probe && probe.ok !== true ? probe.error || null : null
  const hReady = healthReadyOf(health)

  let ready
  if (probeError) ready = false
  else if (hReady !== null && probeOk !== null) ready = hReady && probeOk
  else if (hReady !== null) ready = hReady
  else if (probeOk !== null) ready = probeOk
  else ready = loaded === true && !error

  if (ready) return { ready: true, state: healthState, reasonCode: 'ok', reason: { en: 'ready', de: 'bereit' } }
  // The probe's own words first: they name the concrete failure (and are
  // the same words `openlex test` printed), in whichever language the
  // engine produced them.
  if (probeError) return { ready: false, state: healthState, reasonCode: 'probe-failed', reason: { en: String(probeError), de: String(probeError) } }
  // Probe said not-ok but gave no message: never surface a health "ready"
  // reason for a not-ready verdict.
  if (probeOk === false) {
    const fromHealth = localizedReason(health && health.reason)
    const healthSaysReady = fromHealth && (fromHealth.en === 'ready' || fromHealth.de === 'bereit')
    if (fromHealth && (fromHealth.en || fromHealth.de) && !healthSaysReady) {
      return { ready: false, state: healthState, reasonCode: health.reasonCode || 'not-ready', reason: fromHealth }
    }
    if (error) return { ready: false, state: healthState, reasonCode: 'model-error', reason: { en: String(error), de: String(error) } }
    return { ready: false, state: healthState, reasonCode: 'probe-failed', reason: { en: 'not ready', de: 'nicht bereit' } }
  }
  // No probe result: prefer a precise model error, then the health reason.
  if (error) return { ready: false, state: healthState, reasonCode: 'model-error', reason: { en: String(error), de: String(error) } }
  const fromHealth = localizedReason(health && health.reason)
  if (fromHealth && (fromHealth.en || fromHealth.de)) {
    return { ready: false, state: healthState, reasonCode: health.reasonCode || 'not-ready', reason: fromHealth }
  }
  return { ready: false, state: healthState, reasonCode: 'unknown', reason: { en: 'not ready', de: 'nicht bereit' } }
}

/** 'de' | 'en' | null from a language value ('de', 'de_DE.UTF-8', 'en-US', …). */
function normLang(value) {
  const s = String(value || '').trim().toLowerCase()
  if (s === 'de' || s.startsWith('de-') || s.startsWith('de_')) return 'de'
  if (s === 'en' || s.startsWith('en-') || s.startsWith('en_')) return 'en'
  return null
}

/**
 * The CLI's language: explicit flag (--lang) wins, then OPENLEX_LANG, then
 * the app's UI language setting (agent-config uiLang, via the engine),
 * then the system locale. German is the default when nothing else says
 * otherwise (the app's audience; F-36 asked for DE default).
 */
function resolveLanguage({ flag, envLang, uiLang, locale } = {}) {
  return normLang(flag) || normLang(envLang) || normLang(uiLang) || normLang(locale) || 'de'
}

// Plain-ASCII replacements (the same symbols the terminal app uses in
// ASCII mode, plus the marks the plain CLI itself used to print).
const ASCII_MAP = {
  '—': '-', '–': '-', '―': '-', '…': '...', '·': '|', '•': '-', '→': '->', '←': '<-',
  '↑': '^', '↓': 'v', '✓': '+', '✗': 'x', '▸': '>', '›': '>', '▾': 'v', '─': '-', '│': '|',
  '█': '#', '░': '-', '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '«': '"', '»': '"',
  '×': 'x', '§': 'para.', '€': 'EUR ',
  'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'Ä': 'Ae', 'Ö': 'Oe', 'Ü': 'Ue', 'ß': 'ss',
}

/** A string with every non-ASCII character replaced by a plain-ASCII stand-in. */
function asciiSafe(s) {
  let out = ''
  for (const ch of String(s ?? '')) {
    if (ch.codePointAt(0) < 128) { out += ch; continue }
    if (ASCII_MAP[ch]) { out += ASCII_MAP[ch]; continue }
    const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    out += stripped && /^[\x20-\x7e]*$/.test(stripped) ? stripped : '?'
  }
  return out
}

/** JSON-safe ASCII: escape non-ASCII as \uXXXX so structure stays valid. */
function asciiSafeJson(s) {
  let out = ''
  for (const ch of String(s ?? '')) {
    const cp = ch.codePointAt(0)
    if (cp < 128) { out += ch; continue }
    if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`
    else {
      // surrogate pair for JSON
      const hi = Math.floor((cp - 0x10000) / 0x400) + 0xd800
      const lo = ((cp - 0x10000) % 0x400) + 0xdc00
      out += `\\u${hi.toString(16).padStart(4, '0')}\\u${lo.toString(16).padStart(4, '0')}`
    }
  }
  return out
}

let guarded = false

/** Route stdout/stderr through ASCII sanitization (--ascii guard; once only).
 *  json=true uses JSON-safe \uXXXX escaping so --json payloads stay valid. */
function guardAsciiStreams({ json = false } = {}) {
  if (guarded) return
  guarded = true
  const safe = json ? asciiSafeJson : asciiSafe
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream)
    stream.write = (chunk, ...rest) => {
      if (typeof chunk === 'string') return orig(safe(chunk), ...rest)
      if (chunk instanceof Uint8Array) return orig(safe(Buffer.from(chunk).toString('utf8')), ...rest)
      return orig(chunk, ...rest)
    }
  }
}

module.exports = { assessReadiness, healthReadyOf, resolveLanguage, asciiSafe, guardAsciiStreams }
