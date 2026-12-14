"use strict";
/**
 * Direct unit tests for report.js pure renderers (report boundary).
 * Pins toMarkdown/toCsv/tableOf/render/safeBase with fixed fixture reports.
 * No network; filesystem writes limited to temp dirs via env/monkeypatch.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const { render, toMarkdown, toDocx, toPdf, toCsv, tableOf, FORMATS, safeBase } = require("../src/report");

const SAMPLE = {
  title: "Test Report",
  subtitle: "A subtitle",
  note: "check before relying",
  sections: [
    { title: "Section One", text: "Para one.\n\nPara two.", rows: [["key", "value"]], table: [["H1", "H2"], ["a", "b"]] },
    { title: "Section Two", text: ["- bullet one", "- bullet two"], table: [["X", "Y"], ["1", "2"]] },
  ],
  csv: [["C1", "C2"], ["x", "y"]],
  sheets: [{ name: "Extra", rows: [["s1", "s2"]] }],
};

test("FORMATS lists the five supported formats", () => {
  for (const k of ["docx", "pdf", "csv", "xlsx", "md"]) assert.ok(FORMATS[k], k);
});

test("toMarkdown includes title, subtitle, note, sections, rows, tables", () => {
  const md = toMarkdown(SAMPLE);
  assert.ok(md.includes("# Test Report"));
  assert.ok(md.includes("A subtitle"));
  assert.ok(md.includes("> check before relying"));
  assert.ok(md.includes("## Section One"));
  assert.ok(md.includes("Para one."));
  assert.ok(md.includes("**key:** value"));
  assert.ok(md.includes("| H1 | H2 |"));
  assert.ok(md.includes("| a | b |"));
});

test("toMarkdown collapses excess blank lines and ends with newline", () => {
  const md = toMarkdown(SAMPLE);
  assert.ok(!md.includes("\n\n\n"));
  assert.ok(md.endsWith("\n"));
});

test("toMarkdown handles null/empty sections gracefully", () => {
  const md = toMarkdown({ title: "T", sections: [null, { title: "S" }] });
  assert.ok(md.includes("# T"));
  assert.ok(md.includes("## S"));
});

test("tableOf prefers report.csv when present", () => {
  assert.deepEqual(tableOf(SAMPLE), SAMPLE.csv);
});

test("tableOf falls back to sections tables and rows when no csv", () => {
  const r = { title: "T", sections: [{ title: "S", table: [["H"], ["v"]], rows: [["k", "v"]] }] };
  const out = tableOf(r);
  assert.ok(Array.isArray(out));
  assert.ok(out.some((row) => row.includes("H")));
  assert.ok(out.some((row) => row.includes("k")));
});

test("tableOf returns title row when no tables or rows", () => {
  assert.deepEqual(tableOf({ title: "Only" }), [["Only"]]);
});

test("toCsv emits BOM, quotes where needed, and formula neutralisation", () => {
  const csv = toCsv([["a,b", 'say "hi"', "=cmd"], ["plain", "x", "y"]]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes('"a,b"'));
  assert.ok(csv.includes('"say ""hi"""'));
  assert.ok(csv.includes("'=cmd"));
  assert.ok(csv.endsWith("\r\n"));
});

test("toCsv converts newlines to spaces", () => {
  const csv = toCsv([["line1\nline2"]]);
  assert.ok(!csv.includes("\nline2"));
});

test("render dispatches by format", () => {
  for (const fmt of ["md", "csv"]) {
    const buf = render(SAMPLE, fmt);
    assert.ok(Buffer.isBuffer(buf), fmt);
    assert.ok(buf.length > 0, fmt);
  }
  const xlsx = render(SAMPLE, "xlsx");
  assert.ok(Buffer.isBuffer(xlsx) && xlsx.length > 0);
});

test("render throws on unknown format", () => {
  assert.throws(() => render(SAMPLE, "nope"), /format must be/);
});

test("safeBase sanitizes matter ids", () => {
  assert.equal(safeBase("My Matter 123"), "My-Matter-123");
  assert.equal(safeBase("a/b\\c:d"), "a_b_c_d");
  assert.equal(safeBase(""), "report");
  assert.equal(safeBase(null), "report");
  assert.ok(safeBase("x".repeat(200)).length <= 80);
});

test("toMarkdown cell escapes pipes in tables", () => {
  const r = { title: "T", sections: [{ title: "S", table: [["A|B", "C"], ["d", "e"]] }] };
  const md = toMarkdown(r);
  assert.ok(md.includes("A/B"));
});
