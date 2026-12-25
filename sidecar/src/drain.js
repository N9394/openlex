"use strict"
/**
 * Stop accepting connections and wait for in-flight requests, bounded.
 *
 * Used by the self-update handover: the old sidecar closes its listener (so
 * the port is free for the successor) and lets active requests finish before
 * it exits. The listening socket closes at once; idle keep-alive connections
 * are dropped; a request that runs past the timeout is cut when the process
 * exits, and the caller is told so (never silently).
 */

/**
 * @param {import('node:http').Server | import('node:https').Server | null} server
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ drained: boolean, forced: boolean }>} forced: the timeout expired with connections open
 */
function drainServer(server, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 5000
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve({ drained: true, forced: false })
    let settled = false
    const finish = (forced) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(sweep)
      resolve({ drained: !forced, forced })
    }
    const timer = setTimeout(() => finish(true), timeoutMs)
    timer.unref?.()
    server.close(() => finish(false))
    // closeIdleConnections() only drops sockets that are idle *now*. A request
    // still in flight becomes idle after it responds, and on a keep-alive agent
    // that idle socket would block server.close() until the timeout. Sweep so
    // connections are released as soon as they go idle (no effect on in-flight).
    const sweep = setInterval(() => {
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
    }, 50)
    sweep.unref?.()
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
  })
}

module.exports = { drainServer }
