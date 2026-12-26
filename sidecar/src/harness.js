"use strict"
/**
 * Harness configuration — one map of how OpenLex works, customizable at
 * every turn, in layers (later layers win, section by section):
 *
 *   1. built-in defaults (this file)
 *   2. the firm:  <workspace>/openlex.json   (shared, version it like playbooks)
 *   3. the user:  <data dir>/openlex.json
 *
 * The firm can lock sections ("lock": ["routes", "hooks"]); a locked
 * section ignores the user layer. Sections:
 *
 *   routes   which model handles which role (routing.js)
 *   hooks    checks and actions at the harness's decision points (hooks.js)
 *   agents   named agent profiles: instructions, tools, routes, budgets (agents.js)
 *   features switch whole features on or off
 *   sources  the firm's own data and subscriptions as searchable sources (sources.js)
 *   models   model profiles: thinking, tool protocol, temperature, context, extra instructions (models.js)
 *   prompts  the prompt roadmap: change or add instruction blocks and when they are injected (prompts.js)
 *   permissions  what the agent may do without asking: allow / ask / deny patterns (permissions.js)
 *   spending the monthly limit for online AI in euros: { cap, warnAt } (spend.js)
 *   judge    the second pass that checks answers: { answers: true } (judge.js; on by default)
 *   panel    agents working together: { concurrency: 3, rounds: 2 } (panel.js)
 *   redaction the redaction check before online AI: { check: true, terms: [], patterns: [] }
 *            (redaction_check.js; a firm locks it with "lock": ["redaction"])
 *   decide   decision models (Phase 9): which tasks use one (all off until a model
 *            exists), thresholds per task, GOWA runtime settings (decide_tasks.js, gowa.js):
 *            { tasks: { redaction, injection, clause_type, relevance, routing, claim_support },
 *              thresholds: { <task>: 0.9 }, gowa: { threads, idleMinutes, batch, source } }
 *   prices   the firm's own prices per million tokens for the spending meter and
 *            the batch estimate: { "<model regex>": { input, output, currency } } (spend.js)
 *
 * Files are re-read when their content changes, so edits apply without a
 * restart. Invalid JSON never takes the engine down: that layer is
 * skipped and reported by errors(). One exception, fail-closed: when the
 * FIRM layer cannot be read, the gated sections (redaction, spending —
 * the ones whose firm lock protects client data and the monthly limit)
 * are treated as locked, because the lock list itself is unknown
 * (backlog item 47). Writes to the user layer are refused while either
 * layer is unreadable, so a corrupt read can never overwrite the file.
 */

const fs = require('fs')
const path = require('path')
const { DATA_DIR } = require('./config')

const USER_PATH = path.join(DATA_DIR, 'openlex.json')
const SECTIONS = ['routes', 'hooks', 'agents', 'features', 'sources', 'models', 'prompts', 'permissions', 'spending', 'judge', 'panel', 'prices', 'redaction', 'decide']
// Sections treated as firm-locked when the firm layer cannot be read
// (its own "lock" list is unknown then): the redaction check and the
// spending cap. Absent firm file is NOT an error and locks nothing.
const FAIL_CLOSED_ON_FIRM_ERROR = ['redaction', 'spending']

const DEFAULTS = {
  routes: { roles: {}, rules: [], fallback: [] },
  hooks: {},
  agents: {},
  sources: {},
  models: {},
  prompts: {},
  permissions: { allow: [], ask: [], deny: [] },
  spending: { cap: null, warnAt: 0.8 },
  judge: { answers: true },
  panel: { concurrency: 3, rounds: 2 },
  prices: {},
  redaction: { check: true, terms: [], patterns: [] },
  // Decision-model tasks are off until a model exists and someone switches them on.
  decide: { tasks: { redaction: false, injection: false, clause_type: false, relevance: false, routing: false, claim_support: false }, thresholds: {}, gowa: {} },
  // shell (run_bash) is off unless a firm turns it on; it also needs an OS sandbox.
  features: { monitors: true, skillSuggestions: true, grid: true, plans: true, shell: false },
}

function firmPath() {
  try { return require('./workspace').resolve('openlex.json') } catch { return null }
}

// Keyed on CONTENT (item57, measured @5c52a07): the bytes are read on
// every call and compared with the cached text; only the parse is cached.
// Every stat-based key can serve a stale parse — (mtime,size) collides on
// a same-size rewrite stamped to the same mtime, and adding ctime+inode
// still collides whenever two writes land inside one ctime tick (measured
// 1 ms quantization: most back-to-back writes share a tick) with Windows
// ctime semantics unverified. Content equality cannot collide short of
// identical bytes, where the cached parse is correct by definition. The
// read costs microseconds at config-file sizes (measured ~6µs @279B,
// ~9µs @10KB) against ~32µs for a cached load() itself; entry shape and
// the setters' explicit invalidation are unchanged.
const cache = new Map() // path → { text, entry } — text never leaves this module (layers() spreads entry only)
function readLayer(file) {
  if (!file) return { data: null, error: null }
  let st
  try { st = fs.statSync(file) } catch { cache.delete(file); return { data: null, error: null } }
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (err) {
    // Deleted between stat and read = absent. Any other read failure
    // (EACCES, EISDIR) is an unreadable layer, not an absent one: surface
    // the error (uncached, so the next call retries) exactly as a parse
    // failure below — returning nulls here would fail open downstream.
    if (err && err.code === 'ENOENT') { cache.delete(file); return { data: null, error: null } }
    return { mtime: st.mtimeMs, size: st.size, data: null, error: `${file}: ${err.message}` }
  }
  const hit = cache.get(file)
  if (hit && hit.text === text) { hit.entry.mtime = st.mtimeMs; hit.entry.size = st.size; return hit.entry }
  let entry
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('must be a JSON object')
    entry = { mtime: st.mtimeMs, size: st.size, data, error: null }
  } catch (err) {
    entry = { mtime: st.mtimeMs, size: st.size, data: null, error: `${file}: ${err.message}` }
  }
  cache.set(file, { text, entry })
  return entry
}

/**
 * Merge one section: objects merge by key (one level deep), arrays and
 * scalars replace. Permissions add up instead: the firm's deny list must
 * survive a user's own rules (permissions.js decides layer by layer; this
 * merged view is what the map shows).
 */
function mergeSection(base, over, section) {
  if (over === undefined) return base
  if (section === 'permissions' && over && typeof over === 'object' && !Array.isArray(over)) {
    const out = { ...base }
    for (const k of ['allow', 'ask', 'deny']) out[k] = [...new Set([...(Array.isArray(base?.[k]) ? base[k] : []), ...(Array.isArray(over[k]) ? over[k] : [])])]
    const matters = { ...(base?.matters || {}) }
    for (const [id, m] of Object.entries(over.matters && typeof over.matters === 'object' ? over.matters : {})) matters[id] = { allow: [...new Set([...(matters[id]?.allow || []), ...(Array.isArray(m?.allow) ? m.allow : [])])] }
    if (Object.keys(matters).length) out.matters = matters
    return out
  }
  if (!base || typeof base !== 'object' || Array.isArray(base) || !over || typeof over !== 'object' || Array.isArray(over)) return over
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? { ...base[k], ...v } : v
  }
  return out
}

/**
 * The effective configuration plus where each section came from.
 * @returns {{ routes, hooks, agents, features, sources, origins: object, locked: string[] }}  (origins: which layer each section came from)
 */
function load() {
  const firm = readLayer(firmPath())
  const user = readLayer(USER_PATH)
  const firmLocked = Array.isArray(firm.data?.lock) ? firm.data.lock.filter((s) => SECTIONS.includes(s)) : []
  const locked = firm.error ? [...new Set([...firmLocked, ...FAIL_CLOSED_ON_FIRM_ERROR])] : firmLocked
  const out = { origins: {}, locked }
  for (const s of SECTIONS) {
    let v = DEFAULTS[s]
    let src = 'default'
    if (firm.data && firm.data[s] !== undefined) { v = mergeSection(v, firm.data[s], s); src = 'firm' }
    if (user.data && user.data[s] !== undefined && !locked.includes(s)) { v = mergeSection(v, user.data[s], s); src = src === 'firm' ? 'firm+user' : 'user' }
    out[s] = v
    out.origins[s] = src
  }
  return out
}

function errors() {
  return [readLayer(firmPath()).error, readLayer(USER_PATH).error].filter(Boolean)
}

function feature(name) {
  return load().features[name] !== false
}

/** Raw layer contents (for the settings UI), never merged. */
function layers() {
  return { firm: { path: firmPath(), ...readLayer(firmPath()) }, user: { path: USER_PATH, ...readLayer(USER_PATH) } }
}

/**
 * Write one section of the user layer (the firm layer is edited as a file,
 * under the firm's control). Refused — file untouched — while either layer
 * cannot be read: writing from a corrupt read would silently drop every
 * other section (the mirror of the firm setter's guard below).
 */
function setUserSection(section, value) {
  if (!SECTIONS.includes(section)) throw new Error(`unknown section "${section}" (${SECTIONS.join(', ')})`)
  if (readLayer(firmPath()).error) throw new Error('the firm\'s openlex.json cannot be read; fix it first')
  if (readLayer(USER_PATH).error) throw new Error('your openlex.json cannot be read; fix it first')
  if (load().locked.includes(section)) throw new Error(`the firm has locked "${section}"`)
  const cur = readLayer(USER_PATH).data || {}
  if (value === null) delete cur[section]
  else cur[section] = value
  fs.mkdirSync(path.dirname(USER_PATH), { recursive: true, mode: 0o700 })
  fs.writeFileSync(USER_PATH, JSON.stringify(cur, null, 2), { mode: 0o600 })
  cache.delete(USER_PATH)
  return load()
}

/**
 * Write one section of the firm layer (<workspace>/openlex.json) — for
 * firm-wide agents made in the app by whoever looks after the firm's setup.
 * Other sections and "lock" are kept as they are.
 */
function setFirmSection(section, value) {
  if (!SECTIONS.includes(section)) throw new Error(`unknown section "${section}" (${SECTIONS.join(', ')})`)
  const file = firmPath()
  if (!file) throw new Error('no firm folder (workspace) is set up')
  const cur = readLayer(file).data || {}
  if (readLayer(file).error) throw new Error('the firm\'s openlex.json cannot be read; fix it first')
  if (value === null) delete cur[section]
  else cur[section] = value
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(cur, null, 2))
  cache.delete(file)
  return load()
}

module.exports = { load, errors, feature, layers, setUserSection, setFirmSection, SECTIONS, USER_PATH, DEFAULTS }
