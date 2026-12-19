'use strict'
/**
 * The preload bridge never lets Electron's IPC wrapper reach the renderer:
 * a rejected invoke ("Error invoking remote method 'lexvault:engine':
 * Error: <engine message>") surfaces as a plain Error carrying only the
 * engine's message, so the client can localize it (lib/turn.ts friendly).
 *
 *   node --test test/preload-clean.test.js
 */
const test = require('node:test')
const assert = require('assert')
const Module = require('module')

const ENGINE_MSG = 'Say what to draft (for example: /draft a non-disclosure agreement) — or attach a document to work on.'
let api = null
let invokeImpl = async () => { throw new Error(`Error invoking remote method 'lexvault:engine': Error: ${ENGINE_MSG}`) }

const fakeElectron = {
  contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed } },
  ipcRenderer: {
    invoke: (...args) => invokeImpl(...args),
    send: () => {},
    on: () => {},
    removeListener: () => {},
  },
}

const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return fakeElectron
  return origLoad.call(this, request, ...rest)
}
try {
  delete require.cache[require.resolve('../main/preload.js')]
  require('../main/preload.js')
} finally {
  Module._load = origLoad
}

test('preload loads under a fake electron bridge', () => {
  assert.ok(api && api.engine && typeof api.engine.call === 'function', 'engine bridge exposed')
})

test('engine.call strips the lexvault:engine IPC wrapper, keeping only the engine message', async () => {
  invokeImpl = async () => { throw new Error(`Error invoking remote method 'lexvault:engine': Error: ${ENGINE_MSG}`) }
  await assert.rejects(api.engine.call('POST', '/api/draft', {}), (err) => {
    assert.strictEqual(err.message, ENGINE_MSG)
    assert.ok(!/Error invoking remote method|lexvault:/.test(err.message))
    return true
  })
})

test('engine.stop strips the lexvault:engineStop IPC wrapper', async () => {
  invokeImpl = async () => { throw new Error(`Error invoking remote method 'lexvault:engineStop': Error: no such stream`) }
  await assert.rejects(api.engine.stop('q-1'), (err) => {
    assert.strictEqual(err.message, 'no such stream')
    return true
  })
})

test('a successful engine.call passes its value through untouched', async () => {
  invokeImpl = async () => ({ draft: { id: 'dr_1' } })
  assert.deepStrictEqual(await api.engine.call('GET', '/api/draft?id=dr_1'), { draft: { id: 'dr_1' } })
})
