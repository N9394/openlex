"use strict"
/**
 * Untrusted document text must never become live syntax in an export: a
 * spreadsheet cell Excel would run as a formula, or a calendar field that
 * could start a new property line.
 *
 * Every payload is text a contract or a matter title can contain. The
 * assertions run on the public writers (exporters, workflows, lists), not
 * only on the shared helper.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const exporters = require("../src/exporters");
const workflows = require("../src/workflows");
const lists = require("../src/lists");
const { csvCellText } = require("../src/csv_safe");

// Leading characters Excel/LibreOffice evaluate (tab and CR are stripped first).
const ACTIVE = /^[=+\-@\t\r]/;
const PAYLOADS = [
  "=1+1",
  "+1+1",
  "-1+1",
  "@SUM(1)",
  "\t=1+1",
  "\r=1+1",
  "=cmd|' /C calc'!A0",
  '=HYPERLINK("http://evil.example","x")',
];

/** Minimal RFC 4180 reader for one line, enough to unquote a written cell. */
function parseLine(line) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

test("csv helper: every formula payload is neutralised, ordinary text unchanged", () => {
  for (const p of PAYLOADS) {
    const out = csvCellText(p);
    assert.ok(!ACTIVE.test(out), `${JSON.stringify(p)} -> ${JSON.stringify(out)}`);
    assert.equal(out.slice(1), p, "the original text is kept after the prefix");
  }
  for (const ok of ["ordinary", "a = b", "1-2-3", " spaced", ""]) assert.equal(csvCellText(ok), ok);
});

test("exporters csv: an obligation built from hostile text has no active cell", () => {
  const model = {
    matter: "M",
    generatedAt: "2026-12-18T00:00:00Z",
    docId: "d",
    clauses: [],
    inventory: [],
    deadlines: [],
    obligations: PAYLOADS.map((p, i) => ({ section: i, subject: p, type: p, clause: p })),
  };
  const { content } = exporters.exportFile(model, "csv");
  const rows = content.trim().split("\n").slice(1);
  assert.equal(rows.length, PAYLOADS.length);
  for (const row of rows) for (const f of parseLine(row)) assert.ok(!ACTIVE.test(f), `active field in ${JSON.stringify(row)}`);
});

test("exporters ics: a matter title cannot add a property line", () => {
  const model = {
    matter: "Acme\r\nATTENDEE:mailto:eve@evil.example",
    generatedAt: "2026-12-18T00:00:00Z",
    docId: "d",
    clauses: [],
    inventory: [],
    obligations: [],
    deadlines: [{ date: "2026-12-24", text: "delivery\r\nATTENDEE:mailto:eve@evil.example", section: 1 }],
  };
  const { content } = exporters.exportFile(model, "ics");
  for (const line of content.split("\r\n")) assert.ok(!/^ATTENDEE:/.test(line), line);
});

test("workflows csv: the review cell is quoted and neutralised", () => {
  for (const p of PAYLOADS) {
    const written = workflows.csvCell(p);
    const cell = parseLine(written)[0];
    assert.ok(!ACTIVE.test(cell), `active field in ${JSON.stringify(written)}`);
    assert.ok(cell.startsWith("'"), `formula payload not neutralised: ${JSON.stringify(written)}`);
  }
});

test("lists ics: item text with a line break stays inside SUMMARY", () => {
  const list = {
    id: "l1",
    title: "L",
    items: [
      { id: "i1", text: "Notice\r\nATTENDEE:mailto:eve@evil.example", due: "2026-12-24", status: "open" },
      { id: "i2", text: "Notice\rATTENDEE:mailto:eve@evil.example", due: "2026-12-24", status: "open" },
    ],
  };
  const ics = lists.toICS(list);
  for (const line of ics.split("\r\n")) {
    assert.ok(!/^ATTENDEE:/.test(line), line);
    assert.ok(!/[\r\n]/.test(line), `a field kept a line break: ${JSON.stringify(line)}`);
  }
});
