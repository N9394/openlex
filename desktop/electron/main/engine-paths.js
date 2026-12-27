'use strict'
/**
 * Engine API paths the renderer may use (via IPC, never directly).
 *
 * The allowlist the lexvault:engine / lexvault:engineStream handlers in
 * main/engine-ipc.js enforce before any call reaches the hub: an exact
 * path (plus an optional query string) under /api/. Kept as a pure module
 * so the accept/reject matrix — sensitive routes included — is unit-tested
 * (desktop/electron/test/ipc-boundary.test.js).
 */

const ENGINE_PATHS = /^\/api\/(status|providers(\/key|\/test|\/notice|\/retention|\/models)?|local\/(detect|pull|models|use|remove)|spend(\/cap)?|policy|matters(\/update|\/bind|\/policy)?|library(\/folders(\/remove)?|\/sync)?|mcp(\/servers(\/remove)?|\/reconnect)?|workflows\/(playbooks(\/draft)?|run|documents)|skills(\/get|\/suggest|\/draft|\/delete)?|plans(\/get|\/update|\/approve|\/decide|\/run)?|lists(\/get|\/sources|\/rename|\/delete|\/items(\/update|\/delete)?|\/seed|\/export)?|monitors(\/update|\/delete|\/check|\/alerts(\/read|\/file)?)?|agents(\/save|\/delete|\/propose)?|commands|record(\/export|\/verify)?|folder\/save|chat|sessions|session(\/clear)?|permissions(\/answer|\/rules)?|law\/section|activity|sources\/law(\/download(\/remove|\/cancel)?|\/offline|\/signin(\/cancel)?|\/nightcopy)?|sources\/(enable|key)|clauses|grids(\/view|\/update|\/cell|\/delete|\/export|\/run)?|decide(\/config|\/key|\/test)?|web\/login|document\/(read|attachment)|analyse|analysis(\/export)?|config\/(local-memory|agent|judge)|batch(\/estimate|\/start|\/stop|\/resume)?|batches|workspace\/reveal|saved(\/item|\/update|\/delete|\/export)?|investigation(\/export)?|investigate\/presets|diligence(\/export)?|drafts|draft(\/variables|\/fill|\/revise|\/suggest|\/check|\/edit|\/restore|\/export)?|find|features|panel(\/estimate|\/run|\/export)?|panels|redaction(\/check|\/confirm|\/cancel|\/settings|\/model)?)(\?.*)?$/

/** True when the renderer may call this engine path. */
function isAllowedEnginePath(p) {
  return ENGINE_PATHS.test(String(p))
}

module.exports = { ENGINE_PATHS, isAllowedEnginePath }
