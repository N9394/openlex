"use strict";
/**
 * Health split (owner decision 2026-12-16, item 16): bare liveness with no
 * detail; diagnostics behind the hub token or loopback-only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const healthRoutes = require('../../routes/health');

function makeApp() {
    const app = express();
    app.use('/health', healthRoutes);
    return app;
}

describe('health split', () => {
    const savedBypass = process.env.OPENLEX_DIAG_LOCAL_BYPASS;
    const savedToken = process.env.OPENLEX_HUB_TOKEN;
    const savedDataDir = process.env.LEXVAULT_DATA_DIR;
    let emptyDir;

    beforeAll(() => {
        emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-health-'));
    });

    afterAll(() => {
        fs.rmSync(emptyDir, { recursive: true, force: true });
    });

    afterEach(() => {
        for (const [key, value] of [
            ['OPENLEX_DIAG_LOCAL_BYPASS', savedBypass],
            ['OPENLEX_HUB_TOKEN', savedToken],
            ['LEXVAULT_DATA_DIR', savedDataDir],
        ]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    test('liveness returns 200 with no sensitive fields', async () => {
        const res = await request(makeApp()).get('/health');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
        expect(Object.keys(res.body)).toEqual(['status']);
    });

    test('diagnostics return 401 without a token when the loopback bypass is off', async () => {
        process.env.OPENLEX_DIAG_LOCAL_BYPASS = '0';
        delete process.env.OPENLEX_HUB_TOKEN;
        process.env.LEXVAULT_DATA_DIR = emptyDir;
        const res = await request(makeApp()).get('/health/diagnostics');
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'unauthorized' });
    });

    test('diagnostics accept the hub token', async () => {
        process.env.OPENLEX_DIAG_LOCAL_BYPASS = '0';
        process.env.OPENLEX_HUB_TOKEN = 'a'.repeat(64);
        const res = await request(makeApp())
            .get('/health/diagnostics')
            .set('x-hub-token', 'a'.repeat(64));
        expect(res.status).not.toBe(401);
    });

    test('a wrong hub token is rejected', async () => {
        process.env.OPENLEX_DIAG_LOCAL_BYPASS = '0';
        process.env.OPENLEX_HUB_TOKEN = 'a'.repeat(64);
        const res = await request(makeApp())
            .get('/health/diagnostics')
            .set('Authorization', `Bearer ${'b'.repeat(64)}`);
        expect(res.status).toBe(401);
    });

    test('loopback is allowed by default', async () => {
        delete process.env.OPENLEX_DIAG_LOCAL_BYPASS;
        delete process.env.OPENLEX_HUB_TOKEN;
        process.env.LEXVAULT_DATA_DIR = emptyDir;
        const res = await request(makeApp()).get('/health/diagnostics');
        expect(res.status).not.toBe(401);
    });
});
