"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const SINKS = [
  { name: 'workspace.js:checkCommand', file: path.join(__dirname, '..', 'src', 'workspace.js'),
    mustNot: /catch \(err\) \{ return `ERROR: \$\{err\.message\}` \}/ },
  { name: 'workspace.js:exec', file: path.join(__dirname, '..', 'src', 'workspace.js'),
    mustNot: /done\(err \? `ERROR: \$\{err\.message\}` : '\(no output\)'\)/ },
  { name: 'pack_ingest.js', file: path.join(__dirname, '..', 'src', 'pack_ingest.js'),
    mustNot: /console\.warn\(`\[pack_ingest\] qdrant \$\{method\} \$\{urlPath\} attempt \$\{attempt \+ 1\}\/3 failed \(\$\{err\.message\}\); retrying in \$\{wait\}ms`\)/ },
  { name: 'panel.js', file: path.join(__dirname, '..', 'src', 'panel.js'),
    mustNot: /console\.warn\('\[panel\] not stored:', err\.message\)/ },
  { name: 'pii_candidates.js', file: path.join(__dirname, '..', 'src', 'pii_candidates.js'),
    mustNot: /console\.warn\(`\[redaction\] candidate source \$\{s\.id\} failed:`, err\.message\)/ },
  { name: 'monitors.js', file: path.join(__dirname, '..', 'src', 'monitors.js'),
    mustNot: /console\.warn\('\[monitors\]', err\.message\)/ },
  { name: 'decide_tasks.js', file: path.join(__dirname, '..', 'src', 'decide_tasks.js'),
    mustNot: /console\.warn\(`\[decide\] \$\{task\} unavailable:`, err\.message\)/ },
  { name: 'license.js', file: path.join(__dirname, '..', 'src', 'license.js'),
    mustNot: /console\.error\('\[license\] verify failed:', err\.message\)/ },
]

test('G6 Slice B: 8 targeted console/tool-output sinks do not use raw err.message', () => {
  for (const s of SINKS) {
    const src = fs.readFileSync(s.file, 'utf8')
    assert.equal(s.mustNot.test(src), false, `${s.name} still contains raw err.message sink`)
    assert.match(src, /safeErrMessage/, `${s.name} missing safeErrMessage usage`)
  }
})

test('G6 Slice B: pack_ingest keeps HTTP-status control-flow check (no log of raw message)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pack_ingest.js'), 'utf8')
  assert.match(src, /if \(\/HTTP \\d\+\/\.test\(String\(err\.message \|\| ''\)\)\) throw err/, 'pack_ingest must keep HTTP status control-flow check')
  assert.match(src, /safeErrMessage\(err\)/, 'pack_ingest must redact console output')
})

test('G6 Slice B: panel.save redacts sentinel and swallows error', () => {
  const panel = require('../src/panel')
  const orig = fs.writeFileSync
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  fs.writeFileSync = (...args) => {
    if (String(args[0]).includes('pn_')) throw new Error('EACCES SENTINEL_sk-LEAKTEST-99999')
    return orig(...args)
  }
  try {
    assert.doesNotThrow(() => panel.save({ id: 'pn_000000000001', at: '2026-01-01T00:00:00Z', mode: 'parallel', question: 'q', matterId: null, members: [], turns: [] }))
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[panel\] not stored:/)
    assert.match(all, /\[REDACTED\]|EACCES/)
  } finally {
    console.warn = origWarn
    fs.writeFileSync = orig
  }
})

test('G6 Slice B: pii_candidates.find redacts sentinel and continues', async () => {
  const pii = require('../src/pii_candidates')
  const id = 'test_sentinel_source_' + Date.now()
  pii.register({
    id,
    label: 'test',
    available: () => true,
    find: async () => { throw new Error('Bearer SENTINEL_sk-LEAKTEST-99999') },
  })
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    const res = await pii.find('hello Jana Novakova', { only: [id] })
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[redaction\] candidate source/)
    assert.match(all, new RegExp(id))
    assert.deepEqual(res.found, [])
    assert.deepEqual(res.used, [])
  } finally {
    console.warn = origWarn
    pii.unregister(id)
  }
})

test('G6 Slice B: decide_tasks.ask redacts sentinel and returns null', async () => {
  const decidePath = require.resolve('../src/decide')
  const orig = require.cache[decidePath]
  require.cache[decidePath] = { id: decidePath, filename: decidePath, loaded: true, exports: { backend: () => ({ use: 'test' }), systemOne: async () => { throw new Error('Bearer SENTINEL_sk-LEAKTEST-99999') }, summarize: () => ({}) } }
  const harnessPath = require.resolve('../src/harness')
  const origHarness = require.cache[harnessPath]
  // enable the routing task via harness config
  require.cache[harnessPath] = { id: harnessPath, filename: harnessPath, loaded: true, exports: { load: () => ({ decide: { tasks: { routing: true } } }) } }
  delete require.cache[require.resolve('../src/decide_tasks')]
  const { ask } = require('../src/decide_tasks')
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    const res = await ask('routing', [{ state: 'hello', instructions: 'what', criteria: ['a','b'] }])
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[decide\] routing unavailable:/)
    assert.equal(res, null)
  } finally {
    console.warn = origWarn
    if (orig) require.cache[decidePath] = orig; else delete require.cache[decidePath]
    if (origHarness) require.cache[harnessPath] = origHarness; else delete require.cache[harnessPath]
    delete require.cache[require.resolve('../src/decide_tasks')]
  }
})

test('G6 Slice B: license.verifySignature redacts sentinel and returns false', () => {
  const crypto = require('crypto')
  const { _verifySignature: verifySignature } = require('../src/license')
  const origVerify = crypto.verify
  const origCreatePublicKey = crypto.createPublicKey
  const errors = []
  const origError = console.error
  console.error = (...args) => errors.push(args.map(String).join(' '))
  // make createPublicKey return a dummy key, make verify throw sentinel
  crypto.createPublicKey = () => ({})
  crypto.verify = () => { throw new Error('SENTINEL_sk-LEAKTEST-99999 bad key') }
  try {
    const ok = verifySignature({ payload: { x: 1 }, signature: Buffer.from('sig').toString('base64') }, '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----')
    const all = errors.join('\n')
    assert.equal(ok, false)
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[license\] verify failed:/)
    assert.match(all, /\[REDACTED\]|bad key|verify failed/)
  } finally {
    console.error = origError
    crypto.verify = origVerify
    crypto.createPublicKey = origCreatePublicKey
  }
})

test('G6 Slice B: workspace.runBash redacts sentinel on check/exec errors', async () => {
  // B1: checkCommand throws (disallowed command) -> ERROR prefix preserved, no raw err.message sink (static covers).
  const harnessPath = require.resolve('../src/harness')
  const origHarness = require.cache[harnessPath]
  require.cache[harnessPath] = { id: harnessPath, filename: harnessPath, loaded: true, exports: { load: () => ({ features: { shell: true, shellWithoutSandbox: true } }) } }
  delete require.cache[require.resolve('../src/workspace')]
  const ws = require('../src/workspace')
  try {
    const out = await ws.runBash('echo $(whoami)')
    assert.match(out, /^ERROR:/)
    // B1 path: checkCommand throws its own message (no sentinel possible here), but sink is redacted (static test).
    assert.equal(out.includes('SENTINEL_sk-LEAKTEST-99999'), false)
  } finally {
    if (origHarness) require.cache[harnessPath] = origHarness; else delete require.cache[harnessPath]
    delete require.cache[require.resolve('../src/workspace')]
  }

  // B2: execFile callback error contains sentinel -> redacted
  const cpPath = require.resolve('child_process')
  const origCp = require.cache[cpPath]
  const realCp = require('child_process')
  require.cache[cpPath] = { id: cpPath, filename: cpPath, loaded: true, exports: { ...realCp, execFile: (_file, _args, _opts, cb) => cb(new Error('spawn failed SENTINEL_sk-LEAKTEST-99999 Bearer SENTINEL_sk-LEAKTEST-99999')) } }
  require.cache[harnessPath] = { id: harnessPath, filename: harnessPath, loaded: true, exports: { load: () => ({ features: { shell: true, shellWithoutSandbox: true } }) } }
  delete require.cache[require.resolve('../src/workspace')]
  const ws2 = require('../src/workspace')
  try {
    const out = await ws2.runBash('echo hello')
    assert.match(out, /^ERROR:/)
    assert.equal(out.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to tool output')
    assert.match(out, /\[REDACTED\]/)
  } finally {
    if (origCp) require.cache[cpPath] = origCp; else delete require.cache[cpPath]
    if (origHarness) require.cache[harnessPath] = origHarness; else delete require.cache[harnessPath]
    delete require.cache[require.resolve('../src/workspace')]
  }
})

test('G6 Slice B: pack_ingest qdrant retry redacts sentinel but preserves HTTP 4xx control flow', async () => {
  const origFetch = global.fetch
  const origSetTimeout = global.setTimeout
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  // speed up retry sleeps
  global.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, 0, ...args)
  delete require.cache[require.resolve('../src/pack_ingest')]
  const { deleteJurisdiction } = require('../src/pack_ingest')
  try {
    // Transient error with sentinel: should retry and log redacted warning, then eventually fail
    let calls = 0
    global.fetch = async () => { calls++; throw new Error('connect ECONNREFUSED Bearer SENTINEL_sk-LEAKTEST-99999') }
    await assert.rejects(() => deleteJurisdiction('AT'))
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    assert.match(all, /\[pack_ingest\] qdrant .* failed/)
    assert.match(all, /\[REDACTED\]/)
    assert.equal(calls, 3)

    // HTTP 4xx with sentinel: must throw immediately (no retry), no sentinel logged
    warns.length = 0
    calls = 0
    global.fetch = async () => {
      calls++
      return { ok: false, status: 401, text: async () => 'Bearer SENTINEL_sk-LEAKTEST-99999' }
    }
    await assert.rejects(() => deleteJurisdiction('AT'), /HTTP 401/)
    const all2 = warns.join('\n')
    assert.equal(all2.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked on 4xx path')
    // should not have retried/logged as transient
    assert.equal(calls, 1)
  } finally {
    console.warn = origWarn
    global.fetch = origFetch
    global.setTimeout = origSetTimeout
    delete require.cache[require.resolve('../src/pack_ingest')]
  }
})

test('G6 Slice B: monitors tick redacts sentinel from console', async () => {
  const { mock } = require('node:test')
  // We test by calling startScheduler with a mocked checkDue via module reload hack:
  // make fs.readFileSync throw for monitors.json so checkDue fails with sentinel.
  const monitorsPath = require.resolve('../src/monitors')
  const orig = require.cache[monitorsPath]
  delete require.cache[monitorsPath]
  const fsMod = require('fs')
  const origRead = fsMod.readFileSync
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  // Make readMonitors throw with sentinel
  fsMod.readFileSync = (p, ...rest) => {
    if (String(p).includes('monitors.json')) throw new Error('EACCES SENTINEL_sk-LEAKTEST-99999 /secret/monitors')
    return origRead(p, ...rest)
  }
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    const monitors = require('../src/monitors')
    monitors.startScheduler(60_000)
    // advance past the initial 60s tick
    mock.timers.tick(61_000)
    // allow microtasks / promise rejection handling
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    const all = warns.join('\n')
    assert.equal(all.includes('SENTINEL_sk-LEAKTEST-99999'), false, 'sentinel leaked to console')
    if (all) assert.match(all, /\[monitors\]/)
  } finally {
    console.warn = origWarn
    fsMod.readFileSync = origRead
    mock.timers.reset()
    if (orig) require.cache[monitorsPath] = orig; else delete require.cache[monitorsPath]
  }
})
