"use strict";
/**
 * Strict LLM endpoint allowlist (owner decision 2026-12-16, item 26).
 * Default-deny for remote hosts; loopback allowed; explicit list is the audit trail.
 */
const {
    assertAllowedLlmUrl,
    resolveLlmUrl,
    EndpointNotAllowedError,
    DEFAULT_ALLOWED_HOSTS,
} = require('../../utils/endpointAllowlist');

describe('LLM endpoint allowlist', () => {
    const saved = process.env.OLLAMA_ALLOWED_HOSTS;

    afterEach(() => {
        if (saved === undefined) delete process.env.OLLAMA_ALLOWED_HOSTS;
        else process.env.OLLAMA_ALLOWED_HOSTS = saved;
    });

    test('loopback hosts are allowed by default', () => {
        expect(DEFAULT_ALLOWED_HOSTS).toEqual(expect.arrayContaining(['localhost', '127.0.0.1', '::1']));
        expect(assertAllowedLlmUrl('http://localhost:11434')).toBe('http://localhost:11434');
        expect(assertAllowedLlmUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
        expect(assertAllowedLlmUrl('http://[::1]:11434')).toBe('http://[::1]:11434');
    });

    test('a remote host is denied by default', () => {
        expect(() => assertAllowedLlmUrl('http://203.0.113.9:11434')).toThrow(EndpointNotAllowedError);
        expect(() => assertAllowedLlmUrl('https://gpu.example.com')).toThrow(/not in the allowlist/);
    });

    test('the implicit docker-bridge fallback is denied by default', () => {
        expect(() => assertAllowedLlmUrl('http://172.17.0.1:11434')).toThrow(EndpointNotAllowedError);
    });

    test('a remote host passes only when listed explicitly', () => {
        process.env.OLLAMA_ALLOWED_HOSTS = 'gpu.internal:11434';
        expect(assertAllowedLlmUrl('http://gpu.internal:11434')).toBe('http://gpu.internal:11434');
        expect(() => assertAllowedLlmUrl('http://gpu.internal:9999')).toThrow(EndpointNotAllowedError);
        expect(() => assertAllowedLlmUrl('http://other.internal:11434')).toThrow(EndpointNotAllowedError);
    });

    test('an explicit host entry without a port allows any port on that host', () => {
        process.env.OLLAMA_ALLOWED_HOSTS = 'gpu.internal';
        expect(assertAllowedLlmUrl('http://gpu.internal:8080')).toBe('http://gpu.internal:8080');
    });

    test('credentials, non-http schemes and malformed URLs are rejected', () => {
        expect(() => assertAllowedLlmUrl('http://user:pass@localhost:11434')).toThrow(/credentials/);
        expect(() => assertAllowedLlmUrl('ftp://localhost:11434')).toThrow(/http or https/);
        expect(() => assertAllowedLlmUrl('not a url')).toThrow(/not a valid URL/);
        expect(() => assertAllowedLlmUrl('')).toThrow(/empty/);
    });

    test('resolveLlmUrl uses the localhost default and normalises a trailing slash', () => {
        expect(resolveLlmUrl(undefined, 'http://localhost:11434')).toBe('http://localhost:11434');
        expect(resolveLlmUrl('http://localhost:11434/', '')).toBe('http://localhost:11434');
    });

    test('resolveLlmUrl keeps an absent fallback empty instead of inventing a remote one', () => {
        expect(resolveLlmUrl('', '')).toBe('');
    });
});
