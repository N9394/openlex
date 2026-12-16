"use strict";
/**
 * Item 144: vault upload must not silently swallow coded parse errors.
 * Fail-before (PR284 branch): a coded UNSUPPORTED parse error is caught and
 * stored as "Content could not be extracted..." with HTTP 201.
 * Pass-after: coded parse errors return HTTP 400 with {error, code, message}
 * and no vault item is created.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");
const http = require("node:http");

function freshRequireVault({ parseImpl, createImpl }) {
  const serverRoot = path.resolve(__dirname, "..");
  const dist = path.join(serverRoot, "dist");
  // Stub modules before requiring the route.
  const prismaResolved = require.resolve("@prisma/client", { paths: [serverRoot] });
  const stubs = new Map([
    [path.join(dist, "services", "docParser.js"), {
      parseDocument: parseImpl,
      PARSE_CODES: Object.freeze(["UNSUPPORTED", "PARSE_FAILED", "EMPTY_TEXT", "FILE_TOO_LARGE"]),
    }],
    [path.join(dist, "middleware", "auth.js"), {
      authenticateToken: (req, _res, next) => { req.user = { userId: "u1" }; next(); },
    }],
    [path.join(dist, "services", "entityLinkService.js"), {
      autoDetectAndLink: async () => {},
    }],
    [prismaResolved, {
      PrismaClient: function () {
        return {
          vaultItem: { create: createImpl || (async (args) => ({ id: "v1", ...args.data, tags: args.data.tags })) },
          $disconnect: async () => {},
        };
      },
    }],
  ]);
  // Purge cached vault route + stubs so each test is isolated.
  for (const k of Object.keys(require.cache)) {
    if (k.includes(path.join("dist", "routes", "vault.js"))) delete require.cache[k];
    if (k.includes("@prisma/client")) delete require.cache[k];
    for (const s of stubs.keys()) { if (k === s) delete require.cache[k]; }
  }
  // Also purge the real dist modules so our stubs win.
  for (const [k, v] of stubs) {
    require.cache[k] = { id: k, filename: k, loaded: true, exports: v };
  }
  // Multer needs a real file on disk; stub it to inject req.file/body.
  const multerKey = require.resolve("multer");
  const realMulter = require(multerKey);
  require.cache[multerKey] = {
    id: multerKey, filename: multerKey, loaded: true,
    exports: function multerStub() {
      return { single: () => (req, _res, next) => {
        req.file = { originalname: "bad.bin", filename: "bad.bin", path: "/tmp/bad.bin", size: 10, mimetype: "application/octet-stream" };
        req.body = { title: "My upload", category: "", tags: "[]", notes: "" };
        next();
      } };
    },
  };
  // multer.diskStorage is accessed in some versions; be safe.
  require.cache[multerKey].exports.diskStorage = realMulter.diskStorage;
  require.cache[multerKey].exports.memoryStorage = realMulter.memoryStorage;

  const mod = require(path.join(dist, "routes", "vault.js"));
  const router = mod.default || mod;
  // restore multer cache for other tests
  delete require.cache[multerKey];
  return router;
}

async function request(router, method, urlPath) {
  const app = express();
  app.use(express.json());
  app.use("/", router);
  // error handler like server
  app.use((err, _req, res, _next) => { res.status(500).json({ error: err.message }); });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
    const body = await res.json();
    return { status: res.status, body };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("vault /upload: coded parse error is NOT silently swallowed into a reference (returns typed 400)", async () => {
  let created = null;
  const err = Object.assign(new Error("Unsupported file format: .bin"), { code: "UNSUPPORTED" });
  const router = freshRequireVault({
    parseImpl: async () => { throw err; },
    createImpl: async (args) => { created = args; return { id: "v1", ...args.data, tags: args.data.tags }; },
  });
  const res = await request(router, "POST", "/upload");
  assert.equal(res.status, 400, `expected typed 400, got ${res.status} body=${JSON.stringify(res.body)}`);
  assert.equal(res.body.code, "UNSUPPORTED");
  assert.match(String(res.body.message || res.body.error || ""), /Unsupported file format/);
  assert.equal(created, null, "must not create a vault item when parse fails with a coded error");
});

test("vault /upload: successful parse still creates vault item (201)", async () => {
  let created = null;
  const router = freshRequireVault({
    parseImpl: async () => "Extracted contract text",
    createImpl: async (args) => { created = args; return { id: "v1", createdAt: new Date().toISOString(), ...args.data, tags: args.data.tags }; },
  });
  const res = await request(router, "POST", "/upload");
  assert.equal(res.status, 201, `got ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(created.data.content, "Extracted contract text");
});
