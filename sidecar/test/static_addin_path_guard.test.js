"use strict";
/**
 * Invariant: the add-in static file handler must not serve files outside
 * ADDIN_ROOT or dot-files, including via traversal and symlink escape.
 *
 * Pins sidecar/src/server.js:393-401 (isPaneFile + normalize/startsWith +
 * dot-segment guard + createReadStream) on base 68327c3.
 *
 *   /opt/node22/bin/node --test sidecar/test/static_addin_path_guard.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

function call(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path: p, method: "GET", headers },
      (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve({ status: res.statusCode, raw, headers: res.headers }));
      },
    );
    r.on("error", reject);
    r.end();
  });
}

async function startServer(t, addinRoot) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-static-guard-"));
  const port = 20100 + Math.floor(Math.random() * 1500);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      OPENLEX_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: "http://127.0.0.1:1",
      LEXVAULT_QDRANT_URL: "http://127.0.0.1:1",
      LEXVAULT_SIDECAR_CERT: "/nonexistent",
      LEXVAULT_SIDECAR_KEY: "/nonexistent",
      OPENLEX_MONITORS: "0",
      LEXVAULT_KEEPALIVE: "1",
      OPENLEX_TRUSTED_ORIGINS: "",
      LEXVAULT_ADDIN_ROOT: addinRoot,
    },
    stdio: "ignore",
  });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await call(port, "/health")).status === 200; } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, "engine started");
  t.after(async () => {
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { port, DATA };
}

function makeAddinRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-addin-root-"));
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "taskpane.html"), "<html>ok</html>");
  fs.writeFileSync(path.join(root, "assets", "ok.txt"), "SAFE_PUBLIC_FILE");
  fs.writeFileSync(path.join(root, "assets", ".secret"), "DOTFILE_SECRET");
  // A file outside ADDIN_ROOT that must never be served.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-outside-"));
  const outsideFile = path.join(outside, "leak.txt");
  fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_MUST_NOT_LEAK");
  // Symlink inside ADDIN_ROOT pointing outside.
  fs.symlinkSync(outsideFile, path.join(root, "assets", "leak-link.txt"));
  // Symlink to an outside directory.
  fs.symlinkSync(outside, path.join(root, "assets", "leak-dir"));
  return { root, outside, outsideFile };
}

test("baseline: normal add-in asset is served (control)", async (t) => {
  const { root, outside } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  const res = await call(port, "/assets/ok.txt");
  assert.equal(res.status, 200);
  assert.equal(res.raw, "SAFE_PUBLIC_FILE");
});

test("dot-segment / dotfile inside pane path is rejected (no contents)", async (t) => {
  const { root, outside } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  // /assets/.secret is a real dotfile inside ADDIN_ROOT; guard must block it.
  const res = await call(port, "/assets/.secret");
  assert.notEqual(res.status, 200);
  assert.ok([403, 404].includes(res.status), `expected 403/404, got ${res.status}`);
  assert.doesNotMatch(res.raw, /DOTFILE_SECRET/);
});

test("dot-segment traversal attempt (/assets/.git/config style) is rejected", async (t) => {
  const { root, outside } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  // Path stays under /assets/ (isPaneFile matches) but contains a dot-segment.
  const res = await call(port, "/assets/../.secret");
  // URL normalization may collapse /assets/../.secret -> /.secret (not isPaneFile => 404)
  // or the guard may catch it. Either way, no secret content.
  assert.notEqual(res.status, 200);
  assert.ok([403, 404, 421].includes(res.status), `expected 403/404/421, got ${res.status}`);
  assert.doesNotMatch(res.raw, /DOTFILE_SECRET/);
});

test(".. traversal escaping ADDIN_ROOT is rejected (no contents)", async (t) => {
  const { root, outside, outsideFile } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  // Direct .. traversal. URL parser normalizes; request must not leak outside content.
  const probes = [
    "/assets/../../../../../../etc/passwd",
    "/lib/../../../../../../etc/passwd",
    "/taskpane/../../../../../../etc/passwd",
  ];
  for (const p of probes) {
    const res = await call(port, p);
    assert.doesNotMatch(res.raw, /OUTSIDE_SECRET_MUST_NOT_LEAK/, `leaked for ${p}`);
    assert.doesNotMatch(res.raw, /root:x:0:0:/, `leaked passwd for ${p}`);
    assert.ok([403, 404, 421].includes(res.status), `unexpected status ${res.status} for ${p}`);
  }
  // Sanity: the outside file exists so this is a real test.
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "OUTSIDE_SECRET_MUST_NOT_LEAK");
});

test("symlink inside ADDIN_ROOT pointing outside is rejected (no contents)", async (t) => {
  const { root, outside } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  // leak-link.txt is a symlink inside ADDIN_ROOT/assets pointing to outside/leak.txt.
  // The string-path guard (normalize+startsWith) sees an in-root path and passes;
  // without realpath verification the stream would follow the symlink and leak.
  const res = await call(port, "/assets/leak-link.txt");
  assert.notEqual(res.status, 200, "symlink escape must not be served as 200");
  assert.ok([403, 404].includes(res.status), `expected 403/404, got ${res.status}`);
  assert.doesNotMatch(res.raw, /OUTSIDE_SECRET_MUST_NOT_LEAK/);
});

test("symlink inside ADDIN_ROOT pointing to outside directory is rejected (no listing/contents)", async (t) => {
  const { root, outside } = makeAddinRoot();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const { port } = await startServer(t, root);
  // leak-dir is a symlink to an outside directory; requesting a file through it
  // would escape if the resolved path is not realpath-checked.
  const res = await call(port, "/assets/leak-dir/leak.txt");
  assert.notEqual(res.status, 200, "symlink-dir escape must not be served as 200");
  assert.ok([403, 404].includes(res.status), `expected 403/404, got ${res.status}`);
  assert.doesNotMatch(res.raw, /OUTSIDE_SECRET_MUST_NOT_LEAK/);
});
