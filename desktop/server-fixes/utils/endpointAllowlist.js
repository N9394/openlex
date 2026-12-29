"use strict";
/**
 * Endpoint allowlist for LLM/Ollama URLs (owner decision 2026-12-16, item 26).
 *
 * Strict default-deny: only loopback hosts are allowed unless a host is listed
 * explicitly in OLLAMA_ALLOWED_HOSTS. The explicit list is the audit trail for
 * every remote endpoint the deployment is allowed to talk to. There is no
 * warn-only mode: a disallowed endpoint throws before any request is made.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.EndpointNotAllowedError = exports.DEFAULT_ALLOWED_HOSTS = void 0;
exports.parseAllowedHosts = parseAllowedHosts;
exports.assertAllowedLlmUrl = assertAllowedLlmUrl;
exports.resolveLlmUrl = resolveLlmUrl;
exports.describeAllowlist = describeAllowlist;
const DEFAULT_ALLOWED_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1', '[::1]']);
exports.DEFAULT_ALLOWED_HOSTS = DEFAULT_ALLOWED_HOSTS;
class EndpointNotAllowedError extends Error {
    constructor(url, reason) {
        super(`LLM endpoint not allowed: ${url} (${reason}). Add the host to OLLAMA_ALLOWED_HOSTS to allow it explicitly.`);
        this.name = 'EndpointNotAllowedError';
        this.code = 'LLM_ENDPOINT_NOT_ALLOWED';
    }
}
exports.EndpointNotAllowedError = EndpointNotAllowedError;
function normaliseEntry(entry) {
    const raw = String(entry || '').trim().toLowerCase();
    if (!raw)
        return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(raw)) {
        try {
            const u = new URL(raw);
            return { host: u.hostname, port: u.port || null };
        }
        catch {
            return null;
        }
    }
    const withoutPath = raw.split('/')[0];
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(withoutPath);
    if (!match)
        return null;
    return { host: match[1], port: match[2] || null };
}
function parseAllowedHosts(raw) {
    const entries = [];
    for (const part of String(raw || '').split(',')) {
        const parsed = normaliseEntry(part);
        if (parsed)
            entries.push(parsed);
    }
    return entries;
}
function assertAllowedLlmUrl(rawUrl, options) {
    const opts = options || {};
    const name = opts.name || 'LLM endpoint';
    const url = String(rawUrl || '').trim();
    if (!url) {
        throw new EndpointNotAllowedError('(empty)', `${name} is empty`);
    }
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        throw new EndpointNotAllowedError(url, `${name} is not a valid URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new EndpointNotAllowedError(url, `${name} must use http or https, not ${parsed.protocol}`);
    }
    if (parsed.username || parsed.password) {
        throw new EndpointNotAllowedError(url, `${name} must not embed credentials`);
    }
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port || null;
    const allowed = [...DEFAULT_ALLOWED_HOSTS.map((h) => ({ host: h, port: null })), ...parseAllowedHosts(process.env.OLLAMA_ALLOWED_HOSTS)];
    const permitted = allowed.some((entry) => entry.host === host && (entry.port === null || entry.port === port));
    if (!permitted) {
        throw new EndpointNotAllowedError(url, `${name} host ${host}${port ? ':' + port : ''} is not in the allowlist`);
    }
    return parsed.toString().replace(/\/$/, '');
}
function resolveLlmUrl(rawUrl, fallback, options) {
    const value = String(rawUrl || '').trim() || String(fallback || '').trim();
    if (!value)
        return '';
    return assertAllowedLlmUrl(value, options);
}
function describeAllowlist() {
    const explicit = parseAllowedHosts(process.env.OLLAMA_ALLOWED_HOSTS);
    return {
        defaults: [...DEFAULT_ALLOWED_HOSTS],
        explicit: explicit.map((entry) => entry.host + (entry.port ? ':' + entry.port : '')),
    };
}
//# sourceMappingURL=endpointAllowlist.js.map
