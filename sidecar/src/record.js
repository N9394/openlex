"use strict"
const { csvCellText } = require('./csv_safe')
/**
 * The AI record — what the AI did, in plain words, for a lawyer to show a
 * client, a data protection officer or a bar auditor. Never any client
 * content: no document text, no prompts, no answers, no search words.
 *
 * Built from two local logs, merged newest first:
 *   the activity log  ~/.lexvault/activity/<matter>.jsonl (activity.js): one
 *                     line per request — when, which window, the kind of
 *                     request (never the question text, F-11), result,
 *                     files written, how long
 *   the audit log     ~/.lexvault/audit/llm-calls.jsonl (policy.audit): one
 *                     line per AI call, online lookup, connector call and
 *                     permission decision (metadata only)
 * The audit lines of a request are grouped under it (by its `rid`, else by
 * matter and time); the rest stand on their own (e.g. a law-update check).
 *
 * Both logs are chained (chain.js); verify() checks every chain. Export
 * writes a PDF, CSV or Markdown file with an explanation page, the summary,
 * the entries and the check result. Retention (keep N months; default:
 * keep everything) removes old lines with a marker, never silently.
 *
 *   list({ matterId, from, to, left, service, kind, limit, cursor, lang })
 *       → { entries, summary, total, nextCursor }   (lang 'de' → German
 *       titles, results, detail lines and summary; default English)
 *   verify(lang)                   → { ok, text, files[], fingerprint }
 *   exportRecord({ matterId, from, to, format, lang })  → { file, format }
 *       (entries are metadata only — the question text is never exported,
 *       whatever `titles` a legacy caller passes)
 *   settings() / setSettings({ keepMonths })  ·  applyRetention()
 *   handle(method, path, params, body)   the local API routes (server.js)
 */

const fs = require('fs')
const path = require('path')
const chain = require('./chain')
const { DATA_DIR } = require('./config')
const { serviceName, explainTool, duration, LAW_SOURCES } = require('./explain')

const AUDIT_PATH = () => require('./policy').AUDIT_PATH
const ACTIVITY_DIR = () => require('./activity').DIR
const SETTINGS_PATH = path.join(DATA_DIR, 'record.json')
const GRACE_MS = 3000

// ── words ────────────────────────────────────────────────────────────────
const WINDOWS = { word: 'Word', outlook: 'Outlook', tui: 'Terminal app', cli: 'Command line', desktop: 'Desktop app', app: 'Desktop app', local: 'Another program on this computer' }
const WINDOWS_DE = { word: 'Word', outlook: 'Outlook', tui: 'Terminal-App', cli: 'Kommandozeile', desktop: 'Desktop-App', app: 'Desktop-App', local: 'Ein anderes Programm auf diesem Computer' }
const KIND_WORDS = { panel: 'Panel', question: 'Question', review: 'Checklist review', chronology: 'Chronology', translate: 'Translation', compare: 'Comparison', grid: 'Review grid', plan: 'Plan', analyse: 'Analysis' }
const KIND_WORDS_DE = { panel: 'Panel', question: 'Frage', review: 'Prüfliste', chronology: 'Chronologie', translate: 'Übersetzung', compare: 'Vergleich', grid: 'Prüfraster', plan: 'Plan', analyse: 'Analyse' }
/** 'de' (any de-* tag) selects the German wording; everything else stays English, byte-identical to before. */
const isDe = (lang) => /^de\b/i.test(String(lang || ''))
const kindWord = (kind, lang) => (isDe(lang) ? KIND_WORDS_DE : KIND_WORDS)[kind] || (isDe(lang) ? 'Anfrage' : 'Request')
const windowWord = (client, lang) => (isDe(lang) ? WINDOWS_DE : WINDOWS)[client] || (client ? clip(client, 20) : '')
const ACTIONS = {
  write_file: 'save a file', append_file: 'add to a file', delete_file: 'delete a file', rename_file: 'rename a file',
  read_file: 'read a file', list_directory: 'look into a folder', search_local_files: 'search files', search_docs: 'search the matter\'s documents',
  run_bash: 'run a program', web_fetch: 'open a web page', web_save: 'save a web page', download_to_matter: 'download a file',
  export_document: 'save a file', sync_calendar: 'put deadlines into a calendar', search_ris: 'look up Austrian law online', search_eurlex: 'look up EU law online', get_eu_law: 'read EU law online',
  search_law_sources: 'look up the law online', get_law_source: 'read a law text online',
}
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`
const actionOf = (tool) => ACTIONS[tool] || (/^mcp[:_]/.test(String(tool)) ? 'use a connector' : 'use a tool')

function decidedBy(by) {
  const b = String(by || '')
  if (b === 'lawyer') return 'you'
  if (b === 'timeout') return 'nobody answered in time'
  if (b === 'disconnect') return 'the window was closed'
  if (b === 'session') return 'allowed for this run'
  if (b === 'non-interactive') return 'nobody could be asked'
  if (b === 'sandbox') return 'never allowed (outside the allowed folders)'
  if (b === 'default') return 'the standard setting'
  if (b === 'rule:firm') return 'your firm\'s rule'
  if (b === 'rule:matter') return 'this matter\'s rule'
  if (b.startsWith('rule:')) return 'your saved rule'
  return b ? clip(b, 30) : 'a rule'
}

/** Provider id → { local, service } for an audit line. */
function serviceOf(e) {
  let local = e.provider === 'local'
  try { const p = require('./providers/catalog').PROVIDERS[e.provider]; if (p) local = !!p.local } catch { /* no catalog */ }
  if (e.provider === 'decide') local = e.local === true || e.host === 'this computer' || /^(localhost|127\.|::1|\[::1\])/.test(String(e.host || ''))
  const service = e.provider === 'decide' ? `the decision service${local ? ' on this computer' : ''}` : serviceName({ provider: e.provider, model: e.model, region: e.region, local })
  return { local, service: local ? 'the AI on this computer' : service }
}

// ── reading the logs ─────────────────────────────────────────────────────
function readJsonl(file) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const { prev, h, ...e } = JSON.parse(raw)
      if (e.chain) continue // chain markers are not entries
      out.push(e)
    } catch { /* an unreadable line: verify() reports it */ }
  }
  return out
}

function activityFiles() {
  try { return fs.readdirSync(ACTIVITY_DIR()).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(ACTIVITY_DIR(), f)) } catch { return [] }
}

function matterTitle(id) {
  if (!id) return ''
  try { return require('./matters').get(id)?.title || '' } catch { return '' }
}

/** Requests from the activity logs (one matter, or all). */
function loadRequests(matterId) {
  const files = matterId ? [require('./activity').fileFor(matterId)] : activityFiles()
  const out = []
  for (const f of files) {
    const fromName = path.basename(f, '.jsonl')
    for (const r of readJsonl(f)) out.push({ ...r, matter: r.matter || (fromName === 'none' ? null : matterId || fromName) })
  }
  return out
}

function loadAudit(matterId) {
  const all = readJsonl(AUDIT_PATH())
  return matterId ? all.filter((e) => e.matter === matterId) : all
}

// ── turning log lines into entries ───────────────────────────────────────
/** What one audit line adds to an entry. */
const HIDDEN_WORDS = { PERSON: ['person', 'people'], PARTY: ['name from the matter list', 'names from the matter list'], ORG: ['organisation', 'organisations'], ADDRESS: ['address', 'addresses'], ID: ['ID number', 'ID numbers'], TAXID: ['tax number', 'tax numbers'], REGNO: ['register number', 'register numbers'], CASENO: ['court file number', 'court file numbers'], IBAN: ['IBAN', 'IBANs'], BIC: ['BIC', 'BICs'], CARD: ['card number', 'card numbers'], EMAIL: ['e-mail address', 'e-mail addresses'], PHONE: ['phone number', 'phone numbers'], DATE: ['date of birth', 'dates of birth'], OTHER: ['other item', 'other items'] }
/** { PERSON: 2, IBAN: 1 } → "2 people, 1 IBAN" (counts only; the record never holds what was hidden). */
const HIDDEN_WORDS_DE = { PERSON: ['Person', 'Personen'], PARTY: ['Name von der Aktenliste', 'Namen von der Aktenliste'], ORG: ['Organisation', 'Organisationen'], ADDRESS: ['Adresse', 'Adressen'], ID: ['Ausweisnummer', 'Ausweisnummern'], TAXID: ['Steuernummer', 'Steuernummern'], REGNO: ['Registernummer', 'Registernummern'], CASENO: ['Aktenzeichen', 'Aktenzeichen'], IBAN: ['IBAN', 'IBAN'], BIC: ['BIC', 'BIC'], CARD: ['Kartennummer', 'Kartennummern'], EMAIL: ['E-Mail-Adresse', 'E-Mail-Adressen'], PHONE: ['Telefonnummer', 'Telefonnummern'], DATE: ['Geburtsdatum', 'Geburtsdaten'], OTHER: ['weiteres Element', 'weitere Elemente'] }
function hiddenWords(h = {}, lang) {
  const table = isDe(lang) ? HIDDEN_WORDS_DE : HIDDEN_WORDS
  const fallback = isDe(lang) ? ['Element', 'Elemente'] : ['item', 'items']
  return Object.entries(h && typeof h === 'object' ? h : {}).filter(([, n]) => +n > 0)
    .map(([k, n]) => { const w = table[k] || fallback; return `${+n} ${+n === 1 ? w[0] : w[1]}` }).join(', ')
}

function absorb(acc, e) {
  // The redaction check (redaction_check.js): what was decided, in counts.
  if (e.call === 'redaction-check') {
    acc.checks.push({ decision: e.decision, hidden: e.hidden || {}, changed: !!e.changed, documents: +e.documents || 0, basic: e.detection === 'basic', detection: e.detection === 'basic' ? 'basic' : e.engine === 'gowa' ? 'with-gowa' : e.detection === 'with-model' ? 'with-model' : null })
    return
  }
  // Decision-model tasks (decide_tasks.js): counts and outcome only.
  if (e.call === 'decision') {
    acc.decisions.push({ task: String(e.task || ''), n: +e.decisions || 0, automated: +e.automated || 0, escalated: +e.escalated || 0, local: !!e.local })
    return
  }
  if (e.provider === 'permissions') {
    if (e.by === 'default' && e.decision === 'allowed') { acc.routine++; return }
    // Prompt injection guard (untrusted.js): the kind of finding only, never content.
    const guard = Array.isArray(e.exfil) && e.exfil.length ? 'exfil' : e.afterReading ? 'reading' : null
    acc.permissions.push({ what: actionOf(e.call), decision: e.decision === 'blocked' ? 'denied' : 'allowed', by: decidedBy(e.by), asked: ['lawyer', 'timeout', 'disconnect'].includes(e.by), ...(guard ? { guard } : {}) })
    return
  }
  if (e.provider === 'hook') {
    acc.permissions.push({ what: `go on (${clip(e.call, 30)})`, decision: e.decision === 'blocked' ? 'denied' : e.decision, by: 'your firm\'s rule', asked: false })
    return
  }
  if (e.provider === 'mcp-server') { acc.lookups.push({ name: `another program used OpenLex (${clip(e.model, 40)})`, local: true, count: 1 }); return }
  // Law sources (connectors/): the policy check ("web" or the gateway) and
  // the call itself are audited; the call counts as the lookup.
  const lawId = e.call === 'law_source' ? String(e.provider).slice(7) : e.provider === 'web' && /^source:/.test(String(e.call)) ? String(e.call).slice(7) : null
  if (lawId && LAW_SOURCES[lawId]) {
    const name = LAW_SOURCES[lawId]
    if (e.decision === 'blocked') { acc.blocked.push({ what: name, why: 'your client-data rule does not allow it' }); return }
    if (e.call !== 'law_source' || e.ok === undefined) return
    const hit = acc.lookups.find((x) => x.name === name)
    if (hit) hit.count++
    else acc.lookups.push({ name, local: false, count: 1 })
    return
  }
  const isWeb = e.provider === 'web'
  const isSource = String(e.provider).startsWith('source:')
  const isConnector = String(e.provider).startsWith('mcp:')
  if (isWeb || isSource || isConnector) {
    const name = isWeb ? clip(explainTool(e.call, { host: e.model }).online || e.model || 'a website', 60) : isSource ? `your firm's database “${clip(String(e.provider).slice(7), 30)}”` : `your connector “${clip(String(e.provider).slice(4), 30)}”`
    if (e.decision === 'blocked') { acc.blocked.push({ what: name, why: 'your client-data rule does not allow it' }); return }
    const hit = acc.lookups.find((x) => x.name === name)
    if (hit) hit.count++
    else acc.lookups.push({ name, local: false, count: 1 })
    return
  }
  // A pre-send audit line (llm.js): the outcome line for the same call
  // is the one that counts.
  if (e.preSend) return
  // An AI call.
  const { local, service } = serviceOf(e)
  if (e.decision === 'blocked') { acc.blocked.push({ what: service, why: /region/i.test(e.reason || '') ? 'outside the approved regions' : /redaction check/i.test(e.reason || '') ? 'the redaction check was not done' : 'your client-data rule does not allow it' }); return }
  const hidden = 'redacted' in e
  const key = `${local ? 'local' : e.provider}|${e.region || ''}|${hidden ? 1 : 0}`
  let s = acc.ai.find((x) => x.key === key)
  if (!s) { s = { key, provider: local ? 'local' : e.provider, service, local, region: local ? null : (e.region || null), namesHidden: hidden, calls: 0, failed: 0 }; acc.ai.push(s) }
  s.calls++
  if (/^checked/.test(e.check || '')) s.checked = true
  if (/^checked/.test(e.check || '') && ['basic', 'with-model'].includes(e.detection)) s.detection = s.detection === 'basic' || e.detection === 'basic' ? 'basic' : 'with-model'
  if (e.ok === false) s.failed++
}

const emptyAcc = () => ({ ai: [], lookups: [], permissions: [], blocked: [], checks: [], decisions: [], routine: 0 })

const GUARD_NOTES = {
  exfil: ' (what would have been sent looked like client data)',
  reading: ' (it came up while reading a document, page or source)',
}
const GUARD_NOTES_DE = {
  exfil: ' (was gesendet worden wäre, sah wie Mandantendaten aus)',
  reading: ' (es kam beim Lesen eines Dokuments, einer Seite oder einer Quelle auf)',
}
/** The generic action phrases (ACTIONS values) and block reasons absorb() writes, in German. */
const ACTION_DE = {
  'save a file': 'eine Datei speichern', 'add to a file': 'zu einer Datei hinzufügen', 'delete a file': 'eine Datei löschen', 'rename a file': 'eine Datei umbenennen',
  'read a file': 'eine Datei lesen', 'look into a folder': 'in einen Ordner schauen', 'search files': 'Dateien durchsuchen', 'search the matter\'s documents': 'die Dokumente der Akte durchsuchen',
  'run a program': 'ein Programm ausführen', 'open a web page': 'eine Webseite öffnen', 'save a web page': 'eine Webseite speichern', 'download a file': 'eine Datei herunterladen',
  'put deadlines into a calendar': 'Fristen in einen Kalender eintragen', 'look up Austrian law online': 'österreichisches Recht online nachschlagen', 'look up EU law online': 'EU-Recht online nachschlagen', 'read EU law online': 'EU-Recht online lesen',
  'look up the law online': 'Recht online nachschlagen', 'read a law text online': 'einen Gesetzestext online lesen',
  'use a connector': 'einen Connector verwenden', 'use a tool': 'ein Werkzeug verwenden',
}
const WHY_DE = {
  'your client-data rule does not allow it': 'Ihre Mandantendaten-Regel erlaubt das nicht',
  'outside the approved regions': 'außerhalb der freigegebenen Regionen',
  'the redaction check was not done': 'die Schwärzungsprüfung wurde nicht durchgeführt',
}
/** decidedBy() phrases, in German. */
const BY_DE = {
  you: 'Ihnen', 'nobody answered in time': 'niemand antwortete rechtzeitig', 'the window was closed': 'das Fenster war geschlossen',
  'allowed for this run': 'für diesen Lauf erlaubt', 'nobody could be asked': 'niemand konnte gefragt werden',
  'never allowed (outside the allowed folders)': 'nie erlaubt (außerhalb der freigegebenen Ordner)', 'the standard setting': 'die Standardeinstellung',
  'your firm\'s rule': 'der Regel Ihrer Kanzlei', 'this matter\'s rule': 'der Regel dieser Akte', 'your saved rule': 'Ihrer gespeicherten Regel', 'a rule': 'einer Regel',
}
const byDe = (by) => BY_DE[by] || by
/** The generic names absorb() builds for lookups, permissions and blocks, in German. */
function nameDe(name) {
  const s = String(name || '')
  return s
    .replace(/^go on \((.*)\)$/, 'fortfahren ($1)')
    .replace(/^another program used OpenLex \((.*)\)$/, 'ein anderes Programm hat OpenLex verwendet ($1)')
    .replace(/^your firm's database “(.*)”$/, 'Datenbank Ihrer Kanzlei „$1“')
    .replace(/^your connector “(.*)”$/, 'Ihr Connector „$1“')
}

/** Sentences for the detail view, the same in every front end and export. Metadata only — never content. */
function detailLines(x, lang) {
  const de = isDe(lang)
  const lines = []
  if (x.window) lines.push(de ? `Gestellt in: ${x.window}` : `Asked in: ${x.window}`)
  if (x.matter) lines.push(de ? `Akte: ${x.matter}` : `Matter: ${x.matter}`)
  if (x.documents) lines.push(de ? `Dokumente angegeben: ${x.documents}` : `Documents given: ${x.documents}`)
  if (x.panel) {
    const p = x.panel
    const svc = (list) => (list || []).map((s) => `${s.label} (${plural(s.calls, de ? 'Aufruf' : 'call', de ? 'Aufrufe' : 'calls')})`).join(', ') || (de ? 'kein KI-Aufruf' : 'no AI call')
    lines.push(de
      ? `Panel: ${{ parallel: 'Agenten nebeneinander', debate: `eine Debatte, ${plural(p.rounds, 'Runde', 'Runden')}`, review: 'Entwurf und Prüfung' }[p.mode] || p.mode}`
      : `Panel: ${{ parallel: 'agents side by side', debate: `a debate, ${plural(p.rounds, 'round')}`, review: 'draft and review' }[p.mode] || p.mode}`)
    for (const a of p.agents || []) lines.push(de
      ? `Agent ${a.title}: ${a.skipped ? 'hat nicht teilgenommen (für diese Akte nicht erlaubt)' : svc(a.services)}`
      : `Agent ${a.title}: ${a.skipped ? 'did not take part (not allowed for this matter)' : svc(a.services)}`)
    if (p.moderator) lines.push(`${de ? 'Moderator' : 'Moderator'} ${p.moderator.title}: ${svc(p.moderator.services)}`)
  }
  for (const c of x.checks || []) {
    lines.push(c.decision === 'cancelled'
      ? (de ? `Schwärzungsprüfung: abgebrochen — nichts wurde gesendet` : `Redaction check: cancelled — nothing was sent`)
      : de
        ? `Schwärzungsprüfung: ${hiddenWords(c.hidden, lang) || 'nichts'} verdeckt${c.documents ? ` in ${plural(c.documents, 'Text', 'Texten')}` : ''} — ${c.changed ? 'von Ihnen geändert' : 'wie vorgeschlagen'}${c.detection === 'basic' ? ' (einfache Erkennung)' : c.detection === 'with-gowa' ? ' (mit dem OpenLex-Modell, GOWA)' : c.detection === 'with-model' ? ' (mit Namenerkennung)' : ''}`
        : `Redaction check: ${hiddenWords(c.hidden) || 'nothing'} hidden${c.documents ? ` in ${plural(c.documents, 'text')}` : ''} — ${c.changed ? 'changed by you' : 'as suggested'}${c.detection === 'basic' ? ' (basic detection)' : c.detection === 'with-gowa' ? ' (with the OpenLex model, GOWA)' : c.detection === 'with-model' ? ' (with name finder)' : ''}`)
  }
  const TASK_WORDS = de
    ? { redaction: 'die Schwärzungsprüfung', injection: 'das Prompt-Injection-Signal', claim_support: 'Hinweise für die zweite Prüfung', clause_type: 'Klauselarten', relevance: 'die Rangfolge der Rechtssuche', routing: 'das Routing der Anfragen' }
    : { redaction: 'the redaction check', injection: 'the prompt-injection signal', claim_support: 'hints for the second pass', clause_type: 'clause types', relevance: 'law search ranking', routing: 'request routing' }
  for (const d of x.decisions || []) {
    lines.push(de
      ? `Entscheidungsmodell${d.local ? ' auf diesem Computer' : ''}: ${plural(d.n, 'Entscheidung', 'Entscheidungen')} für ${TASK_WORDS[d.task] || 'eine Aufgabe'} — ${d.automated} sicher, ${d.escalated} zur Prüfung offen`
      : `Decision model${d.local ? ' on this computer' : ''}: ${plural(d.n, 'decision')} for ${TASK_WORDS[d.task] || 'a task'} — ${d.automated} confident, ${d.escalated} left for review`)
  }
  for (const s of x.ai) {
    const failed = s.failed ? (de ? ` (${s.failed} fehlgeschlagen)` : ` (${s.failed} failed)`) : ''
    lines.push(s.local
      ? (de ? `KI: auf diesem Computer · ${plural(s.calls, 'Aufruf', 'Aufrufe')}${failed}` : `AI: on this computer · ${plural(s.calls, 'call')}${failed}`)
      : de
        ? `KI: ${s.service} — außerhalb dieses Computers gesendet, ${s.namesHidden ? `Namen und Nummern verdeckt (pseudonymisiert)${s.checked ? `, von Ihnen geprüft${s.detection === 'basic' ? ' (einfache Erkennung)' : s.detection === 'with-model' ? ' (mit Namenerkennung)' : ''}` : ''}` : 'Namen und Nummern nicht verdeckt'} · ${plural(s.calls, 'Aufruf', 'Aufrufe')}${failed}`
        : `AI: ${s.service} — sent outside this computer, ${s.namesHidden ? `names and numbers hidden (pseudonymised)${s.checked ? `, checked by you${s.detection === 'basic' ? ' (basic detection)' : s.detection === 'with-model' ? ' (with name finder)' : ''}` : ''}` : 'names and numbers not hidden'} · ${plural(s.calls, 'call')}${s.failed ? ` (${s.failed} failed)` : ''}`)
  }
  if (!x.ai.length && x.type === 'request') lines.push(de ? 'KI: kein KI-Aufruf aufgezeichnet' : 'AI: no AI call recorded')
  const online = x.lookups.filter((l) => !l.local)
  if (online.length) lines.push(de
    ? `Online nachgeschlagen: ${online.map((l) => `${l.name}${l.count > 1 ? ` (${l.count}×)` : ''}`).join(', ')} — nur Suchwörter oder eine Webadresse wurden gesendet`
    : `Looked up online: ${online.map((l) => `${l.name}${l.count > 1 ? ` (${l.count}×)` : ''}`).join(', ')} — only search words or a web address were sent`)
  for (const l of x.lookups.filter((y) => y.local)) lines.push(clip(de ? nameDe(l.name) : l.name, 80))
  for (const p of x.permissions) lines.push(de
    ? `Erlaubnis, ${ACTION_DE[p.what] || nameDe(p.what)}: ${p.decision === 'allowed' ? 'erlaubt' : p.decision === 'denied' ? 'verweigert' : p.decision} — ${p.decision === 'allowed' || p.decision === 'denied' ? `entschieden von ${byDe(p.by)}` : byDe(p.by)}${GUARD_NOTES_DE[p.guard] || ''}`
    : `Permission to ${p.what}: ${p.decision} — ${p.decision === 'allowed' || p.decision === 'denied' ? `decided by ${p.by}` : p.by}${GUARD_NOTES[p.guard] || ''}`)
  if (x.routine) lines.push(de
    ? `${plural(x.routine, 'Routine-Schritt', 'Routine-Schritte')} nach den Standardeinstellungen erlaubt (Lesen, Suchen)`
    : `${plural(x.routine, 'routine step')} allowed by the standard settings (reading, searching)`)
  for (const b of x.blocked) lines.push(de ? `Nicht gesendet an ${nameDe(b.what)}: ${WHY_DE[b.why] || b.why}` : `Not sent to ${b.what}: ${b.why}`)
  if (x.result) lines.push(de ? `Ergebnis: ${x.result}` : `Result: ${x.result}`)
  if (x.ms) lines.push(de ? `Dauer ${duration(x.ms)}` : `Took ${duration(x.ms)}`)
  return lines
}

function resultText(r, lang) {
  if (isDe(lang)) {
    if (r.result === 'failed') return 'Nicht fertig geworden (ein Fehler)'
    if (r.result === 'stopped') return 'Gestoppt (was bisher getan wurde, blieb erhalten)'
    const parts = [r.kind === 'question' ? 'Beantwortet' : 'Fertig']
    if (r.suggestions) parts.push(plural(r.suggestions, 'vorgeschlagene Änderung', 'vorgeschlagene Änderungen'))
    if (r.saved?.length) parts.push(`gespeichert ${r.saved.join(', ')}`)
    return parts.join(', ')
  }
  if (r.result === 'failed') return 'Did not finish (an error)'
  if (r.result === 'stopped') return 'Stopped by the user (what was done so far was kept)'
  const parts = [r.kind === 'question' ? 'Answered' : 'Done']
  if (r.suggestions) parts.push(plural(r.suggestions, 'proposed change'))
  if (r.saved?.length) parts.push(`saved ${r.saved.join(', ')}`)
  return parts.join(', ')
}

function finishEntry(x, lang) {
  x.ai = x.ai.map(({ key, ...a }) => a)
  delete x.test
  x.left = x.ai.some((s) => !s.local) || x.lookups.some((l) => !l.local)
  x.calls = x.ai.reduce((n, s) => n + s.calls, 0)
  x.lines = detailLines(x, lang)
  x.took = x.ms ? duration(x.ms) : ''
  return x
}

function requestEntry(r, lines, lang) {
  const acc = emptyAcc()
  for (const e of lines) absorb(acc, e)
  // Older records have no audit lines linked to them: use the services the request reported.
  if (!acc.ai.length) {
    for (const d of r.data || []) {
      acc.ai.push({ key: `${d.provider}|${d.region || ''}|${d.redacted ? 1 : 0}`, provider: d.local ? 'local' : d.provider, service: d.local ? 'the AI on this computer' : serviceName(d), local: !!d.local, region: d.local ? null : (d.region || null), namesHidden: !!d.redacted, calls: d.calls || 1, failed: 0 })
    }
  }
  // Online lookups the request reported (host or database only — never the search words).
  for (const l of r.looked || []) {
    if (!l.tool) continue
    const on = explainTool(l.tool, { host: l.detail?.host, sources: l.detail?.sources, jurisdiction: l.detail?.jurisdiction }).online
    if (on && !acc.lookups.some((x) => x.name === on || (l.detail?.host && x.name === l.detail.host))) acc.lookups.push({ name: on, local: false, count: 1 })
  }
  // Metadata only (F-11): the title is the kind of request, never what was
  // asked — also for log lines written before activity.js stopped storing
  // the question text, so old records are redacted on read too.
  return finishEntry({
    id: r.rid || `a_${String(r.matter || 'none')}_${r.at}`,
    type: 'request',
    kind: r.kind || 'question',
    at: r.at,
    title: kindWord(r.kind, lang),
    asked: '',
    window: windowWord(r.client, lang),
    matterId: r.matter || null,
    matter: matterTitle(r.matter),
    documents: (r.files || []).length,
    ...(r.panel ? { panel: r.panel } : {}),
    files: (r.saved || []).slice(0, 10),
    outcome: r.result || 'done',
    result: resultText(r, lang),
    ms: r.ms || 0,
    ...acc,
  }, lang)
}

function standaloneTitle(e, acc, lang) {
  if (isDe(lang)) {
    if (e.provider === 'permissions') return `Erlaubnis: ${acc.permissions[0] ? `${ACTION_DE[acc.permissions[0].what] || acc.permissions[0].what} — ${acc.permissions[0].decision === 'allowed' ? 'erlaubt' : acc.permissions[0].decision === 'denied' ? 'verweigert' : acc.permissions[0].decision}` : 'Routine-Schritt erlaubt'}`
    if (e.provider === 'hook') return 'Die Regel Ihrer Kanzlei'
    if (e.provider === 'mcp-server') return 'Ein anderes Programm hat OpenLex verwendet'
    if (e.call === 'redaction-check') return e.decision === 'cancelled' ? 'Schwärzungsprüfung abgebrochen' : 'Schwärzungsprüfung'
    if (e.call === 'decision') return 'Entscheidungsmodell verwendet'
    if (e.call === 'monitor') return 'Prüfung auf Rechtsänderungen'
    if (e.call === 'test') return 'Test der KI-Verbindung'
    if (e.call === 'law_source' || (e.provider === 'web' && /^source:/.test(String(e.call)))) return 'Recht online nachgeschlagen'
    if (String(e.provider).startsWith('source:')) return 'Suche in der Datenbank Ihrer Kanzlei'
    if (String(e.provider).startsWith('mcp:')) return 'Connector verwendet'
    if (e.provider === 'web') return 'Online nachgeschlagen'
    if (e.decision === 'blocked') return /redaction check/i.test(e.reason || '') ? 'KI-Aufruf zurückgehalten: die Schwärzungsprüfung wurde nicht durchgeführt' : 'KI-Aufruf von Ihrer Mandantendaten-Regel gestoppt'
    return 'KI außerhalb einer Frage verwendet (zum Beispiel eine Zusammenfassung oder Prüfung)'
  }
  if (e.provider === 'permissions') return `Permission: ${acc.permissions[0] ? `${acc.permissions[0].what} — ${acc.permissions[0].decision}` : 'routine step allowed'}`
  if (e.provider === 'hook') return 'Your firm\'s rule'
  if (e.provider === 'mcp-server') return 'Another program used OpenLex'
  if (e.call === 'redaction-check') return e.decision === 'cancelled' ? 'Redaction check cancelled' : 'Redaction check'
  if (e.call === 'decision') return 'Decision model used'
  if (e.call === 'monitor') return 'Check for law updates'
  if (e.call === 'test') return 'Test of the AI connection'
  if (e.call === 'law_source' || (e.provider === 'web' && /^source:/.test(String(e.call)))) return 'Looked up the law online'
  if (String(e.provider).startsWith('source:')) return 'Search in your firm\'s database'
  if (String(e.provider).startsWith('mcp:')) return 'Connector used'
  if (e.provider === 'web') return 'Looked up online'
  if (e.decision === 'blocked') return /redaction check/i.test(e.reason || '') ? 'AI call held back: the redaction check was not done' : 'AI call stopped by your client-data rule'
  return 'AI used outside a question (for example a summary or a check)'
}

/** A law source's allowed policy check: the call that follows is the entry. */
const lawGateLine = (e) => e.decision === 'allowed' && ((e.provider === 'web' && /^source:/.test(String(e.call))) || (e.call === 'law_source' && e.ok === undefined))

/** Audit lines that belong to no request: one entry each, runs of the same thing folded. */
function standaloneEntries(lines, lang) {
  const out = []
  let cur = null
  const sig = (e) => `${e.provider}|${e.matter || ''}|${e.call}|${e.decision}|${e.by || ''}|${e.region || ''}`
  for (const e of lines) {
    if (lawGateLine(e)) continue
    if (e.preSend) continue // llm.js pre-send gate line; its outcome line is the entry
    if (cur && cur.sig === sig(e) && Date.parse(e.ts) - Date.parse(cur.last) <= 10 * 60000) {
      absorb(cur.acc, e)
      cur.last = e.ts
      cur.n++
      continue
    }
    cur = { sig: sig(e), first: e, last: e.ts, n: 1, acc: emptyAcc() }
    absorb(cur.acc, e)
    out.push(cur)
  }
  return out.map((g) => {
    const e = g.first
    const ms = Math.max(0, Date.parse(g.last) - Date.parse(e.ts))
    return finishEntry({
      id: `l_${e.ts}_${e.provider}`,
      type: e.call === 'redaction-check' ? 'check' : e.provider === 'permissions' || e.provider === 'hook' ? 'permission' : e.decision === 'blocked' ? 'blocked' : ['web', 'mcp-server'].includes(e.provider) || /^(source|mcp):/.test(e.provider) ? 'lookup' : 'call',
      kind: e.call || '',
      at: e.ts,
      title: `${standaloneTitle(e, g.acc, lang)}${g.n > 1 ? ` (${g.n}×)` : ''}`,
      asked: '',
      window: windowWord(e.client, lang),
      matterId: e.matter || null,
      matter: matterTitle(e.matter),
      documents: 0,
      files: [],
      outcome: e.ok === false ? 'failed' : 'done',
      result: e.ok === false ? (isDe(lang) ? 'Hat nicht funktioniert (ein Fehler)' : 'Did not work (an error)') : '',
      ms: e.ms && g.n === 1 ? e.ms : ms,
      ...g.acc,
    }, lang)
  })
}

/** All entries of a selection (before filters on `left`, service, kind), newest first. */
function build(matterId, lang) {
  const requests = loadRequests(matterId).filter((r) => r.at).sort((a, b) => String(a.at).localeCompare(String(b.at)))
  const audit = loadAudit(matterId).filter((e) => e.ts).sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
  const byRid = new Map(requests.filter((r) => r.rid).map((r) => [r.rid, []]))
  const byIdx = requests.map(() => [])
  const spans = requests.map((r) => { const t = Date.parse(r.at); return { t0: t - 1000, t1: t + (r.ms || 0) + GRACE_MS, matter: r.matter || null } })
  const loose = []
  for (const e of audit) {
    if (e.rid && byRid.has(e.rid)) { byRid.get(e.rid).push(e); continue }
    // A request whose record is gone (retention) or still running; scheduled checks and outside programs never belong to one.
    if (e.rid || e.call === 'monitor' || e.call === 'mcp-serve') { loose.push(e); continue }
    // Older lines (no request id): the request of the same matter running at that time.
    const t = Date.parse(e.ts)
    let pick = -1
    for (let i = spans.length - 1; i >= 0; i--) {
      const s = spans[i]
      if (s.t0 > t || requests[i].rid) continue
      if (t <= s.t1 && (s.matter || null) === (e.matter || null)) { pick = i; break }
      if (s.t1 < t - 6 * 3600000) break
    }
    if (pick >= 0) byIdx[pick].push(e)
    else loose.push(e)
  }
  const entries = requests.map((r, i) => requestEntry(r, [...(r.rid ? byRid.get(r.rid) || [] : []), ...byIdx[i]], lang))
  entries.push(...standaloneEntries(loose, lang))
  // Newest first; entries of the same moment in the order they were written, reversed.
  return entries.map((x, i) => [x, i]).sort(([a, i], [b, j]) => String(b.at).localeCompare(String(a.at)) || j - i).map(([x]) => x)
}

// ── filters and summary ──────────────────────────────────────────────────
const localDay = (iso) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const DAY = /^\d{4}-\d{2}-\d{2}$/

function checkDay(v, name) {
  if (v === undefined || v === null || v === '') return null
  if (!DAY.test(String(v))) throw new Error(`${name} must be a date like 2026-10-29`)
  return String(v)
}

function matches(x, { from, to, left, service, kind }) {
  const d = localDay(x.at)
  if (from && d < from) return false
  if (to && d > to) return false
  if (left && !x.left) return false
  if (service) {
    const s = String(service).toLowerCase()
    const hit = x.ai.some((a) => a.provider === s || a.service.toLowerCase().includes(s)) || x.lookups.some((l) => (s === 'web' ? !l.local : l.name.toLowerCase().includes(s)))
    if (!hit) return false
  }
  if (kind && x.type !== kind && x.kind !== kind) return false
  return true
}

/** Counts for a selection, and the one line front ends show. */
function summarize(entries, lang) {
  const services = new Map()
  const online = new Map()
  let aiCalls = 0
  let localCalls = 0
  let leftCalls = 0
  const perms = { asked: 0, allowed: 0, denied: 0 }
  let blocked = 0
  for (const x of entries) {
    const seen = new Set()
    for (const s of x.ai) {
      aiCalls += s.calls
      if (s.local) { localCalls += s.calls; continue }
      leftCalls += s.calls
      const k = s.service
      const g = services.get(k) || { service: s.service, provider: s.provider, region: s.region, entries: 0, calls: 0, hiddenCalls: 0 }
      g.calls += s.calls
      if (s.namesHidden) g.hiddenCalls += s.calls
      if (!seen.has(k)) { g.entries++; seen.add(k) }
      services.set(k, g)
    }
    for (const l of x.lookups.filter((y) => !y.local)) online.set(l.name, (online.get(l.name) || 0) + l.count)
    for (const p of x.permissions) {
      if (p.asked) perms.asked++
      if (p.decision === 'denied') perms.denied++
      else if (p.decision === 'allowed') perms.allowed++
    }
    blocked += x.blocked.length
  }
  const left = [...services.values()].map((g) => ({ ...g, namesHidden: g.hiddenCalls === g.calls ? 'all' : g.hiddenCalls ? 'some' : 'none' }))
  const lookups = [...online.values()].reduce((a, b) => a + b, 0)
  const s = {
    requests: entries.filter((x) => x.type === 'request').length,
    entries: entries.length,
    aiCalls,
    localCalls,
    left: { entries: entries.filter((x) => x.left).length, calls: leftCalls, services: left },
    online: { lookups, sources: [...online.keys()] },
    permissions: perms,
    blocked,
  }
  s.text = summaryText(s, lang)
  return s
}

function summaryText(s, lang) {
  if (isDe(lang)) {
    const parts = [plural(s.requests, 'Anfrage', 'Anfragen')]
    for (const g of s.left.services) parts.push(`${g.entries} an ${g.service} gesendet${g.namesHidden === 'all' ? ', Namen und Nummern verdeckt' : g.namesHidden === 'some' ? ', Namen und Nummern teilweise verdeckt' : ', Namen und Nummern nicht verdeckt'}`)
    if (!s.left.services.length) parts.push(s.aiCalls ? 'KI nur auf diesem Computer' : 'keine KI-Aufrufe')
    if (s.online.lookups) parts.push(plural(s.online.lookups, 'Online-Nachschlagen', 'Online-Nachschlagen'))
    if (s.permissions.denied) parts.push(`${plural(s.permissions.denied, 'Erlaubnis', 'Erlaubnisse')} verweigert`)
    else if (s.permissions.asked) parts.push(`${plural(s.permissions.asked, 'Erlaubnis', 'Erlaubnisse')} angefragt`)
    if (s.blocked) parts.push(`${s.blocked} von der Mandantendaten-Regel gestoppt`)
    return parts.join(' · ')
  }
  const parts = [plural(s.requests, 'request')]
  for (const g of s.left.services) parts.push(`${g.entries} sent to ${g.service}${g.namesHidden === 'all' ? ', names and numbers hidden' : g.namesHidden === 'some' ? ', names and numbers hidden in some' : ', names and numbers not hidden'}`)
  if (!s.left.services.length) parts.push(s.aiCalls ? 'AI only on this computer' : 'no AI calls')
  if (s.online.lookups) parts.push(plural(s.online.lookups, 'online lookup'))
  if (s.permissions.denied) parts.push(`${plural(s.permissions.denied, 'permission')} denied`)
  else if (s.permissions.asked) parts.push(`${plural(s.permissions.asked, 'permission')} asked`)
  if (s.blocked) parts.push(`${s.blocked} stopped by the client-data rule`)
  return parts.join(' · ')
}

/**
 * The record for a selection.
 * @returns {{ entries, summary, total, nextCursor, filters }}
 */
function list({ matterId = null, from = null, to = null, left = false, service = null, kind = null, limit = 50, cursor = null, lang = null } = {}) {
  const f = { from: checkDay(from, 'from'), to: checkDay(to, 'to'), left: left === true || left === '1' || left === 'true', service: service || null, kind: kind || null }
  const all = build(matterId || null, lang).filter((x) => matches(x, f))
  const max = Math.max(1, Math.min(parseInt(limit, 10) || 50, 500))
  const offset = Math.max(0, parseInt(cursor, 10) || 0)
  const page = all.slice(offset, offset + max)
  return {
    matter: matterId ? { id: matterId, title: matterTitle(matterId) } : null,
    filters: { matterId: matterId || null, ...f },
    lang: isDe(lang) ? 'de' : 'en',
    summary: summarize(all, lang),
    total: all.length,
    entries: page,
    nextCursor: offset + max < all.length ? String(offset + max) : null,
  }
}

// ── verification ─────────────────────────────────────────────────────────
function chainFiles(lang) {
  const de = isDe(lang)
  const files = []
  if (fs.existsSync(AUDIT_PATH())) files.push({ file: AUDIT_PATH(), name: de ? 'Protokoll (KI-Aufrufe, Online-Abfragen, Erlaubnisse)' : 'Audit log (AI calls, online lookups, permissions)' })
  for (const f of activityFiles()) {
    const id = path.basename(f, '.jsonl')
    const t = id === 'none' ? (de ? 'schnelle Fragen (ohne Akte)' : 'quick questions (no matter)') : (matterTitle(id) || id)
    files.push({ file: f, name: de ? `Anfragen: ${t}` : `Requests: ${t}` })
  }
  return files
}

/** chain.js writes its break reasons and notes in English; the German record says them in German. */
function chainTextDe(s) {
  if (!s) return s
  return String(s)
    .replace(/^Line (\d+) was changed after it was written\.$/, 'Zeile $1 wurde nach dem Schreiben verändert.')
    .replace(/^The chain does not link up at line (\d+): an entry before it was removed, moved or added\.$/, 'Die Kette stimmt ab Zeile $1 nicht: ein Eintrag davor wurde entfernt, verschoben oder hinzugefügt.')
    .replace(/^Line 1 does not start the record: earlier entries were removed\.$/, 'Zeile 1 beginnt das Protokoll nicht: frühere Einträge wurden entfernt.')
    .replace(/^Line (\d+) claims that older entries were removed, but it is not at the start of the file\.$/, 'Zeile $1 behauptet, ältere Einträge seien entfernt worden, steht aber nicht am Anfang der Datei.')
    .replace(/^The (\d+) entr(?:y|ies) written before the record was sealed \(above line (\d+)\) were changed, removed or added to\.$/, 'Die $1 Einträge vor der Versiegelung (über Zeile $2) wurden verändert, entfernt oder hinzugefügt.')
    .replace(/^Line (\d+) was added without being sealed\.$/, 'Zeile $1 wurde hinzugefügt, ohne versiegelt zu werden.')
    .replace(/^\d+ entr(?:y|ies) at line \d+ (?:was|were) written without a fingerprint .*$/, (m) => { const n = +m.match(/^\d+/)[0]; const line = m.match(/at line (\d+)/)[1]; return `${n} ${n === 1 ? 'Eintrag' : 'Einträge'} ab Zeile ${line} ${n === 1 ? 'wurde' : 'wurden'} ohne Fingerabdruck geschrieben (zum Beispiel von einer älteren OpenLex-Version) und danach versiegelt.` })
    .replace(/^\d+ entr(?:y|ies) at the end \(from line (\d+)\) .*$/, (m) => { const n = +m.match(/^\d+/)[0]; return `${n} ${n === 1 ? 'Eintrag' : 'Einträge'} am Ende (ab Zeile ${m.match(/from line (\d+)/)[1]}) ${n === 1 ? 'hat' : 'haben'} noch keinen Fingerabdruck; OpenLex versiegelt ${n === 1 ? 'ihn' : 'sie'} beim nächsten Schreiben.` })
}

/** Seal what was written before the chain existed (once) — at startup. */
function sealAll() {
  for (const { file } of chainFiles()) {
    try { chain.seal(file) } catch (err) { console.warn('[record] seal failed:', path.basename(file), err.message) }
  }
}

/** Check every chain. → { ok, text, files: [{ name, ok, entries, broken, notes }], fingerprint } */
function verify(lang) {
  const de = isDe(lang)
  const files = chainFiles(lang).map(({ file, name }) => {
    const v = chain.verify(file)
    return { name, file: path.basename(file), ok: v.ok, entries: v.entries + v.sealedBefore + v.unsealed, head: v.head, broken: de && v.broken ? { ...v.broken, why: chainTextDe(v.broken.why) } : v.broken, notes: de ? (v.notes || []).map(chainTextDe) : v.notes }
  })
  const bad = files.filter((f) => !f.ok)
  const fingerprint = chain.sha(files.map((f) => `${f.file}:${f.head || '-'}:${f.entries}`).sort().join('\n')).slice(0, 32).replace(/(.{4})(?!$)/g, '$1 ')
  const text = de
    ? bad.length
      ? `Protokoll verändert: ${bad.map((f) => `${f.name} — ${f.broken.why}`).join('; ')}`
      : files.length ? `Protokoll intakt: alle ${plural(files.length, 'Protokoll', 'Protokolle')} geprüft, keine Zeile verändert, entfernt oder verschoben.` : 'Noch nichts aufgezeichnet.'
    : bad.length
      ? `Record changed: ${bad.map((f) => `${f.name} — ${f.broken.why}`).join('; ')}`
      : files.length ? `Record intact: all ${plural(files.length, 'log')} checked, no line changed, removed or moved.` : 'Nothing recorded yet.'
  return { ok: !bad.length, text, checkedAt: new Date().toISOString(), files, fingerprint }
}

// ── retention ────────────────────────────────────────────────────────────
// Size bound for chain logs (activity/audit). Time-based retention is the
// default policy (keepMonths, off by default); this bound prevents unbounded
// growth regardless. Owner-tunable via OPENLEX_RECORD_MAX_BYTES (bytes).
const DEFAULT_MAX_CHAIN_BYTES = 512 * 1024
function maxChainBytes() { return Math.max(64 * 1024, parseInt(process.env.OPENLEX_RECORD_MAX_BYTES, 10) || DEFAULT_MAX_CHAIN_BYTES) }

function settings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))
    const n = parseInt(s.keepMonths, 10)
    return { keepMonths: n > 0 ? n : null }
  } catch (err) {
    // A missing file is the default; a damaged one is reported so the next
    // save cannot silently replace it with the default (providers.json pattern).
    if (err.code === 'ENOENT') return { keepMonths: null }
    return { keepMonths: null, unreadable: err }
  }
}

function setSettings({ keepMonths } = {}) {
  const cur = settings()
  if (cur.unreadable) throw new Error(`record.json cannot be read; fix it first (${cur.unreadable.message})`)
  const n = keepMonths === null || keepMonths === undefined || keepMonths === '' || keepMonths === 'all' ? null : parseInt(keepMonths, 10)
  if (n !== null && !(n >= 1 && n <= 600)) throw new Error('keep the record for 1 to 600 months, or "all" (the default)')
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true })
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ keepMonths: n }, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, SETTINGS_PATH)
  return { keepMonths: n, applied: applyRetention() }
}

/** Remove entries older than the setting, each log with a marker. → [{ name, removed }] */
function applyRetention(now = new Date()) {
  const { keepMonths } = settings()
  const out = []
  if (keepMonths) {
    const cut = new Date(now)
    cut.setMonth(cut.getMonth() - keepMonths)
    for (const { file, name } of chainFiles()) {
      try {
        const removed = chain.prune(file, cut.toISOString(), now)
        if (removed) out.push({ name, removed })
      } catch (err) { out.push({ name, error: err.message }) }
    }
  }
  // Size bound (independent of keepMonths): keep newest records, never grow
  // unbounded. Reuses chain.prune (verified, marker-preserving rewrite).
  for (const { file, name } of chainFiles()) {
    try {
      let size = 0; try { size = fs.statSync(file).size } catch { continue }
      const limit = maxChainBytes(); if (size <= limit) continue
      for (let i = 0; i < 40 && size > limit; i++) {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
        const entries = []
        for (const raw of lines) { try { const e = JSON.parse(raw); const ts = e.ts || e.at; if (ts && e.chain !== 'start') entries.push(ts) } catch {} }
        if (entries.length < 2) break
        const cut = entries[Math.max(0, Math.floor(entries.length * 0.25))]
        const removed = chain.prune(file, cut, now)
        if (!removed || !removed.count) break
        out.push({ name, removed, by: 'size' })
        try { size = fs.statSync(file).size } catch { break }
      }
    } catch (err) { out.push({ name, error: err.message, by: 'size' }) }
  }
  return out
}

// ── export ───────────────────────────────────────────────────────────────
const EXPLAIN_TITLE = 'What this record shows and what it never contains'
const EXPLAIN = [
  ['Shows', 'Every request made to OpenLex: when, from which window (Word, the terminal app, the command line), the kind of request (a question, an analysis, …) — never what was asked — the result (answered, number of proposed changes, names of files saved) and how long it took.'],
  ['AI used', 'Which AI service handled each request and where it ran: on this computer, or an online service and its region. For online services: whether names and numbers were hidden (pseudonymised) before sending, and whether you checked that first. Never what was hidden.'],
  ['Online', 'What was looked up online: only the website or database (for example RIS or EUR-Lex). Only search words or a web address go there, never documents.'],
  ['Permissions', 'Every permission decision: what OpenLex wanted to do (for example save a file), whether it was allowed, and who decided (you, a firm rule, a saved rule, or no answer in time).'],
  ['Never contains', 'The text of documents, the questions as sent to the AI, the AI\'s answers, the instructions given to the AI, file contents or search words. OpenLex does not store these in the record at all.'],
  ['Check', 'Every line of the record is linked to the line before it by a fingerprint (SHA-256). If a line is changed, removed or moved, the check fails and names the line. The check detects changes; it cannot prevent them, because the record is kept as files on this computer. Keep this export: its fingerprint lets you show later that the record has not changed since.'],
]
const EXPLAIN_TITLE_DE = 'Was dieses Protokoll zeigt und was es nie enthält'
const EXPLAIN_DE = [
  ['Zeigt', 'Jede Anfrage an OpenLex: wann, aus welchem Fenster (Word, die Terminal-App, die Kommandozeile), die Art der Anfrage (Frage, Analyse, …) — nie, was gefragt wurde — das Ergebnis (beantwortet, Zahl der Änderungsvorschläge, Namen gespeicherter Dateien) und wie lange es dauerte.'],
  ['Verwendete KI', 'Welcher KI-Dienst jede Anfrage bearbeitet hat und wo sie lief: auf diesem Computer oder ein Online-Dienst mit seiner Region. Bei Online-Diensten: ob Namen und Nummern vor dem Senden verdeckt (pseudonymisiert) wurden und ob Sie das zuerst geprüft haben. Nie, was verdeckt wurde.'],
  ['Online', 'Was online nachgeschlagen wurde: nur die Webseite oder Datenbank (zum Beispiel RIS oder EUR-Lex). Dorthin gehen nur Suchwörter oder eine Webadresse, nie Dokumente.'],
  ['Erlaubnisse', 'Jede Erlaubnisentscheidung: was OpenLex tun wollte (zum Beispiel eine Datei speichern), ob es erlaubt war und wer entschied (Sie, eine Kanzleiregel, eine gespeicherte Regel oder keine Antwort rechtzeitig).'],
  ['Nie enthalten', 'Die Texte von Dokumenten, die an die KI gesendeten Fragen, die Antworten der KI, die Anweisungen an die KI, Dateiinhalte oder Suchwörter. OpenLex speichert all das im Protokoll überhaupt nicht.'],
  ['Prüfung', 'Jede Zeile des Protokolls ist durch einen Fingerabdruck (SHA-256) mit der Zeile davor verknüpft. Wird eine Zeile verändert, entfernt oder verschoben, schlägt die Prüfung fehl und nennt die Zeile. Die Prüfung erkennt Änderungen; sie kann sie nicht verhindern, weil das Protokoll als Dateien auf diesem Computer liegt. Bewahren Sie diesen Export auf: Sein Fingerabdruck belegt später, dass sich das Protokoll seitdem nicht verändert hat.'],
]
const explainFor = (lang) => (isDe(lang) ? { title: EXPLAIN_TITLE_DE, rows: EXPLAIN_DE } : { title: EXPLAIN_TITLE, rows: EXPLAIN })

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function scopeText({ matterId, from, to, left, lang }) {
  if (isDe(lang)) return [
    matterId ? `Akte: ${matterTitle(matterId) || matterId}` : 'Alle Akten',
    from || to ? `Daten: ${from || 'Beginn'} bis ${to || 'heute'}` : 'Alle Daten',
    left ? 'Nur was diesen Computer verlassen hat' : '',
  ].filter(Boolean).join(' · ')
  return [
    matterId ? `Matter: ${matterTitle(matterId) || matterId}` : 'All matters',
    from || to ? `Dates: ${from || 'start'} to ${to || 'today'}` : 'All dates',
    left ? 'Only what left this computer' : '',
  ].filter(Boolean).join(' · ')
}

const csvCell = (s) => { const t = csvCellText(s); return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t }

function rowOf(x, lang) {
  // Entries are metadata only (F-11): the `what` cell is the kind of request.
  const de = isDe(lang)
  const cloud = x.ai.filter((s) => !s.local)
  return {
    when: stamp(new Date(x.at)),
    window: x.window || '',
    matter: x.matter || '',
    what: x.type !== 'request' ? x.title : kindWord(x.kind, lang),
    ai: x.ai.map((s) => s.local ? (de ? 'dieser Computer' : 'this computer') : s.service).join('; ') || '-',
    where: x.ai.length ? (cloud.length ? (x.ai.some((s) => s.local) ? (de ? 'dieser Computer und online' : 'this computer and online') : 'online') : (de ? 'dieser Computer' : 'this computer')) : '-',
    region: [...new Set(cloud.map((s) => s.region).filter(Boolean))].join('; '),
    names: cloud.length ? (cloud.every((s) => s.namesHidden) ? (de ? 'verdeckt' : 'hidden') : cloud.some((s) => s.namesHidden) ? (de ? 'teilweise verdeckt' : 'partly hidden') : (de ? 'nicht verdeckt' : 'not hidden')) : '',
    calls: x.calls,
    online: x.lookups.filter((l) => !l.local).map((l) => (de ? nameDe(l.name) : l.name)).join('; '),
    permissions: x.permissions.map((p) => de
      ? `${ACTION_DE[p.what] || nameDe(p.what)}: ${p.decision === 'allowed' ? 'erlaubt' : p.decision === 'denied' ? 'verweigert' : p.decision} (${byDe(p.by)})`
      : `${p.what}: ${p.decision} (${p.by})`).join('; '),
    blocked: x.blocked.map((b) => de ? `${nameDe(b.what)}: ${WHY_DE[b.why] || b.why}` : `${b.what}: ${b.why}`).join('; '),
    result: x.result || '',
    files: (x.files || []).join('; '),
    seconds: x.ms ? Math.round(x.ms / 1000) : '',
  }
}
const COLUMNS = [['when', 'When'], ['window', 'Window'], ['matter', 'Matter'], ['what', 'Kind of request'], ['ai', 'AI service'], ['where', 'Where it ran'], ['region', 'Region'], ['names', 'Client names'], ['calls', 'AI calls'], ['online', 'Looked up online'], ['permissions', 'Permissions'], ['blocked', 'Not sent'], ['result', 'Result'], ['files', 'Files saved'], ['seconds', 'Seconds']]
const COLUMNS_DE = [['when', 'Wann'], ['window', 'Fenster'], ['matter', 'Akte'], ['what', 'Art der Anfrage'], ['ai', 'KI-Dienst'], ['where', 'Wo sie lief'], ['region', 'Region'], ['names', 'Mandantennamen'], ['calls', 'KI-Aufrufe'], ['online', 'Online nachgeschlagen'], ['permissions', 'Erlaubnisse'], ['blocked', 'Nicht gesendet'], ['result', 'Ergebnis'], ['files', 'Dateien gespeichert'], ['seconds', 'Sekunden']]
const columnsFor = (lang) => (isDe(lang) ? COLUMNS_DE : COLUMNS)

function verifyLines(v, lang) {
  if (isDe(lang)) {
    const lines = [v.ok ? `✓ ${v.text}` : `✗ ${v.text}`, `Geprüft: ${stamp(new Date(v.checkedAt))}`, `Fingerabdruck des gesamten Protokolls: ${v.fingerprint}`]
    for (const f of v.files) lines.push(`${f.ok ? '✓' : '✗'} ${f.name}: ${plural(f.entries, 'Zeile', 'Zeilen')}${f.broken ? ` — ${f.broken.why}` : ''}${f.head ? ` · letzter Fingerabdruck ${f.head.slice(0, 16)}…` : ''}`)
    for (const f of v.files) for (const n of f.notes || []) lines.push(`Hinweis (${f.name}): ${n}`)
    return lines
  }
  const lines = [v.ok ? `✓ ${v.text}` : `✗ ${v.text}`, `Checked: ${stamp(new Date(v.checkedAt))}`, `Fingerprint of the whole record: ${v.fingerprint}`]
  for (const f of v.files) lines.push(`${f.ok ? '✓' : '✗'} ${f.name}: ${plural(f.entries, 'line')}${f.broken ? ` — ${f.broken.why}` : ''}${f.head ? ` · last fingerprint ${f.head.slice(0, 16)}…` : ''}`)
  for (const f of v.files) for (const n of f.notes || []) lines.push(`Note (${f.name}): ${n}`)
  return lines
}

function toMarkdown(r, v, opts) {
  const de = isDe(opts.lang)
  const ex = explainFor(opts.lang)
  const cols = columnsFor(opts.lang)
  const out = [de ? `# KI-Protokoll — ${opts.matterId ? (r.matter?.title || opts.matterId) : 'alle Akten'}` : `# AI record — ${opts.matterId ? (r.matter?.title || opts.matterId) : 'all matters'}`, '', de ? `${scopeText(opts)} · erstellt ${stamp()} von OpenLex` : `${scopeText(opts)} · made ${stamp()} by OpenLex`, '', `## ${ex.title}`, '']
  for (const [k, t] of ex.rows) out.push(`- **${k}.** ${t}`)
  if (de) out.push('', '## Zusammenfassung', '', r.summary.text, '',
    `- Anfragen: ${r.summary.requests} (Einträge insgesamt: ${r.summary.entries})`,
    `- KI-Aufrufe: ${r.summary.aiCalls} (${r.summary.localCalls} auf diesem Computer, ${r.summary.left.calls} nach außen gesendet)`,
    ...r.summary.left.services.map((g) => `- Gesendet an ${g.service}: ${plural(g.entries, 'Eintrag', 'Einträge')}, ${plural(g.calls, 'Aufruf', 'Aufrufe')}, Namen und Nummern ${g.namesHidden === 'all' ? 'verdeckt' : g.namesHidden === 'some' ? 'teilweise verdeckt' : 'nicht verdeckt'}`),
    `- Online-Nachschlagen: ${r.summary.online.lookups}${r.summary.online.sources.length ? ` (${r.summary.online.sources.join(', ')})` : ''}`,
    `- Erlaubnisse: ${r.summary.permissions.asked} angefragt, ${r.summary.permissions.allowed} erlaubt, ${r.summary.permissions.denied} verweigert`,
    `- Von der Mandantendaten-Regel gestoppt: ${r.summary.blocked}`,
    '', '## Einträge', '')
  else out.push('', '## Summary', '', r.summary.text, '',
    `- Requests: ${r.summary.requests} (entries in total: ${r.summary.entries})`,
    `- AI calls: ${r.summary.aiCalls} (${r.summary.localCalls} on this computer, ${r.summary.left.calls} sent outside)`,
    ...r.summary.left.services.map((g) => `- Sent to ${g.service}: ${plural(g.entries, 'entry', 'entries')}, ${plural(g.calls, 'call')}, names and numbers ${g.namesHidden === 'all' ? 'hidden' : g.namesHidden === 'some' ? 'hidden in some' : 'not hidden'}`),
    `- Online lookups: ${r.summary.online.lookups}${r.summary.online.sources.length ? ` (${r.summary.online.sources.join(', ')})` : ''}`,
    `- Permissions: ${r.summary.permissions.asked} asked, ${r.summary.permissions.allowed} allowed, ${r.summary.permissions.denied} denied`,
    `- Stopped by the client-data rule: ${r.summary.blocked}`,
    '', '## Entries', '')
  if (!r.entries.length) out.push(de ? 'Für diese Auswahl ist nichts aufgezeichnet.' : 'Nothing recorded for this selection.')
  else {
    out.push(`| ${cols.map(([, h]) => h).join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`)
    for (const x of r.entries) { const row = rowOf(x, opts.lang); out.push(`| ${cols.map(([k]) => String(row[k] ?? '').replace(/\|/g, '/')).join(' | ')} |`) }
  }
  out.push('', de ? '## Prüfung' : '## Check', '', ...verifyLines(v, opts.lang).map((l) => `- ${l}`), '')
  return out.join('\n')
}

function toCsv(r, v, opts) {
  // The explanation, summary and check as single-cell rows above the table:
  // spreadsheet programs show them; the table starts after the blank row.
  const de = isDe(opts.lang)
  const ex = explainFor(opts.lang)
  const cols = columnsFor(opts.lang)
  const head = [de ? `KI-Protokoll — ${scopeText(opts)} — erstellt ${stamp()} von OpenLex` : `AI record — ${scopeText(opts)} — made ${stamp()} by OpenLex`, `${ex.title}:`, ...ex.rows.map(([k, t]) => `${k}: ${t}`), `${de ? 'Zusammenfassung' : 'Summary'}: ${r.summary.text}`, ...verifyLines(v, opts.lang)]
  return [...head.map(csvCell), '', cols.map(([, h]) => csvCell(h)).join(','), ...r.entries.map((x) => { const row = rowOf(x, opts.lang); return cols.map(([k]) => csvCell(row[k])).join(',') })].join('\n') + '\n'
}

function toPdf(r, v, opts) {
  const { renderPdf } = require('./pdf')
  const de = isDe(opts.lang)
  const ex = explainFor(opts.lang)
  const s = r.summary
  const sections = de ? [
    { title: `KI-Protokoll - ${opts.matterId ? (r.matter?.title || opts.matterId) : 'alle Akten'}`, rows: [['Auswahl', scopeText(opts)], ['Erstellt', `${stamp()} von OpenLex`]] },
    { title: ex.title, rows: ex.rows },
    { title: 'Zusammenfassung', rows: [['In Kürze', s.text], ['Anfragen', String(s.requests)], ['KI-Aufrufe', `${s.aiCalls} (${s.localCalls} auf diesem Computer, ${s.left.calls} nach außen gesendet)`], ...s.left.services.map((g) => ['Gesendet an', `${g.service}: ${plural(g.entries, 'Eintrag', 'Einträge')}, ${plural(g.calls, 'Aufruf', 'Aufrufe')}, Namen und Nummern ${g.namesHidden === 'all' ? 'verdeckt' : g.namesHidden === 'some' ? 'teilweise verdeckt' : 'nicht verdeckt'}`]), ['Online', `${s.online.lookups}${s.online.sources.length ? ` (${s.online.sources.join(', ')})` : ''}`], ['Erlaubnisse', `${s.permissions.asked} angefragt, ${s.permissions.allowed} erlaubt, ${s.permissions.denied} verweigert`], ['Nicht gesendet', String(s.blocked)]] },
    { title: `Einträge (${r.entries.length})`, rows: r.entries.length ? r.entries.map((x) => [stamp(new Date(x.at)), [x.type !== 'request' ? x.title : kindWord(x.kind, opts.lang), ...x.lines].join(' | ')]) : [['', 'Für diese Auswahl ist nichts aufgezeichnet.']] },
    { title: 'Prüfung', rows: verifyLines(v, opts.lang).map((l, i) => [i === 0 ? (v.ok ? 'Intakt' : 'Verändert') : '', l.replace(/^[✓✗] /, (m) => (m.startsWith('✓') ? '[ok] ' : '[verändert] '))]) },
  ] : [
    { title: `AI record - ${opts.matterId ? (r.matter?.title || opts.matterId) : 'all matters'}`, rows: [['Selection', scopeText(opts)], ['Made', `${stamp()} by OpenLex`]] },
    { title: ex.title, rows: ex.rows },
    { title: 'Summary', rows: [['In short', s.text], ['Requests', String(s.requests)], ['AI calls', `${s.aiCalls} (${s.localCalls} on this computer, ${s.left.calls} sent outside)`], ...s.left.services.map((g) => ['Sent to', `${g.service}: ${plural(g.entries, 'entry', 'entries')}, ${plural(g.calls, 'call')}, names and numbers ${g.namesHidden === 'all' ? 'hidden' : g.namesHidden === 'some' ? 'hidden in some' : 'not hidden'}`]), ['Online', `${s.online.lookups}${s.online.sources.length ? ` (${s.online.sources.join(', ')})` : ''}`], ['Permissions', `${s.permissions.asked} asked, ${s.permissions.allowed} allowed, ${s.permissions.denied} denied`], ['Not sent', String(s.blocked)]] },
    { title: `Entries (${r.entries.length})`, rows: r.entries.length ? r.entries.map((x) => [stamp(new Date(x.at)), [x.type !== 'request' ? x.title : kindWord(x.kind), ...x.lines].join(' | ')]) : [['', 'Nothing recorded for this selection.']] },
    { title: 'Check', rows: verifyLines(v).map((l, i) => [i === 0 ? (v.ok ? 'Intact' : 'Changed') : '', l.replace(/^[✓✗] /, (m) => (m.startsWith('✓') ? '[ok] ' : '[changed] '))]) },
  ]
  return renderPdf(sections)
}

/**
 * The record as a file: in the matter folder, or the "records" folder of
 * the workspace for all matters. Entries are metadata only in every format
 * (F-11) — `titles` is accepted for legacy callers and ignored: the
 * question text is never exported. `lang: 'de'` writes the German record.
 * With write:false nothing is written (F-10/F-26): `file` is the suggested
 * absolute path and the rendered bytes come back in `data` for the save
 * dialog, which writes only on confirm. The default writes directly —
 * the CLI/Word-pane path, where the click/command is the confirmation.
 */
function exportRecord({ matterId = null, from = null, to = null, left = false, format = 'pdf', titles = true, write = true, lang = null } = {}, now = new Date()) {
  void titles
  const fmt = String(format || 'pdf').toLowerCase()
  if (!['pdf', 'csv', 'md'].includes(fmt)) throw new Error('format must be pdf, csv or md')
  const opts = { matterId: matterId || null, from: checkDay(from, 'from'), to: checkDay(to, 'to'), left: !!left && left !== '0', lang: isDe(lang) ? 'de' : 'en' }
  const r = list({ ...opts, limit: 500 })
  // Everything in the selection, not one page.
  if (r.total > r.entries.length) r.entries = build(opts.matterId, opts.lang).filter((x) => matches(x, { ...opts, left: opts.left }))
  const v = verify(opts.lang)
  const ws = require('./workspace')
  const folder = opts.matterId ? require('./matterpath').folder(opts.matterId) : 'records'
  const name = `ai-record-${stamp(now).replace(/[ :]/g, '-')}.${fmt}`
  const rel = `${folder}/${name}`
  if (write === false) {
    const buf = fmt === 'pdf' ? toPdf(r, v, opts) : Buffer.from(fmt === 'csv' ? toCsv(r, v, opts) : toMarkdown(r, v, opts), 'utf8')
    const mime = fmt === 'pdf' ? 'application/pdf' : fmt === 'csv' ? 'text/csv' : 'text/markdown'
    return { file: ws.resolve(rel), name, mime, bytes: buf.length, data: buf.toString('base64'), written: false, format: fmt, entries: r.entries.length, verified: v.ok, fingerprint: v.fingerprint }
  }
  const file = fmt === 'pdf' ? ws.writeFileBinary(rel, toPdf(r, v, opts)) : ws.writeFile(rel, fmt === 'csv' ? toCsv(r, v, opts) : toMarkdown(r, v, opts))
  return { file, format: fmt, entries: r.entries.length, verified: v.ok, fingerprint: v.fingerprint }
}

// ── local API ────────────────────────────────────────────────────────────
const ROUTES = new Set(['/api/record', '/api/record/verify', '/api/record/export', '/api/record/settings'])

/**
 * GET  /api/record?matterId=&from=&to=&left=1&service=&kind=&limit=&cursor=[&lang=de][&verify=0]
 * GET  /api/record/verify[?lang=de]
 * POST /api/record/export { matterId?, from?, to?, left?, format: pdf|csv|md, lang? }
 * GET|POST /api/record/settings { keepMonths: N | null }
 * → { status, json } or null when the path is not one of these.
 */
async function handle(method, p, params, body = {}) {
  if (!ROUTES.has(p)) return null
  const get = (k) => (params && typeof params.get === 'function' ? params.get(k) : params?.[k]) ?? null
  try {
    if (method === 'GET' && p === '/api/record') {
      const lang = get('lang')
      const r = list({ matterId: get('matterId'), from: get('from'), to: get('to'), left: get('left'), service: get('service'), kind: get('kind'), limit: get('limit'), cursor: get('cursor'), lang })
      if (get('verify') !== '0') r.verify = (({ ok, text, fingerprint, checkedAt }) => ({ ok, text, fingerprint, checkedAt }))(verify(lang))
      r.line = r.verify ? `${r.summary.text} · ${r.verify.ok ? (isDe(lang) ? 'Protokoll intakt ✓' : 'record intact ✓') : (isDe(lang) ? 'Protokoll verändert ✗' : 'record changed ✗')}` : r.summary.text
      return { status: 200, json: r }
    }
    if (method === 'GET' && p === '/api/record/verify') return { status: 200, json: verify(get('lang')) }
    if (method === 'POST' && p === '/api/record/export') return { status: 200, json: { ok: true, ...exportRecord(body || {}) } }
    if (p === '/api/record/settings') {
      if (method === 'GET') return { status: 200, json: settings() }
      if (method === 'POST') return { status: 200, json: { ok: true, ...setSettings(body || {}) } }
    }
    return { status: 404, json: { error: 'not found' } }
  } catch (err) {
    return { status: 400, json: { error: err.message } }
  }
}

/**
 * How often each law source answered a lookup in one matter, from the audit
 * log (one pass over the matter's lines): { <source id>: count }. Counts the
 * calls that were made and answered (call "law_source", ok: true); the
 * permission checks before a call and failed calls are not counted.
 */
function sourceUses(matterId) {
  const out = {}
  if (!matterId) return out
  for (const e of loadAudit(matterId)) {
    if (e.call !== 'law_source' || e.ok !== true || !String(e.provider || '').startsWith('source:')) continue
    const id = String(e.provider).slice(7)
    out[id] = (out[id] || 0) + 1
  }
  return out
}

module.exports = { sourceUses, list, build, summarize, verify, sealAll, exportRecord, settings, setSettings, applyRetention, handle, toMarkdown, toCsv, SETTINGS_PATH, EXPLAIN, EXPLAIN_TITLE, maxChainBytes, DEFAULT_MAX_CHAIN_BYTES }
