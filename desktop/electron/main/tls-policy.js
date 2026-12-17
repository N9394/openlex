"use strict"
/**
 * TLS certificate-verification policy for every OpenLex HTTPS client.
 *
 * Fail-closed by default: certificate verification is ON and cannot be
 * silently disabled by the generic NODE_TLS_REJECT_UNAUTHORIZED=0
 * environment variable (which Node otherwise honours for both
 * https.request and global fetch, including for token-bearing traffic).
 *
 * The only opt-out is the explicit, OpenLex-specific development switch
 * OPENLEX_ALLOW_INSECURE_TLS=1 (alias LEXVAULT_ALLOW_INSECURE_TLS=1),
 * intended solely for a self-signed development license/download server.
 * It logs a warning and must never be set in production: with it, any
 * certificate — including a man-in-the-middle's — is accepted.
 *
 * enforceTlsPolicy() runs at module load: without the opt-in it removes
 * NODE_TLS_REJECT_UNAUTHORIZED=0 from this process's environment so
 * fetch()-based clients (which take no rejectUnauthorized option) also
 * stay fail-closed; with the opt-in it sets the variable to '0' so those
 * clients honour the same explicit choice. Explicit https.request /
 * https.get callers pass tlsRejectUnauthorized() so their behaviour does
 * not depend on load order.
 */

let warnedInsecure = false
let warnedIgnored = false

// Snapshot once at load: the env mutation below and every helper must
// agree, and env is a launch-time setting in all real entries. Reading
// the env per call would let explicit https sites flip mid-process while
// fetch() sites follow the load-time value.
const ALLOW_INSECURE_TLS =
  process.env.OPENLEX_ALLOW_INSECURE_TLS === '1' || process.env.LEXVAULT_ALLOW_INSECURE_TLS === '1'

function allowInsecureTls() {
  return ALLOW_INSECURE_TLS
}

function tlsRejectUnauthorized() {
  return !ALLOW_INSECURE_TLS
}

function enforceTlsPolicy() {
  if (allowInsecureTls()) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0') {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    }
    if (!warnedInsecure) {
      warnedInsecure = true
      console.warn('[tls] WARNING: OPENLEX_ALLOW_INSECURE_TLS=1 — TLS certificate verification DISABLED (development only, never production)')
    }
    return false
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    if (!warnedIgnored) {
      warnedIgnored = true
      console.warn('[tls] ignoring NODE_TLS_REJECT_UNAUTHORIZED=0 for OpenLex traffic (certificate verification stays on; set OPENLEX_ALLOW_INSECURE_TLS=1 for dev-only insecure TLS)')
    }
  }
  return true
}

enforceTlsPolicy()

module.exports = { allowInsecureTls, tlsRejectUnauthorized, enforceTlsPolicy }
