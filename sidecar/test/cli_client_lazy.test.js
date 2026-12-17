"use strict"
/**
 * bin/client.js is on the startup path of every `openlex` command. http and
 * https used to be top-level requires (https alone measured 9.1 ms of a
 * ~71 ms `openlex help`), yet only request() needs them. This pins that
 * requiring the client loads neither, so a future edit cannot quietly put
 * them back. The check runs in a child process because builtins cannot be
 * unloaded: the parent test process may already have them.
 *
 *   node --test test/cli_client_lazy.test.js
 */

const test = require('node:test')
const assert = require('assert')
const path = require('path')
const { spawnSync } = require('child_process')

test('requiring bin/client loads neither http nor https (they load on the first request)', () => {
  const clientPath = path.join(__dirname, '..', 'bin', 'client.js')
  const script = `
    require(${JSON.stringify(clientPath)})
    const loaded = new Set(process.moduleLoadList)
    console.log(JSON.stringify({ http: loaded.has('NativeModule http'), https: loaded.has('NativeModule https') }))
  `
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), { http: false, https: false })
})
