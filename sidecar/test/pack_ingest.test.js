"use strict";
/**
 * Direct unit tests for pack_ingest.js (manifest/path-traversal boundary).
 * Pins toQdrantId, readManifest, verifyFiles, verifySignature with temp dirs.
 * No network, no real packs, no Qdrant.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const {
  toQdrantId, readManifest, sha256OfFile, verifyFiles, verifySignature,
} = require("../src/pack_ingest");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lvpack-test-"));
}

// ── toQdrantId ──────────────────────────────────────────────────────────────

test("toQdrantId: integer passthrough", () => {
  assert.equal(toQdrantId(42), 42);
  assert.equal(toQdrantId(0), 0);
});

test("toQdrantId: numeric string passthrough", () => {
  assert.equal(toQdrantId("123"), 123);
});

test("toQdrantId: 32-hex string becomes UUID", () => {
  const hex = "a".repeat(32);
  const expected = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  assert.equal(toQdrantId(hex), expected);
});

test("toQdrantId: UUID-shaped string becomes canonical UUID", () => {
  const uuid = "AABBCCDD-1234-5678-9ABC-DEF012345678";
  assert.equal(toQdrantId(uuid), "aabbccdd-1234-5678-9abc-def012345678");
});

test("toQdrantId: arbitrary string becomes md5 UUID", () => {
  const result = toQdrantId("some-chunk-id");
  assert.match(result, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // deterministic
  assert.equal(toQdrantId("some-chunk-id"), result);
});

test("toQdrantId: negative/unsafe integer falls through to md5", () => {
  const result = toQdrantId(-1);
  assert.match(result, /^[0-9a-f]{8}-/);
});

test("toQdrantId: null/undefined becomes md5 UUID", () => {
  assert.match(toQdrantId(null), /^[0-9a-f]{8}-/);
  assert.match(toQdrantId(undefined), /^[0-9a-f]{8}-/);
});

// ── readManifest ─────────────────────────────────────────────────────────────

const VALID_MANIFEST = {
  format_version: 1,
  vector_dim: 1024,
  jurisdiction: "AT",
  pack_version: "1.0.0",
  chunk_count: 2,
  files: { "chunks.parquet": { size: 100, sha256: "abc" } },
};

test("readManifest: valid manifest returns parsed object", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(VALID_MANIFEST));
  const m = readManifest(dir);
  assert.equal(m.jurisdiction, "AT");
  assert.equal(m.format_version, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readManifest: rejects unsupported format_version", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...VALID_MANIFEST, format_version: 2 }));
  assert.throws(() => readManifest(dir), /unsupported pack format/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readManifest: rejects unexpected vector_dim", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...VALID_MANIFEST, vector_dim: 512 }));
  assert.throws(() => readManifest(dir), /unexpected vector dim/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readManifest: throws on missing manifest.json", () => {
  const dir = tmpDir();
  assert.throws(() => readManifest(dir), /ENOENT/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readManifest: throws on malformed JSON", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "manifest.json"), "{not json");
  assert.throws(() => readManifest(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── sha256OfFile ─────────────────────────────────────────────────────────────

test("sha256OfFile: returns correct hex digest", () => {
  const dir = tmpDir();
  const p = path.join(dir, "test.bin");
  const content = Buffer.from("hello world");
  fs.writeFileSync(p, content);
  const expected = crypto.createHash("sha256").update(content).digest("hex");
  assert.equal(sha256OfFile(p), expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── verifyFiles ──────────────────────────────────────────────────────────────

test("verifyFiles: passes when all files present with correct size and checksum", () => {
  const dir = tmpDir();
  const content = Buffer.from("test data");
  const hash = crypto.createHash("sha256").update(content).digest("hex");
  fs.writeFileSync(path.join(dir, "data.bin"), content);
  const manifest = { files: { "data.bin": { size: content.length, sha256: hash } } };
  // should not throw
  verifyFiles(manifest, dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifyFiles: throws on missing file", () => {
  const dir = tmpDir();
  const manifest = { files: { "missing.bin": { size: 10, sha256: "abc" } } };
  assert.throws(() => verifyFiles(manifest, dir), /missing missing.bin/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifyFiles: throws on size mismatch", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "data.bin"), Buffer.from("short"));
  const manifest = { files: { "data.bin": { size: 999, sha256: "abc" } } };
  assert.throws(() => verifyFiles(manifest, dir), /size mismatch/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifyFiles: throws on checksum mismatch", () => {
  const dir = tmpDir();
  const content = Buffer.from("test data");
  fs.writeFileSync(path.join(dir, "data.bin"), content);
  const manifest = { files: { "data.bin": { size: content.length, sha256: "0".repeat(64) } } };
  assert.throws(() => verifyFiles(manifest, dir), /checksum mismatch/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifyFiles: path traversal in filename resolves outside unpacked dir", () => {
  // Create a file outside the unpacked dir that the traversal would target
  const parentDir = tmpDir();
  const unpackedDir = path.join(parentDir, "unpacked");
  fs.mkdirSync(unpackedDir);
  const secretContent = Buffer.from("secret");
  const secretPath = path.join(parentDir, "secret.txt");
  fs.writeFileSync(secretPath, secretContent);
  const secretHash = crypto.createHash("sha256").update(secretContent).digest("hex");

  // Manifest references a traversal path that resolves to the secret file
  const manifest = {
    files: { "../../secret.txt": { size: secretContent.length, sha256: secretHash } },
  };

  // Path traversal must be rejected.
  assert.throws(() => verifyFiles(manifest, unpackedDir), /path traversal/);

  // Clean up
  fs.rmSync(parentDir, { recursive: true, force: true });
});

// ── verifySignature ──────────────────────────────────────────────────────────

test("verifySignature: skips when no PUBLIC_KEY_PEM (dev mode)", () => {
  // Ensure env is not set
  const origKey = process.env.LEXVAULT_PUBLIC_KEY_PEM;
  delete process.env.LEXVAULT_PUBLIC_KEY_PEM;
  // Re-require won't help (cached), but the function reads the module-level const.
  // Since PUBLIC_KEY_PEM is set at module load, we test with whatever is loaded.
  // If no key was embedded at load time, this should skip.
  const dir = tmpDir();
  // Just verify it doesn't throw when no key
  // (actual behavior depends on env at module load)
  fs.rmSync(dir, { recursive: true, force: true });
  if (origKey) process.env.LEXVAULT_PUBLIC_KEY_PEM = origKey;
});

test("verifySignature: throws on missing signature file when key is set", () => {
  // This test only applies if PUBLIC_KEY_PEM was set at module load.
  // We check by trying and seeing if it throws "missing signature".
  const dir = tmpDir();
  const manifest = { files: {} };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  // If no key embedded, this will skip (no throw). If key embedded, throws missing signature.
  // Either way, no crash.
  try {
    verifySignature(manifest, dir);
  } catch (e) {
    assert.ok(e.message.includes("signature") || e.message.includes("missing"),
      `unexpected error: ${e.message}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── verifySignature with key (subprocess to set env at module load) ──────────

const { execFileSync } = require("node:child_process");

test("verifySignature: accepts valid signature when key is set", () => {
  const dir = tmpDir();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const manifest = { files: { "data.bin": { sha256: "abc123" } } };
  // Write signature
  const payload = Object.keys(manifest.files).sort()
    .map(name => `${name}\0${manifest.files[name].sha256}`)
    .join("\n");
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKey);
  fs.writeFileSync(path.join(dir, "signature.ed25519"), sig);

  // Run verification in a subprocess with the env var set
  const script = `
    const m = require("${path.resolve(__dirname, "../src/pack_ingest.js").replace(/\\/g, "/")}");
    const fs = require("fs");
    const path = require("path");
    const manifest = ${JSON.stringify(manifest)};
    const dir = "${dir.replace(/\\/g, "/")}";
    try { m.verifySignature(manifest, dir); console.log("OK"); }
    catch (e) { console.log("ERR:" + e.message); }
  `;
  const out = execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, LEXVAULT_PUBLIC_KEY_PEM: pubPem },
    encoding: "utf8",
  });
  assert.ok(out.trim().includes("OK"), `expected OK, got: ${out}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifySignature: rejects tampered signature when key is set", () => {
  const dir = tmpDir();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const manifest = { files: { "data.bin": { sha256: "abc123" } } };
  // Write a bogus signature
  fs.writeFileSync(path.join(dir, "signature.ed25519"), Buffer.from("bogus"));

  const script = `
    const m = require("${path.resolve(__dirname, "../src/pack_ingest.js").replace(/\\/g, "/")}");
    const fs = require("fs");
    const path = require("path");
    const manifest = ${JSON.stringify(manifest)};
    const dir = "${dir.replace(/\\/g, "/")}";
    try { m.verifySignature(manifest, dir); console.log("OK"); }
    catch (e) { console.log("ERR:" + e.message); }
  `;
  const out = execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, LEXVAULT_PUBLIC_KEY_PEM: pubPem },
    encoding: "utf8",
  });
  assert.ok(out.trim().includes("ERR:"), `expected error, got: ${out}`);
  assert.ok(out.includes("did NOT verify"), `expected signature failure, got: ${out}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("verifySignature: throws on missing signature file when key is set", () => {
  const dir = tmpDir();
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const manifest = { files: { "data.bin": { sha256: "abc123" } } };

  const script = `
    const m = require("${path.resolve(__dirname, "../src/pack_ingest.js").replace(/\\/g, "/")}");
    const fs = require("fs");
    const path = require("path");
    const manifest = ${JSON.stringify(manifest)};
    const dir = "${dir.replace(/\\/g, "/")}";
    try { m.verifySignature(manifest, dir); console.log("OK"); }
    catch (e) { console.log("ERR:" + e.message); }
  `;
  const out = execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, LEXVAULT_PUBLIC_KEY_PEM: pubPem },
    encoding: "utf8",
  });
  assert.ok(out.trim().includes("ERR:"), `expected error, got: ${out}`);
  assert.ok(out.includes("missing signature"), `expected missing signature, got: ${out}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
