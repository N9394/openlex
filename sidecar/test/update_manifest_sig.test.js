"use strict"
/**
 * Signed update-manifest verification (df8b116ce6fc, slice 1): when the
 * license-server manifest carries an Ed25519 `signature`, the updater must
 * verify it against the configured public key
 * (OPENLEX_UPDATE_PUBLIC_KEY_PEM, alias LEXVAULT_UPDATE_PUBLIC_KEY_PEM)
 * before trusting version/filename/sha256. A present-but-invalid or
 * present-but-unverifiable signature refuses. An absent signature is the
 * transitional path (server does not sign yet): proceed, sha256 gate still
 * applies downstream. Canonical signed payload (pinned here so a server
 * signer can be implemented compatibly):
 *
 *   "openlex-update-manifest-v1\n" + JSON.stringify({filename, sha256,
 *   size_bytes, version}) with missing fields as null, keys in that order.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "upd-manifest-sig-"));
process.env.LEXVAULT_DATA_DIR = dataDir;
process.env.LEXVAULT_LICENSE_URL = "https://127.0.0.1:9";
delete process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM;
delete process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM;

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const { publicKey: otherPublicKey, privateKey: otherPrivateKey } = crypto.generateKeyPairSync("ed25519");
const PUB_PEM = publicKey.export({ type: "spki", format: "pem" });
const OTHER_PUB_PEM = otherPublicKey.export({ type: "spki", format: "pem" });

const BASE_MANIFEST = {
  version: "999.0.0",
  filename: "openlex-update.zip",
  sha256: "a".repeat(64),
  size_bytes: 12345,
  notes: "test update",
};

function canonicalPayload(m) {
  return (
    "openlex-update-manifest-v1\n" +
    JSON.stringify({
      filename: m.filename ?? null,
      sha256: m.sha256 ?? null,
      size_bytes: m.size_bytes ?? null,
      version: m.version ?? null,
    })
  );
}

function sign(manifest, key = privateKey) {
  const sig = crypto.sign(null, Buffer.from(canonicalPayload(manifest), "utf8"), key);
  return { ...manifest, signature: sig.toString("base64") };
}

// ── stub downloads + license before requiring update.js ────────────────────
let nextManifest = null;
let downloadCalls = 0;
const downloadsPath = require.resolve(path.join(__dirname, "..", "src", "downloads.js"));
require.cache[downloadsPath] = {
  exports: {
    fetchJson: async () => nextManifest,
    downloadFile: async () => {
      downloadCalls += 1;
    },
  },
};
const licensePath = require.resolve(path.join(__dirname, "..", "src", "license.js"));
require.cache[licensePath] = { exports: { loadToken: () => "test-token" } };

const update = require(path.join(__dirname, "..", "src", "update.js"));

function setKeyEnv(pem) {
  delete process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM;
  delete process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM;
  if (pem) process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM = pem;
}

async function checkWith(manifest) {
  nextManifest = manifest;
  const u = new update.Updater({ onEvent: () => {} });
  return u.check({ silent: true });
}

test("helper exported: verifyManifestSignature / assertManifestTrusted exist", () => {
  assert.equal(typeof update.verifyManifestSignature, "function");
  assert.equal(typeof update.assertManifestTrusted, "function");
  assert.equal(typeof update.manifestSignaturePayload, "function");
});

test("canonical payload format is pinned", () => {
  assert.equal(
    update.manifestSignaturePayload(BASE_MANIFEST),
    'openlex-update-manifest-v1\n{"filename":"openlex-update.zip","sha256":"' +
      "a".repeat(64) +
      '","size_bytes":12345,"version":"999.0.0"}',
  );
});

test("valid signature verifies", () => {
  setKeyEnv(PUB_PEM);
  assert.equal(update.verifyManifestSignature(sign(BASE_MANIFEST)), "valid");
});

test("tampered sha256 after signing does not verify", () => {
  setKeyEnv(PUB_PEM);
  const signed = sign(BASE_MANIFEST);
  assert.equal(update.verifyManifestSignature({ ...signed, sha256: "b".repeat(64) }), "invalid");
});

test("wrong-key signature does not verify", () => {
  setKeyEnv(PUB_PEM);
  assert.equal(update.verifyManifestSignature(sign(BASE_MANIFEST, otherPrivateKey)), "invalid");
});

test("signature present but no key configured is unverifiable and refused", () => {
  setKeyEnv(null);
  const signed = sign(BASE_MANIFEST);
  assert.equal(update.verifyManifestSignature(signed), "unverifiable");
  assert.throws(() => update.assertManifestTrusted(signed), /no public key is configured/);
});

test("absent signature is the transitional path", () => {
  setKeyEnv(null);
  assert.equal(update.verifyManifestSignature({ ...BASE_MANIFEST }), "absent");
  assert.equal(update.assertManifestTrusted({ ...BASE_MANIFEST }), "absent");
});

test("check(): valid signed manifest is admitted", async () => {
  setKeyEnv(PUB_PEM);
  const r = await checkWith(sign(BASE_MANIFEST));
  assert.equal(r.status, "available");
});

test("check(): tampered signed manifest is refused (error, not available)", async () => {
  setKeyEnv(PUB_PEM);
  const tampered = { ...sign(BASE_MANIFEST), sha256: "b".repeat(64) };
  const r = await checkWith(tampered);
  assert.equal(r.status, "error");
});

test("check(): wrong-key signed manifest is refused", async () => {
  setKeyEnv(OTHER_PUB_PEM);
  const r = await checkWith(sign(BASE_MANIFEST, privateKey));
  assert.equal(r.status, "error");
});

test("check(): signed manifest with no key configured is refused", async () => {
  setKeyEnv(null);
  const r = await checkWith(sign(BASE_MANIFEST));
  assert.equal(r.status, "error");
});

test("check(): unsigned manifest still admitted (transitional, server not signing yet)", async () => {
  setKeyEnv(null);
  const r = await checkWith({ ...BASE_MANIFEST });
  assert.equal(r.status, "available");
});

test("check(): legacy LEXVAULT_UPDATE_PUBLIC_KEY_PEM alias key is honoured", async () => {
  delete process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM;
  process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM = PUB_PEM;
  try {
    const r = await checkWith(sign(BASE_MANIFEST));
    assert.equal(r.status, "available");
  } finally {
    delete process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM;
  }
});

test("download(): bad signature refuses before any download", async () => {
  setKeyEnv(PUB_PEM);
  downloadCalls = 0;
  nextManifest = { ...sign(BASE_MANIFEST), filename: "evil.zip" };
  const u = new update.Updater({ onEvent: () => {} });
  await assert.rejects(() => u.download(), /signature did NOT verify/);
  assert.equal(downloadCalls, 0);
});

test("null manifest is invalid, not absent", () => {
  setKeyEnv(PUB_PEM);
  assert.equal(update.verifyManifestSignature(null), "invalid");
  assert.throws(() => update.assertManifestTrusted(null), /signature did NOT verify/);
});

test("malformed configured key is unverifiable and refused", () => {
  setKeyEnv("not a pem");
  const signed = sign(BASE_MANIFEST);
  assert.equal(update.verifyManifestSignature(signed), "unverifiable");
  assert.throws(() => update.assertManifestTrusted(signed), /no public key is configured or the configured key is invalid/);
});

test("garbage base64 signature is invalid", () => {
  setKeyEnv(PUB_PEM);
  assert.equal(update.verifyManifestSignature({ ...BASE_MANIFEST, signature: "!!!" }), "invalid");
});

test("empty signature string counts as absent (transitional pin)", () => {
  setKeyEnv(PUB_PEM);
  assert.equal(update.verifyManifestSignature({ ...BASE_MANIFEST, signature: "" }), "absent");
});

test("both env keys set: LEXVAULT_* wins (config.js convention)", () => {
  // LEXVAULT holds the WRONG key, OPENLEX the right one -> invalid.
  process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM = OTHER_PUB_PEM;
  process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM = PUB_PEM;
  try {
    assert.equal(update.verifyManifestSignature(sign(BASE_MANIFEST)), "invalid");
    // LEXVAULT holds the right key -> valid despite OPENLEX wrong key.
    process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM = PUB_PEM;
    process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM = OTHER_PUB_PEM;
    assert.equal(update.verifyManifestSignature(sign(BASE_MANIFEST)), "valid");
  } finally {
    delete process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM;
    delete process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM;
  }
});

test("download(): valid signature proceeds to download", async () => {
  setKeyEnv(PUB_PEM);
  downloadCalls = 0;
  nextManifest = sign({ ...BASE_MANIFEST, filename: "download-ok.zip" });
  const u = new update.Updater({ onEvent: () => {} });
  const artifact = await u.download();
  assert.equal(downloadCalls, 1);
  assert.ok(String(artifact).endsWith("download-ok.zip"));
});

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});
