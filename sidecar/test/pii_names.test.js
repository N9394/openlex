"use strict";
/**
 * Direct unit tests for pii_names.js (redaction name-seed boundary).
 * Pins isFirstName() behavior: known names, unknowns, hyphenated forms,
 * firm-supplied extras, and safe handling of odd inputs. No network, no PII.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { NAMES, isFirstName } = require("../src/pii_names");

test("NAMES contains non-empty seed lists for expected languages", () => {
  for (const lang of ["de", "en", "fr", "cs", "sk", "pl", "ro", "hu", "it"]) {
    assert.equal(typeof NAMES[lang], "string");
    assert.ok(NAMES[lang].trim().length > 20, `NAMES.${lang} should be non-empty`);
  }
});

test("isFirstName returns true for common names across languages", () => {
  const samples = ["Johann", "Maria", "Anna", "William", "Marie", "Jan", "Peter", "Andrei", "István", "Giulia"];
  for (const name of samples) {
    assert.equal(isFirstName(name), true, `expected ${name} to be recognized`);
  }
});

test("isFirstName returns false for non-name tokens", () => {
  const nonNames = ["Xqzvwp", "GmbH", "Paragraph", "Zzztop", "12345", "notaname"];
  for (const token of nonNames) {
    assert.equal(isFirstName(token), false, `did not expect ${token} to be recognized`);
  }
});

test("isFirstName accepts hyphenated names when all parts are known", () => {
  assert.equal(isFirstName("Jean-Pierre"), true);
  assert.equal(isFirstName("Elena-Cristina"), true);
});

test("isFirstName rejects hyphenated token when any part is unknown", () => {
  assert.equal(isFirstName("Jean-Notaname"), false);
  assert.equal(isFirstName("Xqzvwp-Pierre"), false);
});

test("isFirstName honors firm-supplied extra Set", () => {
  const extra = new Set(["Zyxwvut"]);
  // without extra, unknown name stays unknown
  assert.equal(isFirstName("Zyxwvut"), false);
  // with extra, it is accepted
  assert.equal(isFirstName("Zyxwvut", extra), true);
  // empty extra does not grant it
  assert.equal(isFirstName("Zyxwvut", new Set()), false);
});

test("isFirstName handles empty/nullish/odd inputs without throwing", () => {
  assert.equal(isFirstName(""), false);
  assert.equal(isFirstName(null), false);
  assert.equal(isFirstName(undefined), false);
  assert.equal(isFirstName(123), false);
});
