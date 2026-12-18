'use strict'
/**
 * Electron renderer-boundary surface inventory (P0 security audit).
 *
 * This is the register, not a behaviour test: every IPC channel the main
 * process answers and every name the preload bridge exposes must be listed
 * here. A new channel or exposure therefore fails this test until it has
 * been reviewed and added to the inventory, which is the point.
 *
 *   node --test desktop/electron/test/boundary-surface.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
const PRELOAD = fs.readFileSync(path.join(__dirname, '..', 'main', 'preload.js'), 'utf8')
const SECURITY = fs.readFileSync(path.join(__dirname, '..', 'main', 'security.js'), 'utf8')
const WEBGUARD = fs.readFileSync(path.join(__dirname, '..', 'main', 'web-guard.js'), 'utf8')
const VITE = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'vite.config.ts'), 'utf8')

const EXPECTED_CHANNELS = [
  'lexvault:activateToken',
  'lexvault:appInfo',
  'lexvault:checkForUpdate',
  'lexvault:copyText',
  'lexvault:dependencyStatus',
  'lexvault:downloadPack',
  'lexvault:downloadSuggestedModel',
  'lexvault:engine',
  'lexvault:engineStop',
  'lexvault:engineStream',
  'lexvault:getNotificationsEnabled',
  'lexvault:hardwareDetail',
  'lexvault:hubSend',
  'lexvault:hubStatus',
  'lexvault:identity',
  'lexvault:installPendingUpdate',
  'lexvault:llmState',
  'lexvault:localModelSuggestion',
  'lexvault:matters',
  'lexvault:notify',
  'lexvault:openExternal',
  'lexvault:pickFiles',
  'lexvault:refetchModel',
  'lexvault:reloadEntitlements',
  'lexvault:saveFile',
  'lexvault:setNotificationsEnabled',
  'lexvault:setTierOverride',
  'lexvault:setTitleBarTheme',
  'lexvault:testLLM',
  'lexvault:testRetrieval',
]

const EXPECTED_EXPOSED = [
  'activateToken',
  'checkForUpdate',
  'copyText',
  'downloadPack',
  'downloadSuggestedModel',
  'engine',
  'getAppInfo',
  'getDependencyStatus',
  'getHardwareDetail',
  'getIdentity',
  'getLLMState',
  'getNotificationsEnabled',
  'hub',
  'installPendingUpdate',
  'isElectron',
  'localModelSuggestion',
  'matters',
  'notify',
  'onBootStage',
  'onEntitlementsChanged',
  'onModelDownload',
  'onPackEvent',
  'onUpdateEvent',
  'openExternal',
  'pickFiles',
  'refetchModel',
  'reloadEntitlements',
  'saveFile',
  'setNotificationsEnabled',
  'setTierOverride',
  'setTitleBarTheme',
  'testLLM',
  'testRetrieval',
]

function channels() {
  const sources = [MAIN, fs.readFileSync(path.join(__dirname, '..', 'main', 'engine-ipc.js'), 'utf8')]
  const found = []
  for (const source of sources) for (const m of source.matchAll(/ipcMain\.(handle|on)\(\s*['"]([^'"]+)['"]/g)) found.push(m[2])
  return found.sort()
}

function exposedKeys(source) {
  const start = source.indexOf("contextBridge.exposeInMainWorld('lexvault'")
  assert.ok(start >= 0, 'preload must expose window.lexvault')
  const slice = source.slice(start)
  return [...slice.matchAll(/^  ([A-Za-z_$][\w$]*):/gm)].map((m) => m[1]).sort()
}


test('boundary: contextBridge exposes exactly window.lexvault, once', () => {
  const calls = [...PRELOAD.matchAll(/contextBridge\.exposeInMainWorld\(/g)]
  assert.strictEqual(calls.length, 1, 'exactly one contextBridge.exposeInMainWorld call')
  assert.match(PRELOAD, /contextBridge\.exposeInMainWorld\(\s*['"]lexvault['"]/)
})

test('boundary: preload exposes the reviewed surface and no privileged primitives', () => {
  assert.deepStrictEqual(exposedKeys(PRELOAD), EXPECTED_EXPOSED)
  for (const bad of ['require(\'fs\')', 'require("fs")', 'require(\'child_process\')', 'require("child_process")', 'ipcRenderer.send(', 'process.', 'eval(', 'new Function(']) {
    assert.ok(!PRELOAD.includes(bad), `preload must not contain ${bad}`)
  }
})

test('boundary: every IPC channel is registered and reviewed', () => {
  const found = channels()
  assert.deepStrictEqual(found, [...EXPECTED_CHANNELS].sort())
  for (const c of found) assert.match(c, /^lexvault:/, `unexpected channel prefix: ${c}`)
  assert.deepStrictEqual([...MAIN.matchAll(/ipcMain\.on\(/g)].length, 0, 'no unreviewed ipcMain.on handlers')
})

test('boundary: renderer is sandboxed with isolation and no node integration', () => {
  assert.match(MAIN, /contextIsolation:\s*true/)
  assert.match(MAIN, /nodeIntegration:\s*false/)
  assert.match(MAIN, /sandbox:\s*true/)
  assert.match(MAIN, /webSecurity:\s*true/)
  assert.match(MAIN, /webviewTag:\s*false/)
  assert.match(MAIN, /navigateOnDragDrop:\s*false/)
})

test('boundary: hardening is installed before any IPC handler', () => {
  const guardAt = MAIN.indexOf('security.install(')
  const firstHandler = MAIN.indexOf("ipcMain.handle('")
  assert.ok(guardAt >= 0 && firstHandler >= 0 && guardAt < firstHandler, 'security.install must precede ipcMain.handle')
  assert.ok(MAIN.includes("require('./web-guard').install(mainWindow"), 'web-guard must be installed on the window')
})

test('boundary: window open and navigation stay inside the app or the system browser', () => {
  assert.match(SECURITY, /setWindowOpenHandler/)
  assert.match(SECURITY, /action:\s*'deny'/)
  assert.match(WEBGUARD, /will-navigate/)
  assert.match(WEBGUARD, /will-attach-webview/)
  assert.match(WEBGUARD, /\.preventDefault\(\)/)
})

test('boundary: only reviewed permissions are granted', () => {
  assert.match(SECURITY, /ALLOWED_PERMISSIONS/)
  assert.match(SECURITY, /setPermissionRequestHandler/)
  assert.match(SECURITY, /setPermissionCheckHandler/)
})

test('boundary: CSP has no eval or wildcard and locks down objects', () => {
  assert.match(VITE, /object-src 'none'/)
  assert.ok(!/unsafe-eval/.test(VITE), 'CSP must not allow unsafe-eval')
  assert.ok(!/\*\s*;/.test(VITE), 'CSP must not contain a wildcard source')
  assert.match(VITE, /script-src 'self' file:/)
  assert.match(VITE, /default-src 'self' file:/)
})
