"use strict"
/**
 * "Download a local model": is an AI program installed on this computer,
 * which model fits its memory, and a one-click download through Ollama.
 *
 *   detect()                → { ollama, llamacpp, ramGb, recommended, options, install }
 *   pull(model, { onProgress, signal })  Ollama's own download (POST /api/pull)
 *   installed()             → the models on this computer: Ollama's, and GGUF
 *                             files in the models folders (OpenLex's, the App's)
 *   use(idOrName)           switch to one (Ollama: at once; a GGUF file: the
 *                             llama-server restarts with it, about 20 s)
 *   remove(id)              delete one to free disk space (never the one in use)
 *
 * The chosen GGUF file is kept in DATA_DIR/local-model.json; the engine's
 * own llama-server and the desktop App's both start with it, so nobody
 * needs OPENLEX_LLM_MODEL (it still wins when set).
 *
 * OpenLex never installs or bundles these programs: when neither is
 * there, the lawyer gets the official download link (and, on a Mac, the
 * Homebrew command for llama.cpp). Only loopback addresses are used.
 *
 *   OLLAMA_HOST       Ollama's own setting (host:port or URL); loopback only
 *   OPENLEX_BIN_DIRS  where to look for the programs instead of PATH (tests)
 *   OPENLEX_RAM_GB    memory to size the suggestion for (tests)
 */

const fs = require('fs')
const os = require('os')
const { idleSignal } = require('./idle_fetch')
const path = require('path')

const OLLAMA_DOWNLOAD = 'https://ollama.com/download'
const LLAMACPP_DOWNLOAD = 'https://github.com/ggml-org/llama.cpp/releases'
const LLAMA_SERVER_URL = 'http://127.0.0.1:8080'

// ── model catalog (681f): versioned file + built-in fallback ─────────────
// sidecar/src/model_catalog.json carries the current open-weight list
// (size, licence, context, tool calling, languages, legal flag). It is
// ranking data, not benchmarks: no quality claims anywhere. Installed
// models are measured on disk at runtime and override catalog sizes. If
// the file is unreadable the loader falls back to a mini-catalog and
// says so (source 'builtin' in detect()); never a silent substitution.

const CATALOG_PATH = path.join(__dirname, 'model_catalog.json')

const FALLBACK_CATALOG = [
  { id: 'lotus-2', title: 'Lotus 2 (legal model)', legal: true, paramsB: null, sizeGb: null, licence: 'LexVault distribution', context: null, toolCalling: 'json', languages: ['de', 'en'], ollama: null, gguf: null, match: ['lotus-2', 'lotus2'] },
  { id: 'qwen3-14b', title: 'Qwen3 14B', paramsB: 14, sizeGb: 9.3, licence: 'Apache-2.0', context: 131072, toolCalling: 'native', languages: ['de', 'en'], ollama: 'qwen3:14b', gguf: 'Qwen/Qwen3-14B-GGUF:Q4_K_M', match: ['qwen3:14b', 'qwen3-14b'] },
  { id: 'qwen3-8b', title: 'Qwen3 8B', paramsB: 8, sizeGb: 5.2, licence: 'Apache-2.0', context: 131072, toolCalling: 'native', languages: ['de', 'en'], ollama: 'qwen3:8b', gguf: 'Qwen/Qwen3-8B-GGUF:Q4_K_M', match: ['qwen3:8b', 'qwen3-8b'] },
  { id: 'qwen3-4b', title: 'Qwen3 4B', paramsB: 4, sizeGb: 2.5, licence: 'Apache-2.0', context: 131072, toolCalling: 'native', languages: ['de', 'en'], ollama: 'qwen3:4b', gguf: 'Qwen/Qwen3-4B-GGUF:Q4_K_M', match: ['qwen3:4b', 'qwen3-4b'] },
]

/** Load and minimally validate the catalog file; fall back loudly. */
function loadCatalog(file = CATALOG_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const entries = (raw.models || []).filter((m) => m && m.id && m.title)
    if (!entries.length) throw new Error('no models in catalog')
    if (new Set(entries.map((e) => e.id)).size !== entries.length) throw new Error('duplicate model ids in catalog')
    return { entries, version: raw.catalogVersion || 1, source: 'file' }
  } catch (err) {
    console.error(`[model-catalog] ${file} unreadable (${err.message}); using built-in mini-catalog`)
    return { entries: FALLBACK_CATALOG, version: 0, source: 'builtin' }
  }
}

const catalogState = loadCatalog()

const MODEL_NAME = /^[a-z0-9][a-z0-9._/-]{0,80}(:[a-z0-9._-]{1,40})?$/i
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

function ramGb() {
  const env = parseFloat(process.env.OPENLEX_RAM_GB || '')
  if (env > 0) return env
  return Math.round(os.totalmem() / 1024 ** 3)
}

/** Parse nvidia-smi memory.total CSV output (MiB) to GB, or null. */
function parseVramMiB(text) {
  const n = parseFloat(String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '')
  return Number.isFinite(n) && n > 0 ? Math.round((n / 1024) * 10) / 10 : null
}

let _vramCache
/** GPU VRAM in GB: OPENLEX_VRAM_GB override, else nvidia-smi, else null (unknown). */
function vramGb() {
  const env = parseFloat(process.env.OPENLEX_VRAM_GB || '')
  if (env > 0) return env
  if (_vramCache !== undefined) return _vramCache
  _vramCache = null
  try {
    const bin = which('nvidia-smi')
    if (bin) {
      const out = require('child_process').execFileSync(bin, ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { timeout: 2000, encoding: 'utf8' })
      _vramCache = parseVramMiB(out)
    }
  } catch { /* no GPU probe available */ }
  return _vramCache
}

/** How a catalog entry fits this machine. Heuristic, not a benchmark:
 *  GPU fit needs weights x1.25 (KV/context headroom) within VRAM; CPU fit
 *  needs the download within 80% of RAM; between them is spill (slower). */
function fitFor(entry, sizeGb, ram, vram) {
  const size = sizeGb ?? entry.sizeGb ?? null
  if (size == null) return { fits: false, spill: false, tooSlow: false, fitNote: 'unknown-size' }
  if (vram != null) {
    if ((entry.paramsB || 0) >= 32 && vram <= 12) return { fits: false, spill: false, tooSlow: true, fitNote: 'too-slow' }
    if (size * 1.25 <= vram) return { fits: true, spill: false, tooSlow: false, fitNote: 'gpu' }
    if (size <= ram * 0.8) return { fits: true, spill: true, tooSlow: false, fitNote: 'spill' }
    return { fits: false, spill: false, tooSlow: false, fitNote: 'too-big' }
  }
  if (size <= ram * 0.8) return { fits: true, spill: false, tooSlow: false, fitNote: 'cpu' }
  return { fits: false, spill: false, tooSlow: false, fitNote: 'too-big' }
}

/** Boundary-aware token match: 'lotus-2' matches 'lotus-2-reasoning-q4-k-m' but not 'lotus-1-7b' or 'not-lotus-backup'. */
function tokenIncludes(haystack, needle) {
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const h = norm(haystack)
  const n = norm(needle)
  if (!n) return false
  const i = h.indexOf(n)
  if (i < 0) return false
  return (i === 0 || h[i - 1] === '-') && (i + n.length === h.length || h[i + n.length] === '-')
}

/** Which installed list a catalog entry matches (Ollama tag or GGUF file name), or null.
 *  GGUF file names must also carry a quant/size token (or match exactly), so
 *  lookalike files (lotus-1, mistral_small_7b) never crown the wrong model. */
function catalogMatch(entry, ollamaNames, ggufNames) {
  const wanted = [entry.id, entry.ollama, ...(entry.match || [])].filter(Boolean).map((s) => String(s).toLowerCase().replace(/:latest$/, ''))
  for (const n of ollamaNames || []) {
    if (wanted.includes(String(n).toLowerCase().replace(/:latest$/, ''))) return 'ollama'
  }
  for (const n of ggufNames || []) {
    const ln = String(n).toLowerCase()
    const exact = wanted.some((w) => ln.replace(/\.gguf$/i, '').replace(/[^a-z0-9]+/g, '-') === w.replace(/[^a-z0-9]+/g, '-'))
    const quantised = /q\d|f16|f32|iq\d|mxfp\d/.test(ln)
    if ((exact || quantised) && wanted.some((w) => tokenIncludes(ln, w))) return 'gguf'
  }
  return null
}

/**
 * Rank the catalog for this machine and task ('general' | 'legal').
 * Deterministic size arithmetic only — no quality claims. Installed
 * models beat downloads, a full-GPU fit beats a spilling one, and for
 * legal work an installed legal model (Lotus 2) always wins.
 */
function rankModels({ ram = ramGb(), vram = null, ollama = [], gguf = [], task = 'general', entries = catalogState.entries } = {}) {
  const taskName = task === 'legal' ? 'legal' : 'general'
  const options = entries.map((entry) => {
    const via = catalogMatch(entry, ollama.map((m) => m.name), gguf.map((m) => m.name))
    const measured = via === 'gguf'
      ? (gguf.find((g) => catalogMatch(entry, [], [g.name]) === 'gguf') || {}).sizeGb
      : via === 'ollama'
        ? (ollama.find((o) => catalogMatch(entry, [o.name], []) === 'ollama') || {}).sizeGb
        : null
    const sizeGb = measured ?? entry.sizeGb ?? null
    return {
      ...entry,
      name: entry.ollama || entry.id,
      sizeGb,
      downloadable: !!(entry.ollama || entry.gguf),
      installed: !!via,
      installedVia: via,
      ...fitFor(entry, sizeGb, ram, vram),
    }
  })
  const lotus = options.find((o) => o.legal)
  // Size bonus capped so fit class dominates; params break cap ties so
  // bigger machines can still reach 20B/27B/32B picks; with no known GPU,
  // 24B+ models are penalised (CPU-only inference of that class is slow).
  const score = (o) => (o.installed ? 100 : 0) + (o.fitNote === 'gpu' ? 30 : o.fitNote === 'cpu' ? 10 : o.fitNote === 'spill' ? 5 : 0) + Math.min(o.sizeGb || 0, 9) + (o.paramsB || 0) * 0.01 - (vram == null && (o.paramsB || 0) >= 24 ? 12 : 0)
  const eligible = options.filter((o) => o.fits && (o.downloadable || o.installed))
  let pick = null
  if (taskName === 'legal' && lotus && lotus.installed) pick = lotus
  if (!pick && eligible.length) pick = eligible.reduce((best, o) => (score(o) > score(best) ? o : best), eligible[0])
  if (!pick) pick = options.find((o) => o.id === 'qwen3.5-4b') || options[0]
  const gb = (n) => (n == null ? '?' : String(Math.round(n * 10) / 10))
  let why
  if (pick === lotus && lotus.installed && taskName === 'legal') {
    why = { en: `${pick.title} is already on this computer — the legal model, ready with no download.`, de: `${pick.title} ist bereits auf diesem Computer — das Rechtsmodell, ohne Download bereit.` }
  } else if (pick.installed) {
    why = { en: `${pick.title} is already on this computer (about ${gb(pick.sizeGb)} GB) — no download needed.`, de: `${pick.title} ist bereits auf diesem Computer (ca. ${gb(pick.sizeGb)} GB) — kein Download nötig.` }
  } else if (pick.fitNote === 'spill') {
    why = { en: `${pick.title} fits in memory (${gb(ram)} GB) but not fully on the graphics card${vram != null ? ` (${gb(vram)} GB)` : ''} — expect slower answers.`, de: `${pick.title} passt in den Arbeitsspeicher (${gb(ram)} GB), aber nicht vollständig auf die Grafikkarte${vram != null ? ` (${gb(vram)} GB)` : ''} — langsamere Antworten möglich.` }
  } else if (pick.fitNote === 'gpu') {
    why = { en: `${pick.title} fits this graphics card (${gb(vram)} GB).`, de: `${pick.title} passt auf diese Grafikkarte (${gb(vram)} GB).` }
  } else if (!pick.fits) {
    why = { en: `${pick.title} is the smallest suggestion here, but it does not fit this computer's memory (${gb(ram)} GB) — a machine with more memory, or a cloud model (/model), is needed.`, de: `${pick.title} ist der kleinste Vorschlag hier, passt aber nicht in den Arbeitsspeicher dieses Computers (${gb(ram)} GB) — ein stärkerer Computer oder ein Cloud-Modell (/model) ist nötig.` }
  } else {
    why = { en: `${pick.title} fits this computer's memory (${gb(ram)} GB).`, de: `${pick.title} passt in den Arbeitsspeicher dieses Computers (${gb(ram)} GB).` }
  }
  if (taskName === 'legal' && lotus && !lotus.installed && pick !== lotus) {
    const tail = pick.fits ? '' : `, but it does not fit this computer's memory (${gb(ram)} GB)`
    const tailDe = pick.fits ? '' : `, aber ${pick.title} passt nicht in den Arbeitsspeicher dieses Computers (${gb(ram)} GB)`
    why = {
      en: `Lotus 2 (the legal model) was not found on this computer and has no download source yet — suggesting ${pick.title} instead${tail}.`,
      de: `Lotus 2 (das Rechtsmodell) wurde auf diesem Computer nicht gefunden und hat noch keine Download-Quelle — stattdessen ${pick.title}${tailDe}.`,
    }
  }
  return { pick: { ...pick, why }, options, task: taskName }
}

/** Back-compat pick: recommend(ramGb [, vramGb [, installed [, task]]]). */
function recommend(gb = ramGb(), vram = null, installed = null, task = 'general') {
  const ollama = (installed && installed.ollama) || []
  const gguf = (installed && installed.gguf) || []
  return { ...rankModels({ ram: gb, vram, ollama, gguf, task }).pick }
}

/** Ollama's address (OLLAMA_HOST, loopback only), without a trailing slash. */
function ollamaBase() {
  let raw = String(process.env.OLLAMA_HOST || '').trim()
  if (!raw) return 'http://127.0.0.1:11434'
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`
  try {
    const u = new URL(raw)
    // OLLAMA_HOST may name the bind-all address; Ollama is then reached on loopback.
    const host = /^0(\.0){3}$/.test(u.hostname) || !u.hostname ? '127.0.0.1' : u.hostname
    if (!LOOPBACK.has(host)) return 'http://127.0.0.1:11434'
    return `${u.protocol}//${host}:${u.port || '11434'}`
  } catch { return 'http://127.0.0.1:11434' }
}

function searchDirs() {
  if (process.env.OPENLEX_BIN_DIRS) return process.env.OPENLEX_BIN_DIRS.split(path.delimiter).filter(Boolean)
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/Applications/Ollama.app/Contents/Resources')
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama'))
  return [...new Set(dirs)]
}

/** Full path of a program on this computer, or null. */
function which(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  for (const dir of searchDirs()) {
    for (const ext of exts) {
      const f = path.join(dir, name + ext)
      try {
        const st = fs.statSync(f)
        if (!st.isFile()) continue
        if (process.platform !== 'win32') fs.accessSync(f, fs.constants.X_OK)
        return f
      } catch { /* not here */ }
    }
  }
  return null
}

async function getJson(url, ms = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** Tag entries that are real models: the size-0 generic 'local' placeholders
 *  an Ollama-compat shim may emit are not models (F-04: they produced two
 *  identical selectable rows). Duplicates by name collapse to the first. */
function filterTagModels(models) {
  const seen = new Set()
  const out = []
  for (const m of models || []) {
    const name = m && (m.name || m.model)
    if (!name) continue
    if (!(Number(m.size) > 0) && (name === 'local' || m.model === 'local')) continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push(m)
  }
  return out
}

/** At most one entry may be active ("in use"): the first active entry wins,
 *  the rest are cleared (a copy; the input list is not mutated). */
function singleActive(list) {
  let seenActive = false
  return (list || []).map((m) => {
    if (!m.active) return m
    if (seenActive) return { ...m, active: false }
    seenActive = true
    return m
  })
}

/**
 * Who owns port 11434 — OpenLex's own supervisor proxy or real Ollama?
 * The supervisor answers /healthz locally (never spawns the model for a
 * probe); real Ollama has no /healthz but answers /api/version. Probing
 * /api/version first would make the supervisor spawn llama-server just
 * to answer 404, so /healthz goes first. Returns 'openlex' | 'ollama' | null.
 */
async function portOwner11434(base = ollamaBase()) {
  try {
    const h = await getJson(`${base}/healthz`, 1000)
    if (h && h.ok === true) return 'openlex'
  } catch { /* not the supervisor */ }
  try {
    const v = await getJson(`${base}/api/version`, 1500)
    if (v && v.version) return 'ollama'
  } catch { /* nothing there */ }
  return null
}

/** What is installed and running, and the suggestion for this computer. */
async function detect(task = null) {
  const base = ollamaBase()
  const ollamaBin = which('ollama')
  // Who holds 11434: OpenLex's own supervisor proxy also speaks the Ollama
  // API shape, so "no /api/version" used to read as "Ollama is not running"
  // while OpenLex itself owned the port (F-05). Name the owner instead.
  const owner = await portOwner11434(base)
  let running = false
  let version = null
  let models = []
  let openlexModel = null
  const tagSizeGb = (m) => (m.size ? Math.round((m.size / 1024 ** 3) * 10) / 10 : null)
  if (owner === 'ollama') {
    running = true
    try { version = (await getJson(`${base}/api/version`)).version || null } catch { /* answered before */ }
    try {
      const tags = await getJson(`${base}/api/tags`, 3000)
      models = filterTagModels(tags.models).map((m) => ({ name: m.name || m.model, sizeGb: tagSizeGb(m) }))
    } catch { /* tags unreadable */ }
  } else if (owner === 'openlex') {
    try {
      const tags = await getJson(`${base}/api/tags`, 3000)
      const real = filterTagModels(tags.models)
      if (real[0]) openlexModel = { name: real[0].name || real[0].model, sizeGb: tagSizeGb(real[0]) }
    } catch { /* tags unreadable */ }
  }
  const llamaBin = which('llama-server')
  let llamaRunning = false
  try { await getJson(`${LLAMA_SERVER_URL}/v1/models`, 1000); llamaRunning = true } catch { /* not running */ }
  const gb = ramGb()
  const vram = vramGb()
  const ggufRaw = ggufFiles()
  const ggufList = ggufRaw.map((g) => ({ name: g.name, title: pretty(g.name), sizeGb: g.sizeGb }))
  // The supervisor's running model counts as installed even when its file
  // is not under a scanned folder: feed it to the ranker (minor 7).
  if (openlexModel && !ggufList.some((g) => g.name === openlexModel.name)) {
    ggufList.push({ name: openlexModel.name, title: pretty(openlexModel.name), sizeGb: openlexModel.sizeGb })
  }
  const ranked = rankModels({ ram: gb, vram, ollama: models, gguf: ggufList, task })
  const rec = ranked.pick
  const pickedFile = ggufRaw.find((g) => catalogMatch(rec, [], [g.name]) === 'gguf')
  const llamaCmd = rec.gguf
    ? `llama-server -hf ${rec.gguf} --jinja --port 8080`
    : pickedFile
      ? `llama-server -m "${pickedFile.file}" --jinja --port 8080`
      : ''
  return {
    ollama: { installed: !!ollamaBin || owner === 'ollama', running, version, address: base, owner, models },
    port11434Owner: owner,
    openlexModel,
    gguf: ggufList,
    llamacpp: { installed: !!llamaBin, running: llamaRunning, address: LLAMA_SERVER_URL, command: llamaCmd },
    ramGb: gb,
    vramGb: vram,
    task: ranked.task,
    catalog: { version: catalogState.version, source: catalogState.source },
    recommended: { ...rec, installed: rec.installed || models.some((m) => m.name === rec.name || m.name === `${rec.name}:latest`) },
    options: ranked.options,
    install: {
      platform: process.platform,
      ollama: OLLAMA_DOWNLOAD,
      llamacpp: LLAMACPP_DOWNLOAD,
      brew: process.platform === 'darwin' ? 'brew install llama.cpp' : null,
    },
  }
}

/**
 * Download a model through the lawyer's own Ollama. Calls onProgress with
 * { status, completed, total, percent } and resolves with { model } once
 * Ollama reports success. Stops when `signal` aborts.
 */
async function pull(model, { onProgress = () => {}, signal } = {}) {
  const name = String(model || '').trim()
  if (!MODEL_NAME.test(name)) throw new Error('not a model name Ollama knows (for example qwen3:8b)')
  const base = ollamaBase()
  // A pull streams for minutes: bound the silence, not the total time.
  const idle = idleSignal(120000)
  let res
  try {
    res = await fetch(`${base}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, stream: true }),
      signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
    })
  } catch (err) {
    idle.clear()
    if (signal?.aborted || idle.signal.aborted) throw err
    throw new Error('Ollama is not running on this computer. Start it, then try again.')
  }
  if (!res.ok) { idle.clear(); throw new Error(`Ollama could not download ${name} (HTTP ${res.status})`) }
  const parts = new Map() // digest → { total, completed }
  const decoder = new TextDecoder()
  let buf = ''
  let ok = false
  const handle = (line) => {
    if (!line.trim()) return
    let ev
    try { ev = JSON.parse(line) } catch { return }
    if (ev.error) throw new Error(`Ollama: ${String(ev.error).slice(0, 200)}`)
    if (ev.digest && ev.total) parts.set(ev.digest, { total: ev.total, completed: ev.completed || 0 })
    let total = 0
    let completed = 0
    for (const p of parts.values()) { total += p.total; completed += p.completed }
    if (ev.status === 'success') ok = true
    onProgress({ status: String(ev.status || ''), completed, total, percent: total ? Math.min(100, Math.floor((completed / total) * 100)) : null })
  }
  try {
    for await (const chunk of res.body) {
      idle.touch()
      buf += decoder.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1) }
    }
  } finally { idle.clear() }
  handle(buf)
  if (!ok) throw new Error(`Ollama stopped before ${name} was complete`)
  return { model: name, address: base }
}

// ── the models on this computer, switching and removing ─────────────────

const { DATA_DIR } = require('./config')
const CHOICE_PATH = path.join(DATA_DIR, 'local-model.json')

/** One plain line: what a model of this size is good for (EN + DE). */
function goodFor(sizeGb) {
  const gb = Number(sizeGb) || 0
  if (gb && gb < 3.5) return { en: 'Quick questions and short documents; runs on most computers.', de: 'Kurze Fragen und kurze Dokumente; läuft auf den meisten Computern.' }
  if (gb < 7) return { en: 'Everyday questions and drafts.', de: 'Alltägliche Fragen und Entwürfe.' }
  if (gb < 13) return { en: 'Longer documents and more careful answers; needs 24 GB of memory or more.', de: 'Längere Dokumente und sorgfältigere Antworten; braucht 24 GB Arbeitsspeicher oder mehr.' }
  return { en: 'The most careful answers; needs a strong computer (48 GB of memory or more).', de: 'Die sorgfältigsten Antworten; braucht einen leistungsstarken Computer (48 GB Arbeitsspeicher oder mehr).' }
}

/** Legacy model folders from earlier installs (LexVault test box, AppData installs). */
function legacyModelDirs(platform = process.platform, env = process.env, home = os.homedir()) {
  const dirs = [path.join(home, '.lexvault', 'models')]
  if (platform === 'win32') {
    dirs.push('C:\\lexvault-test\\models')
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    dirs.push(path.join(localAppData, 'lexvault', 'models'))
    dirs.push(path.join(localAppData, 'OpenLex', 'models'))
  }
  return dirs
}

/** Folders OpenLex itself manages (its data dir + the desktop App's announced modelsDir). */
function primaryModelDirs() {
  const dirs = [path.join(DATA_DIR, 'models')]
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'run', 'app.json'), 'utf8'))
    if (reg && typeof reg.modelsDir === 'string' && path.isAbsolute(reg.modelsDir)) dirs.push(reg.modelsDir)
  } catch { /* no App */ }
  return [...new Set(dirs.map((d) => path.resolve(d)))]
}

/** Every folder scanned for installed GGUFs: OpenLex's own plus legacy installs. */
function modelDirs() {
  return [...new Set([...primaryModelDirs(), ...legacyModelDirs().map((d) => path.resolve(d))])]
}

function ggufFiles() {
  const out = []
  for (const dir of modelDirs()) {
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const f of names) {
      if (!/\.gguf$/i.test(f) || /^mmproj/i.test(f)) continue
      const file = path.join(dir, f)
      try { const st = fs.statSync(file); if (st.isFile()) out.push({ file, name: f.replace(/\.gguf$/i, ''), sizeGb: Math.round((st.size / 1024 ** 3) * 10) / 10 }) } catch { /* gone */ }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
}

/** The GGUF file chosen in the picker (absolute path), or null. */
function chosenGguf() {
  try {
    const j = JSON.parse(fs.readFileSync(CHOICE_PATH, 'utf8'))
    const f = j && typeof j.file === 'string' ? path.resolve(j.file) : null
    if (!f || !/\.gguf$/i.test(f) || !modelDirs().includes(path.dirname(f)) || !fs.existsSync(f)) return null
    return f
  } catch { return null }
}

/** The local GGUF model's name (for its profile): the pinned setting, else the picker's choice, else the default. */
function currentName() {
  const { LLM_MODEL_NAME } = require('./config')
  if (process.env.LEXVAULT_LLM_MODEL) return LLM_MODEL_NAME
  const f = chosenGguf()
  return f ? path.basename(f).replace(/\.gguf$/i, '') : LLM_MODEL_NAME
}

const pretty = (id) => require('./providers/describe').prettyModel(id)

/** Every model on this computer, with which one is in use. */
async function installed() {
  const settings = require('./providers/settings')
  const active = settings.load().active
  const server = settings.resolve('local-server')
  const out = []
  // Only a real Ollama contributes 'ollama' rows. When OpenLex's own
  // supervisor holds 11434, its model is a GGUF file and is listed by the
  // gguf rows below — listing the shim's tags too duplicated it (F-04).
  const owner = await portOwner11434()
  const ollamaRunning = owner === 'ollama'
  if (ollamaRunning) {
    try {
      const tags = await getJson(`${ollamaBase()}/api/tags`, 3000)
      for (const m of filterTagModels(tags.models)) {
        const name = m.name || m.model
        const sizeGb = m.size ? Math.round((m.size / 1024 ** 3) * 10) / 10 : null
        out.push({ id: `ollama:${name}`, runtime: 'ollama', name, title: pretty(name), sizeGb, goodFor: goodFor(sizeGb), active: active === 'local-server' && server.model === name })
      }
    } catch { /* tags unreadable */ }
  }
  const envPinned = !!process.env.LEXVAULT_LLM_MODEL
  let current = null
  try { current = require('./runtime').resolveModelPath() } catch { current = null }
  for (const g of ggufFiles()) {
    out.push({ id: `gguf:${path.basename(g.file)}`, runtime: 'gguf', name: g.name, title: pretty(g.name), sizeGb: g.sizeGb, goodFor: goodFor(g.sizeGb), active: active === 'local' && !!current && path.resolve(current) === g.file })
  }
  const seenIds = new Set()
  const deduped = out.filter((m) => (seenIds.has(m.id) ? false : (seenIds.add(m.id), true)))
  return { models: singleActive(deduped), ollamaRunning, pinnedByEnv: envPinned }
}

function findModel(list, idOrName) {
  const w = String(idOrName || '').trim().toLowerCase()
  if (!w) return null
  return list.find((m) => m.id.toLowerCase() === w) ||
    list.find((m) => m.name.toLowerCase() === w || m.title.toLowerCase() === w) ||
    list.find((m) => m.name.toLowerCase().startsWith(w) || m.title.toLowerCase().startsWith(w)) || null
}

/**
 * Switch the AI on this computer to one installed model. Ollama: the
 * "AI program on this computer" service with that model, at once. A GGUF
 * file: remembered, then the llama-server restarts with it (the engine's
 * own one here; the desktop App's restarts on its own when it sees the
 * choice) — about 20 s.
 */
async function use(idOrName) {
  const { models } = await installed()
  const m = findModel(models, idOrName)
  if (!m) throw new Error(`there is no model called "${idOrName}" on this computer`)
  const settings = require('./providers/settings')
  if (m.runtime === 'ollama') {
    settings.update({ provider: 'local-server', overrides: { baseUrl: `${ollamaBase()}/v1`, model: m.name } })
    settings.update({ active: 'local-server' })
    return { ok: true, model: m, restarted: false, seconds: 0 }
  }
  if (process.env.LEXVAULT_LLM_MODEL) throw new Error('the model on this computer is fixed by the OPENLEX_LLM_MODEL setting; remove it to choose here')
  const file = ggufFiles().find((g) => `gguf:${path.basename(g.file)}` === m.id).file
  fs.mkdirSync(path.dirname(CHOICE_PATH), { recursive: true })
  fs.writeFileSync(CHOICE_PATH, JSON.stringify({ file, at: new Date().toISOString() }, null, 2))
  settings.update({ active: 'local' })
  const r = await require('./runtime').switchModel()
  return { ok: r.ok !== false, model: m, restarted: true, seconds: 20, reason: r.reason || null }
}

/** Delete a model to free disk space. Never the one in use. */
async function remove(id) {
  const { models } = await installed()
  const m = models.find((x) => x.id === id)
  if (!m) throw new Error(`there is no model "${id}" on this computer`)
  if (m.active) throw new Error(`${m.title} is in use. Switch to another model first.`)
  if (m.runtime === 'ollama') {
    const res = await fetch(`${ollamaBase()}/api/delete`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m.name }), signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error(`Ollama could not remove ${m.name} (HTTP ${res.status})`)
  } else {
    const g = ggufFiles().find((x) => `gguf:${path.basename(x.file)}` === m.id)
    if (!g) throw new Error(`there is no file for "${m.title}" on this computer anymore`)
    if (!primaryModelDirs().includes(path.dirname(g.file))) {
      throw new Error(`${m.title} lives in an older OpenLex folder (${path.dirname(g.file)}). Delete it there, so this copy is not lost by surprise.`)
    }
    if (chosenGguf() === g.file) { try { fs.rmSync(CHOICE_PATH, { force: true }) } catch { /* ignore */ } }
    fs.rmSync(g.file)
  }
  return { ok: true, removed: m.id, freedGb: m.sizeGb }
}

// ── one model-health object (F-04/F-05/F-23) ──────────────────────────────
// The chip, chat errors, the model dialog and Diagnose all derive their
// model story from this object (served as `model.health` on /api/status),
// so they cannot contradict each other. Pure builder + one gathering
// function; callers pass the llmPing result /api/status already computed.

/** The health object from gathered facts (pure; unit-tested). */
function buildHealth(facts) {
  const {
    providerId = null, local = false, reachable = false, selectedName = null,
    installedModels = [], owner11434 = null, llmError = null,
  } = facts || {}
  // Only a local selection may claim an installed entry; a remote provider
  // must never inherit a local model's name/size.
  const activeEntry = local
    ? (installedModels.find((m) => m.active) || installedModels.find((m) => m.name === selectedName) || null)
    : null
  const modelId = (activeEntry && activeEntry.name) || selectedName || null
  const sizeGb = activeEntry ? (activeEntry.sizeGb ?? null) : null
  const modelTitle = modelId ? (local ? pretty(modelId) : modelId) : null
  let owner
  if (!local) owner = 'remote'
  // Unknown stays unknown (null): nothing listening must not read as
  // "Ollama" (F-05). Clients omit the owner then.
  else if (providerId === 'local-server') owner = owner11434 || null
  else owner = 'openlex'
  let state
  let reasonCode
  let reason
  if (!local) {
    state = 'remote'
    reasonCode = reachable ? 'ok' : 'remote-unreachable'
    reason = reachable
      ? { en: 'ready', de: 'bereit' }
      : { en: `${modelTitle || modelId || 'The AI service'} could not be reached.`, de: `${modelTitle || modelId || 'Der KI-Dienst'} konnte nicht erreicht werden.` }
  } else if (reachable && activeEntry) {
    state = 'ready'
    reasonCode = 'ok'
    reason = { en: 'ready', de: 'bereit' }
  } else if (activeEntry) {
    state = 'installed-not-running'
    reasonCode = 'installed-not-answering'
    reason = {
      en: `${modelId} is on this computer but is not answering right now.`,
      de: `${modelId} ist auf diesem Computer, antwortet aber gerade nicht.`,
    }
  } else if (installedModels.length > 0) {
    // Something is installed but the selected model is not the answering
    // one (or nothing answers): say so without naming a wrong model.
    state = 'installed-not-running'
    reasonCode = 'installed-not-answering'
    reason = {
      en: 'A model is installed on this computer but is not answering right now.',
      de: 'Auf diesem Computer ist ein KI-Modell installiert, es antwortet aber gerade nicht.',
    }
  } else {
    state = 'not-installed'
    reasonCode = 'not-installed'
    reason = {
      en: 'No AI model is installed on this computer yet.',
      de: 'Auf diesem Computer ist noch kein KI-Modell installiert.',
    }
  }
  return {
    // For local providers reachable means the selected model itself
    // answers (state ready); a service answering tags while no selected
    // model is installed must not read green anywhere.
    state, reachable: local ? state === 'ready' : !!reachable, providerId: providerId || null,
    modelId, modelTitle, sizeGb, owner, port11434Owner: owner11434,
    reasonCode, reason, llmError: llmError || null,
    checkedAt: new Date().toISOString(),
  }
}

/** Gather the facts and build the health object. `llm` is the llmPing
 *  result ({ok, models, error}) /api/status already computed. */
async function health(llm) {
  const settings = require('./providers/settings')
  const activeId = settings.load().active
  const prov = settings.resolve(activeId)
  const local = prov.local === true || activeId === 'local' || activeId === 'local-server'
  let selectedName
  if (activeId === 'local-server') selectedName = prov.model || (llm && llm.models && llm.models[0]) || null
  else if (activeId === 'local') selectedName = currentName()
  else selectedName = (llm && llm.models && llm.models[0]) || prov.model || prov.defaultModel || null
  let installedModels = []
  let owner11434 = null
  let reachable = !!(llm && llm.ok)
  if (local) {
    try { installedModels = (await installed()).models || [] } catch { /* unknown */ }
    if (activeId === 'local-server') {
      // Probe the CONFIGURED endpoint, not just 11434, and do not trust
      // llmPing here: for the openai-kind local server it checks only
      // key+policy, so Ollama-down would still read ready.
      const base = String(prov.baseUrl || ollamaBase()).replace(/\/v1\/?$/, '')
      owner11434 = await portOwner11434(base)
      try {
        const tags = await getJson(`${base}/api/tags`, 3000)
        const real = filterTagModels(tags.models)
        reachable = real.length > 0
        for (const m of real) {
          const name = m.name || m.model
          if (!installedModels.some((x) => x.name === name)) {
            const sizeGb = m.size ? Math.round((m.size / 1024 ** 3) * 10) / 10 : null
            installedModels.push({ id: `ollama:${name}`, runtime: 'ollama', name, title: pretty(name), sizeGb, goodFor: goodFor(sizeGb), active: name === selectedName, healthProbe: true })
          }
        }
      } catch { reachable = false }
      installedModels = singleActive(installedModels)
      if (!selectedName && installedModels[0]) selectedName = (installedModels.find((m) => m.active) || installedModels[0]).name
    }
  }
  return buildHealth({
    providerId: activeId, local, reachable,
    selectedName, installedModels, owner11434,
    llmError: llm ? (llm.error || null) : null,
  })
}

module.exports = { detect, pull, recommend, which, ollamaBase, ramGb, installed, use, remove, chosenGguf, currentName, goodFor, modelDirs, CHOICE_PATH, buildHealth, health, singleActive, filterTagModels, portOwner11434, loadCatalog, rankModels, fitFor, vramGb, parseVramMiB, legacyModelDirs, catalogMatch, tokenIncludes }
