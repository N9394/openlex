"use strict";
/**
 * Direct tests for src/hub.js — local inter-process hub auth + registry + event bus.
 * Runs in a subprocess with LEXVAULT_DATA_DIR pointed at a temp dir so no real
 * ~/.lexvault/run state is touched. No network. (The event bus is in-process;
 * subscribe() writes SSE framing to a stub response object.)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

function run(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-hub-"));
  try {
    const out = execFileSync(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, LEXVAULT_DATA_DIR: dir },
      encoding: "utf8",
      timeout: 10000,
    });
    return { out: out.trim(), dir };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("ensureToken: mints a 64-hex token, writes hub.token (0600), and reuses it", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const t1 = hub.ensureToken();
    const t2 = hub.ensureToken();
    const raw = fs.readFileSync(hub.TOKEN_PATH, "utf8").trim();
    const mode = (fs.statSync(hub.TOKEN_PATH).mode & 0o777).toString(8);
    console.log(JSON.stringify({ t1, t2, raw, mode, len: raw.length }));
  `);
  const r = JSON.parse(out);
  assert.match(r.t1, /^[a-f0-9]{64}$/);
  assert.equal(r.t2, r.t1, "second call must reuse, not rotate");
  assert.equal(r.raw, r.t1);
  assert.equal(r.len, 64);
  // Windows ACLs ignore chmod 0600; token mode is 666 there.
  if (process.platform === "win32") assert.equal(r.mode, "666");
  else assert.equal(r.mode, "600");
});

test("ensureToken: reuses an existing valid token file (never overwrites)", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const path = require("path");
    fs.mkdirSync(path.dirname(hub.TOKEN_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(hub.TOKEN_PATH, "c".repeat(64), { mode: 0o600 });
    console.log(hub.ensureToken());
  `);
  assert.equal(out, "c".repeat(64));
});

test("tokenOk: accepts correct Bearer token, rejects wrong / wrong-length / malformed / missing", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const t = hub.ensureToken();
    const cases = {
      correct: hub.tokenOk({ headers: { authorization: "Bearer " + t } }),
      wrongSameLen: hub.tokenOk({ headers: { authorization: "Bearer " + "b".repeat(64) } }),
      wrongLengthShort: hub.tokenOk({ headers: { authorization: "Bearer short" } }),
      wrongLengthLong: hub.tokenOk({ headers: { authorization: "Bearer " + "a".repeat(65) } }),
      missingAuth: hub.tokenOk({ headers: {} }),
      emptyAuth: hub.tokenOk({ headers: { authorization: "" } }),
      basicScheme: hub.tokenOk({ headers: { authorization: "Basic " + t } }),
      bearerOnly: hub.tokenOk({ headers: { authorization: "Bearer" } }),
      bearerSpace: hub.tokenOk({ headers: { authorization: "Bearer " } }),
    };
    console.log(JSON.stringify(cases));
  `);
  const r = JSON.parse(out);
  assert.equal(r.correct, true);
  assert.equal(r.wrongSameLen, false);
  assert.equal(r.wrongLengthShort, false);
  assert.equal(r.wrongLengthLong, false);
  assert.equal(r.missingAuth, false);
  assert.equal(r.emptyAuth, false);
  assert.equal(r.basicScheme, false);
  assert.equal(r.bearerOnly, false);
  assert.equal(r.bearerSpace, false);
});

test("register/readReg round-trip: live pid is readable; dead/missing/bad json returns null", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const fs = require("fs");
    const path = require("path");
    hub.register({ url: "http://127.0.0.1:18001", version: "0.3.4-test" });
    const live = hub.readReg(hub.SIDECAR_REG);
    fs.writeFileSync(hub.SIDECAR_REG, JSON.stringify({ pid: 999999999, version: "ghost" }));
    const dead = hub.readReg(hub.SIDECAR_REG);
    fs.writeFileSync(hub.SIDECAR_REG, "not json");
    const bad = hub.readReg(hub.SIDECAR_REG);
    const missing = hub.readReg(path.join(hub.RUN_DIR, "nope.json"));
    console.log(JSON.stringify({
      live: live ? { url: live.url, version: live.version, pid: live.pid, hasStartedAt: typeof live.startedAt === "string" } : null,
      dead, bad, missing,
      tokenExists: fs.existsSync(hub.TOKEN_PATH),
    }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.live.url, "http://127.0.0.1:18001");
  assert.equal(r.live.version, "0.3.4-test");
  assert.equal(typeof r.live.pid, "number");
  assert.ok(r.live.pid > 0);
  assert.equal(r.live.hasStartedAt, true);
  assert.equal(r.dead, null);
  assert.equal(r.bad, null);
  assert.equal(r.missing, null);
  assert.equal(r.tokenExists, true, "register must ensure the hub token exists");
});

test("publish/subscribe/ack/peers: fan-out to others, no echo to sender, replay insert-text, ack drops it", () => {
  const { out } = run(`
    const hub = require("./src/hub");

    function makeRes() {
      const chunks = [];
      return {
        chunks,
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        write(s) { chunks.push(String(s)); },
      };
    }
    function makeReq() {
      const handlers = {};
      return { on(ev, fn) { handlers[ev] = fn; }, close() { if (handlers.close) handlers.close(); } };
    }

    const reqA = makeReq(); const resA = makeRes();
    const reqB = makeReq(); const resB = makeRes();
    hub.subscribe(reqA, resA, "app");
    hub.subscribe(reqB, resB, "word");

    const peersAfterSub = hub.peers();
    const ev = hub.publish("insert-text", { text: "hello", matterId: "m1" }, "app");

    // Late subscriber should get hello + replayed insert-text (not acked yet).
    const reqC = makeReq(); const resC = makeRes();
    hub.subscribe(reqC, resC, "pane");
    hub.ack(ev.id);
    // After ack, a new subscriber must NOT see the replay.
    const reqD = makeReq(); const resD = makeRes();
    hub.subscribe(reqD, resD, "pane2");

    const ackAgain = hub.ack(ev.id); // no-op
    reqA.close(); reqB.close(); reqC.close(); reqD.close();

    function frames(chunks) {
      return chunks.join("").split("\\n\\n").filter(Boolean).map((f) => {
        const line = f.split("\\n").find((l) => l.startsWith("data: "));
        return line ? JSON.parse(line.slice(6)) : null;
      }).filter(Boolean);
    }

    console.log(JSON.stringify({
      peersAfterSub,
      ev: { type: ev.type, from: ev.from, text: ev.data.text, hasId: typeof ev.id === "string" },
      aTypes: frames(resA.chunks).map((e) => e.type),
      bTypes: frames(resB.chunks).map((e) => e.type),
      bInsert: frames(resB.chunks).filter((e) => e.type === "insert-text").map((e) => e.data.text),
      cTypes: frames(resC.chunks).map((e) => e.type),
      cInsertIds: frames(resC.chunks).filter((e) => e.type === "insert-text").map((e) => e.id),
      dTypes: frames(resD.chunks).map((e) => e.type),
      ackAgain,
    }));
  `);
  const r = JSON.parse(out);

  assert.deepEqual(r.peersAfterSub.app, { running: false });
  assert.deepEqual(r.peersAfterSub.subscribers.sort(), ["app", "word"]);

  assert.equal(r.ev.type, "insert-text");
  assert.equal(r.ev.from, "app");
  assert.equal(r.ev.text, "hello");
  assert.equal(r.ev.hasId, true);

  // Sender "app" gets its own hello only — no echo of its insert-text.
  assert.deepEqual(r.aTypes, ["hello"]);
  // Other live subscriber "word" gets hello + the fan-out insert-text.
  assert.deepEqual(r.bTypes, ["hello", "insert-text"]);
  assert.deepEqual(r.bInsert, ["hello"]);

  // Late subscriber "pane" got hello + replay (insert-text was not acked yet).
  assert.deepEqual(r.cTypes, ["hello", "insert-text"]);
  assert.equal(r.cInsertIds.length, 1);

  // After ack, late subscriber "pane2" gets hello only (no replay).
  assert.deepEqual(r.dTypes, ["hello"]);
  assert.equal(r.ackAgain, undefined);
});

test("publish: rejects unknown event type and invalid insert-text payloads", () => {
  const { out } = run(`
    const hub = require("./src/hub");
    const errs = [];
    try { hub.publish("nope", {}, "x"); } catch (e) { errs.push(e.message); }
    try { hub.publish("insert-text", { text: "" }, "a"); } catch (e) { errs.push(e.message); }
    try { hub.publish("insert-text", { text: "   " }, "a"); } catch (e) { errs.push(e.message); }
    try { hub.publish("insert-text", { text: "x".repeat(200001) }, "a"); } catch (e) { errs.push(e.message); }
    // Non-insert-text publishes and is not replay-buffered (ack is a no-op).
    const ev = hub.publish("provider-changed", {}, "app");
    const ack = hub.ack(ev.id);
    console.log(JSON.stringify({ errs, type: ev.type, hasId: typeof ev.id === "string", ack }));
  `);
  const r = JSON.parse(out);
  assert.match(r.errs[0], /unknown hub event/);
  assert.match(r.errs[1], /insert-text needs text/);
  assert.match(r.errs[2], /insert-text needs text/);
  assert.match(r.errs[3], /insert-text too large/);
  assert.equal(r.type, "provider-changed");
  assert.equal(r.hasId, true);
  assert.equal(r.ack, undefined);
});
