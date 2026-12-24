"use strict"
/**
 * Document memory (SQLite via better-sqlite3, JSON-file fallback).
 *
 * Per-document: facts table, defined-term glossary, suggestion ledger.
 * Used to (a) avoid re-suggesting the same edit, (b) answer "what have we
 * changed so far?" without re-reading the doc, (c) persist analysis across
 * sessions. Never holds conversation transcripts.
 */

const fs = require('fs')
const path = require('path')

let sqlite = null
try { sqlite = require('better-sqlite3') } catch { /* fall back to JSON */ }

// <data dir>/memory (~/.lexvault/memory unless LEXVAULT_DATA_DIR says otherwise).
const DATA_DIR = path.join(require('./config').DATA_DIR, 'memory')
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
try { fs.chmodSync(DATA_DIR, 0o700) } catch { /* best-effort: tighten existing dir */ }

const safeId = (docId) => String(docId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')

const _open = new Set()
function closeAll() {
  for (const m of Array.from(_open)) { try { m.close() } catch { /* best effort */ } }
}

function dbFor(docId) {
  const safe = safeId(docId)
  if (sqlite) {
    const dbPath = path.join(DATA_DIR, `${safe}.sqlite`)
    const db = sqlite(dbPath)
    // better-sqlite3 creates the file itself (no mode option): tighten it
    // owner-only after open — this also covers a file created by an older
    // build. POSIX only; Windows ACLs on the profile protect it there.
    if (process.platform !== 'win32') { try { fs.chmodSync(dbPath, 0o600) } catch { /* keep the umask mode */ } }
    db.exec(`
      CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT, claim TEXT, section TEXT, created_at TEXT DEFAULT (datetime('now')));
      CREATE TABLE IF NOT EXISTS glossary (term TEXT PRIMARY KEY, definition TEXT);
      CREATE TABLE IF NOT EXISTS suggestions (id TEXT PRIMARY KEY, summary TEXT, type TEXT, status TEXT DEFAULT 'open', anchor TEXT, created_at TEXT DEFAULT (datetime('now')));
    `)
    return db
  }
  // JSON fallback (no native module)
  const file = path.join(DATA_DIR, `${safe}.json`)
  const state = { facts: [], glossary: {}, suggestions: [] }
  if (fs.existsSync(file)) {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch (err) {
      if (err && err.code !== 'ENOENT') throw err
    }
    if (raw !== undefined) {
      let parsed
      try { parsed = JSON.parse(raw) } catch (err) { throw backupCorrupt(file, err) }
      Object.assign(state, parsed)
    }
  }
  return { file, state }
}

class DocMemory {
  constructor(docId) {
    this.docId = docId
    this.sql = sqlite ? dbFor(docId) : dbFor(docId)
    _open.add(this)
  }

  addFact(entity, claim, section) {
    if (sqlite) {
      this.sql.prepare('INSERT INTO facts (entity, claim, section) VALUES (?,?,?)').run(entity, claim, section)
    } else {
      this.sql.state.facts.push({ entity, claim, section, created_at: new Date().toISOString() })
      this._persistJson()
    }
  }

  recall(topic) {
    const t = String(topic || '').toLowerCase()
    if (sqlite) {
      if (!t) return this.sql.prepare('SELECT entity, claim, section FROM facts').all()
      return this.sql.prepare('SELECT entity, claim, section FROM facts WHERE entity LIKE ? OR claim LIKE ?').all(`%${t}%`, `%${t}%`)
    }
    return this.sql.state.facts.filter((f) => !t || f.entity.toLowerCase().includes(t) || f.claim.toLowerCase().includes(t))
  }

  addTerm(term, definition) {
    if (sqlite) this.sql.prepare('INSERT OR REPLACE INTO glossary (term, definition) VALUES (?,?)').run(term, definition)
    else { this.sql.state.glossary[term] = definition; this._persistJson() }
  }

  glossaryEntries() {
    if (sqlite) return this.sql.prepare('SELECT term, definition FROM glossary').all()
    return Object.entries(this.sql.state.glossary).map(([term, definition]) => ({ term, definition }))
  }

  suggestionExists(summary) {
    if (sqlite) return !!this.sql.prepare('SELECT 1 FROM suggestions WHERE summary = ?').get(summary)
    return this.sql.state.suggestions.some((s) => s.summary === summary)
  }

  registerSuggestion(s) {
    if (sqlite) {
      this.sql.prepare('INSERT OR IGNORE INTO suggestions (id, summary, type, anchor) VALUES (?,?,?,?)')
        .run(s.id, s.summary, s.type, JSON.stringify(s.anchor || null))
    } else {
      this.sql.state.suggestions.push({ id: s.id, summary: s.summary, type: s.type, anchor: s.anchor })
      this._persistJson()
    }
  }

  ledger() {
    if (sqlite) return this.sql.prepare('SELECT id, summary, type, status, anchor FROM suggestions ORDER BY created_at DESC').all()
    return this.sql.state.suggestions
  }

  _persistJson() {
    fs.writeFileSync(this.sql.file, JSON.stringify(this.sql.state, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(this.sql.file, 0o600) } catch { /* best-effort */ }
  }

  close() {
    _open.delete(this)
    if (sqlite && this.sql && typeof this.sql.close === 'function') {
      try { this.sql.close() } catch { /* already closed */ }
      this.sql = null
    }
  }
}

/**
 * The stored facts of one document, read-only, with when they were noted:
 * [{ entity, claim, section, at }]. Never creates a store (the matter
 * overview reads every linked document; most have none).
 */
function backupCorrupt(file, err) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${file}.corrupt-${ts}`
  try { fs.copyFileSync(file, backup) } catch { /* best effort */ }
  const e = new Error(`memory store is corrupt: ${path.basename(file)} (${String(err && err.message || err).slice(0, 120)})`)
  e.code = 'MEMORY_CORRUPT'
  e.cause = err
  return e
}

function factsFor(docId) {
  const safe = safeId(docId)
  const sqlFile = path.join(DATA_DIR, `${safe}.sqlite`)
  const jsonFile = path.join(DATA_DIR, `${safe}.json`)
  if (sqlite && fs.existsSync(sqlFile)) {
    let db
    try {
      db = sqlite(sqlFile, { readonly: true })
      return db.prepare('SELECT entity, claim, section, created_at FROM facts ORDER BY id').all()
        .map((f) => ({ entity: f.entity, claim: f.claim, section: f.section, at: f.created_at ? `${String(f.created_at).replace(' ', 'T')}Z` : null }))
    } catch (err) {
      throw backupCorrupt(sqlFile, err)
    } finally {
      try { db && db.close() } catch { /* ignore */ }
    }
  }
  if (fs.existsSync(jsonFile)) {
    let raw
    try { raw = fs.readFileSync(jsonFile, 'utf8') } catch (err) {
      if (err && err.code === 'ENOENT') return []
      throw err
    }
    let state
    try { state = JSON.parse(raw) } catch (err) { throw backupCorrupt(jsonFile, err) }
    return (state.facts || []).map((f) => ({ entity: f.entity, claim: f.claim, section: f.section, at: f.created_at || null }))
  }
  return []
}

module.exports = { DocMemory, factsFor, DATA_DIR, closeAll }
