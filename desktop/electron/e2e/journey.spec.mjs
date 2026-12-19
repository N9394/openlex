// One smoke journey of the real desktop App in Electron: launch, choose the
// AI, open a synthetic fixture, run the full analysis, export the result.
// Functional gate only - it says the wiring works, not that the analysis is
// good. Synthetic fixture, no client data, no accuracy claim.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from './harness.mjs'

const FIXTURE = fileURLToPath(new URL('./fixtures/synthetic-service-agreement.txt', import.meta.url))

test('smoke journey: launch, choose AI, open a fixture, analyse, export', async ({ app }, testInfo) => {
  const { app: electronApp, page } = app

  // 1. Launch: the real window, renderer and preload bridge are up.
  const question = page.getByRole('textbox', { name: 'Your question' })
  await expect(question).toBeVisible({ timeout: 60_000 })

  // Fresh userData per test: nothing is shared with another run.
  const userData = await electronApp.evaluate(({ app: electron }) => electron.getPath('userData'))
  expect(userData).toContain('openlex-electron-')

  // 2. Choose the AI: /model opens the picker; the local AI points at the
  //    fake model, so the choice is real but nothing leaves the machine.
  await question.fill('/model')
  await question.press('Enter')
  await page.getByRole('button', { name: /^Ollama or llama\.cpp on this computer/ }).click()
  await expect(page.getByText(/Now using the AI on this computer/)).toBeVisible()

  // 3. Open the synthetic fixture through the composer's attach flow. The
  //    App asks the main process for a native open dialog; it is stubbed here
  //    so the journey is about the wiring, not a human at the machine.
  await electronApp.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
  }, FIXTURE)
  await page.getByRole('button', { name: /Attach file/ }).click()
  const analyse = page.getByRole('button', { name: /Full analysis/ })
  await expect(analyse).toBeVisible({ timeout: 30_000 })

  // 4. Analyse: the full analysis runs through the engine and the IPC bridge.
  await analyse.click()
  const csv = page.getByRole('button', { name: 'CSV (Excel)' })
  await expect(csv).toBeVisible({ timeout: 60_000 })

  // 5. Export: the native save dialog is stubbed in the main process; the
  //    bytes must land in the chosen file.
  const savePath = testInfo.outputPath('analysis-export.csv')
  await electronApp.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, savePath)
  await csv.click()
  await expect.poll(() => (fs.existsSync(savePath) ? fs.statSync(savePath).size : 0), { timeout: 30_000 }).toBeGreaterThan(0)
  const exported = fs.readFileSync(savePath, 'utf8')
  expect(exported).toContain('Long term')
})
