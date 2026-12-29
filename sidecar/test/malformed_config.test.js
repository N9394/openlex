"use strict"
/**
 * Malformed config layers fail closed (backlog item 47; Polar measured
 * census 4a9043ae2ace @5c52a07). Per arm, a spawned child
 * (test/fixtures/malformed_config_driver.js) drives the real
 * harness/spend/redaction_check/providers-settings modules against scratch
 * dirs; this parent asserts the pinned outcome per arm:
 *
 *   control        valid firm locks hold; an unlocked section still writes
 *   absent         no files at all: no locks, no cap, cloud passes, writes work
 *   locked-nocap   firm locks spending with NO cap: cloud still passes
 *                  (fail-closed keys on the parse error, not locked-no-cap)
 *   firm corrupt   gated sections (redaction, spending) treated as LOCKED,
 *                  every user-layer write refused, bytes unchanged,
 *                  spend.check() throws instead of passing unlimited
 *   user corrupt   every user-layer write refused, bytes unchanged,
 *                  errors() still surfaces the corruption
 *   both corrupt   as firm corrupt, plus both hashes unchanged
 *   providers      corrupt providers.json: update() refuses, bytes unchanged,
 *                  load() defaults AND surfaces unreadable:true (item62)
 *   providers-array valid JSON but not an object: same refusal + flag
 *
 *   node --test test/malformed_config.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const SRC = path.join(__dirname, '..', 'src')
const DRIVER = path.join(__dirname, '..', 'test-support', 'malformed_config_driver.js')

function drive(arm) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `openlex-malformed-${arm}-`))
  const DATA = path.join(work, 'data')
  const WS = path.join(work, 'ws')
  try {
    const out = execFileSync(process.execPath, [DRIVER, arm, SRC], {
      encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_WORKSPACE: WS },
    })
    const line = out.split('\n').find((l) => l.startsWith('{"arm"'))
    assert.ok(line, `${arm}: driver printed no result (stdout tail: ${out.split('\n').slice(-3).join(' | ')})`)
    const r = JSON.parse(line)
    assert.ok(!r.fatal, `${arm}: driver fatal: ${r.fatal}\n${r.stack || ''}`)
    assert.strictEqual(r.arm, arm)
    return r
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const byLabel = (attempts) => Object.fromEntries(attempts.map((a) => [a.label, a]))
function refused(attempts, label, pattern) {
  const a = byLabel(attempts)[label]
  assert.ok(a, `missing attempt "${label}"`)
  assert.strictEqual(a.ok, false, `"${label}" must refuse, got ok`)
  if (pattern) assert.match(a.error || '', pattern, `"${label}" error must match ${pattern}, got: ${a.error}`)
}
function accepted(attempts, label) {
  const a = byLabel(attempts)[label]
  assert.ok(a, `missing attempt "${label}"`)
  assert.strictEqual(a.ok, true, `"${label}" must succeed, got: ${a.error}`)
}

test('control: valid firm locks hold, unlocked section still writes', () => {
  const r = drive('control')
  assert.deepStrictEqual(r.pre.errors, [])
  assert.ok(r.pre.locked.includes('redaction') && r.pre.locked.includes('spending'), 'firm locks seen')
  assert.strictEqual(r.pre.spend.cap, 25)
  assert.strictEqual(r.pre.spend.locked, true)
  assert.strictEqual(r.pre.checkCloud.result, 'throws')
  assert.strictEqual(r.pre.checkCloud.code, 'SPEND_CAP')
  assert.strictEqual(r.pre.redaction.locked, true)
  refused(r.attempts, 'setUserSection redaction (firm-locked)', /locked/)
  refused(r.attempts, 'redaction.setCheck(true) (firm-locked)', /firm has set the redaction check/)
  refused(r.attempts, 'spend.setCap(5) (firm-locked)', /locked/)
  accepted(r.attempts, 'setUserSection judge (unlocked control)')
  assert.deepStrictEqual(r.userKeys, ['judge', 'redaction', 'spending'], 'judge write preserves the other user sections')
})

test('absent: no files — no locks, no cap, cloud passes, writes work', () => {
  const r = drive('absent')
  assert.deepStrictEqual(r.pre.errors, [])
  assert.deepStrictEqual(r.pre.locked, [])
  assert.strictEqual(r.pre.spend.cap, null)
  assert.strictEqual(r.pre.spend.locked, false)
  assert.strictEqual(r.pre.checkCloud.result, 'passes', 'absent config is legitimately unlimited')
  accepted(r.attempts, 'providers.update (absent file)')
  accepted(r.attempts, 'setUserSection judge (absent layers)')
  accepted(r.attempts, 'spend.setCap(5) (absent layers)')
  assert.strictEqual(r.providersLoad.active, 'local')
  assert.strictEqual(r.providersLoad.overrides.openai.model, 'pin-model-2')
  assert.ok(!('unreadable' in r.providersLoad), 'absent/valid load carries no unreadable flag (item62)')
  assert.deepStrictEqual(r.providersKeys, ['active', 'overrides'])
})

test('locked-nocap: firm locks spending with no cap — cloud still passes', () => {
  const r = drive('locked-nocap')
  assert.deepStrictEqual(r.pre.errors, [])
  assert.ok(r.pre.locked.includes('spending') && r.pre.locked.includes('redaction'))
  assert.strictEqual(r.pre.spend.cap, null)
  assert.strictEqual(r.pre.spend.locked, true)
  assert.strictEqual(r.pre.checkCloud.result, 'passes', 'a firm-set lock with no cap is a legitimate unlimited')
  assert.strictEqual(r.pre.spend.firmUnreadable, false, 'legitimate firm lock (no cap) is not unreadable')
  assert.strictEqual(r.pre.spend.level, 'ok', 'legitimate unlimited still reports ok')
  refused(r.attempts, 'spend.setCap(5) (firm-locked)', /locked/)
  refused(r.attempts, 'redaction.setCheck(false) (firm-locked)', /firm has set the redaction check/)
})

test('firm corrupt: gated sections locked, writes refused, check throws, bytes unchanged', () => {
  const r = drive('firm')
  assert.strictEqual(r.pre.spend.cap, 25, 'control seed: cap seen before corruption')
  assert.strictEqual(r.postCorrupt.errors.length, 1, 'firm parse error surfaced')
  assert.ok(r.postCorrupt.locked.includes('redaction'), 'redaction treated as locked on firm error')
  assert.ok(r.postCorrupt.locked.includes('spending'), 'spending treated as locked on firm error')
  assert.strictEqual(r.postCorrupt.spend.locked, true)
  assert.strictEqual(r.postCorrupt.redaction.locked, true)
  assert.strictEqual(r.postCorrupt.spend.firmUnreadable, true, 'status() surfaces the unreadable firm layer')
  assert.strictEqual(r.postCorrupt.spend.level, 'error', 'status() must not report ok against an unknown firm cap (item59)')
  assert.strictEqual(r.postCorrupt.checkCloud.result, 'throws', 'seeded €30 must not pass unlimited on firm error')
  assert.strictEqual(r.postCorrupt.checkCloud.code, 'SPEND_CAP')
  assert.match(r.postCorrupt.checkCloud.error || '', /cannot be read|fix it/, 'check error names the unreadable config')
  assert.strictEqual(r.postCorrupt.checkLocal.result, 'passes', 'the local AI is never stopped')
  refused(r.attempts, 'redaction.setCheck(false)', /cannot be read/)
  refused(r.attempts, 'spend.setCap(5)', /locked|cannot be read/)
  refused(r.attempts, 'setUserSection spending', /locked|cannot be read/)
  refused(r.attempts, 'setUserSection judge (non-gated)', /cannot be read/)
  refused(r.attempts, 'setFirmSection judge', /cannot be read/)
  assert.deepStrictEqual(r.hashesAfterAttempts, r.hashesBeforeAttempts, 'firm and user bytes unchanged by refused writes')
  assert.strictEqual(r.post.errors.length, 1, 'error still surfaced after refused writes (not hidden)')
})

test('user corrupt: writes refused, bytes unchanged, error still surfaced', () => {
  const r = drive('user')
  assert.strictEqual(r.pre.spend.cap, 10, 'control seed: user cap seen before corruption')
  assert.strictEqual(r.postCorrupt.errors.length, 1, 'user parse error surfaced')
  assert.strictEqual(r.postCorrupt.spend.firmUnreadable, false, 'user-layer corruption does not mark firm unreadable (item59)')
  assert.strictEqual(r.postCorrupt.spend.level, 'ok', 'user-only corruption: no firm cap, normal ok contract (item59)')
  refused(r.attempts, 'setUserSection judge', /cannot be read/)
  refused(r.attempts, 'spend.setCap(5)', /cannot be read/)
  refused(r.attempts, 'redaction.setCheck(true)', /cannot be read/)
  assert.deepStrictEqual(r.hashesAfterAttempts, r.hashesBeforeAttempts, 'user and firm bytes unchanged by refused writes')
  assert.strictEqual(r.post.errors.length, 1, 'corruption not hidden by a refused write')
})

test('both corrupt: gated locks + all writes refused, both hashes unchanged', () => {
  const r = drive('both')
  assert.strictEqual(r.postCorrupt.errors.length, 2, 'both parse errors surfaced')
  assert.ok(r.postCorrupt.locked.includes('redaction') && r.postCorrupt.locked.includes('spending'))
  assert.strictEqual(r.postCorrupt.spend.firmUnreadable, true, 'status() surfaces the unreadable firm layer')
  assert.strictEqual(r.postCorrupt.spend.level, 'error', 'status() must not report ok against an unknown firm cap (item59)')
  assert.strictEqual(r.postCorrupt.checkCloud.result, 'throws', 'firm error blocks cloud (any cap state)')
  assert.strictEqual(r.postCorrupt.checkCloud.code, 'SPEND_CAP')
  refused(r.attempts, 'redaction.setCheck(false)', /cannot be read/)
  refused(r.attempts, 'setUserSection spending', /locked|cannot be read/)
  refused(r.attempts, 'setUserSection judge', /cannot be read/)
  refused(r.attempts, 'setFirmSection judge', /cannot be read/)
  assert.deepStrictEqual(r.hashesAfterAttempts, r.hashesBeforeAttempts, 'both files unchanged by refused writes')
  assert.strictEqual(r.post.errors.length, 2, 'both errors still surfaced')
})

test('an oversized config is refused and reported, not read', () => {
  const r = drive('huge')
  assert.ok(r.oversized.errors.some((e) => /too large/.test(e)), 'the size refusal is surfaced')
  assert.strictEqual(r.layersData.user, null, 'nothing is kept from a file that was never read')
  assert.match(r.layersData.userError, /too large/)
  assert.strictEqual(r.providersLoad.unreadable, true, 'the provider reader reports the unreadable file')
})

test('providers corrupt: update refuses and surfaces, bytes unchanged', () => {
  const r = drive('providers')
  assert.strictEqual(r.preLoad.active, 'openai', 'control seed loads')
  assert.strictEqual(r.preLoad.overrides.bedrock.region, 'eu-central-1')
  assert.deepStrictEqual(r.postCorruptLoad, { active: 'local', overrides: {}, unreadable: true }, 'reads keep the defaults fallback (no crash) but surface the unreadable state (item62)')
  assert.deepStrictEqual(r.postLoad, { active: 'local', overrides: {}, unreadable: true }, 'still unreadable (and still defaulted) after the refused updates')
  refused(r.attempts, 'providers.update model', /providers\.json cannot be read/)
  refused(r.attempts, 'providers.update active', /providers\.json cannot be read/)
  assert.strictEqual(r.hashAfterAttempts, r.hashBeforeAttempts, 'providers.json bytes unchanged')
})

test('providers non-object: update refuses, bytes unchanged', () => {
  const r = drive('providers-array')
  refused(r.attempts, 'providers.update model', /providers\.json cannot be read/)
  assert.strictEqual(r.hashAfterAttempts, r.hashBeforeAttempts, 'providers.json bytes unchanged')
  assert.deepStrictEqual(r.postLoad, { active: 'local', overrides: {}, unreadable: true }, 'non-object providers.json also surfaces as unreadable (item62)')
})
