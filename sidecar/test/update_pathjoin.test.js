"use strict";
/**
 * Containment test for updater artifact filenames (28c9f559d436).
 * The manifest filename is remote input; it must not escape the updates dir.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { safeJoin } = require("../src/update.js");

test("safeJoin keeps legitimate update zip names inside base", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upd-safe-"));
  try {
    const name = "lexvault-word-plugin-mac-0.9.9.zip";
    const out = safeJoin(base, name);
    assert.equal(path.basename(out), name);
    assert.equal(path.dirname(out), path.resolve(base));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("safeJoin rejects traversal and absolute manifest filenames", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upd-safe-"));
  try {
    for (const bad of ["../evil.zip", "..\\evil.zip", "/tmp/evil.zip", "foo/bar.zip", "foo\\bar.zip", "", ".", "..", "a\0b.zip"]) {
      assert.throws(() => safeJoin(base, bad), /unsafe filename/, bad);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
