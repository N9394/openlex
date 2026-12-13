"use strict"
/**
 * OpenLex token benchmark — offline, fake model, no keys, no network beyond
 * 127.0.0.1. Runs the six workflows (analyse, review, draft, investigate,
 * judge, panel) plus a Word clause-review loop and a JSON-repair probe on
 * fixed synthetic documents, once per model profile, and records prompt /
 * completion tokens per stage. A "token" here is the engine's own estimator
 * (ceil(chars/4), sidecar/src/compress.js estimateTokens) applied to the
 * message/content text at the fake model (JSON envelope, roles and GET
 * model-list surfaces excluded; the local provider's detection ping is
 * tallied separately as a probe) — every counted model call counts,
 * including retries. These are token counts only, never quality claims.
 *
 *   node benchmarks/tokens/run.js [--profile frontier] [--out results/x.json] [--keep]
 *
 * The parent spawns one fresh worker process per profile (the local
 * provider reads its base URL from the environment at require time, so
 * profiles cannot share a process). Workers print one BENCHJSON line.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawnSync } = require('child_process')

const HERE = __dirname
const SIDECAR = path.resolve(HERE, '..', '..', 'sidecar')
const argOf = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const hasFlag = (k) => process.argv.includes(`--${k}`)

// ── synthetic fixtures (fixed text; fake replies quote them verbatim) ──────
const LEASE_HEAD = `LEASE AGREEMENT

This lease is made between Acme Properties GmbH (the Landlord) and Beta Consulting Ltd (the Tenant).

§ 1 Premises
The Landlord lets to the Tenant the office premises at Ringstrasse 1, Vienna.

§ 2 Term
The lease commences on 1 March 2027 and runs for five years.

§ 3 Rent
The monthly rent is EUR 4,500, payable in advance by the fifth working day of each month.

§ 7 Termination
The Landlord may terminate this lease at any time without cause by giving 14 days’ written notice.

§ 9 Liability
The Tenant shall be liable without limitation for all damage to the premises, including damage caused by third parties.

§ 12 Governing law
This lease is governed by Austrian law.

§ 13 Security
The Tenant must hand over a bank guarantee by 15 January 2027.`

const SUPPLY_HEAD = `SUPPLY AGREEMENT

Between Gamma Parts GmbH (the Supplier) and Beta Consulting AG (the Buyer).

§ 1 Supply
The Supplier delivers spare parts within 14 days of an order.

§ 2 Liability
The Supplier's liability is capped at EUR 50,000 per year.

§ 3 Termination
Either party may terminate with six months' notice.`

/** Deterministic boilerplate padding so the long-document paths trigger. */
function padSections(start, count) {
  const out = []
  for (let n = start; n < start + count; n++) {
    out.push(`\n\n§ ${n} Notices\nThe parties use the notice addresses stated in § 2 for all communications under this agreement. A copy sent to an adviser does not constitute service. Time is of the essence for the payment dates in this agreement, and no waiver is effective unless it is signed by both parties.`)
  }
  return out.join('')
}

const LEASE = LEASE_HEAD + padSections(14, 82) // ~20k chars: parts for local, full for hosted
const SUPPLY = SUPPLY_HEAD + padSections(4, 58) // ~14k chars: scan path for local

const LEASE_REPLY = {
  summary: { what: 'Office lease for premises in Vienna.', parties: [{ name: 'Acme Properties GmbH', role: 'landlord' }, { name: 'Beta Consulting Ltd', role: 'tenant' }, { name: 'Gamma Invented AG', role: 'guarantor' }], purpose: 'Lease of office premises for five years.' },
  key_terms: [{ term: 'Rent', value: 'EUR 4,500 per month', quote: 'The monthly rent is EUR 4,500', location: '§ 3' }],
  dates: [
    { date: '', when: 'fifth working day of each month', what: 'Rent due', importance: 'medium', quote: 'payable in advance by the fifth working day of each month', location: '§ 3' },
    { date: '2027-03-10', when: '1 March 2027', what: 'Lease starts', importance: 'high', quote: 'The lease commences on 1 March 2027', location: '§ 2' },
    { date: '', when: '14 days', what: 'Landlord notice period', importance: 'high', quote: 'by giving 14 days’ written notice', location: '§ 7' },
    { date: '2027-01-15', when: '15 January 2027', what: 'Bank guarantee due', importance: 'high', quote: 'hand over a bank guarantee by 15 January 2027', location: '§ 13' },
  ],
  obligations: [
    { party: 'Tenant', duty: 'Pay the monthly rent in advance.', quote: 'The monthly rent is EUR 4,500, payable in advance', location: '§ 3' },
    { party: 'Landlord', duty: 'Let the office premises.', quote: 'The Landlord lets to the Tenant the office premises', location: '§ 1' },
  ],
  risks: [
    { title: 'Rent payable in advance', level: 'low', why: 'Cash-flow burden on the tenant.', fix: 'Agree payment in arrears.', law_query: '', quote: 'payable in advance by the fifth working day of each month', location: '§ 3' },
    { title: 'Penalty for late payment', level: 'high', why: 'Large penalty.', fix: 'Delete it.', law_query: 'Vertragsstrafe', quote: 'The Tenant pays a penalty of EUR 50,000 for late payment', location: '§ 4' },
    { title: 'Termination without cause', level: 'medium', why: 'The landlord can end the lease at short notice.', fix: 'Delete the right to terminate without cause.', law_query: 'Kündigung Mietvertrag MRG', quote: 'The Landlord may terminate this lease at any time without cause by giving 14 days’ written notice', location: '§ 7' },
    { title: 'Unlimited liability of the tenant', level: 'critical', why: 'The tenant carries all damage, even by third parties.', fix: 'Cap liability at one year’s rent and exclude damage caused by third parties.', law_query: 'Haftung Mieter Schadenersatz ABGB', quote: 'The Tenant shall be liable without limitation for all damage to the premises', location: '' },
  ],
  clauses: [
    { title: 'Governing law', kind: 'notable', note: 'Austrian law.', quote: 'This lease is governed by Austrian law', location: '§ 12' },
    { title: 'Rent indexation', kind: 'missing', note: 'No indexation clause.', quote: '', location: '' },
  ],
}

const NDA_TEXT = '# NON-DISCLOSURE AGREEMENT\n\nBetween [PARTY A] and [PARTY B].\n\n## 1 Confidential information\nEach party keeps the other party\'s information confidential.\n\n## 2 Term\nThis agreement runs for two years.'

const PROFILES = {
  'local-small': { provider: 'local', model: 'lotus-2-reasoning-q4_k_m', wire: 'local (llama.cpp SSE)' },
  frontier: { provider: 'openai', model: 'gpt-5', wire: 'openai-compatible' },
  compact: { provider: 'openai', model: 'gpt-4o-mini', wire: 'openai-compatible' },
}

// ── the fake model: answers by prompt branch (mirrors the test fakes) ──────
function contentText(c) {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p.text || JSON.stringify(p))).join('\n')
  return c == null ? '' : JSON.stringify(c)
}

function replyFor(body, state) {
  const msgs = body.messages || []
  const sys = msgs.filter((m) => m.role === 'system').map((m) => contentText(m.content)).join('\n')
  const user = [...msgs].reverse().find((m) => m.role === 'user')
  const userText = user ? contentText(user.content) : ''
  const prompt = msgs.map((m) => contentText(m.content)).join('\n')

  if (/You moderate a panel/.test(sys)) {
    return JSON.stringify({
      agreement: [{ point: 'Damage occurred.', cites: ['S1'] }],
      disagreement: [{ point: 'Fault', positions: [{ agent: 'claimant-counsel', view: 'negligent' }, { agent: 'Defendant\'s side', view: 'not negligent' }], cites: ['S2', 'S99'] }],
      stronger: { agent: 'claimant-counsel', why: 'The claimant cites the statute.', cites: ['S1', 'S42'] },
      open: [{ question: 'Was the damage foreseeable?', why: 'Not argued.' }],
      quotes: [{ text: 'den Ersatz des Schadens zu fordern', source: 'S1' }, { text: 'the defendant admitted everything in writing', source: 'S1' }],
    })
  }
  if (prompt.includes('CHECK THE SUGGESTED FIXES')) return '[{"i":0,"verdict":"ok"},{"i":1,"verdict":"ok"},{"i":2,"verdict":"ok"}]'
  if (/legal proofreader/.test(sys)) {
    let n = 1
    try { n = JSON.parse(userText).suggestions?.length || 1 } catch { /* keep 1 */ }
    return JSON.stringify(Array.from({ length: n }, () => ({ status: 'verified', note: 'fine' })))
  }
  if (/You double-check a legal answer/.test(sys)) return '{"ok": true, "problems": []}'
  if (prompt.includes('BENCH-RETRY-PROBE')) {
    if (!state.probeRetried) { state.probeRetried = true; return 'sorry, here is the answer: bananas' }
    return '{"ok": true}'
  }
  if (prompt.includes('Analyse this document')) return '<think>reading</think>' + JSON.stringify(LEASE_REPLY)
  if (prompt.includes('CHECKLIST')) {
    return '```json\n[' +
      '{"check":"termination","answer":"The landlord may terminate without cause on 14 days notice.","quote":"may terminate this lease at any time without cause","location":"§ 7","risk":"high"},' +
      '{"check":"liability_cap","answer":"Liability is unlimited.","quote":"shall be liable without limitation for all damage","location":"§ 9","risk":"high"},' +
      '{"check":"governing_law","answer":"Austrian law.","quote":"governed by Austrian law","location":"§ 12","risk":"medium"}]\n```'
  }
  if (prompt.includes('Select the sections that are relevant')) return JSON.stringify({ selected: [0, 1], reasoning: 'The liability and termination parts.' })
  if (prompt.includes('Find everything in this text that answers the question')) {
    if (prompt.includes('shall be liable without limitation')) {
      return JSON.stringify({ relevant: true, summary: 'The tenant carries unlimited liability; the landlord can terminate early.', findings: [
        { title: 'Unlimited tenant liability', kind: 'risk', level: 'high', party: 'Tenant', detail: 'The tenant pays for any damage, even without fault.', law_query: 'Haftung Mieter Verschulden', quote: 'The Tenant shall be liable without limitation for all damage to the premises', location: '§ 9' },
        { title: 'Landlord may terminate early', kind: 'right', level: 'medium', party: 'Landlord', detail: 'Fourteen days notice for the landlord only.', quote: 'may terminate this lease at any time without cause', location: '§ 7' },
        { title: 'Invented clause', kind: 'risk', level: 'high', detail: 'not in the text', quote: 'The Tenant must pay a penalty of EUR 1 million', location: '§ 9' },
      ] })
    }
    return JSON.stringify({ relevant: true, summary: 'Liability is capped.', findings: [
      { title: 'Liability cap', kind: 'risk', level: 'medium', party: 'Supplier', detail: 'Capped at EUR 50,000 a year.', quote: "liability is capped at EUR 50,000 per year", location: '§ 2' },
    ] })
  }
  if (prompt.includes('Answer the question across the documents')) {
    return JSON.stringify({ answer: 'The lease puts unlimited liability on the tenant; the supply agreement caps liability.', common: [{ point: 'Both deal with liability.', refs: ['1:F1', '2:F1'] }], conflicts: [{ topic: 'Liability', detail: 'Unlimited in the lease, capped in the supply agreement.', refs: ['1:F1', '2:F1'] }, { topic: 'Insurance', detail: 'The lease requires insurance of EUR 5 million.', refs: [] }], gaps: [], favourable: 'The supply agreement is more favourable for Beta.' })
  }
  if (prompt.includes('STATEMENTS TO CHECK')) return JSON.stringify([{ i: 0, verdict: 'supported' }, { i: 1, verdict: 'supported' }, { i: 2, verdict: 'unsupported', note: 'No finding mentions insurance.' }])
  if (prompt.includes('WHAT TO DRAFT')) return NDA_TEXT
  if (prompt.includes('turn a filled-in legal document into a reusable template')) return JSON.stringify([{ name: 'Party A', type: 'company', value: '[PARTY A]' }, { name: 'Term', type: 'duration', value: 'two years' }])
  if (prompt.includes('Write one search query')) return JSON.stringify({ query: 'Vertraulichkeit Dauer' })
  if (prompt.includes('Is the clause consistent with the law found') && prompt.includes('Would this clause be void')) return JSON.stringify({ status: 'supported', explanation: 'Nothing in the law shown limits the term.', unlawful: false, severity: 'none', note: 'Fine.' })
  if (prompt.includes('Is the clause consistent with the law found')) return JSON.stringify({ status: 'supported', explanation: 'Nothing in the law shown limits the term.' })
  if (prompt.includes('Would this clause be void')) return JSON.stringify({ unlawful: false, severity: 'none', note: 'Fine.' })
  if (prompt.includes('Suggest 3 to 5 specific improvements')) return JSON.stringify(['Add a return-or-destroy clause', 'Name the governing law'])

  // Panel member turns (same who/round pattern as test/panel.test.js).
  const who = /You are ([^.]+)\. Your position/.exec(userText)?.[1] || /as ([^:.)]+)[:.)]/.exec(userText)?.[1] || ''
  const round = +(/round (\d+) of/.exec(userText)?.[1] || 1)
  if (/Claimant/.test(who)) return `Round ${round}: the claimant is owed damages under § 1295 ABGB — „den Ersatz des Schadens zu fordern“.${round > 1 && /Defendant's side/.test(userText) ? ' The defence misreads the statute.' : ''}`
  if (/Defendant/.test(who)) return `Round ${round}: no fault, so no claim (§ 1296 ABGB).${round > 1 && /Claimant's side/.test(userText) ? ' The claimant ignores the burden of proof.' : ''}`
  return 'A plain answer: the lease allows termination only as written in the termination section.'
}

// ── worker: one profile, fresh process, fresh data dir ─────────────────────
async function worker(profileName, keep) {
  const profile = PROFILES[profileName]
  if (!profile) throw new Error(`unknown profile ${profileName}`)
  const state = { probeRetried: false }
  const requests = [] // {stage, promptText, sysText, promptTokens, completionTokens}
  let probes = 0
  let currentStage = 'setup'
  let estimateTokens = (s) => Math.ceil(String(s).length / 4)

  const server = http.createServer((req, res) => {
    const url = req.url || ''
    if (req.method === 'GET' && /\/(api\/tags|v1\/models|api\/v1\/models)$/.test(url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ models: [{ name: profile.model, model: profile.model }], data: [{ id: profile.model }] }))
    }
    if (req.method !== 'POST') { res.writeHead(404); return res.end('{}') }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw) } catch { /* ignore */ }
      const msgs = body.messages || []
      const first = msgs[0] ? contentText(msgs[0].content) : ''
      // Surface-detection probes from the local provider: answer, never count.
      if (body.max_tokens === 1 && first === 'ping') {
        probes++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
      }
      const reply = replyFor(body, state)
      const promptText = msgs.map((m) => contentText(m.content)).join('\n\n') + (body.tools ? JSON.stringify(body.tools) : '')
      const sysText = msgs.filter((m) => m.role === 'system').map((m) => contentText(m.content)).join('\n')
      requests.push({ stage: currentStage, promptText, sysText, promptTokens: estimateTokens(promptText), completionTokens: estimateTokens(reply) })
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\ndata: [DONE]\n\n`)
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: estimateTokens(promptText), completion_tokens: estimateTokens(reply) } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  // Environment BEFORE any sidecar module loads (config caches at require).
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), `openlex-tokens-${profileName}-`))
  process.env.LEXVAULT_DATA_DIR = DATA
  process.env.OPENLEX_KEY_OPENAI = 'sk-test'
  delete process.env.LEXVAULT_LLM_URL
  delete process.env.LEXVAULT_LLM_URL_STRICT
  delete process.env.LEXVAULT_LLM_MODEL
  if (profile.provider === 'local') {
    process.env.LEXVAULT_LLM_URL = `http://127.0.0.1:${port}`
    process.env.LEXVAULT_LLM_URL_STRICT = '1'
    process.env.LEXVAULT_LLM_MODEL = profile.model
  }

  const R = (p) => require(path.join(SIDECAR, 'src', p))
  estimateTokens = R('compress').estimateTokens
  const settings = R('providers/settings')
  const policy = R('policy')
  if (profile.provider === 'local') {
    settings.update({ active: 'local' })
    policy.setRule(null, { mode: 'local-only' })
  } else {
    settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${port}/v1`, model: profile.model, nativeTools: false } })
    settings.update({ active: 'openai' })
    policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  }
  R('harness').setUserSection('decide', null)
  try { R('gowa')._setTestBackend(null) } catch { /* no backend installed */ }
  try { R('redaction_check').setCheck(false) } catch { /* older builds */ }
  R('workspace').setBase(path.join(DATA, 'workspace'))
  // Outside the data dir: the batch runner refuses OpenLex's own folders.
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), `openlex-tokens-docs-${profileName}-`))
  fs.mkdirSync(docsDir, { recursive: true })
  fs.writeFileSync(path.join(docsDir, 'lease.txt'), LEASE)
  fs.writeFileSync(path.join(docsDir, 'supply.txt'), SUPPLY)
  const matterId = R('matters').create({ title: 'Token bench', number: 'BENCH-1' }).id
  R('library').addFolder(docsDir, matterId)
  const fakeLaw = {
    local: async () => [{ kind: 'law', title: 'ABGB', section: '§ 1295', snippet: 'Wer immer einen Schaden verschuldet …', ref: 'abgb-1295' }],
    web: async () => [],
  }
  R('analysis').setLawSources(fakeLaw)

  const stages = {}
  const runStage = async (name, fn) => {
    currentStage = name
    const t0 = Date.now()
    const before = requests.length
    try {
      await fn()
      stages[name] = { error: null }
    } catch (err) {
      stages[name] = { error: String(err && err.message || err).slice(0, 300) }
    }
    stages[name].ms = Date.now() - t0
    const mine = requests.slice(before)
    // Shared-prefix estimate: for each request after the first in the stage,
    // the longest common prefix (chars) with any earlier request in the
    // stage — text resent verbatim (system prompt, outline, checklist head).
    let sharedChars = 0
    for (let i = 1; i < mine.length; i++) {
      let best = 0
      for (let j = 0; j < i; j++) {
        const a = mine[i].promptText; const b = mine[j].promptText
        let k = 0
        while (k < a.length && k < b.length && a.charCodeAt(k) === b.charCodeAt(k)) k++
        if (k > best) best = k
      }
      sharedChars += best
    }
    stages[name].calls = mine.length
    stages[name].promptTokens = mine.reduce((n, r) => n + r.promptTokens, 0)
    stages[name].completionTokens = mine.reduce((n, r) => n + r.completionTokens, 0)
    stages[name].systemTokens = mine.reduce((n, r) => n + estimateTokens(r.sysText), 0)
    stages[name].sharedPrefixTokens = estimateTokens('x'.repeat(sharedChars))
  }

  // 1 · analyse
  await runStage('analyse', async () => {
    const an = R('analysis')
    await policy.withMatter(matterId, () => an.runAnalyse({ matterId, file: 'lease.txt', sources: fakeLaw, onProgress: () => {} }))
  })
  // 2 · review (matter review against the default playbook)
  await runStage('review', async () => {
    await policy.withMatter(matterId, () => R('workflows').runReview({ matterId, onProgress: () => {} }))
  })
  // The whole checklist is re-sent with every part: count repeat copies.
  {
    const seen = new Map()
    for (const r of requests.filter((x) => x.stage === 'review')) {
      const a = r.promptText.indexOf('CHECKLIST:\n')
      let b = a >= 0 ? r.promptText.indexOf('\n\nDOCUMENT:', a) : -1
      if (b < 0 && a >= 0) b = r.promptText.indexOf('\n\nFor each checklist item', a)
      if (a >= 0 && b > a) {
        const block = r.promptText.slice(a, b)
        seen.set(block, (seen.get(block) || 0) + 1)
      }
    }
    let repeated = 0
    for (const [block, n] of seen) if (n > 1) repeated += (n - 1) * estimateTokens(block)
    stages.review.repeatedChecklistTokens = repeated
  }
  // 3 · draft (create + variables + check)
  await runStage('draft', async () => {
    const draft = R('draft')
    const d = await draft.create({ matterId, instruction: 'a mutual NDA, Austrian law', sessionId: 'bench:draft' })
    await draft.variables(d.id)
    await draft.check(d.id, { section: 'This agreement runs for two years.', jurisdiction: 'AT' })
  })
  // 4 · investigate (batch machinery, two documents, liability question)
  await runStage('investigate', async () => {
    const batch = R('batch')
    const r = await batch.handle('POST', '/api/batch/start', null, { folder: docsDir, matterId, kind: 'investigate', options: { question: 'liability' }, sessionId: 'bench:inv', message: '/investigate liability' })
    if (r.status !== 200) throw new Error(`batch start → ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`)
    const job = await batch.settle(r.json.batch.id)
    if (job.state !== 'done') throw new Error(`investigate job ${job.state}: ${job.note || ''}`)
  })
  // 5 · judge (suggestion pass with unresolved clause passages + answer check)
  let judgeRepeatedTokens = 0
  await runStage('judge', async () => {
    const judge = R('judge')
    const { Document } = R('doc')
    const passage = ('The Tenant shall be liable without limitation for all damage to the premises, including damage caused by third parties. ').repeat(40).slice(0, 6000)
    const mk = (summary, extra = {}) => ({ summary, proposed_text: 'The Tenant\'s liability is capped at EUR 50,000 per year.', severity: 'medium', anchor: { text: 'liable without limitation' }, basis: null, ...extra })
    const suggestions = [
      mk('Liability is unlimited.'),
      mk('Third-party damage is included.'),
      mk('No cap is stated.'),
      mk('Fault is not required.'),
      mk('One clause is resolved per suggestion.', { clauseText: ('A distinct resolved clause about the security deposit of EUR 9,000. ').repeat(4).slice(0, 240) }),
    ]
    const verdicts = await judge.judgeSuggestions({ doc: new Document(LEASE, 'bench-judge'), readSectionText: passage }, suggestions, 'The tenant is liable without limitation.')
    if (!Array.isArray(verdicts) || verdicts.length !== suggestions.length) throw new Error('judgeSuggestions verdict count mismatch')
    const mine = requests.filter((r) => r.stage === 'judge' && /legal proofreader/.test(r.sysText))
    for (const r of mine) {
      const user = r.promptText.split('\n\n').pop()
      try {
        const payload = JSON.parse(user)
        const top = payload.document_passage || ''
        const repeats = (payload.suggestions || []).filter((s) => s.document_passage && s.document_passage === top).length
        judgeRepeatedTokens += repeats * estimateTokens(top)
      } catch { /* not a JSON payload */ }
    }
    await judge.checkAnswer({ question: 'Who bears third-party damage?', answer: 'The Tenant shall be liable without limitation for all damage.', evidence: [{ tool: 'document', text: passage }] })
  })
  stages.judge.repeatedPassageTokens = judgeRepeatedTokens
  // 6 · panel (debate, 2 rounds × 2 agents + moderator)
  await runStage('panel', async () => {
    const panel = R('panel')
    await policy.withMatter(matterId, () => panel.run({ mode: 'debate', rounds: 2, question: 'Is the defendant liable?', matterId, agents: [{ name: 'claimant-counsel' }, { name: 'defendant-counsel' }], onEvent: () => {} }))
  })
  // 7 · review-word (the agent loop per clause, prose mode, judge on; bench
  //     runs 10 clauses where production caps at 30)
  await runStage('review-word', async () => {
    const { runAction } = R('agent')
    const { Document } = R('doc')
    const review = R('review')
    const doc = new Document(LEASE, 'bench-word')
    const sections = doc.map().sections.slice(0, 10)
    for (const [i, section] of sections.entries()) {
      const msg = review.clausePrompt({ section: { ...section, text: doc.section(section.index)?.text || '' }, position: i, total: sections.length, opts: review.options({}), checks: [] })
      await policy.withMatter(matterId, () => runAction({ doc, memory: null, session: null, summary: () => '' }, msg, () => {}, { prose: true, clauseIndex: section.index }))
    }
  })
  // 8 · retry-probe (one askJson whose first reply is not JSON)
  await runStage('retry-probe', async () => {
    const out = await R('workflows').askJson([
      { role: 'system', content: 'You answer questions as JSON. Marker: BENCH-RETRY-PROBE.' },
      { user: undefined, role: 'user', content: 'Return {"ok": true} as JSON.' },
    ].filter((m) => m.content), 200, 'extract')
    if (!JSON.stringify(out).includes('"ok":true')) throw new Error('retry probe did not recover')
  })

  server.close()
  if (!keep) { fs.rmSync(DATA, { recursive: true, force: true }); fs.rmSync(docsDir, { recursive: true, force: true }) }
  const totals = { calls: 0, promptTokens: 0, completionTokens: 0 }
  for (const s of Object.values(stages)) {
    totals.calls += s.calls || 0
    totals.promptTokens += s.promptTokens || 0
    totals.completionTokens += s.completionTokens || 0
  }
  return {
    profile: profileName, provider: profile.provider, model: profile.model, wire: profile.wire,
    probes, totals, stages,
    fixtures: { leaseChars: LEASE.length, supplyChars: SUPPLY.length },
  }
}

// ── parent: run workers, print the table, write JSON + waste report ────────
function wasteReport(res) {
  const lines = []
  lines.push('# OpenLex token waste report (generated by benchmarks/tokens/run.js)')
  lines.push('')
  lines.push('Counts are the engine estimator ceil(chars/4) over message/content text at the fake model (JSON envelope, roles and GET model-list surfaces excluded; POST detection probes tallied separately, never counted as calls). Token counts only — no quality or accuracy claim.')
  lines.push('')
  for (const [name, p] of Object.entries(res.profiles)) {
    lines.push(`## Profile: ${name} (${p.model} via ${p.wire})`)
    lines.push('')
    lines.push(`- Total: ${p.totals.calls} calls, ${p.totals.promptTokens} prompt tokens, ${p.totals.completionTokens} completion tokens. Local surface-detection probes (not model calls): ${p.probes}.`)
    for (const [stage, s] of Object.entries(p.stages)) {
      if (s.error) { lines.push(`- **${stage}**: ERROR ${s.error}`); continue }
      const extra = stage === 'judge' ? ` Repeated aggregate passage copies inside the judge payload: ${s.repeatedPassageTokens} tokens.`
        : stage === 'review' && s.repeatedChecklistTokens ? ` Checklist re-sent per part beyond the first copy: ${s.repeatedChecklistTokens} tokens.` : ''
      lines.push(`- **${stage}**: ${s.calls} calls, ${s.promptTokens} prompt / ${s.completionTokens} completion tokens; system prompts ${s.systemTokens} tokens; shared-prefix repeats ${s.sharedPrefixTokens} tokens.${extra}`)
    }
    lines.push('')
  }
  lines.push('## Reading the waste')
  lines.push('')
  lines.push('- **System prompts** repeat on every call; the judge proofreader prompt alone is ~880 tokens and the answer-check prompt ~292. Stable system prefixes are what provider prompt caching discounts (Anthropic/Bedrock explicit breakpoints, OpenAI automatic prefix caching) — see docs/TOKENS.md.')
  lines.push('- **Repeated document text**: parts-based stages re-send the outline/checklist head with every part, now as cache-marked system prefixes (shared-prefix tokens above); the Word review sends only the clause under review per clause (other sections via tools); panel debate rounds re-send peers\' previous texts (clipped) and the moderator re-reads the transcript.')
  lines.push('- **Duplicated quotes/passages inside one call**: resolved now — the judge payload formerly repeated the aggregate passage per suggestion whose clause could not be resolved (repeatedPassageTokens above: 4,940 before the fix at 68327c3, 0 after; see docs/TOKENS.md).')
  lines.push('- **Judge passes**: analyse (fixes check), judge stage (suggestions + answer), investigate finish (statement check) and the agent loop\'s answer check each add a call whose prompt re-sends the work being checked.')
  lines.push('- **Retrieval chunks**: draft check sends the clause twice (query extraction, then one merged verdict + unlawful call) and the law snippets once in that call; investigate finish sends findings to the comparison call and their quotes to the check call.')
  lines.push('- **Retries**: the retry-probe stage shows one malformed reply costing a second full-price call (original messages resent plus the bad reply).')
  lines.push('- **Fallbacks**: none fired in this bench (the fake never errors); in production a fall-through multiplies HTTP hits invisibly at the logical-call level, which is why this bench counts at the HTTP boundary.')
  lines.push('')
  return lines.join('\n')
}

function main() {
  const keep = hasFlag('keep')
  const only = argOf('profile', null)
  const names = only ? [only] : Object.keys(PROFILES)
  const env = { ...process.env }
  for (const k of ['LEXVAULT_DATA_DIR', 'LEXVAULT_LLM_URL', 'LEXVAULT_LLM_URL_STRICT', 'LEXVAULT_LLM_MODEL', 'OPENLEX_KEY_OPENAI']) delete env[k]
  const profiles = {}
  for (const name of names) {
    const args = [__filename, '--worker', '--profile', name, ...(keep ? ['--keep'] : [])]
    const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 })
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('BENCHJSON:'))
    if (!line) {
      console.error(`profile ${name} failed to report (exit ${r.status})\n${(r.stderr || '').slice(-3000)}`)
      process.exitCode = 1
      continue
    }
    profiles[name] = JSON.parse(line.slice('BENCHJSON:'.length))
  }
  let commit = null
  let worktreeDirty = null
  try {
    const root = path.resolve(HERE, '..', '..')
    commit = require('child_process').execSync('git rev-parse --short HEAD', { cwd: root, encoding: 'utf8' }).trim()
    worktreeDirty = require('child_process').execSync('git status --porcelain', { cwd: root, encoding: 'utf8' }).trim().length > 0
  } catch { /* not a checkout */ }
  const result = {
    generatedAt: new Date().toISOString(), commit, worktreeDirty,
    estimator: 'ceil(chars/4) — sidecar/src/compress.js estimateTokens, applied to message/content text at the fake model',
    note: 'Token counts only. No accuracy or quality claim.',
    profiles,
  }
  // A stage that errored must fail the bench: partial totals would
  // otherwise read as an improvement. Outputs are still written.
  const stageErrors = Object.entries(profiles).flatMap(([name, p]) =>
    Object.entries(p.stages || {}).filter(([, s]) => s.error).map(([stage, s]) => `${name}/${stage}: ${s.error}`))
  if (stageErrors.length) {
    process.exitCode = 1
    console.error(`BENCH STAGE ERRORS (${stageErrors.length}):\n${stageErrors.join('\n')}`)
  }
  // Table
  const stageNames = names.length ? Object.keys(profiles[names[0]]?.stages || {}) : []
  const w = (s, n) => String(s).padEnd(n)
  for (const name of names) {
    const p = profiles[name]
    if (!p) continue
    console.log(`\n${name} (${p.model}, ${p.wire}) — total ${p.totals.calls} calls, ${p.totals.promptTokens} prompt tok, ${p.totals.completionTokens} completion tok (probes ${p.probes})`)
    console.log(`${w('stage', 14)} ${w('calls', 6)} ${w('prompt', 9)} ${w('complet.', 9)} ${w('system', 8)} ${w('shared-pre', 11)} ms`)
    for (const s of stageNames) {
      const st = p.stages[s]
      if (!st) continue
      if (st.error) { console.log(`${w(s, 14)} ERROR ${st.error}`); continue }
      console.log(`${w(s, 14)} ${w(st.calls, 6)} ${w(st.promptTokens, 9)} ${w(st.completionTokens, 9)} ${w(st.systemTokens, 8)} ${w(st.sharedPrefixTokens, 11)} ${st.ms}`)
    }
  }
  const out = argOf('out', path.join(HERE, 'results', 'latest.json'))
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
  fs.mkdirSync(path.join(HERE, 'results'), { recursive: true })
  fs.writeFileSync(path.resolve(out), JSON.stringify(result, null, 2) + '\n')
  const wastePath = path.join(HERE, 'results', 'latest-waste.md')
  fs.writeFileSync(wastePath, wasteReport(result))
  console.log(`\nJSON → ${path.resolve(out)}\nWaste report → ${wastePath}`)
}

if (require.main === module) {
  if (hasFlag('worker')) {
    worker(argOf('profile', 'frontier'), hasFlag('keep'))
      .then((r) => console.log('BENCHJSON:' + JSON.stringify(r)))
      .catch((err) => { console.error(err.stack || String(err)); process.exit(1) })
  } else {
    main()
  }
}

module.exports = { replyFor, PROFILES, LEASE, SUPPLY, contentText }
