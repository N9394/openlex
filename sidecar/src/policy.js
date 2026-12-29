"use strict"
/**
 * Data policy + audit log — where client data is allowed to go.
 *
 * Policy file (~/.lexvault/policy.json):
 *   {
 *     "default": { "mode": "local-only" },
 *     "matters": {
 *       "<matterId>": { "mode": "allow-list", "providers": ["anthropic", "azure"] }
 *     }
 *   }
 *
 * Modes:
 *   local-only — only providers with local:true (default — privacy first)
 *   allow-list — local providers plus the listed cloud providers
 *
 * Every model call is checked BEFORE any byte leaves the machine and is
 * written to the audit log (~/.lexvault/audit/llm-calls.jsonl) — metadata
 * only (provider, model, matter, sizes, decision), never prompt content.
 * Model calls through llm.js write a strict pre-send line (preSend) first:
 * if that write fails, the call is blocked before sending.
 * Each line is chained to the one before it (chain.js: `prev` + `h`), so a
 * changed, removed or moved line shows up in the AI record's check
 * (record.js). A line written during a request carries the request's `rid`
 * (withRequest), which links it to the activity record of that request.
 *
 * The active matter rides on AsyncLocalStorage (withMatter), so the agent
 * loop doesn't have to thread it through every call; so does an optional
 * observer of model calls (observeModels → the `model` event).
 */

const fs = require('fs')
const path = require('path')
const { AsyncLocalStorage } = require('async_hooks')
const { DATA_DIR } = require('./config')
const { withLock } = require('./store_lock')

const POLICY_PATH = path.join(DATA_DIR, 'policy.json')
const AUDIT_PATH = path.join(DATA_DIR, 'audit', 'llm-calls.jsonl')
const MODES = ['local-only', 'allow-list']
const DEFAULT_POLICY = { default: { mode: 'local-only' }, matters: {} }

const matterStore = new AsyncLocalStorage()

function cleanRule(rule) {
  if (!rule || !MODES.includes(rule.mode)) throw new Error(`policy mode must be one of: ${MODES.join(', ')}`)
  const out = { mode: rule.mode }
  if (rule.mode === 'allow-list') {
    out.providers = Array.isArray(rule.providers) ? rule.providers.filter((p) => typeof p === 'string') : []
  }
  // Pseudonymise client names/identifiers before cloud calls (redact.js).
  if (rule.redact) out.redact = true
  // Approved regions: cloud calls only where the provider is pinned to one
  // of these (prefix match — "eu" covers eu-central-1 and europe-west1).
  if (Array.isArray(rule.regions)) {
    const regions = rule.regions.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim().toLowerCase())
    if (regions.length) out.regions = regions
  }
  return out
}

function isPolicyObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function backupCorruptPolicy(err) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${POLICY_PATH}.corrupt-${ts}`
  try { fs.copyFileSync(POLICY_PATH, backup) } catch { /* best effort */ }
  const e = new Error(`policy store is corrupt: ${path.basename(POLICY_PATH)} (${String(err && err.message || err).slice(0, 120)})`)
  e.code = 'POLICY_CORRUPT'
  e.path = POLICY_PATH
  e.backup = backup
  return e
}

function assertNotCorrupt() {
  let raw
  try { raw = fs.readFileSync(POLICY_PATH, 'utf8') } catch (err) {
    if (err && err.code === 'ENOENT') return
    throw err
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch (err) { throw backupCorruptPolicy(err) }
  if (!isPolicyObject(parsed)) throw backupCorruptPolicy(new Error('not a policy object'))
}

function load() {
  let raw
  try { raw = fs.readFileSync(POLICY_PATH, 'utf8') } catch (err) {
    if (err && err.code === 'ENOENT') return { default: { ...DEFAULT_POLICY.default }, matters: {} }
    throw err
  }
  let saved
  try { saved = JSON.parse(raw) } catch (err) { throw backupCorruptPolicy(err) }
  if (!isPolicyObject(saved)) throw backupCorruptPolicy(new Error('not a policy object'))
  const matters = {}
  for (const [id, rule] of Object.entries(saved.matters || {})) {
    try { matters[id] = cleanRule(rule) } catch { /* drop invalid rule */ }
  }
  let def
  try { def = cleanRule(saved.default) } catch { def = DEFAULT_POLICY.default }
  return { default: def, matters }
}

function saveRaw(policy) {
  assertNotCorrupt()
  const clean = { default: cleanRule(policy.default), matters: {} }
  for (const [id, rule] of Object.entries(policy.matters || {})) clean.matters[id] = cleanRule(rule)
  fs.mkdirSync(path.dirname(POLICY_PATH), { recursive: true })
  const tmp = `${POLICY_PATH}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, POLICY_PATH)
  return clean
}

/** Persist a policy under its cross-process lock (two processes share the file). */
function save(policy) {
  return withLock(POLICY_PATH, () => saveRaw(policy))
}

/**
 * Read-modify-write of policy.json under its cross-process lock. fn mutates the
 * parsed policy in place; saveRaw() writes the cleaned result atomically. A
 * throw writes nothing.
 */
function mutate(fn) {
  return withLock(POLICY_PATH, () => {
    const p = load()
    fn(p)
    return saveRaw(p)
  })
}

/** Forget one matter's rule (a deleted matter keeps none). */
function removeRule(matterId) {
  return mutate((p) => {
    if (p.matters[matterId]) delete p.matters[matterId]
  })
}

/** Set the rule for one matter (or the default when matterId is null). */
function setRule(matterId, rule) {
  return mutate((p) => {
    const clean = cleanRule(rule)
    // Privileged matters stay on this machine: loosening one means unmarking it first.
    if (matterId && clean.mode !== 'local-only' && isPrivileged(matterId)) {
      throw new Error('this matter is privileged and stays on this machine; unmark it as privileged first')
    }
    if (matterId) p.matters[matterId] = clean
    else p.default = clean
  })
}

/**
 * Is this matter marked privileged (matters.js)? Read raw, lazily — matters
 * requires this module, and get() attaches the policy, which would circle.
 * If the lookup itself fails (unreadable/corrupt matters.json), fail closed
 * for a named matter: local providers stay available, cloud does not.
 */
function isPrivileged(matterId) {
  try { return !!(matterId && require('./matters').isPrivileged(matterId)) } catch { return !!matterId }
}

function ruleFor(matterId) {
  const p = load()
  // A privileged matter's effective rule is local-only whatever is saved:
  // an invalid entry dropped by load(), or a loosened rule an older
  // version wrote, must not fall through to a cloud-allowing default.
  if (matterId && isPrivileged(matterId)) return { mode: 'local-only' }
  return (matterId && p.matters[matterId]) || p.default
}

/**
 * Is this provider allowed for this matter?
 * @param {{id:string, local:boolean}} provider resolved descriptor
 * @returns {{allowed:boolean, reason:string, rule:object}}
 */
function check(provider, matterId) {
  const rule = ruleFor(matterId)
  if (provider.local) return { allowed: true, reason: 'local provider', rule }
  // Defence in depth beside ruleFor: a privileged matter never goes to a
  // cloud provider, even if its effective rule somehow says otherwise.
  if (matterId && isPrivileged(matterId)) {
    return { allowed: false, reason: 'this matter is privileged and stays on this computer', rule }
  }
  if (rule.mode === 'allow-list' && rule.providers.includes(provider.id)) {
    if (rule.regions && !regionAllowed(rule.regions, provider.region)) {
      return {
        allowed: false,
        reason: provider.region
          ? `${provider.id} runs in ${provider.region}, outside the approved regions (${rule.regions.join(', ')})`
          : `${provider.id} has no pinned region; the policy only allows ${rule.regions.join(', ')}`,
        rule,
      }
    }
    return { allowed: true, reason: `allow-listed for ${matterId ? 'matter' : 'default policy'}`, rule }
  }
  return {
    allowed: false,
    reason: rule.mode === 'local-only'
      ? `data policy is local-only${matterId ? ` for matter ${matterId}` : ''} — ${provider.id} would send data off this machine`
      : `${provider.id} is not on the allow-list${matterId ? ` for matter ${matterId}` : ''}`,
    rule,
  }
}

function regionAllowed(regions, region) {
  const r = String(region || '').toLowerCase()
  return !!r && regions.some((a) => r === a || r.startsWith(a))
}

function withMatter(matterId, fn) {
  // Keeps a model observer set by an outer observeModels().
  return matterStore.run({ ...(matterStore.getStore() || {}), matterId: matterId || null }, fn)
}

/**
 * Call `onModel` once per model call made inside `fn` (front ends show
 * where the data went: which service, local or cloud, region, names
 * hidden). Metadata only — never content.
 */
function observeModels(onModel, fn) {
  return matterStore.run({ ...(matterStore.getStore() || {}), onModel }, fn)
}

/** llm.js: report one model call to the observer of this request, if any. */
function reportModel(info) {
  try { matterStore.getStore()?.onModel?.(info) } catch { /* observers must not break a call */ }
}

/** Run `fn` as part of one request (activity.js): audit lines inside it carry `rid`. */
function withRequest(rid, fn) {
  return matterStore.run({ ...(matterStore.getStore() || {}), rid: rid || null }, fn)
}

/** Run `fn` with a redaction check in context (redaction_check.js within). */
function withRedaction(ctx, fn) {
  return matterStore.run({ ...(matterStore.getStore() || {}), redaction: ctx || null }, fn)
}

function redactionContext() {
  return matterStore.getStore()?.redaction || null
}

function currentMatter() {
  return matterStore.getStore()?.matterId || null
}

/**
 * Did the entry point establish a matter context at all (withMatter called,
 * possibly with an explicit null for a genuine no-matter entry)?
 * Distinguishes "explicitly no matter" from "entry forgot to wrap": without
 * it, currentMatter() is null in both cases and check() silently falls back
 * to the default rule — so an unwrapped entry serving privileged content
 * under a cloud-allowing default would leak. llm.js fails closed on this.
 */
function hasMatterContext() {
  const s = matterStore.getStore()
  return !!s && 'matterId' in s
}

function appendAudit(entry) {
  const rid = matterStore.getStore()?.rid
  // The agent profile a call ran under (a panel's agents, "@drafter") — its name only.
  let agent = null
  try { const a = require('./agents').current(); if (a && a.name !== 'associate') agent = a.name } catch { /* no profiles */ }
  require('./chain').append(AUDIT_PATH, { ts: new Date().toISOString(), ...entry, ...(rid && !entry.rid ? { rid } : {}), ...(agent && !entry.agent ? { agent } : {}) })
}

/** Write an audit line; a failed write is warned about, never thrown. */
function audit(entry) {
  try { appendAudit(entry) } catch (err) {
    console.warn('[policy] audit write failed:', err.message)
  }
}

/**
 * Write an audit line and throw if it cannot be written. llm.js writes its
 * pre-send line with this (preSend: true) so a call that cannot be audited
 * is blocked before anything is sent; the outcome line still uses audit().
 */
function auditStrict(entry) {
  appendAudit(entry)
}

module.exports = { load, save, setRule, removeRule, ruleFor, check, isPrivileged, withMatter, withRequest, withRedaction, redactionContext, observeModels, reportModel, currentMatter, hasMatterContext, audit, auditStrict, POLICY_PATH, AUDIT_PATH, MODES }
