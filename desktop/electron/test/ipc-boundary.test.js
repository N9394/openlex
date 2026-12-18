'use strict'
/**
 * Electron IPC boundary regression tests (f74fb6e24c4a census gaps):
 *
 * 1. ENGINE_PATHS accept/reject matrix (main/engine-paths.js) — every
 *    sensitive renderer route the brief names (providers/key, sources/key,
 *    decide/key, mcp/servers, permissions/answer, config/local-memory,
 *    web/login, api/policy, local/pull, spend/cap) plus near-miss and
 *    traversal forms that must reject.
 * 2. lexvault:engine / engineStream / engineStop handlers
 *    (main/engine-ipc.js) against a fake hub: a named refusal must happen
 *    BEFORE any hub call — the hub call counters are the assertion.
 *    The stream path is covered explicitly (it was the untested sibling
 *    of the JSON path at the census).
 * 3. lexvault:saveFile (main/save-file.js, f74 F12): suggestedName is
 *    basename-sanitised (POSIX and Windows separators, on any host) into
 *    the downloads dir, and bytes are size-capped BEFORE the dialog is
 *    shown — dialog/write counters are the assertion.
 *
 * The lexvault:identity allowlist group rides PR #62 (main/identity.js +
 * test/identity.test.js on that base); this file does not duplicate it.
 *
 *   node --test desktop/electron/test/ipc-boundary.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { isAllowedEnginePath } = require('../main/engine-paths')
const { registerEngineIpc } = require('../main/engine-ipc')
const { createSaveFileHandler, sanitizeSuggestedName, MAX_SAVE_BYTES } = require('../main/save-file')

// ── 1. ENGINE_PATHS matrix ───────────────────────────────────────────────────

const ACCEPT = [
  // sensitive routes (renderer-legitimate, allowlisted by design)
  '/api/providers/key',
  '/api/sources/key',
  '/api/decide/key',
  '/api/mcp/servers',
  '/api/permissions/answer',
  '/api/config/local-memory',
  '/api/web/login',
  '/api/policy',
  '/api/local/pull',
  '/api/spend/cap',
  // ordinary routes + query strings
  '/api/status',
  '/api/status?backend=x',
  '/api/providers',
  '/api/providers/test',
  '/api/providers/key?probe=1',
  '/api/chat',
  '/api/matters',
  '/api/matters/update?id=3',
  '/api/workflows/run',
  '/api/workflows/playbooks/draft',
  '/api/mcp/servers/remove',
  '/api/config/agent',
  '/api/spend',
  '/api/sources/enable',
  '/api/decide/config',
  '/api/permissions/rules',
  // renderer features wired after the first boundary matrix: the pre-send
  // redaction check (F-01), judge setting, agent editor, Panel, law downloads,
  // feature switches. Missing these broke every desktop chat before any model call.
  '/api/redaction',
  '/api/redaction?matterId=m1',
  '/api/redaction/check',
  '/api/redaction/confirm',
  '/api/redaction/cancel',
  '/api/redaction/settings',
  '/api/redaction/model',
  '/api/config/judge',
  '/api/agents/save',
  '/api/agents/delete',
  '/api/agents/propose',
  '/api/panel',
  '/api/panel/estimate',
  '/api/panel/run',
  '/api/panel/export',
  '/api/panels',
  '/api/features',
  '/api/sources/law',
  '/api/sources/law?matterId=m1',
  '/api/sources/law/download',
  '/api/sources/law/download/remove',
  '/api/sources/law/offline',
  '/api/sources/law/signin?name=ris',
  '/api/sources/law/nightcopy',
]

const REJECT = [
  '', null, undefined, 42, '/api', '/api/',
  // not engine paths at all
  '/api/admin', '/api/hub/info', 'api/status', 'https://127.0.0.1:9/api/status',
  '//api/status', '/api//status', '/API/status', '/api/STATUS',
  // trailing junk / near-misses on the sensitive routes
  '/api/status/', '/api/status/extra', '/api/chatty', '/api/chats',
  '/api/providers/keys', '/api/providers/key/extra', '/api/providers/keyx',
  '/api/sources/keys', '/api/sources/key/extra',
  '/api/decide/keys', '/api/decide/key2',
  '/api/mcp/server', '/api/mcp/servers/extra', '/api/mcp/servers/remove/extra',
  '/api/permissions/answers', '/api/permissions/answer/extra',
  '/api/config/local-memory/extra', '/api/config/localmemory',
  '/api/web/logins', '/api/web/login/extra',
  '/api/policy/extra', '/api/policys',
  '/api/local/pulls', '/api/local/pull/extra',
  '/api/spend/caps', '/api/spend/cap/extra', '/api/spendx',
  // traversal, encoding and separator tricks
  '/api/../admin', '/api/status/../admin', '/api/%2e%2e/admin',
  '/api/status%00', '/api/web%2flogin', '/api\\status',
  '/api/status\n/api/admin', '/api/status#frag', '/api/status ?x',
  // near-misses on the added renderer routes
  '/api/redaction/checks', '/api/redaction/check/extra', '/api/redactions',
  '/api/config/judges', '/api/config/judge/extra',
  '/api/agents/saves', '/api/agents/delete/extra', '/api/agents/propose/extra',
  '/api/panel/panic', '/api/panel/run/extra', '/api/panels/extra',
  '/api/features/extra', '/api/features2',
  '/api/sources/law/offline/extra', '/api/sources/law/signin/extra', '/api/sources/law/download/extra',
]

test('ENGINE_PATHS accepts the allowlisted routes, sensitive ones included', () => {
  for (const p of ACCEPT) assert.ok(isAllowedEnginePath(p), `expected accept: ${p}`)
})

test('ENGINE_PATHS rejects everything else, near-misses included', () => {
  for (const p of REJECT) assert.ok(!isAllowedEnginePath(p), `expected reject: ${String(p)}`)
})

// ── 2. engine / engineStream / engineStop handlers ───────────────────────────

function fakeIpc() {
  const handlers = new Map()
  return { handlers, handle(ch, fn) { handlers.set(ch, fn) } }
}

function fakeHub() {
  const hub = {
    requestCalls: [],
    streamCalls: [],
    sent: [],
    request(method, p, body) { hub.requestCalls.push([method, p, body]); return { method, path: p, body } },
    async stream(p, body, onEvent) {
      hub.streamCalls.push([p, body])
      onEvent({ type: 'token', text: 'hi' })
    },
  }
  return hub
}

function fakeEvent() {
  const sent = []
  return {
    sent,
    event: { sender: { isDestroyed: () => false, send: (ch, m) => sent.push([ch, m]) } },
  }
}

test('lexvault:engine forwards GET/POST on allowed paths to the hub exactly once', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const h = ipc.handlers.get('lexvault:engine')
  assert.deepStrictEqual(await h({}, { method: 'GET', path: '/api/status' }), { method: 'GET', path: '/api/status', body: undefined })
  assert.deepStrictEqual(await h({}, { method: 'POST', path: '/api/providers/key', body: { key: 'k' } }), { method: 'POST', path: '/api/providers/key', body: { key: 'k' } })
  assert.strictEqual(hub.requestCalls.length, 2)
})

test('lexvault:engine defaults an omitted method to GET', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const h = ipc.handlers.get('lexvault:engine')
  assert.deepStrictEqual(await h({}, { path: '/api/status' }), { method: 'GET', path: '/api/status', body: undefined })
  assert.deepStrictEqual(hub.requestCalls, [['GET', '/api/status', undefined]])
})

test('lexvault:engine refuses other methods by name, with no hub call', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const h = ipc.handlers.get('lexvault:engine')
  for (const method of ['DELETE', 'PUT', 'PATCH', 'get']) {
    await assert.rejects(h({}, { method, path: '/api/status' }), /engine method not allowed/, method)
  }
  assert.strictEqual(hub.requestCalls.length, 0, 'no engine call may happen on a refused method')
})

test('lexvault:engine refuses disallowed paths by name, with no hub call', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const h = ipc.handlers.get('lexvault:engine')
  for (const p of ['/api/admin', '/api/decide/key/extra', '/api/status/../admin', 'https://evil.example/api/status']) {
    await assert.rejects(h({}, { method: 'GET', path: p }), /engine path not allowed/, p)
  }
  assert.strictEqual(hub.requestCalls.length, 0, 'no engine call may happen on a refused path')
})

test('lexvault:engineStream streams an allowed path and forwards events to the sender', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const { event, sent } = fakeEvent()
  const h = ipc.handlers.get('lexvault:engineStream')
  const r = await h(event, { path: '/api/workflows/run', body: { type: 'review' }, streamId: 's1' })
  assert.deepStrictEqual(r, { ok: true, stopped: false })
  assert.deepStrictEqual(hub.streamCalls, [['/api/workflows/run', { type: 'review' }]])
  // The terminal marker goes on the SAME channel after the last event: the
  // renderer finishes on it, because the invoke reply can overtake the event.
  assert.deepStrictEqual(sent, [
    ['lexvault:engine-stream', { streamId: 's1', ev: { type: 'token', text: 'hi' } }],
    ['lexvault:engine-stream', { streamId: 's1', done: true, stopped: false }],
  ])
})

test('lexvault:engineStream refuses disallowed paths by name, with no hub call', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const { event, sent } = fakeEvent()
  const h = ipc.handlers.get('lexvault:engineStream')
  for (const p of ['/api/workflows/run/extra', '/api/chatty', '/api/../admin']) {
    await assert.rejects(h(event, { path: p, streamId: 's2' }), /engine path not allowed/, p)
  }
  assert.strictEqual(hub.streamCalls.length, 0, 'no stream may start on a refused path')
  assert.deepStrictEqual(sent, [])
})

test('lexvault:engineStop aborts the registered stream; unknown ids are a no-op', async () => {
  const ipc = fakeIpc()
  const hub = {
    streamCalls: [],
    stream(p, body, onEvent, signal) {
      hub.streamCalls.push(p)
      return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  registerEngineIpc(ipc, hub)
  const { event } = fakeEvent()
  const running = ipc.handlers.get('lexvault:engineStream')(event, { path: '/api/chat', streamId: 's9' })
  await new Promise((r) => setImmediate(r))
  assert.deepStrictEqual(hub.streamCalls, ['/api/chat'])
  assert.deepStrictEqual(await ipc.handlers.get('lexvault:engineStop')({}, { streamId: 's9' }), { ok: true })
  assert.deepStrictEqual(await running, { ok: true, stopped: true })
  // The stream deregisters itself in `finally`: a second stop finds nothing.
  assert.deepStrictEqual(await ipc.handlers.get('lexvault:engineStop')({}, { streamId: 's9' }), { ok: false })
  assert.deepStrictEqual(await ipc.handlers.get('lexvault:engineStop')({}, { streamId: 'never-started' }), { ok: false })
})

test('engineStream sends nothing to a destroyed sender but still completes', async () => {
  const ipc = fakeIpc(); const hub = fakeHub()
  registerEngineIpc(ipc, hub)
  const sent = []
  const event = { sender: { isDestroyed: () => true, send: (ch, m) => sent.push([ch, m]) } }
  const r = await ipc.handlers.get('lexvault:engineStream')(event, { path: '/api/chat', streamId: 'gone' })
  assert.deepStrictEqual(r, { ok: true, stopped: false })
  assert.deepStrictEqual(sent, [], 'a destroyed sender must receive no stream events')
  assert.strictEqual(hub.streamCalls.length, 1)
})

test('engineStream deregisters the stream when the hub stream throws', async () => {
  const ipc = fakeIpc()
  const hub = { stream: async () => { throw new Error('engine gone') } }
  registerEngineIpc(ipc, hub)
  const { event } = fakeEvent()
  await assert.rejects(
    ipc.handlers.get('lexvault:engineStream')(event, { path: '/api/chat', streamId: 'boom' }),
    /engine gone/)
  assert.deepStrictEqual(await ipc.handlers.get('lexvault:engineStop')({}, { streamId: 'boom' }), { ok: false },
    'the finally block must deregister a failed stream')
})

test('the guard runs before the hub in both handlers (single enforcement point)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'engine-ipc.js'), 'utf8')
  const first = src.indexOf('isAllowedEnginePath(p)')
  const second = src.indexOf('isAllowedEnginePath(p)', first + 1)
  assert.ok(first > 0 && second > first, 'both handlers call the guard')
  assert.strictEqual(src.indexOf('isAllowedEnginePath(p)', second + 1), -1, 'exactly two enforcement points')
  assert.ok(first < src.indexOf('hub.request') && src.indexOf('hub.request') < second, 'engine handler: guard before hub.request')
  assert.ok(second < src.indexOf('hub.stream'), 'engineStream handler: its own guard before hub.stream')
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.match(main, /registerEngineIpc\(ipcMain, hub\)/)
  assert.ok(!main.includes('ENGINE_PATHS.test'), 'main.js no longer enforces a second copy of the guard')
})

// ── 3. saveFile (f74 F12) ────────────────────────────────────────────────────

const DOWNLOADS = path.join('fake-downloads')

function fakeSave(dialogResult) {
  const dialogs = []
  const writes = []
  const handler = createSaveFileHandler({
    dialog: {
      showSaveDialog: async (_win, opts) => {
        dialogs.push(opts)
        return dialogResult || { canceled: false, filePath: opts.defaultPath }
      },
    },
    downloadsDir: DOWNLOADS,
    getWindow: () => null,
    writeFileSync: (p, buf) => writes.push([p, buf]),
    log: { warn() {} },
  })
  return { handler, dialogs, writes }
}

test('saveFile writes the bytes to the dialog path under the downloads dir', async () => {
  const { handler, dialogs, writes } = fakeSave()
  const r = await handler({}, { suggestedName: 'report.pdf', bytes: new Uint8Array([1, 2, 3]) })
  assert.deepStrictEqual(r, { ok: true, path: path.join(DOWNLOADS, 'report.pdf') })
  assert.strictEqual(dialogs.length, 1)
  assert.strictEqual(path.basename(dialogs[0].defaultPath), 'report.pdf')
  assert.strictEqual(path.dirname(dialogs[0].defaultPath), DOWNLOADS)
  assert.deepStrictEqual(dialogs[0].filters[0], { name: 'PDF Document', extensions: ['pdf'] })
  assert.strictEqual(writes.length, 1)
  assert.deepStrictEqual([...writes[0][1]], [1, 2, 3])
})

test('saveFile accepts an ArrayBuffer payload (the IPC shape)', async () => {
  const { handler, writes } = fakeSave()
  const r = await handler({}, { suggestedName: 'data.csv', bytes: new Uint8Array([9, 8]).buffer })
  assert.strictEqual(r.ok, true)
  assert.deepStrictEqual([...writes[0][1]], [9, 8])
})

test('saveFile converts views byte-accurately (DataView offset, Uint16Array, Buffer)', async () => {
  const backing = new Uint8Array([9, 1, 2, 3, 9])
  const dv = new DataView(backing.buffer, 1, 3)
  const f1 = fakeSave()
  assert.strictEqual((await f1.handler({}, { suggestedName: 'dv.bin', bytes: dv })).ok, true)
  assert.deepStrictEqual([...f1.writes[0][1]], [1, 2, 3], 'a DataView window, not element-wise or empty')

  const u16 = new Uint16Array([258, 3])
  const raw = [...new Uint8Array(u16.buffer, u16.byteOffset, u16.byteLength)]
  const f2 = fakeSave()
  assert.strictEqual((await f2.handler({}, { suggestedName: 'u16.bin', bytes: u16 })).ok, true)
  assert.deepStrictEqual([...f2.writes[0][1]], raw, 'typed-array elements must not be truncated to bytes')

  const f3 = fakeSave()
  assert.strictEqual((await f3.handler({}, { suggestedName: 'buf.bin', bytes: Buffer.from([4, 5]) })).ok, true)
  assert.deepStrictEqual([...f3.writes[0][1]], [4, 5])
})

test('saveFile resolves the downloads dir per call (getter, not a captured value)', async () => {
  const dirs = [path.join('dl-one'), path.join('dl-two')]
  const dialogs = []
  let calls = 0
  const handler = createSaveFileHandler({
    dialog: { showSaveDialog: async (_w, opts) => { dialogs.push(opts); return { canceled: false, filePath: opts.defaultPath } } },
    downloadsDir: () => dirs[calls++],
    getWindow: () => null,
    writeFileSync: () => {},
    log: { warn() {} },
  })
  await handler({}, { suggestedName: 'a.pdf', bytes: new Uint8Array([1]) })
  await handler({}, { suggestedName: 'a.pdf', bytes: new Uint8Array([1]) })
  assert.strictEqual(path.dirname(dialogs[0].defaultPath), dirs[0])
  assert.strictEqual(path.dirname(dialogs[1].defaultPath), dirs[1], 'a relocated Downloads folder is honoured')
})

test('saveFile basename-sanitises POSIX and Windows traversal in suggestedName', async () => {
  const cases = [
    ['../../.bashrc', 'bashrc'],
    ['..\\..\\evil.docx', 'evil.docx'],
    ['/etc/passwd', 'passwd'],
    ['C:\\Users\\x\\notes.txt', 'notes.txt'],
    ['a/b/c.txt', 'c.txt'],
    ['report.pdf ', 'report.pdf'],
  ]
  for (const [given, want] of cases) {
    const { handler, dialogs } = fakeSave()
    const r = await handler({}, { suggestedName: given, bytes: new Uint8Array([1]) })
    assert.strictEqual(r.ok, true, given)
    assert.strictEqual(path.basename(dialogs[0].defaultPath), want, given)
    assert.strictEqual(path.dirname(dialogs[0].defaultPath), DOWNLOADS, `${given} must stay in the downloads dir`)
  }
})

test('saveFile falls back to a plain name for empty or dot-only suggestions', async () => {
  for (const given of ['', null, undefined, '..', '...', '/', '\\\\']) {
    const { handler, dialogs } = fakeSave()
    const r = await handler({}, { suggestedName: given, bytes: new Uint8Array([1]) })
    assert.strictEqual(r.ok, true, String(given))
    assert.strictEqual(path.basename(dialogs[0].defaultPath), 'openlex-export', String(given))
  }
})

test('sanitizeSuggestedName strips control characters (incl. NUL) from the name', () => {
  assert.strictEqual(sanitizeSuggestedName('rep\0ort.pdf'), 'report.pdf')
  assert.strictEqual(sanitizeSuggestedName('line\nbreak.txt'), 'linebreak.txt')
  assert.strictEqual(sanitizeSuggestedName('  spaced.md  '), 'spaced.md')
  assert.strictEqual(sanitizeSuggestedName('trailing...'), 'trailing')
  assert.strictEqual(sanitizeSuggestedName('C:evil.pdf'), 'Cevil.pdf')
  assert.strictEqual(sanitizeSuggestedName('a<b>|c?.txt'), 'abc.txt')
  assert.strictEqual(sanitizeSuggestedName('CON.pdf'), '_CON.pdf')
  assert.strictEqual(sanitizeSuggestedName('nul'), '_nul')
  const long = sanitizeSuggestedName(`${'a'.repeat(300)}.pdf`)
  assert.ok(long.length <= 200 && long.endsWith('.pdf'), `long names are capped with the extension kept: ${long.length}`)
})

test('saveFile refuses oversize bytes before any dialog or write', async () => {
  const { handler, dialogs, writes } = fakeSave()
  const r = await handler({}, { suggestedName: 'big.pdf', bytes: new Uint8Array(MAX_SAVE_BYTES + 1) })
  assert.strictEqual(r.ok, false)
  assert.match(r.error, /too large/)
  assert.strictEqual(dialogs.length, 0, 'the dialog must not be shown for oversize bytes')
  assert.strictEqual(writes.length, 0, 'nothing may be written for oversize bytes')
})

test('saveFile accepts bytes exactly at the cap', async () => {
  const { handler, writes } = fakeSave()
  const r = await handler({}, { suggestedName: 'big.pdf', bytes: new Uint8Array(MAX_SAVE_BYTES) })
  assert.strictEqual(r.ok, true)
  assert.strictEqual(writes.length, 1)
  assert.strictEqual(writes[0][1].length, MAX_SAVE_BYTES)
})

test('saveFile with no bytes fails cleanly, before the dialog', async () => {
  const { handler, dialogs, writes } = fakeSave()
  const r = await handler({}, { suggestedName: 'x.pdf' })
  assert.strictEqual(r.ok, false)
  assert.strictEqual(dialogs.length, 0)
  assert.strictEqual(writes.length, 0)
})

test('saveFile cancelled dialog writes nothing', async () => {
  const { handler, dialogs, writes } = fakeSave({ canceled: true })
  const r = await handler({}, { suggestedName: 'report.pdf', bytes: new Uint8Array([1]) })
  assert.deepStrictEqual(r, { ok: false, cancelled: true })
  assert.strictEqual(dialogs.length, 1)
  assert.strictEqual(writes.length, 0)
})

test('main.js wires saveFile through the sanitising/capping handler factory', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.match(main, /ipcMain\.handle\('lexvault:saveFile', createSaveFileHandler\(/)
})
