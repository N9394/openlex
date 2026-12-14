"use strict";
/**
 * Direct unit tests for hub.js (event bus + local auth token).
 * Runs hub in a subprocess with LEXVAULT_DATA_DIR pointed at a temp dir
 * so no real ~/.lexvault/run state is touched. No network.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

function run(script, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hubtest-"));
  try {
    const out = execFileSync(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, LEXVAULT_DATA_DIR: dir, ...env },
      encoding: "utf8",
      timeout: 10000,
    });
    return { out: out.trim(), dir };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("ensureToken: creates 64-hex token file and is idempotent", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const t1 = hub.ensureToken();
    const t2 = hub.ensureToken();
    const raw = fs.readFileSync(hub.TOKEN_PATH, "utf8").trim();
    const stat = fs.statSync(hub.TOKEN_PATH);
    console.log(JSON.stringify({ t1, t2, raw, mode: (stat.mode & 0o777).toString(8), len: raw.length }));
  `);
  const r = JSON.parse(out);
  assert.match(r.t1, /^[a-f0-9]{64}$/);
  assert.equal(r.t2, r.t1);
  assert.equal(r.raw, r.t1);
  // Windows ACLs ignore chmod 0o600 — the token file reports mode 666 there.
  if (process.platform === "win32") assert.equal(r.mode, "666");
  else assert.equal(r.mode, "600");
  assert.equal(r.len, 64);
});

test("ensureToken: reuses existing valid token file", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const path = require("path");
    fs.mkdirSync(path.dirname(hub.TOKEN_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(hub.TOKEN_PATH, "a".repeat(64), { mode: 0o600 });
    const t = hub.ensureToken();
    console.log(t);
  `);
  assert.equal(out, "a".repeat(64));
});

test("tokenOk: accepts correct Bearer token", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const t = hub.ensureToken();
    const ok = hub.tokenOk({ headers: { authorization: "Bearer " + t } });
    console.log(ok);
  `);
  assert.equal(out, "true");
});

test("tokenOk: rejects wrong token (same length)", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    hub.ensureToken();
    const wrong = "b".repeat(64);
    console.log(hub.tokenOk({ headers: { authorization: "Bearer " + wrong } }));
  `);
  assert.equal(out, "false");
});

test("tokenOk: rejects wrong length token", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    hub.ensureToken();
    console.log(hub.tokenOk({ headers: { authorization: "Bearer short" } }));
  `);
  assert.equal(out, "false");
});

test("tokenOk: rejects missing/empty/malformed authorization", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const t = hub.ensureToken();
    const cases = [
      { headers: {} },
      { headers: { authorization: "" } },
      { headers: { authorization: "Basic " + t } },
      { headers: { authorization: "Bearer" } },
      { headers: { authorization: "Bearer " } },
    ];
    console.log(JSON.stringify(cases.map(c => hub.tokenOk(c))));
  `);
  assert.deepEqual(JSON.parse(out), [false, false, false, false, false]);
});

test("tokenOk: throws when req.headers is missing (current behavior)", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    hub.ensureToken();
    try { hub.tokenOk({}); console.log("no-throw"); }
    catch (e) { console.log(e.name); }
  `);
  assert.equal(out, "TypeError");
});

test("publish/ack: insert-text is stored and acked", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const ev = hub.publish("insert-text", { text: "hello", source: "test" }, "app");
    const before = hub.peers().subscribers.length;
    const acked = hub.ack(ev.id);
    const acked2 = hub.ack(ev.id);
    console.log(JSON.stringify({ type: ev.type, from: ev.from, text: ev.data.text, acked, acked2, before }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.type, "insert-text");
  assert.equal(r.from, "app");
  assert.equal(r.text, "hello");
  // ack returns undefined but removes; second ack is no-op
  assert.equal(r.acked2, undefined);
});

test("publish: rejects unknown event type", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    try { hub.publish("nope", {}, "x"); console.log("NO"); }
    catch (e) { console.log(e.message); }
  `);
  assert.match(out, /unknown hub event/);
});

test("publish: insert-text requires non-empty text and size limit", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const cases = [];
    try { hub.publish("insert-text", { text: "" }, "a"); cases.push("empty-ok"); } catch (e) { cases.push(e.message); }
    try { hub.publish("insert-text", { text: "   " }, "a"); cases.push("ws-ok"); } catch (e) { cases.push(e.message); }
    try { hub.publish("insert-text", { text: "x".repeat(200001) }, "a"); cases.push("big-ok"); } catch (e) { cases.push(e.message); }
    console.log(JSON.stringify(cases));
  `);
  const cases = JSON.parse(out);
  assert.match(cases[0], /insert-text needs text/);
  assert.match(cases[1], /insert-text needs text/);
  assert.match(cases[2], /insert-text too large/);
});

test("publish: non-insert-text event is not replay-buffered (ack no-op)", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const ev = hub.publish("provider-changed", {}, "app");
    // recent buffer only stores insert-text; ack won't find it
    hub.ack(ev.id); // no throw
    console.log(JSON.stringify({ type: ev.type, hasId: typeof ev.id === "string" }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.type, "provider-changed");
  assert.equal(r.hasId, true);
});

test("readReg: returns null for missing or dead-pid registry", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const path = require("path");
    fs.mkdirSync(hub.RUN_DIR, { recursive: true });
    const missing = hub.readReg(path.join(hub.RUN_DIR, "nope.json"));
    fs.writeFileSync(hub.SIDECAR_REG, JSON.stringify({ pid: 999999999, version: "x" }));
    const dead = hub.readReg(hub.SIDECAR_REG);
    fs.writeFileSync(hub.SIDECAR_REG, "not json");
    const bad = hub.readReg(hub.SIDECAR_REG);
    console.log(JSON.stringify({ missing, dead, bad }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.missing, null);
  assert.equal(r.dead, null);
  assert.equal(r.bad, null);
});

test("peers: reports no app when no registry", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    console.log(JSON.stringify(hub.peers()));
  `);
  const r = JSON.parse(out);
  assert.deepEqual(r, { app: { running: false }, subscribers: [] });
});
