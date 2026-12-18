// Playwright configuration for the Electron journey tests.
//
// The harness (e2e/harness.mjs) launches Electron itself and keeps the
// screenshot, video and trace of a failed test in the test's output folder,
// so the browser-oriented `use` options do not apply here. The test timeout
// is the blunt instrument that keeps a hung app from blocking CI forever;
// every step also has its own web-first assertion timeout.
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.mjs',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['junit', { outputFile: 'test-results/junit.xml' }]] : 'list',
})
