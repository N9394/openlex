"use strict";
/**
 * Gate for diagnostic endpoints (owner decision 2026-12-16, item 16).
 *
 * Diagnostics are allowed from loopback only, or with the hub token that the
 * sidecar and the desktop app already share (Authorization: Bearer <token> or
 * x-hub-token). The bare liveness route never uses this gate and never returns
 * detail. Set OPENLEX_DIAG_LOCAL_BYPASS=0 to require the token even on loopback.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.diagnosticsGate = diagnosticsGate;
exports.isLoopback = isLoopback;
exports.expectedToken = expectedToken;
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function isLoopback(remoteAddress) {
    return LOOPBACK_ADDRESSES.has(String(remoteAddress || ''));
}
function hubTokenPath() {
    const dataDir = process.env.LEXVAULT_DATA_DIR || path.join(os.homedir(), '.lexvault');
    return path.join(dataDir, 'run', 'hub.token');
}
function expectedToken() {
    if (process.env.OPENLEX_HUB_TOKEN)
        return process.env.OPENLEX_HUB_TOKEN.trim();
    try {
        return fs.readFileSync(hubTokenPath(), 'utf8').trim() || null;
    }
    catch {
        return null;
    }
}
function presentedToken(req) {
    const auth = String((req.headers && req.headers.authorization) || '');
    if (auth.startsWith('Bearer '))
        return auth.slice(7).trim();
    const hub = req.headers && req.headers['x-hub-token'];
    return hub ? String(hub).trim() : '';
}
function tokenMatches(given, want) {
    const a = Buffer.from(given);
    const b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function diagnosticsGate(req, res, next) {
    const localBypass = process.env.OPENLEX_DIAG_LOCAL_BYPASS !== '0';
    if (localBypass && isLoopback(req.socket && req.socket.remoteAddress))
        return next();
    const want = expectedToken();
    const given = presentedToken(req);
    if (want && given && tokenMatches(given, want))
        return next();
    res.status(401).json({ error: 'unauthorized' });
}
//# sourceMappingURL=diagnosticsGate.js.map
