// The three top rows (app sidebar, conversation list, chat header) must
// share one fixed height so their bottom borders form a single straight line
// on every window size, and the Electron title-bar strip must reserve space
// for the native window controls (macOS traffic lights / Windows overlay) so
// they never overlap the OpenLex mark. Source contracts; live DOM is checked
// by e2e/ui-audit.mjs and e2e/layout-check.mjs.
//
//   node --test test/topbar.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('all three top rows use the one shared app-topbar height', () => {
  const css = read('desktop/client/src/index.css')
  const layout = read('desktop/client/src/components/Layout.tsx')
  const research = read('desktop/client/src/pages/Research.tsx')

  assert.match(css, /\.app-topbar\s*\{\s*@apply h-\[72px\] flex-shrink-0 border-b border-tobacco;/, 'app-topbar owns the shared 72px height + border')
  assert.match(layout, /data-testid="sidebar-header"[^>]*className="app-topbar|className="app-topbar[^>]*data-testid="sidebar-header"/)
  assert.match(research, /<div className="app-topbar px-4 flex items-center" data-testid="conversation-list-header">/)
  assert.match(research, /<div className="app-topbar px-4 lg:px-6 flex items-center justify-between gap-4" data-testid="chat-header">/)

  // No per-page height drift (the old 56px short-window sidebar header,
  // 72px New conversation row and 64px+py-2 chat header made three lines).
  assert.doesNotMatch(layout, /min-h-\[56px\]|min-h-\[72px\]/)
  assert.doesNotMatch(research, /min-h-\[64px\]\s+py-2\s+border-b|h-\[72px\]\s+px-4\s+border-b/)
})

test('Electron reserves a drag strip above the app for native controls on every OS', () => {
  const layout = read('desktop/client/src/components/Layout.tsx')
  const main = read('desktop/electron/main/main.js')

  assert.match(layout, /const isMac = .*\/mac\/i\.test\(navigator\.platform/)
  assert.match(layout, /isElectron && \(/)
  assert.match(layout, /data-testid="titlebar-drag-region"/)
  assert.match(layout, /isMac \? 'h-9' : 'h-8'/, '36px strip for macOS traffic lights, 32px for Windows/Linux overlay')
  assert.match(layout, /WebkitAppRegion: 'drag'/)
  // macOS window keeps hiddenInset traffic lights near the top-left of the strip.
  assert.match(main, /titleBarStyle:\s*process\.platform === 'darwin' \? 'hiddenInset' : 'hidden'/)
  assert.match(main, /trafficLightPosition:\s*process\.platform === 'darwin' \? \{ x: 12, y: 12 \} : undefined/)
})

test('engine + IPC are ready before the renderer window loads', () => {
  const main = read('desktop/electron/main/main.js')
  const boot = main.slice(main.indexOf('emitBoot(\'ready\')'))
  const engineAt = boot.indexOf('await startEngine()')
  const hubAt = boot.indexOf('startHub()')
  const windowAt = boot.indexOf('await createWindow()')
  assert.ok(engineAt > 0 && hubAt > engineAt && windowAt > hubAt, 'boot order: startEngine → startHub → createWindow')
  // The engine boot failure is passed into the hub so calls say why, not just "not running".
  assert.match(main, /engineBootError = r\.error \|\| null/)
  assert.match(main, /engineError: engineBootError/)
})
