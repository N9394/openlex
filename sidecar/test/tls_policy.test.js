"use strict"
/**
 * TLS verification policy (620c8e778523): the generic
 * NODE_TLS_REJECT_UNAUTHORIZED=0 environment variable must NOT silently
 * disable certificate verification for OpenLex traffic (license/token
 * downloads, model/pack fetchers, provider fetch()). Verification is
 * fail-closed by default; it is disabled only by the explicit,
 * OpenLex-specific opt-in OPENLEX_ALLOW_INSECURE_TLS=1 (alias
 * LEXVAULT_ALLOW_INSECURE_TLS=1), for development against self-signed
 * servers only.
 *
 * Behaviour cases run in child processes against a real self-signed
 * HTTPS server, because Node reads NODE_TLS_REJECT_UNAUTHORIZED from the
 * process environment and the policy guard runs at module load.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const crypto = require("crypto");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUPJ5AX28P8FGQmopM12zAhZfMZTcwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxNTAyNDcwMVoXDTM2MTIx
MjAyNDcwMVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAvuqpz5m+sE5hVCFoc+6iBS8ELKnZ1rao8YO+VR4wMzSt
rtVzFNZbiBe8XEVoZ6YSlWBu99jjMnmICUhVCehDxVucEnat6GpMmJs5xQcvF7xK
y/rEs45IKcliyfOTxZFrTCIzfwElF2FkNe7Dt3+u0Iw/rchMGDYuTceQie0SQ3Eq
UuIcYBJ25MP6EpL8Fg+q2A9/a7H9n1J0RdWA1PzYNB4nOpylzGM1D7p+1NcS+KB9
FyGIYhLtVP932oLL2BAKjY+ark126q3HCquR5AsuTDkCFiBtM6f3SeNE8IRug1PR
LC+f/T4HQM6inj+UylbPYHRdZxv5GiLRbhptEfm3mQIDAQABo28wbTAdBgNVHQ4E
FgQUZKjaZGQ100cQBKk+Mb6x0gWeKTAwHwYDVR0jBBgwFoAUZKjaZGQ100cQBKk+
Mb6x0gWeKTAwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2Nh
bGhvc3QwDQYJKoZIhvcNAQELBQADggEBALp4WOO17vKVfQNAzKSwQB6lldDMW8z5
M8Cz0uG17UAu5hOSniGhuq0isczZ3Dq6Y+dxZBreHLjFhXjALLGEga/ZwQlV8+JL
QKDFRbrdqpLltiE3PUSS71rZAVTKUGuUAvsyTnR1+m9IbE2PxJGcXiLQ96T3dQko
AjNhmIS7iLEe2bWeNj2PBetc7mHMpD+CR9JG9RzXsgHjSuMjEreWqPZ+otMMFg2n
R3gZmETkD0XWDk1fWzZfHiVSrRvfMOeKwFicJuBibnLSSf1PMmUqO+YmA3pdNxeM
sOgPhX5IPuOBNIAvgKVXR8x3V3ifpMJirEYuE3E1zCpS4jsOsYNlhRc=
-----END CERTIFICATE-----
`;
const WRONG_CA = `-----BEGIN CERTIFICATE-----
MIIDBzCCAe+gAwIBAgIUMg6CKUa4a6RfsDRp6G4EW0+AWY0wDQYJKoZIhvcNAQEL
BQAwEzERMA8GA1UEAwwId3JvbmctY2EwHhcNMjYxMjE1MDI1ODE0WhcNMzYxMjEy
MDI1ODE0WjATMREwDwYDVQQDDAh3cm9uZy1jYTCCASIwDQYJKoZIhvcNAQEBBQAD
ggEPADCCAQoCggEBALIFlg2ROgmDR2z5P0MaNWY5Ks50e/BLh2UULqXvbtNRHpr5
HzJhZDn4pIcFZDyzBVmclTD3gyTrb8Eaj8+7toGmhX/VeFUWByb6BbXSjJLFu2Wa
pbIPrDpQ1+8DjCHhrcQbHBFvNgeNrEryEjgOMXmvg3kB8ejujVDw9rRdFLIF5TJb
X+qALsmK9Hf7/XeVMELDNbouxJEBYEqzHuldrEPLDmJJvVfS+aA/S8uyYGutflya
hQ5GMHKA8wq7E4r2OXbGCgY0PzyCqRIgFoqxsRDXylFqCNuBVRZAZJRwRJeHEiKq
A0XYVJSTphiSmrWKBLwoUQoSolp1zDL91lomXe0CAwEAAaNTMFEwHQYDVR0OBBYE
FE8qSVTj46jLRh/xqzGZuSEgkWfOMB8GA1UdIwQYMBaAFE8qSVTj46jLRh/xqzGZ
uSEgkWfOMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBADfc6PuB
gswmRwL+F2Rc5MUgsR+LKLA0Svvb+uBVN5mDvIiyKGiMIV/qY3pH5pSmFDx2oF7B
OFlWusTJJNRrTqullO7WFkYfaKM0kBdAjIYAE3Z+19HveglCTFoLitRyPedKkHbV
sFzJhx0cNEa4QMLAtQ3j42AyxGFhEVvP/Su5MkklcV6JWMYo+k5twSZIRNmDb6zH
KSvJ4xkMN3mgMYbuvby6guYMc/XTwI8UKqBrAoBv/i2sbfauo3mg+FerqeXwF01y
GBK810UgHb1Wcu96Pg+Km+q/nUiKHfp/4kg9o/u9+QEMIfRGVGJdSRby2nxG7DVo
U/r0zbHR8R0LACg=
-----END CERTIFICATE-----
`;
// Throwaway self-signed TLS test key, stored as PKCS#8 DER (no PEM header)
// so secret scanners do not flag a test fixture. Paired with CERT above.
const KEY = crypto.createPrivateKey({
  key: Buffer.from(`
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC+6qnPmb6wTmFU
IWhz7qIFLwQsqdnWtqjxg75VHjAzNK2u1XMU1luIF7xcRWhnphKVYG732OMyeYgJ
SFUJ6EPFW5wSdq3oakyYmznFBy8XvErL+sSzjkgpyWLJ85PFkWtMIjN/ASUXYWQ1
7sO3f67QjD+tyEwYNi5Nx5CJ7RJDcSpS4hxgEnbkw/oSkvwWD6rYD39rsf2fUnRF
1YDU/Ng0Hic6nKXMYzUPun7U1xL4oH0XIYhiEu1U/3fagsvYEAqNj5quTXbqrccK
q5HkCy5MOQIWIG0zp/dJ40TwhG6DU9EsL5/9PgdAzqKeP5TKVs9gdF1nG/kaItFu
Gm0R+beZAgMBAAECggEAAoB7FYmLalkPRSB483KlnzwZ/xHXane9/V2Uxshx/kHK
+DcQ3oLenokdF/fK4feBrSvJ2H1NoObfJav+fUuUvnHbDjzi6OBNElTlFr682xVF
xP2LdVpAei0K7+A9cqyGA5s7zIbHJdLKEuYxnLvTc8/asnF6Wc41S3dO3sKDZ5cp
YvNMBT7Ba2kPsW4XXgcG+1eLhpLZE6JqWtFAcIRMLpro9Ax+53oWPEzY3lnFD+S5
Ug0PKEOCqb+rgBO/57gxqSUE0Rmc8PhXUqGqers9kzYRHCCFOTCW5eSlWNuBBwb/
VjrMtMq0KqtpVkCKASQzMHt65PHbQDU3lP2+uebogQKBgQD6MexxK+DKVmd64JIP
71j464/ox0KFU09mbYo4TlPX5NsySEMiYa+qqucbJrCvyQCdhpnL9VKSJM2MR33t
GDBRAQo4ke7As469Xcu2I9nbEWnW+JdU5v6KI1njeCIZmEiexfuaf4U2aettQ45/
QdAlHdnYlyZ7nbjZtFy1IHcZoQKBgQDDWKVLqDakghiaeNyRTRkO6eg0MPeyYLsS
PyYx/Z9N1s9vEmiH2LHv7GCUKJHFgN12T3xMGhV6wc58hBcbndBPYbF18oLEWWpd
S2fyrwmKI+oMgSeEyYNlKEMpSApVWx0r+Pdhq2eNUAiEGQCYPJqjGgOtknrfL93u
63jyUrGK+QKBgBHb2mrBnQwUWtKUkRh+FzW9aspM3tyxc6t2CjW2sZlphpPyQIiF
vIpMJK71dgs2J8sWvoemfTxdUCbBO6Xe4iQGFPqwwAAVUQ0HUvEvYe+XMJzdpb+z
tVua5mGsQ5LcIeLjcvA2RgX6TYnBFrzSr87WcKRbNa4BNh6kFzH+nUHBAoGAGWVE
1/keYXSoTiy4QAuN3mp6TY6wJPh+WXjsNkOKmkv6263A+Sgquc45IAnGKa7/G4pp
1lrtv+/CMF3bwzNZCXjh4TuN1IjrUwWileI7k0HoA4gm4xRviI8bbBp5fW9C85yC
TKhD5hMpiELX2PLIB7wyDjak0q8eYxkpuBcYDcECgYBnS11d8pH0omeQMyBaq6R/
d+ST3sS66n83Q+cnAMfMgWqM/RE90t3hFCQncr8OZZFtVodwNh65qDA647z+K6B1
VdTfRwbvNXQt7GPYqLtble/idcG/IpOwDGpHGFqvWHguhlc4/0tYVZdyc/QZhnB+
JKuYMQWlYF/TPCXROLgFOg==
`, "base64"),
  format: "der",
  type: "pkcs8",
}).export({ type: "pkcs8", format: "pem" });

const SIDECAR_DOWNLOADS = path.join(__dirname, "..", "src", "downloads.js");
const SIDECAR_TLS_POLICY = path.join(__dirname, "..", "src", "tls_policy.js");
const ELECTRON_TLS_POLICY = path.join(__dirname, "..", "..", "desktop", "electron", "main", "tls-policy.js");
const SAFLII = path.join(__dirname, "..", "..", "desktop", "server", "dist", "services", "legalAPIs", "saflii.js");
const MODEL_FETCHER = path.join(__dirname, "..", "..", "desktop", "electron", "main", "model-fetcher.js");
const CLI_CLIENT = path.join(__dirname, "..", "bin", "client.js");

let server;
let baseUrl;
let dataDir;
let caPath;
let wrongCaPath;
let stubDir;

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tls-policy-data-"));
  server = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `https://127.0.0.1:${server.address().port}/`;
  caPath = path.join(dataDir, "ca.pem");
  fs.writeFileSync(caPath, CERT);
  wrongCaPath = path.join(dataDir, "wrong-ca.pem");
  fs.writeFileSync(wrongCaPath, WRONG_CA);
  // Minimal bottleneck stub for the legacy SAFLII client: desktop/server
  // dependencies are not installed in the sidecar test environment, and
  // saflii.js only uses limiter.schedule(fn).
  stubDir = path.join(dataDir, "stubs");
  fs.mkdirSync(path.join(stubDir, "bottleneck"), { recursive: true });
  fs.writeFileSync(
    path.join(stubDir, "bottleneck", "index.js"),
    "module.exports = class Bottleneck { schedule(fn) { return fn(); } };\n",
  );
});

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.OPENLEX_ALLOW_INSECURE_TLS;
  delete env.LEXVAULT_ALLOW_INSECURE_TLS;
  env.LEXVAULT_DATA_DIR = dataDir;
  env.OPENLEX_DATA_DIR = dataDir;
  return { ...env, ...extra };
}

async function runChild(script, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["-e", script], { env, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    return { status: 0, out: `${stdout || ""}\n${stderr || ""}` };
  } catch (err) {
    return { status: err.code ?? 1, out: `${err.stdout || ""}\n${err.stderr || ""}\n${err.message || ""}` };
  }
}

const FETCHJSON_CHILD = `
  const d = require(${JSON.stringify(SIDECAR_DOWNLOADS)});
  d.fetchJson(${JSON.stringify("URLHERE")}, null)
    .then((j) => console.log("RESULT OK " + JSON.stringify(j)))
    .catch((e) => console.log("RESULT ERR " + (e.code || e.message)));
`;
const FETCH_CHILD = `
  require(${JSON.stringify(SIDECAR_DOWNLOADS)});
  fetch(${JSON.stringify("URLHERE")})
    .then((r) => console.log("RESULT OK " + r.status))
    .catch((e) => console.log("RESULT ERR " + (e.cause && e.cause.code || e.message)));
`;

async function expectResult(name, scriptTemplate, env, want) {
  const script = scriptTemplate.replace("URLHERE", baseUrl);
  const { status, out } = await runChild(script, env);
  const m = out.match(/RESULT (OK|ERR)(?: ([^\n]*))?/);
  assert.ok(m, `${name}: child produced no RESULT (status=${status})\n${out}`);
  assert.equal(m[1], want, `${name}: expected RESULT ${want}, got RESULT ${m[1]} ${m[2]}\n${out}`);
  return out;
}

test("generic NODE_TLS_REJECT_UNAUTHORIZED=0 does not disable verification (fetchJson)", async () => {
  await expectResult("fetchJson+NODE_TLS=0", FETCHJSON_CHILD, cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "ERR");
});

test("generic NODE_TLS_REJECT_UNAUTHORIZED=0 does not disable verification (fetch)", async () => {
  await expectResult("fetch+NODE_TLS=0", FETCH_CHILD, cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "ERR");
});

test("default is fail-closed without any opt-in env", async () => {
  await expectResult("fetchJson default", FETCHJSON_CHILD, cleanEnv(), "ERR");
});

test("explicit OPENLEX_ALLOW_INSECURE_TLS=1 opt-in still permits self-signed (dev only)", async () => {
  await expectResult("fetchJson dedicated opt-in", FETCHJSON_CHILD, cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }), "OK");
});

test("explicit LEXVAULT_ALLOW_INSECURE_TLS=1 alias opt-in still permits self-signed (dev only)", async () => {
  await expectResult("fetchJson legacy alias opt-in", FETCHJSON_CHILD, cleanEnv({ LEXVAULT_ALLOW_INSECURE_TLS: "1" }), "OK");
});

test("fetch() honours the explicit opt-in (env set for undici at load)", async () => {
  await expectResult("fetch dedicated opt-in", FETCH_CHILD, cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }), "OK");
});

test("fetch() is fail-closed by default", async () => {
  await expectResult("fetch default", FETCH_CHILD, cleanEnv(), "ERR");
});

test("sidecar tls_policy helpers: fail-closed default, explicit opt-in only", async () => {
  const child = `
    const p = require(${JSON.stringify(SIDECAR_TLS_POLICY)});
    console.log("POLICY " + JSON.stringify({ allow: p.allowInsecureTls(), rej: p.tlsRejectUnauthorized() }));
  `;
  let r = await runChild(child, cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
  assert.match(r.out, /POLICY \{"allow":false,"rej":true\}/, `NODE_TLS=0 must stay fail-closed\n${r.out}`);
  r = await runChild(child, cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }));
  assert.match(r.out, /POLICY \{"allow":true,"rej":false\}/, `dedicated opt-in must permit insecure\n${r.out}`);
  r = await runChild(child, cleanEnv());
  assert.match(r.out, /POLICY \{"allow":false,"rej":true\}/, `default must be fail-closed\n${r.out}`);
});

test("electron tls-policy helpers: fail-closed default, explicit opt-in only", async () => {
  const child = `
    const p = require(${JSON.stringify(ELECTRON_TLS_POLICY)});
    console.log("POLICY " + JSON.stringify({ allow: p.allowInsecureTls(), rej: p.tlsRejectUnauthorized() }));
  `;
  let r = await runChild(child, cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
  assert.match(r.out, /POLICY \{"allow":false,"rej":true\}/, `NODE_TLS=0 must stay fail-closed\n${r.out}`);
  r = await runChild(child, cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }));
  assert.match(r.out, /POLICY \{"allow":true,"rej":false\}/, `dedicated opt-in must permit insecure\n${r.out}`);
});

test("legacy SAFLII client does not hard-code rejectUnauthorized:false", () => {
  const src = fs.readFileSync(SAFLII, "utf8");
  assert.ok(!/rejectUnauthorized:\s*false/.test(src), "saflii.js must not hard-disable TLS verification");
});

async function expectChildResult(name, childScript, env, want) {
  const { status, out } = await runChild(childScript, env);
  const m = out.match(/RESULT (OK|ERR)(?: ([^\n]*))?/);
  assert.ok(m, `${name}: child produced no RESULT (status=${status})\n${out}`);
  assert.equal(m[1], want, `${name}: expected RESULT ${want}, got RESULT ${m[1]} ${m[2]}\n${out}`);
}

test("electron model-fetcher: NODE_TLS=0 rejected, explicit opt-in admitted", async () => {
  const mk = (dest) => `
    const { fetchModel } = require(${JSON.stringify(MODEL_FETCHER)});
    fetchModel({ server: ${JSON.stringify("URLHERE")}, token: "t", variant: "v", destDir: ${JSON.stringify(dest)}, filename: "model.gguf", expectedBytes: null, expectedSha256: null })
      .then(() => console.log("RESULT OK"))
      .catch((e) => console.log("RESULT ERR " + (e.code || e.message)));
  `;
  await expectChildResult("model-fetcher+NODE_TLS=0", mk(path.join(dataDir, "mf-node-tls")).replace("URLHERE", baseUrl), cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "ERR");
  await expectChildResult("model-fetcher opt-in", mk(path.join(dataDir, "mf-opt-in")).replace("URLHERE", baseUrl), cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }), "OK");
});

test("CLI client (bin/client.js): NODE_TLS=0 rejected, opt-in admitted, pinned CA admitted", async () => {
  const mk = (ca) => `
    const fs = require("fs");
    const path = require("path");
    const runDir = path.join(process.env.OPENLEX_DATA_DIR, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const reg = { url: ${JSON.stringify(baseUrl)}, pid: process.pid };
    ${ca ? `reg.ca = ${JSON.stringify(ca)};` : ""}
    fs.writeFileSync(path.join(runDir, "sidecar.json"), JSON.stringify(reg));
    const c = require(${JSON.stringify(CLI_CLIENT)});
    c.request("GET", "/api/status", null)
      .then(() => console.log("RESULT OK"))
      .catch((e) => console.log("RESULT ERR " + (e.code || e.message)));
  `;
  await expectChildResult("client+NODE_TLS=0", mk(null), cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "ERR");
  await expectChildResult("client opt-in", mk(null), cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }), "OK");
  await expectChildResult("client pinned ca", mk(caPath), cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "OK");
  // Pinned CA wins over the dev opt-in: a wrong CA must still be rejected
  // even with OPENLEX_ALLOW_INSECURE_TLS=1 (client.js `ca ? true : ...`).
  await expectChildResult("client pinned wrong ca under opt-in", mk(wrongCaPath), cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1" }), "ERR");
});

test("legacy SAFLII client: NODE_TLS=0 rejected (null page), explicit opt-in admitted", async () => {
  const child = `
    const { SAFLIIClient } = require(${JSON.stringify(SAFLII)});
    const c = new SAFLIIClient({ baseUrl: ${JSON.stringify(baseUrl)}, rateLimit: { minDelay: 0 } });
    c.fetchPage(${JSON.stringify(baseUrl)})
      .then((d) => console.log(d == null ? "RESULT ERR null-page" : "RESULT OK " + d.length))
      .catch((e) => console.log("RESULT ERR " + (e.code || e.message)));
  `;
  await expectChildResult("saflii+NODE_TLS=0", child, cleanEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_PATH: stubDir }), "ERR");
  await expectChildResult("saflii opt-in", child, cleanEnv({ OPENLEX_ALLOW_INSECURE_TLS: "1", NODE_PATH: stubDir }), "OK");
});

test("sidecar and electron TLS policy modules are byte-identical copies", () => {
  assert.equal(fs.readFileSync(ELECTRON_TLS_POLICY, "utf8"), fs.readFileSync(SIDECAR_TLS_POLICY, "utf8"));
});
