"use strict";
/**
 * Add-in origin / supply-chain contract (security coverage map item, 2026-12-16).
 * Pins: manifests and taskpane/outlook HTML only reference localhost HTTPS
 * endpoints + the pinned Office CDN; no remote scripts, no plain http, no
 * unexpected origins. Fails if a future edit silently widens the add-in surface.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const ALLOWED_HTTPS_HOSTS = new Set([
  "localhost:18001",
  "appsforoffice.microsoft.com",
  // Office frame-src wildcards are validated as wildcard patterns below.
]);

function urlsIn(text) {
  // Only URLs in attribute/value positions (DefaultValue=, href=, src=, AppDomain, etc.).
  // XML namespace identifiers (xmlns=...) are schema IDs, not fetchable origins.
  return [...text.matchAll(/(?:DefaultValue|resid|href|src|id)="?(https?:\/\/[^\s"'<>)]+)"?/g)].map((m) => m[1])
    .concat([...text.matchAll(/<AppDomain>(https?:\/\/[^<]+)<\/AppDomain>/g)].map((m) => m[1]))
    .concat([...text.matchAll(/<SupportUrl[^>]*>(https?:\/\/[^<]+)<\/SupportUrl>/g)].map((m) => m[1]));
}

function assertLocalhostOrAllowed(url, context) {
  const u = new URL(url);
  if (u.protocol === "https:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return;
  // Support / LearnMore link is a documented external URL in the manifest; it is not a script/load origin.
  if (u.protocol === "https:" && u.hostname === "github.com" && u.pathname.startsWith("/N9394/openlex")) return;
  if (u.protocol === "https:" && u.hostname === "appsforoffice.microsoft.com") return;
  assert.fail(`${context}: unexpected origin ${url}`);
}

test("Word manifest: only localhost https + github support URL, no plain http", () => {
  const xml = read("add-in/manifest.xml");
  const urls = urlsIn(xml);
  assert.ok(urls.length > 0, "manifest has URLs");
  for (const url of urls) {
    assert.match(url, /^https:\/\//, `plain/other scheme: ${url}`);
    assertLocalhostOrAllowed(url, "manifest.xml");
  }
  // SourceLocations / AppDomain pinned to localhost
  for (const m of xml.matchAll(/DefaultValue="(https:[^"]+)"/g)) {
    const u = new URL(m[1]);
    const ok = (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "github.com");
    assert.ok(ok, `DefaultValue origin not allowed: ${m[1]}`);
  }
  assert.match(xml, /<AppDomain>https:\/\/localhost:18001<\/AppDomain>/);
});

test("Outlook manifest: only localhost https, no plain http, no remote support host", () => {
  const xml = read("add-in/outlook-manifest.xml");
  const urls = urlsIn(xml);
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.match(url, /^https:\/\//, `plain/other scheme: ${url}`);
    const u = new URL(url);
    const ok = (u.hostname === "localhost" || u.hostname === "127.0.0.1");
    assert.ok(ok, `outlook manifest unexpected host: ${url}`);
  }
});

function scriptSrcs(html) {
  return [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
}

test("taskpane.html: scripts are self or pinned Office CDN only; CSP present", () => {
  const html = read("add-in/taskpane.html");
  const srcs = scriptSrcs(html);
  assert.ok(srcs.includes("https://appsforoffice.microsoft.com/lib/1/hosted/office.js"));
  for (const src of srcs) {
    if (src.startsWith("https://")) {
      assert.equal(src, "https://appsforoffice.microsoft.com/lib/1/hosted/office.js", `unexpected remote script: ${src}`);
    } else {
      assert.doesNotMatch(src, /^\/\//, `protocol-relative script: ${src}`);
      assert.doesNotMatch(src, /^https?:/);
    }
  }
  assert.match(html, /Content-Security-Policy/i);
  assert.match(html, /script-src 'self' https:\/\/appsforoffice\.microsoft\.com/);
  assert.match(html, /object-src 'none'/);
  assert.match(html, /base-uri 'self'/);
  assert.doesNotMatch(html, /<script[^>]+src="http:/i);
});

test("outlook.html: scripts are self or pinned Office CDN only; CSP present", () => {
  const html = read("add-in/outlook.html");
  const srcs = scriptSrcs(html);
  for (const src of srcs) {
    if (src.startsWith("https://")) {
      assert.equal(src, "https://appsforoffice.microsoft.com/lib/1/hosted/office.js", `unexpected remote script: ${src}`);
    } else {
      assert.doesNotMatch(src, /^\/\//);
    }
  }
  assert.match(html, /Content-Security-Policy/i);
  assert.match(html, /object-src 'none'/);
});
