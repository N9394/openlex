"use strict"
/**
 * Turn dump — append-only JSONL record of every LLM turn the agent makes.
 *
 * The sidecar logs nothing per-request to disk (stdout goes nowhere when
 * launched by Word's VBS wrapper), so after a crash the model's behaviour is
 * unrecoverable. This module gives every turn a durable record: phase, token
 * estimate, what compaction did, which tool fired (hop loop), latency, and a
 * size signature of the reply. Tool dispatches carry only activity's safe
 * toolDetail form (file basename, web host, search words — never raw args,
 * which hold document text; item 35). One JSON object per line in
 * ~/.lexvault/sidecar-turndump.jsonl (rotates at 1 MB, keeps one old file).
 *
 * Cheap: synchronous append, no reads, no in-memory buffer. A typical turn
 * adds ~250 bytes.
 */

const fs = require('fs')
const pf = require('./private_fs')
const path = require('path')
const os = require('os')

const { DATA_DIR } = require('./config')
const { estimateTokens } = require('./compress')

const FILE = process.env.LEXVAULT_TURNLOG_PATH || path.join(DATA_DIR, 'sidecar-turndump.jsonl')
const MAX_BYTES = 1024 * 1024 // 1 MB
const ERR_MAX_CHARS = 200 // item64: durable err field bound (see boundedErr)

let sessionId = null
function sid() {
  if (!sessionId) sessionId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
  return sessionId
}

function safeStr(x) { return String(x == null ? '' : x) }

/** A short internal error code/status token, or '' when the value is not one. */
function safeErrCode(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return ''
    const n = Math.trunc(value)
    if (n === 0) return ''
    return n >= 100 && n <= 599 ? `HTTP_${n}` : String(n)
  }
  if (typeof value !== 'string') return ''
  const code = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(code) ? code : ''
}

/**
 * The stored err form (item64): an explicit code is stored instead of the
 * message; an HTTP status in a provider message is stored as HTTP_<status>
 * instead of the body echo after it; anything else is the first line clipped
 * to ERR_MAX_CHARS. Error text can echo provider bodies, so the durable line
 * never carries an unbounded message (nor text past the first line).
 */
function boundedErr(o = {}) {
  const src = o || {}
  const explicit = safeErrCode(src.errCode) || safeErrCode(src.errorCode)
  if (explicit) return explicit
  let value = src.err || ''
  if (value && typeof value === 'object') {
    const coded = safeErrCode(value.code) || safeErrCode(value.status) || safeErrCode(value.statusCode)
    if (coded) return coded
    if (value.name === 'AbortError') return 'AbortError'
    value = value.message || ''
  }
  const firstLine = safeStr(value).match(/^[^\r\n]*/)[0]
  const http = /\b(?:HTTP|status)[ _-]?(\d{3})\b/i.exec(firstLine.slice(0, ERR_MAX_CHARS))
  if (http) return `HTTP_${http[1]}`
  return firstLine.slice(0, ERR_MAX_CHARS)
}

function rotateIfNeeded() {
  try {
    if (fs.existsSync(FILE) && fs.statSync(FILE).size > MAX_BYTES) {
      const old = FILE + '.1'
      try { fs.unlinkSync(old) } catch {}
      try { fs.renameSync(FILE, old) } catch {}
    }
  } catch { /* best effort */ }
}

/**
 * @param {object} o
 *   o.phase      'planning'|'analyzing'|'writing'
 *   o.estTokens  estimated message tokens BEFORE compact
 *   o.compacted  string[] actions taken by the compactor
 *   o.tool       tool name that preceded this turn (hop loop)
 *   o.toolArgs   object  tool args (hop loop) — stored only as the safe
 *                toolDetail form, never raw (item60, same rule as logTool)
 *   o.latencyMs  number  wall-clock turn duration
 *   o.reasoningChars number length of reasoning returned
 *   o.contentChars   number length of content returned
 *   o.stop       'done'|'overflow'|'error'|'aborted'
 *   o.err        string|Error  error when stop==='error' — stored bounded
 *                (item64): code/status only when available, else the first
 *                line clipped to ERR_MAX_CHARS
 *   o.errCode    string|number  internal error code/status; when valid it
 *                replaces o.err entirely in the stored line
 */
function logTurn(o = {}) {
  try {
    rotateIfNeeded()
    // Item60: same sink rule as logTool — toolArgs is stored only as the
    // safe detail (basename/host/search words), never raw args.
    let toolArgs = null
    if (o.toolArgs && typeof o.toolArgs === 'object') {
      try { toolArgs = require('./activity').toolDetail(safeStr(o.tool || ''), o.toolArgs, null) } catch { toolArgs = null }
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sid: sid(),
      phase: safeStr(o.phase),
      estTokens: o.estTokens | 0,
      compacted: Array.isArray(o.compacted) ? o.compacted : [],
      tool: safeStr(o.tool || ''),
      toolArgs,
      latencyMs: o.latencyMs | 0,
      reasoningChars: o.reasoningChars | 0,
      contentChars: o.contentChars | 0,
      stop: safeStr(o.stop || 'done'),
      err: boundedErr(o),
    }) + '\n'
    pf.appendFileSync(FILE, line)
  } catch { /* logging must never break the agent */ }
}

/** Convenience: estimate tokens for a message list. */
function estMessages(messages) {
  return (messages || []).reduce((n, m) => n + estimateTokens(m.content || ''), 0)
}

/**
 * Record a tool dispatch from the hop loop (correlates to a turn via `sid`).
 * Stores only the safe detail (activity.toolDetail: basename/host/search
 * words), never the raw args — write_file content and friends are document
 * text and must not persist here (item 35).
 */
function logTool(toolName, toolArgs) {
  try {
    rotateIfNeeded()
    let detail = null
    try { detail = require('./activity').toolDetail(toolName || '', toolArgs && typeof toolArgs === 'object' ? toolArgs : {}, null) } catch { detail = null }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sid: sid(),
      type: 'tool',
      tool: safeStr(toolName || ''),
      args: detail,
    }) + '\n'
    pf.appendFileSync(FILE, line)
  } catch { /* never break the agent */ }
}

module.exports = { logTurn, logTool, estMessages, FILE, safeStr, sid, rotateIfNeeded, MAX_BYTES, ERR_MAX_CHARS, boundedErr }
