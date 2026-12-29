"use strict"
// Item47 driver (spawned by test/malformed_config.test.js): replicate Polar's
// 4a9043ae2ace probe arms against the real harness/spend/redaction_check/
// providers-settings modules in a per-arm scratch DATA_DIR + workspace.
// argv[2]=arm, argv[3]=SRC dir. Env LEXVAULT_DATA_DIR + OPENLEX_WORKSPACE are
// set by the parent BEFORE this process starts, so config.js/workspace.js
// bind the scratch dirs. Corruption = truncate the seeded file to half its
// bytes (same shape as the probe). Spend discriminator: €30 month-to-date
// seeded, so spend.check() throws iff a cap (or the fail-closed branch) is seen.
// Prints one JSON line: { arm, snaps..., attempts..., hashes... }.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ARM = process.argv[2]
const SRC = process.argv[3]
const DATA = process.env.LEXVAULT_DATA_DIR
const WS = process.env.OPENLEX_WORKSPACE
const USER = path.join(DATA, 'openlex.json')
const FIRM = path.join(WS, 'openlex.json')
const PROV = path.join(DATA, 'providers.json')
const norm = (s) => String(s).split(DATA).join('$DATA').split(WS).join('$WS')
const hash = (f) => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12) } catch { return 'absent' } }
const keysOf = (f) => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(j) ? 'array' : Object.keys(j).sort() } catch { return 'unparseable' } }

function main() {
  fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(WS, { recursive: true })
  const harness = require(path.join(SRC, 'harness.js'))
  const spend = require(path.join(SRC, 'spend.js'))
  const redaction = require(path.join(SRC, 'redaction_check.js'))
  const prov = require(path.join(SRC, 'providers', 'settings.js'))
  const perms = require(path.join(SRC, 'permissions.js'))
  const GARBAGE = '{ "permissions": { "deny": ["web_fetch"], broken\n'

  const seedSpend = (cost) => {
    const dir = path.join(DATA, 'spend'); fs.mkdirSync(dir, { recursive: true })
    const j = { byModel: { 'openai|pin': { provider: 'openai', model: 'pin', calls: 1, inTokens: 0, outTokens: 0, cost } }, byMatter: {} }
    fs.writeFileSync(path.join(DATA, 'spend', `${spend.month()}.json`), JSON.stringify(j))
  }
  const wj = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)) }
  const corrupt = (f) => { const raw = fs.readFileSync(f, 'utf8'); fs.writeFileSync(f, raw.slice(0, Math.floor(raw.length / 2))) }
  const attempt = (label, fn) => { try { fn(); return { label, ok: true, code: null, error: null } } catch (e) { return { label, ok: false, code: e.code || null, error: norm(e.message) } } }
  const check = (label, provider) => { try { spend.check(provider); return { label, result: 'passes', code: null, error: null } } catch (e) { return { label, result: 'throws', code: e.code || null, error: norm(e.message) } } }
  const permSnap = () => {
    const d = perms.describe()
    let webFetch
    try { const e = perms.evaluate('web_fetch', { url: 'https://example.com/page' }); webFetch = { decision: e.decision, source: e.source, rule: e.rule || null, reason: e.reason ? norm(e.reason) : null } } catch (e) { webFetch = { throws: norm(e.message) } }
    return { webFetch, errors: (d.errors || []).map(norm), unknown: (d.unknown || []).map((u) => ({ layer: u.layer, error: norm(u.error) })), firmDeny: d.firm.deny, userDeny: d.user.deny }
  }
  const snap = () => {
    const st = spend.status()
    const rs = redaction.settings()
    return {
      locked: harness.load().locked,
      errors: harness.errors().map(norm),
      spend: { cap: st.cap, warnAt: st.warnAt, locked: st.locked, total: st.total, level: st.level, firmUnreadable: st.firmUnreadable },
      checkCloud: check('cloud', 'openai'),
      checkLocal: check('local', { id: 'local', local: true }),
      redaction: { check: rs.check, locked: rs.locked, terms: rs.terms },
      permissions: permSnap(),
      hashes: { firm: hash(FIRM), user: hash(USER), providers: hash(PROV) },
    }
  }

  const FIRM_SEED = { lock: ['redaction', 'spending'], spending: { cap: 25, warnAt: 0.8 }, redaction: { check: false, terms: ['Firmterm'] } }
  const out = { arm: ARM }

  if (ARM === 'control') {
    wj(FIRM, FIRM_SEED); wj(USER, { spending: { cap: 10 }, judge: { answers: false }, redaction: { check: true } }); seedSpend(30)
    out.pre = snap()
    out.attempts = [
      attempt('setUserSection redaction (firm-locked)', () => harness.setUserSection('redaction', { check: true })),
      attempt('redaction.setCheck(true) (firm-locked)', () => redaction.setCheck(true)),
      attempt('spend.setCap(5) (firm-locked)', () => spend.setCap(5)),
      attempt('setUserSection judge (unlocked control)', () => harness.setUserSection('judge', { answers: true })),
    ]
    out.post = snap()
    out.userKeys = keysOf(USER)
  } else if (ARM === 'absent') {
    seedSpend(30) // €30 spent, but no cap anywhere: cloud must still pass (legit unlimited)
    out.pre = snap()
    out.attempts = [
      attempt('providers.update (absent file)', () => prov.update({ provider: 'openai', overrides: { model: 'pin-model-2' } })),
      attempt('setUserSection judge (absent layers)', () => harness.setUserSection('judge', { answers: true })),
      attempt('spend.setCap(5) (absent layers)', () => spend.setCap(5)),
    ]
    out.post = snap()
    out.providersLoad = prov.load()
    out.userKeys = keysOf(USER)
    out.providersKeys = keysOf(PROV)
  } else if (ARM === 'locked-nocap') {
    // A firm that locks spending but sets NO cap: legitimate unlimited.
    // Fail-closed must key on the firm parse ERROR, not on locked-without-cap.
    wj(FIRM, { lock: ['redaction', 'spending'], spending: { warnAt: 0.5 }, redaction: { check: true } }); wj(USER, {}); seedSpend(30)
    out.pre = snap()
    out.attempts = [
      attempt('spend.setCap(5) (firm-locked)', () => spend.setCap(5)),
      attempt('redaction.setCheck(false) (firm-locked)', () => redaction.setCheck(false)),
    ]
    out.post = snap()
  } else if (ARM === 'firm') {
    wj(FIRM, { ...FIRM_SEED, permissions: { deny: ['web_fetch'] } }); wj(USER, { spending: { cap: 10 }, judge: { answers: false }, redaction: { check: true } }); seedSpend(30)
    out.pre = snap()
    corrupt(FIRM)
    out.postCorrupt = snap()
    const hashesBefore = { firm: hash(FIRM), user: hash(USER) }
    out.attempts = [
      attempt('redaction.setCheck(false)', () => redaction.setCheck(false)),
      attempt('spend.setCap(5)', () => spend.setCap(5)),
      attempt('setUserSection spending', () => harness.setUserSection('spending', { cap: 5 })),
      attempt('setUserSection judge (non-gated)', () => harness.setUserSection('judge', { answers: true })),
      attempt('setFirmSection judge', () => harness.setFirmSection('judge', { answers: true })),
    ]
    out.hashesBeforeAttempts = hashesBefore
    out.hashesAfterAttempts = { firm: hash(FIRM), user: hash(USER) }
    out.post = snap()
  } else if (ARM === 'user') {
    wj(FIRM, {}); wj(USER, { spending: { cap: 10, warnAt: 0.5 }, judge: { answers: false }, redaction: { check: false }, permissions: { allow: ['write_file'], deny: ['web_fetch'] } }); seedSpend(30)
    out.pre = snap()
    corrupt(USER)
    out.postCorrupt = snap()
    const userHashBefore = hash(USER); const firmHashBefore = hash(FIRM)
    out.attempts = [
      attempt('setUserSection judge', () => harness.setUserSection('judge', { answers: true })),
      attempt('spend.setCap(5)', () => spend.setCap(5)),
      attempt('redaction.setCheck(true)', () => redaction.setCheck(true)),
    ]
    out.hashesBeforeAttempts = { firm: firmHashBefore, user: userHashBefore }
    out.hashesAfterAttempts = { firm: hash(FIRM), user: hash(USER) }
    out.post = snap()
  } else if (ARM === 'both') {
    wj(FIRM, FIRM_SEED); wj(USER, { spending: { cap: 10 }, judge: { answers: false } }); seedSpend(30)
    out.pre = snap()
    corrupt(FIRM); corrupt(USER)
    out.postCorrupt = snap()
    const hashesBefore = { firm: hash(FIRM), user: hash(USER) }
    out.attempts = [
      attempt('redaction.setCheck(false)', () => redaction.setCheck(false)),
      attempt('setUserSection spending', () => harness.setUserSection('spending', { cap: 7 })),
      attempt('setUserSection judge', () => harness.setUserSection('judge', { answers: true })),
      attempt('setFirmSection judge', () => harness.setFirmSection('judge', { answers: true })),
    ]
    out.hashesBeforeAttempts = hashesBefore
    out.hashesAfterAttempts = { firm: hash(FIRM), user: hash(USER) }
    out.post = snap()
  } else if (ARM === 'providers') {
    wj(PROV, { active: 'openai', overrides: { openai: { model: 'pin-model-1' }, bedrock: { region: 'eu-central-1' } } })
    out.preLoad = prov.load()
    corrupt(PROV)
    out.postCorruptLoad = prov.load()
    const hashBefore = hash(PROV)
    out.attempts = [
      attempt('providers.update model', () => prov.update({ provider: 'openai', overrides: { model: 'pin-model-2' } })),
      attempt('providers.update active', () => prov.update({ active: 'local' })),
    ]
    out.hashBeforeAttempts = hashBefore
    out.hashAfterAttempts = hash(PROV)
    out.postLoad = prov.load()
  } else if (ARM === 'providers-array') {
    fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(PROV, '[1,2,3]')
    const hashBefore = hash(PROV)
    out.attempts = [
      attempt('providers.update model', () => prov.update({ provider: 'openai', overrides: { model: 'pin-model-2' } })),
    ]
    out.hashBeforeAttempts = hashBefore
    out.hashAfterAttempts = hash(PROV)
    out.postLoad = prov.load()
  } else if (ARM === 'boot') {
    // Nothing read yet in this process: both harness layers (and the provider
    // settings) are corrupt at boot. Rules from them are UNKNOWN, so a tool
    // call must be refused, and the error must be visible. Then the files are
    // rewritten valid: the same process must recover without a restart.
    fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(WS, { recursive: true })
    fs.writeFileSync(USER, GARBAGE); fs.writeFileSync(FIRM, GARBAGE); fs.writeFileSync(PROV, GARBAGE)
    out.bootCorrupt = snap()
    out.providersLoad = prov.load()
    wj(USER, { permissions: { deny: ['web_fetch'] } }); wj(FIRM, {})
    out.recovered = snap()
  } else {
    out.fatal = `unknown arm ${ARM}`
  }
  console.log(JSON.stringify(out))
}

try { main() } catch (e) { console.log(JSON.stringify({ arm: ARM, fatal: norm(e.message), stack: String(e.stack).split('\n').slice(0, 4).join(' | ') })); process.exitCode = 2 }
