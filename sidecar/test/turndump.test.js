"use strict";
/**
 * Direct unit tests for turndump.js turn-log durability.
 * Pins logTurn/logTool/estMessages/safeStr/sid/rotateIfNeeded via temp file.
 * No network.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

// Set env before require so FILE points to temp
const tmpFile = path.join(os.tmpdir(), `turndump-test-${Date.now()}.jsonl`);
process.env.LEXVAULT_TURNLOG_PATH = tmpFile;

const { logTurn, logTool, estMessages, FILE, safeStr, sid, rotateIfNeeded, MAX_BYTES } = require("../src/turndump");

function cleanup() {
  try { fs.unlinkSync(tmpFile) } catch {}
  try { fs.unlinkSync(tmpFile + ".1") } catch {}
}

test("FILE respects LEXVAULT_TURNLOG_PATH env var", () => {
  assert.equal(FILE, tmpFile);
});

test("safeStr: coerces null/undefined to empty string", () => {
  assert.equal(safeStr(null), "");
  assert.equal(safeStr(undefined), "");
  assert.equal(safeStr(""), "");
});

test("safeStr: coerces non-strings to string", () => {
  assert.equal(safeStr(42), "42");
  assert.equal(safeStr(true), "true");
});

test("safeStr: passes through strings", () => {
  assert.equal(safeStr("hello"), "hello");
});

test("sid: returns a non-empty string", () => {
  const s = sid();
  assert.equal(typeof s, "string");
  assert.ok(s.length > 0);
});

test("sid: stable within a process", () => {
  const s1 = sid();
  const s2 = sid();
  assert.equal(s1, s2);
});

test("logTurn: appends valid JSONL with expected fields", () => {
  cleanup();
  logTurn({ phase: "analyzing", estTokens: 100, stop: "done" });
  const lines = fs.readFileSync(tmpFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const obj = JSON.parse(lines[0]);
  assert.equal(obj.phase, "analyzing");
  assert.equal(obj.estTokens, 100);
  assert.equal(obj.stop, "done");
  assert.ok(obj.ts);
  assert.ok(obj.sid);
  assert.deepEqual(obj.compacted, []);
});

test("logTurn: handles null/empty input without throwing", () => {
  cleanup();
  logTurn();
  logTurn(null); // swallowed by try/catch (o.phase on null)
  logTurn({});
  const lines = fs.readFileSync(tmpFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const obj = JSON.parse(line);
    assert.ok(obj.ts);
  }
});

test("logTurn: coerces estTokens/latencyMs to integers", () => {
  cleanup();
  logTurn({ estTokens: 100.7, latencyMs: 50.3, reasoningChars: 10.9 });
  const obj = JSON.parse(fs.readFileSync(tmpFile, "utf8").trim());
  assert.equal(obj.estTokens, 100);
  assert.equal(obj.latencyMs, 50);
  assert.equal(obj.reasoningChars, 10);
});

test("logTurn: compacted must be array", () => {
  cleanup();
  logTurn({ compacted: "not-array" });
  const obj = JSON.parse(fs.readFileSync(tmpFile, "utf8").trim());
  assert.deepEqual(obj.compacted, []);
});

test("logTurn: toolArgs stored as safe detail only (item60)", () => {
  cleanup();
  logTurn({ tool: "write_file", toolArgs: { path: "notes/a.md", content: "must not persist" } });
  const obj = JSON.parse(fs.readFileSync(tmpFile, "utf8").trim());
  assert.equal(obj.tool, "write_file");
  assert.deepEqual(obj.toolArgs, { file: "a.md" });
});

test("logTurn: toolArgs null when not object", () => {
  cleanup();
  logTurn({ toolArgs: "string" });
  const obj = JSON.parse(fs.readFileSync(tmpFile, "utf8").trim());
  assert.equal(obj.toolArgs, null);
});

test("logTool: appends valid JSONL with type=tool", () => {
  cleanup();
  // Item 35: args carries only activity.toolDetail's safe form — the
  // query (whitelisted, clipped) stays, everything else (content) drops.
  logTool("search_law", { query: "test", content: "must not persist" });
  const lines = fs.readFileSync(tmpFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const obj = JSON.parse(lines[0]);
  assert.equal(obj.type, "tool");
  assert.equal(obj.tool, "search_law");
  assert.deepEqual(obj.args, { query: "test" });
});

test("logTool: handles null args", () => {
  cleanup();
  logTool("noop", null);
  const obj = JSON.parse(fs.readFileSync(tmpFile, "utf8").trim());
  assert.deepEqual(obj.args, {});
});

test("estMessages: sums token estimates", () => {
  const msgs = [{ content: "hello world" }, { content: "foo bar baz" }];
  const result = estMessages(msgs);
  assert.equal(typeof result, "number");
  assert.ok(result >= 0);
});

test("estMessages: handles null/empty", () => {
  assert.equal(estMessages(null), 0);
  assert.equal(estMessages([]), 0);
  assert.equal(estMessages(undefined), 0);
});

test("rotateIfNeeded: rotates when file exceeds MAX_BYTES", () => {
  cleanup();
  // Write a file larger than MAX_BYTES
  const big = Buffer.alloc(MAX_BYTES + 100, "x");
  fs.writeFileSync(tmpFile, big);
  assert.ok(fs.statSync(tmpFile).size > MAX_BYTES);
  rotateIfNeeded();
  // Original should be renamed to .1
  assert.ok(fs.existsSync(tmpFile + ".1"), "rotated file should exist");
  // Original should be gone (renamed)
  assert.ok(!fs.existsSync(tmpFile), "original should be renamed");
});

test("rotateIfNeeded: no-op when file small", () => {
  cleanup();
  fs.writeFileSync(tmpFile, "small");
  rotateIfNeeded();
  assert.ok(fs.existsSync(tmpFile), "file should still exist");
  assert.ok(!fs.existsSync(tmpFile + ".1"), "no rotation");
});

test("rotateIfNeeded: no-op when file missing", () => {
  cleanup();
  // Should not throw
  rotateIfNeeded();
  assert.ok(!fs.existsSync(tmpFile));
});

test("MAX_BYTES is 1MB", () => {
  assert.equal(MAX_BYTES, 1024 * 1024);
});

// Cleanup
test.after(() => cleanup());
