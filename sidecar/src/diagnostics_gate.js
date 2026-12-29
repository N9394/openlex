"use strict"
/**
 * Gate for diagnostic detail (owner item 16, census T2).
 *
 * Loopback callers get detail by default; the shared hub token always does.
 * OPENLEX_DIAG_LOCAL_BYPASS=0 requires the token even on loopback, so the
 * split between liveness and diagnostics can be enforced and tested.
 */
const hub = require('./hub')

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function isLoopback(req) {
  return LOOPBACK.has(String((req.socket && req.socket.remoteAddress) || ''))
}

/** May this request see diagnostic detail? */
function diagnosticsAllowed(req) {
  if (process.env.OPENLEX_DIAG_LOCAL_BYPASS !== '0' && isLoopback(req)) return true
  return hub.tokenOk(req)
}

module.exports = { diagnosticsAllowed, isLoopback }
