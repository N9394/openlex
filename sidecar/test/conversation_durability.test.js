"use strict"
/**
 * Conversation persistence durability (owner-found: conversations disappeared
 * when switching chats/screens and after reopening). Linux proof by code path
 * and simulated failure: write failure, restart, failed trim, inference error.
 *
 *   node --test sidecar/test/conversation_durability.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-durability-'))
process.env.HOME = TMP
process.env.LEXVAULT_DATA_DIR = path.join(TMP, 'data')

const { DATA_DIR } = require('../src/config')
const { Session, list, read, MAX_KEEP } = require('../src/session')
const DIR = path.join(DATA_DIR, 'sessions')

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }))

test('the question survives a failed inference and a restart', () => {
  const id = 'app:m1:turn1'
  const s = new Session(id)
  assert.deepEqual(s.appendUser('What does §7 cap?', { matterId: 'm1', client: 'app' }), { ok: true })
  // Inference hangs/crashes: no answer line was written. A new process (restart)
  // must still see the question.
  const reopened = new Session(id)
  const history = reopened.history()
  assert.equal(history.length, 1)
  assert.equal(history[0].role, 'user')
  assert.equal(history[0].content, 'What does §7 cap?')
  // The failure is recorded as an answer line, so reopening shows it.
  assert.equal(s.appendAssistant('(no answer: provider timeout)', { error: true }).ok, true)
  const after = new Session(id).history()
  assert.equal(after.length, 2)
  assert.equal(after[1].error, true)
})

test('a conversation is listed as soon as the question is saved', () => {
  const id = 'app:m2:pending'
  new Session(id).appendUser('Draft a notice', { matterId: 'm2' })
  const rows = list({ matterId: 'm2' })
  const row = rows.find((r) => r.id === 'app_m2_pending')
  assert.ok(row, 'pending conversation is listed')
  assert.equal(row.turns, 1)
})

test('switching conversations keeps both', () => {
  new Session('app:m3:one').appendUser('first conversation', { matterId: 'm3' })
  new Session('app:m3:two').appendUser('second conversation', { matterId: 'm3' })
  const ids = list({ matterId: 'm3' }).map((r) => r.id).sort()
  assert.deepEqual(ids, ['app_m3_one', 'app_m3_two'])
  assert.equal(read('app:m3:one').messages[0].content, 'first conversation')
  assert.equal(read('app:m3:two').messages[0].content, 'second conversation')
})

test('a write failure is reported, not swallowed', () => {
  fs.mkdirSync(DIR, { recursive: true })
  fs.renameSync(DIR, DIR + '.bak')
  fs.writeFileSync(DIR, 'not a directory')
  try {
    const s = new Session('app:m4:unwritable')
    const r = s.appendUser('this cannot be saved')
    assert.equal(r.ok, false)
    assert.match(r.error, /ENOTDIR|EEXIST|EACCES/)
    assert.ok(s.error, 'Session keeps the error for the caller to surface')
  } finally {
    fs.rmSync(DIR)
    fs.renameSync(DIR + '.bak', DIR)
  }
})

test('a failed trim leaves the conversation intact (atomic rewrite)', () => {
  const id = 'app:m5:trim'
  const s = new Session(id)
  fs.mkdirSync(DIR, { recursive: true })
  const lines = []
  for (let i = 0; i < MAX_KEEP * 2 + 4; i += 1) {
    lines.push(JSON.stringify({ role: i % 2 ? 'assistant' : 'user', content: `message ${i}`, at: new Date().toISOString() }))
  }
  fs.writeFileSync(s.path, lines.join('\n') + '\n')
  const realRename = fs.renameSync
  fs.renameSync = () => { throw new Error('simulated crash during trim') }
  try {
    s.trim()
  } finally {
    fs.renameSync = realRename
  }
  assert.ok(s.trimError, 'the trim failure is recorded')
  assert.equal(new Session(id).history().length, MAX_KEEP * 2 + 4, 'nothing was truncated')
  // And a normal trim still bounds the file.
  s.trim()
  assert.equal(new Session(id).history().length, MAX_KEEP * 2)
})

test('wiring: /api/chat saves the question before running the agent', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8')
  const saved = src.indexOf('session.appendUser(body.message')
  const ran = src.indexOf('runAction(context, body.message')
  assert.ok(saved > 0, 'the chat handler calls appendUser')
  assert.ok(ran > saved, `appendUser (${saved}) must precede the agent run (${ran})`)
})
