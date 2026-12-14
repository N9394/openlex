"use strict";
/**
 * Direct unit tests for packstore.js pack scan + registry boundary.
 * Pins scanPacks, loadRegistry/saveRegistry, installedJurisdictions.
 * No network, no real packs, no Qdrant.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { scanPacks, loadRegistry, saveRegistry, installedJurisdictions } = require("../src/packstore");
const config = require("../src/config");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lvpackstore-test-"));
}

function withTmpUserdata(fn) {
  const dir = tmpDir();
  const packsDir = path.join(dir, "packs");
  fs.mkdirSync(packsDir, { recursive: true });
  const origDirs = config.USERDATA_DIRS;
  config.USERDATA_DIRS = [dir];
  try {
    return fn(dir, packsDir);
  } finally {
    config.USERDATA_DIRS = origDirs;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── scanPacks ────────────────────────────────────────────────────────────────

test("scanPacks: returns empty array when no packs dir", () => {
  withTmpUserdata((dir) => {
    // Remove packs dir
    fs.rmSync(path.join(dir, "packs"), { recursive: true, force: true });
    const packs = scanPacks();
    assert.deepEqual(packs, []);
  });
});

test("scanPacks: returns empty array for empty packs dir", () => {
  withTmpUserdata(() => {
    const packs = scanPacks();
    assert.deepEqual(packs, []);
  });
});

test("scanPacks: discovers .lvpack files with jurisdiction/version parsing", () => {
  withTmpUserdata((dir, packsDir) => {
    fs.writeFileSync(path.join(packsDir, "at-1.2.3.lvpack"), Buffer.from("x"));
    fs.writeFileSync(path.join(packsDir, "us-ca-2.0.lvpack"), Buffer.from("yy"));
    const packs = scanPacks();
    assert.equal(packs.length, 2);
    const at = packs.find((p) => p.filename === "at-1.2.3.lvpack");
    assert.ok(at);
    assert.equal(at.jurisdiction, "AT");
    assert.equal(at.version, "1.2.3");
    assert.equal(at.size_bytes, 1);
    const us = packs.find((p) => p.filename === "us-ca-2.0.lvpack");
    assert.ok(us);
    assert.equal(us.jurisdiction, "US-CA");
    assert.equal(us.version, "2.0");
  });
});

test("scanPacks: ignores non-.lvpack files", () => {
  withTmpUserdata((dir, packsDir) => {
    fs.writeFileSync(path.join(packsDir, "readme.txt"), Buffer.from("x"));
    fs.writeFileSync(path.join(packsDir, "at-1.0.lvpack"), Buffer.from("x"));
    const packs = scanPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].filename, "at-1.0.lvpack");
  });
});

test("scanPacks: dedups by filename across dirs", () => {
  const dir1 = tmpDir();
  const dir2 = tmpDir();
  const packs1 = path.join(dir1, "packs");
  const packs2 = path.join(dir2, "packs");
  fs.mkdirSync(packs1, { recursive: true });
  fs.mkdirSync(packs2, { recursive: true });
  fs.writeFileSync(path.join(packs1, "at-1.0.lvpack"), Buffer.from("x"));
  fs.writeFileSync(path.join(packs2, "at-1.0.lvpack"), Buffer.from("y"));

  const origDirs = config.USERDATA_DIRS;
  config.USERDATA_DIRS = [dir1, dir2];
  try {
    const packs = scanPacks();
    assert.equal(packs.length, 1);
  } finally {
    config.USERDATA_DIRS = origDirs;
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("scanPacks: handles unknown filename pattern", () => {
  withTmpUserdata((dir, packsDir) => {
    fs.writeFileSync(path.join(packsDir, "random.lvpack"), Buffer.from("x"));
    const packs = scanPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].jurisdiction, "?");
    assert.equal(packs[0].version, "?");
  });
});

test("scanPacks: skips missing dirs", () => {
  const origDirs = config.USERDATA_DIRS;
  config.USERDATA_DIRS = ["/nonexistent/path/that/does/not/exist"];
  try {
    const packs = scanPacks();
    assert.deepEqual(packs, []);
  } finally {
    config.USERDATA_DIRS = origDirs;
  }
});

// ── loadRegistry / saveRegistry ──────────────────────────────────────────────

test("loadRegistry: returns { installed: {} } when file missing", () => {
  const tmpPath = path.join(tmpDir(), "registry.json");
  process.env.LEXVAULT_REGISTRY_PATH = tmpPath;
  const reg = loadRegistry();
  assert.deepEqual(reg, { installed: {} });
  delete process.env.LEXVAULT_REGISTRY_PATH;
});

test("saveRegistry + loadRegistry: round-trip via env override", () => {
  const tmpPath = path.join(tmpDir(), "reg.json");
  process.env.LEXVAULT_REGISTRY_PATH = tmpPath;
  const data = { installed: { AT: { version: "1.0", chunk_count: 5, ingested_at: "2026-01-01" } } };
  saveRegistry(data);
  const loaded = loadRegistry();
  assert.deepEqual(loaded, data);
  delete process.env.LEXVAULT_REGISTRY_PATH;
});

test("saveRegistry: creates parent directory if missing", () => {
  const tmpPath = path.join(tmpDir(), "nested", "dir", "reg.json");
  process.env.LEXVAULT_REGISTRY_PATH = tmpPath;
  saveRegistry({ installed: {} });
  assert.ok(fs.existsSync(tmpPath));
  delete process.env.LEXVAULT_REGISTRY_PATH;
});

test("loadRegistry: returns { installed: {} } on malformed JSON", () => {
  const tmpPath = path.join(tmpDir(), "bad.json");
  fs.writeFileSync(tmpPath, "{not json");
  process.env.LEXVAULT_REGISTRY_PATH = tmpPath;
  const reg = loadRegistry();
  assert.deepEqual(reg, { installed: {} });
  delete process.env.LEXVAULT_REGISTRY_PATH;
});

// ── installedJurisdictions ───────────────────────────────────────────────────

test("installedJurisdictions: returns array of { code, ...info }", () => {
  // This reads the real registry. Just verify shape.
  const result = installedJurisdictions();
  assert.ok(Array.isArray(result));
  for (const item of result) {
    assert.ok(typeof item.code === "string");
  }
});
