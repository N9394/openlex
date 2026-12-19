'use strict'
/**
 * Engine IPC for the renderer (lexvault:engine / engineStream / engineStop).
 *
 * JSON calls and SSE streams to the shared engine, restricted to the
 * ENGINE_PATHS allowlist (main/engine-paths.js): the guard runs before
 * the hub is touched, so a rejected path or method never becomes an
 * engine call. Streams register an AbortController by streamId so the
 * renderer's Stop button closes the request (the engine then stops the
 * run and keeps what it has).
 *
 * Pure (no Electron): ipcMain and the hub are injected, so the handlers
 * are unit-tested with fakes that count hub calls
 * (desktop/electron/test/ipc-boundary.test.js).
 */

const { isAllowedEnginePath } = require('./engine-paths')

/** Register the engine channels on ipcMain, backed by hub. */
function registerEngineIpc(ipcMain, hub) {
  ipcMain.handle('lexvault:engine', async (_e, { method = 'GET', path: p, body } = {}) => {
    if (!['GET', 'POST'].includes(method)) throw new Error(`engine method not allowed: ${method}`)
    if (!isAllowedEnginePath(p)) throw new Error(`engine path not allowed: ${p}`)
    return hub.request(method, p, body)
  })
  const streams = new Map()
  ipcMain.handle('lexvault:engineStream', async (e, { path: p, body, streamId } = {}) => {
    if (!isAllowedEnginePath(p)) throw new Error(`engine path not allowed: ${p}`)
    const ac = new AbortController()
    if (streamId) streams.set(String(streamId), ac)
    const trace = !!process.env.OPENLEX_SSE_TRACE
    let fwd = 0
    try {
      await hub.stream(p, body, (ev) => {
        fwd++
        if (trace) console.error(`[sse-ipc] forward #${fwd} ${ev?.type || '?'}`)
        if (!e.sender.isDestroyed()) e.sender.send('lexvault:engine-stream', { streamId, ev })
      }, ac.signal)
    } finally {
      if (trace) console.error(`[sse-ipc] hub resolved after #${fwd}, aborted=${ac.signal.aborted}`)
      // Terminal marker on the SAME channel as the events: the invoke reply
      // can overtake the last queued event (different channels, same sender),
      // so the renderer must finish the stream on this marker, not on the reply.
      if (!e.sender.isDestroyed()) e.sender.send('lexvault:engine-stream', { streamId, done: true, stopped: ac.signal.aborted })
      if (streamId) streams.delete(String(streamId))
    }
    return { ok: true, stopped: ac.signal.aborted }
  })
  ipcMain.handle('lexvault:engineStop', (_e, { streamId } = {}) => {
    const ac = streams.get(String(streamId))
    if (ac) ac.abort()
    return { ok: !!ac }
  })
}

module.exports = { registerEngineIpc }
