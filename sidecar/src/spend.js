"use strict"
/**
 * Spending meter and monthly cap for online AI services.
 *
 * Every cloud call adds its tokens to this month's tally, per service and
 * model and per matter, priced from prices.json (dated list prices,
 * ESTIMATES — a bill can differ). When the service reports the cost itself
 * (OpenRouter's usage.cost) that figure is used. When it reports no token
 * counts, they are estimated from the text length (4 characters a token).
 * The AI on this computer is free and never counted.
 *
 * The monthly cap (in euros) comes from openlex.json → "spending":
 *   { "cap": 50, "warnAt": 0.8 }
 * set by the lawyer here, or by the firm in its openlex.json (with
 * "lock": ["spending"] the lawyer cannot change it; when the firm file
 * cannot be read at all, check() fails closed instead of passing
 * unlimited). At warnAt (80 %) the
 * windows show a notice; at 100 % cloud calls stop with a plain message
 * (code SPEND_CAP) and the routing moves on to the AI on this computer
 * when it is a fallback.
 *
 *   record({ provider, model, matterId, usage, inChars, outChars, reservation? })  → cost (EUR)
 *   check(provider)   peek: throws SPEND_CAP when the cap is reached (never reserves)
 *   reserve(provider, { inChars, maxTokens })  → hold { amount, settle(), release() }
 *   estimate(provider, { inChars, maxTokens }) → the reserve upper bound in EUR
 *   status()          → { month, total, reserved, cap, ratio, level, firmUnreadable, byModel, byMatter, ... }
 *                       (level 'error' + firmUnreadable when the firm layer cannot be read)
 *   setCap(eur|null)
 *
 * Reserve-before-call: llm.js reserves an upper-bound estimate before a
 * cloud call is sent (input: request chars x 1 token per char — no
 * tokenizer emits more tokens than there are characters; output: the
 * call's maxTokens), priced via priceFor. The hold counts toward the cap
 * for every other caller until record() settles it with the actual cost
 * (or release() drops it on failure/abort). With token-priced usage at or
 * under the estimate, the month tally therefore stays within cap + the
 * largest single reserve: a call is admitted only while the effective
 * total (recorded + holds) is below the cap, and settling swaps a hold of
 * at most the estimate for an actual of at most the estimate. NOT covered:
 * providers that report their own cost (usage.cost, e.g. OpenRouter) —
 * settle still applies the reported figure, which can exceed the reserve
 * by the excess; likewise provider-side input the message chars do not
 * count (tool definitions, redaction placeholders that expand the text
 * after reserving) or completion tokens beyond maxTokens (reasoning).
 */

const fs = require('fs')
const path = require('path')
const { DATA_DIR } = require('./config')

const DIR = path.join(DATA_DIR, 'spend')
const USER_PRICES = path.join(DATA_DIR, 'prices.json')
const BUILTIN = require('./prices.json')

const month = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
const fileFor = (m) => path.join(DIR, `${m}.json`)
const round2 = (n) => Math.round(n * 100) / 100

/**
 * Price entries from openlex.json → "prices" (firm and/or user layer), the
 * same map the batch estimate reads:
 *   { "<model regex>": { "input": 3, "output": 15, "currency": "USD", "provider"?: "bedrock" } }
 * ("in"/"out" are accepted for input/output). Optional "usdToEur": <number>.
 * These are tried before the user's prices.json and the built-in list.
 */
function harnessPrices() {
  let cfg = {}
  try { cfg = require('./harness').load().prices || {} } catch { cfg = {} }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { models: [], usdToEur: null }
  const models = []
  for (const [match, p] of Object.entries(cfg)) {
    if (match === 'usdToEur' || !p || typeof p !== 'object' || Array.isArray(p)) continue
    const inP = Number(p.input ?? p.in)
    const outP = Number(p.output ?? p.out)
    if (!Number.isFinite(inP) || !Number.isFinite(outP) || inP < 0 || outP < 0) continue
    try { new RegExp(match, 'i') } catch { continue }
    models.push({ match, ...(typeof p.provider === 'string' ? { provider: p.provider } : {}), in: inP, out: outP, currency: String(p.currency || 'USD').toUpperCase(), source: 'openlex.json' })
  }
  const rate = typeof cfg.usdToEur === 'number' && cfg.usdToEur > 0 ? cfg.usdToEur : null
  return { models, usdToEur: rate }
}

function prices() {
  let user = null
  try { user = JSON.parse(fs.readFileSync(USER_PRICES, 'utf8')) } catch { user = null }
  const firm = harnessPrices()
  const models = [...firm.models, ...(Array.isArray(user?.models) ? user.models : []), ...BUILTIN.models]
  let usdToEur = BUILTIN.usdToEur
  if (user && typeof user.usdToEur === 'number') usdToEur = user.usdToEur
  if (firm.usdToEur) usdToEur = firm.usdToEur
  return { ...BUILTIN, usdToEur, models, default: user?.default || BUILTIN.default, custom: !!user || firm.models.length > 0 || !!firm.usdToEur }
}

/** The price entry for a model (first match; the default when none). */
function priceFor(provider, model) {
  const table = prices()
  const name = String(model || '')
  const hit = table.models.find((e) => {
    if (e.provider && e.provider !== provider) return false
    try { return new RegExp(e.match, 'i').test(name) } catch { return false }
  })
  return { ...(hit || table.default), known: !!hit, usdToEur: table.usdToEur }
}

const toEur = (amount, currency, rate) => (String(currency || 'EUR').toUpperCase() === 'USD' ? amount * rate : amount)

/**
 * Token counts from any provider's usage object, or null. Cache reads /
 * writes are surfaced separately (providers name them differently) so the
 * meter can show what prompt caching saved; they never enter the cost
 * math, which stays priced on plain in/out tokens.
 */
function tokens(usage) {
  if (!usage || typeof usage !== 'object') return null
  const inT = usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens ?? usage.promptTokenCount
  const outT = usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens ?? usage.candidatesTokenCount
  if (inT == null && outT == null) return null
  const cacheRead = usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? usage.cacheWriteInputTokens ?? 0
  return { in: Number(inT) || 0, out: Number(outT) || 0, cacheRead: Number(cacheRead) || 0, cacheWrite: Number(cacheWrite) || 0 }
}

/**
 * Read one month's ledger, distinguishing ABSENT from CORRUPT (item 47
 * pattern): a missing file is the normal first-run state and yields an
 * empty ledger; a file that exists but does not parse as a ledger yields
 * an error, because a damaged ledger must never read as zero spend.
 */
function read(m = month()) {
  let raw
  try { raw = fs.readFileSync(fileFor(m), 'utf8') } catch (err) {
    return { data: null, error: err && err.code === 'ENOENT' ? null : err }
  }
  try {
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not a JSON object')
    if (j.byModel != null && (typeof j.byModel !== 'object' || Array.isArray(j.byModel))) throw new Error('byModel is not an object')
    if (j.byMatter != null && (typeof j.byMatter !== 'object' || Array.isArray(j.byMatter))) throw new Error('byMatter is not an object')
    return { data: { month: m, byModel: j.byModel || {}, byMatter: j.byMatter || {} }, error: null }
  } catch (err) { return { data: null, error: err } }
}

function load(m = month()) {
  const { data } = read(m)
  return data || { month: m, byModel: {}, byMatter: {} }
}

/** Keep a damaged ledger beside its own name; its bytes are never overwritten. */
function keepDamaged(file) {
  let aside = `${file}.corrupt`
  for (let i = 2; fs.existsSync(aside); i++) aside = `${file}.corrupt-${i}`
  fs.renameSync(file, aside)
  return aside
}

/** Write the ledger atomically (temp file, flush to disk, rename). */
function save(data) {
  fs.mkdirSync(DIR, { recursive: true })
  const file = fileFor(data.month)
  if (read(data.month).error) keepDamaged(file)
  const tmp = `${file}.tmp-${process.pid}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2))
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

/** The refusal for an unreadable ledger, coded like a reached cap so callers route to the local AI. */
function ledgerError() {
  const { error } = read()
  if (!error) return null
  const e = new Error(`This month's spending record cannot be read (${fileFor(month())}), so the monthly limit for online AI cannot be checked. Move the damaged file aside, or use the AI on this computer (/model local).`)
  e.code = 'SPEND_CAP'
  return e
}

const totalOf = (data) => round2(Object.values(data.byModel).reduce((n, x) => n + (x.cost || 0), 0))
const rawTotalOf = (data) => Object.values(data.byModel).reduce((n, x) => n + (x.cost || 0), 0)
const round6 = (n) => Math.round(n * 1e6) / 1e6

// Holds taken by reserve() and not yet settled/released (in this process).
// A hold counts toward the cap for every other caller — peek, reserve and
// status — until record() settles it or release() drops it.
const outstanding = new Set()
const outstandingTotal = () => round6([...outstanding].reduce((n, h) => n + (h.amount || 0), 0))
const effectiveTotal = () => round6(rawTotalOf(load()) + outstandingTotal())

/** Add one cloud call. Returns its cost in euros. Settles `reservation` when given. */
function record({ provider, model = null, matterId = null, usage = null, inChars = 0, outChars = 0, local = false, at = new Date(), reservation = null } = {}) {
  if (reservation && typeof reservation.settle === 'function') reservation.settle()
  if (local || !provider) return 0
  const t = tokens(usage)
  const counted = t || { in: Math.ceil((inChars || 0) / 4), out: Math.ceil((outChars || 0) / 4) }
  const price = priceFor(provider, model)
  let cost
  let reported = false
  if (usage && typeof usage.cost === 'number' && usage.cost >= 0) {
    cost = toEur(usage.cost, 'USD', price.usdToEur) // OpenRouter reports credits in US dollars
    reported = true
  } else {
    cost = toEur((counted.in * price.in + counted.out * price.out) / 1e6, price.currency, price.usdToEur)
  }
  const data = load(month(at))
  const key = `${provider}|${model || ''}`
  const row = data.byModel[key] || { provider, model, calls: 0, inTokens: 0, outTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, estimatedTokens: false, priceKnown: true, reported: false }
  row.calls++
  row.inTokens += counted.in
  row.outTokens += counted.out
  row.cacheReadTokens = (row.cacheReadTokens || 0) + (t ? t.cacheRead : 0)
  row.cacheWriteTokens = (row.cacheWriteTokens || 0) + (t ? t.cacheWrite : 0)
  row.cost = Math.round((row.cost + cost) * 1e6) / 1e6
  if (!t) row.estimatedTokens = true
  if (!price.known && !reported) row.priceKnown = false
  if (reported) row.reported = true
  data.byModel[key] = row
  const mk = matterId || ''
  data.byMatter[mk] = Math.round(((data.byMatter[mk] || 0) + cost) * 1e6) / 1e6
  save(data)
  return cost
}

function settings() {
  let cfg = {}
  let locked = false
  let firmUnreadable = false
  try {
    const harness = require('./harness')
    const h = harness.load()
    cfg = h.spending || {}
    locked = (h.locked || []).includes('spending')
    // The firm layer's parse error (not a legitimate lock): the cap and
    // its lock state are unknown, so check() must fail closed. An absent
    // firm file has error=null and does not count.
    firmUnreadable = !!harness.layers().firm.error
  } catch { cfg = {} }
  const cap = typeof cfg.cap === 'number' && cfg.cap > 0 ? cfg.cap : null
  const warnAt = typeof cfg.warnAt === 'number' && cfg.warnAt > 0 && cfg.warnAt < 1 ? cfg.warnAt : 0.8
  return { cap, warnAt, locked, firmUnreadable }
}

/** This month in numbers, for the meter and its details. */
function status() {
  const { data: ledger, error: ledgerErr } = read()
  const data = ledger || { month: month(), byModel: {}, byMatter: {} }
  const { cap, warnAt, locked, firmUnreadable } = settings()
  const total = totalOf(data)
  const ratio = cap ? total / cap : 0
  const table = prices()
  return {
    month: data.month,
    currency: 'EUR',
    total,
    reserved: round2(outstandingTotal()),
    cap,
    warnAt,
    locked,
    // Item59: an unreadable firm layer means the cap is UNKNOWN, so the
    // meter must not say ok/unlimited while check() fails closed.
    firmUnreadable,
    // A damaged ledger is reported, never shown as a fresh month with 0 spend.
    ...(ledgerErr ? { unreadable: true, ledgerError: ledgerErr.message } : {}),
    ratio: round2(ratio),
    level: firmUnreadable || ledgerErr ? 'error' : cap && ratio >= 1 ? 'stop' : cap && ratio >= warnAt ? 'warn' : 'ok',
    byModel: Object.values(data.byModel).map((x) => ({ ...x, cost: round2(x.cost) })).sort((a, b) => b.cost - a.cost),
    byMatter: Object.entries(data.byMatter).map(([matterId, cost]) => ({ matterId: matterId || null, cost: round2(cost) })).sort((a, b) => b.cost - a.cost),
    estimates: { note: table.note, usdToEur: table.usdToEur, asOf: table.usdToEurAsOf, custom: table.custom },
  }
}

function capError(cap, total) {
  const e = new Error(`This month's limit for online AI (€${cap.toFixed(2)}) is reached: €${total.toFixed(2)} so far. Use the AI on this computer (/model local), or raise the limit.`)
  e.code = 'SPEND_CAP'
  return e
}

/** Peek before a cloud call: stop when this month's cap is reached. Never reserves. */
function check(provider) {
  if (!provider || provider.local) return
  const bad = ledgerError()
  if (bad) throw bad
  const { cap, firmUnreadable } = settings()
  if (firmUnreadable) {
    // Fail closed (item 47): with the firm layer unreadable the firm cap
    // and its lock are unknown, so an unlimited pass would silently drop
    // the firm's limit. Coded SPEND_CAP so callers route to the local AI
    // exactly as for a reached cap; the message names the real cause.
    const e = new Error('The firm\'s configuration (openlex.json) cannot be read, so the monthly limit for online AI cannot be checked. Fix the firm configuration file, or use the AI on this computer (/model local).')
    e.code = 'SPEND_CAP'
    throw e
  }
  if (!cap) return
  const total = effectiveTotal()
  if (total >= cap) throw capError(cap, total)
}

const providerParts = (provider, o = {}) => ({
  id: typeof provider === 'string' ? provider : provider?.id || null,
  local: !!provider && typeof provider === 'object' && !!provider.local,
  model: o.model ?? (typeof provider === 'object' && provider ? provider.model : null) ?? null,
})

/**
 * The reserve upper bound in euros for one call: input tokens at most the
 * request char count (1 token per char), output tokens at most the call's
 * maxTokens, priced via priceFor. Local calls cost nothing.
 */
function estimate(provider, { inChars = 0, maxTokens = 0, model } = {}) {
  const p = providerParts(provider, { model })
  if (!p.id || p.local) return 0
  const price = priceFor(p.id, p.model)
  const inTok = Math.max(0, Number(inChars) || 0)
  const outTok = Math.max(0, Number(maxTokens) || 0)
  return round6(toEur((inTok * price.in + outTok * price.out) / 1e6, price.currency, price.usdToEur))
}

/**
 * Hold the estimated cost of one cloud call against the cap BEFORE it is
 * sent. Returns a handle: record() settles it with the actual cost,
 * release() drops it when the call never lands (failure, abort). Throws
 * SPEND_CAP when the effective total (recorded + outstanding holds)
 * already reaches the cap. With no cap — or for the local AI — the handle
 * carries the estimate but holds nothing and never throws.
 */
function reserve(provider, opts = {}) {
  const amount = estimate(provider, opts)
  const p = providerParts(provider, opts)
  let done = false
  const finish = () => { if (!done) { done = true; outstanding.delete(handle) } }
  const handle = { amount, settle: finish, release: finish }
  if (!p.id || p.local) return handle
  const bad = ledgerError()
  if (bad) throw bad
  const { cap, firmUnreadable } = settings()
  if (firmUnreadable) {
    // Fail closed (item 47): with the firm layer unreadable the firm cap
    // and its lock are unknown, so reserve must refuse like check().
    const e = new Error('The firm\'s configuration (openlex.json) cannot be read, so the monthly limit for online AI cannot be checked. Fix the firm configuration file, or use the AI on this computer (/model local).')
    e.code = 'SPEND_CAP'
    throw e
  }
  if (!cap) return handle
  const total = effectiveTotal()
  if (total >= cap) throw capError(cap, total)
  outstanding.add(handle)
  return handle
}

/** The lawyer's own cap (euros; null removes it). Refused when the firm locked it. */
function setCap(cap) {
  const harness = require('./harness')
  if (cap !== null && !(typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && cap <= 1e6)) throw new Error('the limit must be an amount in euros, more than 0')
  const cur = harness.layers().user.data?.spending || {}
  const next = { ...cur }
  if (cap === null) delete next.cap
  else next.cap = round2(cap)
  harness.setUserSection('spending', Object.keys(next).length ? next : null)
  return status()
}

module.exports = { record, check, reserve, estimate, status, setCap, priceFor, tokens, month, DIR }
