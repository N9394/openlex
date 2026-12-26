// The chat commands ("/model", "/record", "/help" …) for the desktop App.
// The list comes from the OpenLex engine (GET /api/commands?surface=app,
// sidecar/src/commands.js) — the same list the terminal app and the Word
// pane use — so a lawyer meets the same commands in every window. This file
// is the plain logic (no React): load, filter, parse.

import i18n from '../i18n'

export interface ChatCommand {
  name: string
  args: string
  help: string
  description: { en: string; de: string }
  surfaces: string[]
}

export interface Engine {
  call: (method: string, path: string, body?: unknown) => Promise<any>
  /** SSE endpoint (POST): onEvent per event; resolves when the stream ends. `id` lets stop() end it. */
  stream?: (path: string, body: unknown, onEvent: (ev: any) => void, id?: string) => Promise<{ ok: boolean; stopped?: boolean }>
  stop?: (id: string) => Promise<{ ok: boolean }>
}

/** The engine bridge (Electron preload), or null in a plain browser build. */
export const engine = (): Engine | null => (typeof window !== 'undefined' && (window as any).lexvault?.engine) || null

/** The App's commands from the engine, described in `lang` (German or English). */
export async function loadCommands(lang: string): Promise<ChatCommand[]> {
  const e = engine()
  if (!e) return []
  const r = await e.call('GET', `/api/commands?surface=app&lang=${encodeURIComponent(lang || 'en')}`)
  return Array.isArray(r?.commands) ? r.commands : []
}

/** The App commands before the engine's list arrives (or if it never does): the same names the
 *  engine serves for this window (sidecar commands.js, surface "app") with their English/German
 *  words, so "/" and "/model" are commands from the first keystroke — never a chat bubble while
 *  the list is still loading (F-02). A test pins these names to the engine list. */
const FALLBACK_RAW: { name: string; args: string; en: string; de: string }[] = [
  { name: 'model', args: '[local | anthropic | openrouter:MODEL]', en: 'where the AI runs: on this computer, with an EU provider or in the cloud', de: 'wo die KI läuft: auf diesem Computer, bei einem EU-Anbieter oder in der Cloud' },
  { name: 'data', args: '', en: 'where client data may go', de: 'wohin Mandantendaten gehen dürfen' },
  { name: 'matter', args: '[name]', en: 'choose the matter you work on', de: 'die Akte wählen, an der Sie arbeiten' },
  { name: 'as', args: '[role]', en: 'who OpenLex works as', de: 'als wer OpenLex arbeitet' },
  { name: 'privileged', args: 'on|off', en: 'keep this matter on this computer', de: 'diese Akte auf diesem Computer behalten' },
  { name: 'permissions', args: '', en: 'what OpenLex may do without asking', de: 'was OpenLex ohne Nachfrage darf' },
  { name: 'sources', args: '', en: 'what the last answer is based on, in full', de: 'worauf die letzte Antwort beruht, vollständig' },
  { name: 'law', args: '', en: 'where OpenLex looks up the law: switch a law database on or off, paste a key', de: 'wo OpenLex das Recht nachschlägt: Rechtsdatenbanken ein- oder ausschalten, Schlüssel einfügen' },
  { name: 'analyse', args: '[document]', en: 'full analysis of a document: summary, risks, deadlines, obligations, clauses — export to Word, PDF or CSV', de: 'vollständige Analyse eines Dokuments: Zusammenfassung, Risiken, Fristen, Pflichten, Klauseln — Export nach Word, PDF oder CSV' },
  { name: 'investigate', args: '[question | liability | exit | obligations | advantages]', en: 'one question across several documents: findings quoted per document, compared and double-checked — export to Word, PDF or CSV', de: 'eine Frage über mehrere Dokumente: Feststellungen mit Zitat je Dokument, verglichen und gegengeprüft — Export nach Word, PDF oder CSV' },
  { name: 'diligence', args: '[buyer | seller] [share | asset | merger]', en: 'due diligence of a data room: a review grid per document, red flags, what is missing — export to Excel, CSV, Word or PDF', de: 'Due Diligence eines Datenraums: Prüfraster je Dokument, Red Flags, was fehlt — Export nach Excel, CSV, Word oder PDF' },
  { name: 'draft', args: '[what to write]', en: 'write a draft, or work on an attached document: fill-ins, changes by instruction, a law check — export to Word or PDF, send to Word', de: 'einen Entwurf schreiben oder ein angehängtes Dokument bearbeiten: Platzhalter, Änderungen auf Anweisung, Rechtsprüfung — Export nach Word oder PDF, an Word senden' },
  { name: 'saved', args: '', en: 'what is saved with this matter: answers, notes, clauses, documents, drafts', de: 'was bei dieser Akte gespeichert ist: Antworten, Notizen, Klauseln, Dokumente, Entwürfe' },
  { name: 'agent', args: '[new | edit NAME | from-chat]', en: 'make your own agent, or change one: its name, what it does, which sources it uses, where it runs', de: 'einen eigenen Agenten anlegen oder ändern: Name, Aufgabe, Quellen, wo er läuft' },
  { name: 'team', args: '[parallel | debate | review] [agents…]', en: 'a panel: several agents answer at once, argue a question out, or draft and review', de: 'ein Panel: mehrere Agenten antworten gleichzeitig, streiten eine Frage aus oder entwerfen und prüfen' },
  { name: 'judge', args: 'on|off', en: 'check answers with a second pass (recommended)', de: 'Antworten in einem zweiten Durchgang prüfen (empfohlen)' },
  { name: 'copy', args: '', en: 'copy the last answer', de: 'die letzte Antwort kopieren' },
  { name: 'save', args: '[title]', en: 'keep the last answer with the matter (Saved; in the terminal also as a file)', de: 'die letzte Antwort bei der Akte behalten (Gespeichert; im Terminal auch als Datei)' },
  { name: 'word', args: '', en: 'send the last answer to Word', de: 'die letzte Antwort an Word senden' },
  { name: 'activity', args: '', en: 'what OpenLex did recently, and where data went', de: 'was OpenLex zuletzt getan hat und wohin Daten gingen' },
  { name: 'record', args: '[all]', en: 'the AI record: what the AI did, to show a client', de: 'das KI-Protokoll: was die KI getan hat, zum Vorzeigen' },
  { name: 'clear', args: '', en: 'start a new conversation', de: 'ein neues Gespräch beginnen' },
  { name: 'help', args: '', en: 'these commands', de: 'diese Befehle' },
]

/** The fallback commands in `lang` ("de" or anything else → English help). */
export function fallbackCommands(lang: string): ChatCommand[] {
  const l = /^de/i.test(lang || '') ? 'de' : 'en'
  return FALLBACK_RAW.map((c) => ({ name: c.name, args: c.args, help: l === 'de' ? c.de : c.en, description: { en: c.en, de: c.de }, surfaces: ['app'] }))
}

/** The engine's list once loaded, the fallback before that: the menu/intercept never wait on the engine. */
export function effectiveCommands(loaded: ChatCommand[], lang: string): ChatCommand[] {
  return loaded.length ? loaded : fallbackCommands(lang)
}

export type Intercept =
  | { kind: 'command'; name: string; arg: string }
  | { kind: 'menu' }
  | { kind: 'unknown'; name: string; arg: string; guess: string | null }
  | { kind: 'chat' }

/**
 * What a submitted composer text is: a known command, a bare "/" (open the
 * menu), an unknown /word (intercepted with a correction, never sent as a
 * question), or an ordinary question for the chat.
 */
export function resolveIntercept(text: string, loaded: ChatCommand[], lang = 'en'): Intercept {
  const trimmed = text.trim()
  if (trimmed === '/') return { kind: 'menu' }
  const list = effectiveCommands(loaded, lang)
  const c = parseCommand(trimmed)
  if (!c) {
    // A malformed slash word ("//model", "/model.", "/modél") is still a command attempt, never a question.
    if (!trimmed.startsWith('/')) return { kind: 'chat' }
    const m = /^\/+\s*([^\s]*)(?:\s+([\s\S]*))?$/.exec(trimmed)
    const word = (m?.[1] || '').toLowerCase()
    if (!word) return { kind: 'menu' }
    return { kind: 'unknown', name: word, arg: (m?.[2] || '').trim(), guess: didYouMean(word, list.map((x) => x.name)) }
  }
  if (list.some((x) => x.name === c.name)) return { kind: 'command', name: c.name, arg: c.arg }
  return { kind: 'unknown', name: c.name, arg: c.arg, guess: didYouMean(c.name, list.map((x) => x.name)) }
}

/** Is the "/" menu wanted for this composer text? Returns the typed word ('' right after "/"). */
export function menuQuery(text: string): string | null {
  const m = /^\/([\w-]*)$/.exec(text)
  return m ? m[1].toLowerCase() : null
}

/** Commands matching what was typed after "/": name starts first, then a word of the description ("/kopi" finds /copy in German). */
export function filterCommands(list: ChatCommand[], query: string): ChatCommand[] {
  const q = query.trim().toLowerCase()
  if (!q) return list
  const starts = list.filter((c) => c.name.startsWith(q))
  const rest = list.filter((c) => !c.name.startsWith(q) && c.help.toLowerCase().split(/[^\p{L}\d]+/u).some((w) => w.startsWith(q)))
  return [...starts, ...rest]
}

/** Chat commands that need an argument (a question, an instruction, a document): opening them from elsewhere fills the composer instead of running them empty. */
export const ARGUMENT_COMMANDS = new Set(['analyse', 'investigate', 'diligence', 'draft'])

/** Does this command need an argument before it can run? */
export const needsArgumentCommand = (name: string): boolean => ARGUMENT_COMMANDS.has(String(name || '').toLowerCase())

/** The composer text that starts an argument command, ready for the argument. */
export const commandPrefill = (name: string): string => `/${name} `

/** "/model local" → { name: 'model', arg: 'local' }; anything else → null. */
export function parseCommand(text: string): { name: string; arg: string } | null {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  return m ? { name: m[1].toLowerCase(), arg: (m[2] || '').trim() } : null
}

/** The closest command name to a mistyped one, or null. */
export function didYouMean(word: string, names: string[]): string | null {
  const w = word.toLowerCase()
  const dist = (a: string, b: string) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
    for (let j = 1; j <= b.length; j++) d[0][j] = j
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    return d[a.length][b.length]
  }
  let best: { n: string; score: number } | null = null
  for (const n of names) {
    const score = n.startsWith(w) && w.length >= 2 ? 0 : dist(w, n)
    if (score <= Math.max(2, Math.floor(n.length / 3)) && (!best || score < best.score)) best = { n, score }
  }
  return best?.n || null
}

/** Everyday words for the AI services ("/model claude"). */
export const PROVIDER_WORDS: Record<string, string> = { claude: 'anthropic', computer: 'local', 'this-computer': 'local', gpt: 'openai', firm: 'custom' }

/** Folder name the engine uses for a matter's files (workspace.matterFolder). */
/** Legacy display copy; the sidecar canonicalises matter-scoped saves to the id key
 * (sidecar/src/matterpath.js), so this value must not decide a write target. */
export const matterFolderName = (m: { number?: string; title: string } | null | undefined) =>
  String(m ? (m.number ? `${m.number} ${m.title}` : m.title) : 'default').replace(/[^\w\-.]/g, '_').slice(0, 80)

/** An agent as the engine describes it: built-in roles and templates carry a German name and description ("de"). */
export interface AgentNames { name: string; title: string; description?: string; de?: { title?: string; description?: string } | null; titleDe?: string }

const uiIsGerman = () => /^de/i.test(i18n.resolvedLanguage || i18n.language || '')

/**
 * An agent's name in the App's language. Built-in roles and the panel
 * templates have a German name from the engine; the firm's and the
 * lawyer's own agents keep the name they were given.
 */
export function agentTitle(a: AgentNames, t?: (k: string, d: string) => string): string {
  if (uiIsGerman()) {
    const de = a.titleDe || a.de?.title
    if (de) return de
    // An older engine without "de": the built-in names, only while the agent keeps its English name.
    const en = String(i18n.getFixedT('en')(`agents.${a.name}`, { defaultValue: '' }))
    if (t && en && en === a.title) return t(`agents.${a.name}`, a.title)
  }
  return a.title
}

/** An agent's one-line description in the App's language (same rule as agentTitle). */
export function agentDescription(a: AgentNames): string {
  return (uiIsGerman() && a.de?.description) || a.description || ''
}
