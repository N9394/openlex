"use strict";
/**
 * Direct unit tests for compression.js (tool-output compressor).
 * Pins compressToolOutput per-tool strategies and generic truncation.
 * No network, no new deps.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { compressToolOutput } = require("../src/compression");

test("compressToolOutput: returns text/ref/original", () => {
  const out = compressToolOutput("unknown_tool", {}, "hello world");
  assert.equal(out.original, "hello world");
  assert.equal(typeof out.text, "string");
  assert.match(out.ref, /^obs_/);
});

test("compressToolOutput: null/undefined output becomes empty original", () => {
  const out = compressToolOutput("unknown_tool", {}, null);
  assert.equal(out.original, "");
  assert.equal(out.text, "");
});

test("generic: truncates to 200 chars with ellipsis (mutation target: drop truncation)", () => {
  const long = "x".repeat(250);
  const out = compressToolOutput("some_tool", {}, long);
  assert.equal(out.text.length, 201); // 200 + ellipsis
  assert.ok(out.text.endsWith("…"));
  assert.equal(out.text.slice(0, 200), "x".repeat(200));
});

test("generic: short text unchanged", () => {
  const out = compressToolOutput("some_tool", {}, "short");
  assert.equal(out.text, "short");
});

test("search_law: keeps header + top 3 digests and +N more", () => {
  const text = [
    "Found 5 results",
    "[1] First result about contract law",
    "[2] Second result about damages",
    "[3] Third result about liability",
    "[4] Fourth result",
    "[5] Fifth result",
  ].join("\n");
  const out = compressToolOutput("search_law", { query: "contract" }, text);
  assert.match(out.text, /^Found 5 results/);
  assert.match(out.text, /First result/);
  assert.match(out.text, /Third result/);
  assert.ok(!out.text.includes("Fourth result"), "4th result should be dropped");
  assert.match(out.text, /\+2 more/);
});

test("search_law: no more suffix when <=4 lines", () => {
  const text = "Found 2 results\n[1] A\n[2] B";
  const out = compressToolOutput("search_law", {}, text);
  assert.ok(!out.text.includes("more"));
});

test("get_clause_analysis: drops FULL TEXT section", () => {
  const text = "PARTIES: A, B\nOBLIGATIONS: deliver\nFULL TEXT\nThis is the full clause text that goes on.";
  const out = compressToolOutput("get_clause_analysis", {}, text);
  assert.match(out.text, /PARTIES: A, B/);
  assert.ok(!out.text.includes("full clause text"));
  assert.ok(!out.text.includes("FULL TEXT"));
});

test("get_clause_analysis: no FULL TEXT falls back to 300 chars", () => {
  const text = "A".repeat(400);
  const out = compressToolOutput("get_clause_analysis", {}, text);
  assert.equal(out.text.length, 300);
});

test("get_range_text: keeps first 2 sentences", () => {
  const text = "First sentence. Second sentence. Third sentence. Fourth.";
  const out = compressToolOutput("get_range_text", {}, text);
  assert.equal(out.text, "First sentence. Second sentence.");
});

test("get_law_section: keeps header + first 100 chars of content", () => {
  const text = "GDPR Art. 5\n" + "x".repeat(150);
  const out = compressToolOutput("get_law_section", {}, text);
  assert.match(out.text, /^GDPR Art\. 5\n/);
  assert.ok(out.text.includes("x".repeat(100)));
  assert.ok(!out.text.includes("x".repeat(101)));
});

test("get_law_section: adds ellipsis when more than 2 parts", () => {
  const text = "GDPR Art. 5\nline1\nline2\nline3";
  const out = compressToolOutput("get_law_section", {}, text);
  assert.match(out.text, /^GDPR Art\. 5\n/);
  assert.ok(out.text.endsWith("…"));
});

test("run_playbook: keeps first 3 lines", () => {
  const text = "Finding 1\nFinding 2\nFinding 3\nFinding 4\nFinding 5";
  const out = compressToolOutput("run_playbook", {}, text);
  assert.equal(out.text, "Finding 1\nFinding 2\nFinding 3");
});

test("run_bash: small output unchanged", () => {
  const text = "line1\nline2\nline3";
  const out = compressToolOutput("run_bash", {}, text);
  assert.equal(out.text, text);
});

test("run_bash: large output keeps first/last 3 lines with count", () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
  const out = compressToolOutput("run_bash", {}, lines.join("\n"));
  assert.match(out.text, /^line1\nline2\nline3/);
  assert.match(out.text, /line8\nline9\nline10$/);
  assert.match(out.text, /…\(4 lines\)…/);
});

test("get_document_map: keeps top 10 lines and adds more suffix", () => {
  const lines = Array.from({ length: 15 }, (_, i) => `Section ${i + 1}`);
  const out = compressToolOutput("get_document_map", {}, lines.join("\n"));
  assert.match(out.text, /Section 1/);
  assert.match(out.text, /Section 10/);
  assert.ok(!out.text.includes("Section 11"));
  assert.match(out.text, /…\+5 more/);
});

test("get_document_map: no suffix when <=10 lines", () => {
  const text = "A\nB\nC";
  const out = compressToolOutput("get_document_map", {}, text);
  assert.equal(out.text, "A\nB\nC");
});

test("remember/recall: passthrough", () => {
  const text = "remembered fact";
  assert.equal(compressToolOutput("remember", {}, text).text, text);
  assert.equal(compressToolOutput("recall", {}, text).text, text);
});
