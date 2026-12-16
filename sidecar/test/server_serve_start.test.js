"use strict"
/**
 * openlex serve path: require server.js in-process then start() must listen
 * and run startup side-effects path (listening true). Guards the require.main
 * regression (PR279 fa91f79): require alone must NOT listen; start() must.
 *
 *   node --test test/server_serve_start.test.js
 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const path = require("node:path")

test("require server.js does not auto-listen; start() listens; second start() is idempotent", () => {
  const script = `
const fs=require('fs'),os=require('os'),path=require('path');
const DATA=fs.mkdtempSync(path.join(os.tmpdir(),'openlex-srvstart-'));
process.env.LEXVAULT_DATA_DIR=DATA;
process.env.OPENLEX_DATA_DIR=DATA;
process.env.OPENLEX_MONITORS='0';
process.env.OPENLEX_PORT='0';
(async()=>{
  const mod=require('./src/server');
  if (typeof mod.start !== 'function') throw new Error('missing start() export');
  const srv=mod.server;
  if (srv.listening) throw new Error('server listening after plain require (require.main bypass)');
  const ret=mod.start();
  if (ret !== srv) throw new Error('start() must return the server');
  // server.listen is async bind; poll briefly for listening.
  for (let i=0;i<50;i++) { if (srv.listening) break; await new Promise(r=>setTimeout(r,100)); }
  if (!srv.listening) throw new Error('server not listening after start()');
  const port=srv.address().port;
  if (!port) throw new Error('no bound port after start()');
  const ret2=mod.start();
  if (ret2 !== srv) throw new Error('second start() must return same server');
  if (!srv.listening) throw new Error('server stopped after second start()');
  await new Promise(r=>srv.close(r));
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
`
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, LEXVAULT_DATA_DIR: undefined, OPENLEX_DATA_DIR: undefined },
    encoding: "utf8",
    timeout: 30000,
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
})
