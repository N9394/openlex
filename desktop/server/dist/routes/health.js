"use strict";
/**
 * Health routes (owner decision 2026-12-16, item 16).
 *
 * GET /health            bare liveness: 200 { status: 'ok' }, no detail.
 * GET /health/diagnostics the old detailed payload (provider, model, cache,
 *                        environment, error), behind diagnosticsGate.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const diagnosticsGate_1 = require("../middleware/diagnosticsGate");
const router = (0, express_1.Router)();
router.get('/', (_req, res) => {
    res.status(200).json({ status: 'ok' });
});
router.get('/diagnostics', diagnosticsGate_1.diagnosticsGate, async (_req, res) => {
    // Loaded lazily so mount-time stays side-effect free (tests, liveness probes).
    const { checkModelHealth } = require("../services/modelWarmup");
    const { checkLLMHealth } = require("../services/llmAdapter");
    const { getCacheStats } = require("../services/llmCache");
    const [modelHealth, llmHealth] = await Promise.all([
        checkModelHealth(),
        checkLLMHealth(),
    ]);
    const cacheStats = getCacheStats();
    const isHealthy = llmHealth.available || process.env.LLM_PROVIDER === 'mock';
    res.status(isHealthy ? 200 : 503).json({
        status: isHealthy ? 'healthy' : 'degraded',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        environment: process.env.NODE_ENV || 'development',
        ai: {
            provider: llmHealth.provider,
            model: llmHealth.model,
            status: llmHealth.available ? 'ready' : 'unavailable',
            error: llmHealth.error,
        },
        cache: {
            entries: cacheStats.entries,
            hitRate: `${(cacheStats.hitRate * 100).toFixed(1)}%`,
        },
    });
});
module.exports = router;
//# sourceMappingURL=health.js.map
