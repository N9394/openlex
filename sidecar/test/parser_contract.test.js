"use strict";
/**
 * Parser contract pins from the parser-fuzz full run (prereg
 * 9fa2a265d4d9, run 4962f8b42a0a: 6000 mutations, 0 TIMEOUT/CRASH).
 *
 * Pins the observed judgeable contract so a future parser change that
 * silently alters it fails loudly:
 *  - DOCX/XLSX (zip containers): truncation, prepended garbage, and
 *    trailing junk beyond the EOCD scan window are clean rejects.
 *  - Mutations that land outside the extracted entry (zero-fill, flip
 *    in trailing bytes, small trailing junk) return text byte-identical
 *    to the control — lenient, but never silently different.
 *  - EML: malformed/truncated input returns empty text (lenient-empty,
 *    no throw, no crash) — downstream sees "no readable content".
 * No network, no new deps. Fixture: committed injection DOCX seed;
 * XLSX generated with the repo's own xlsx_write.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { docxText } = require("../src/docx_text");
const { xlsxText, readDocument } = require("../src/read");
const { xlsxBuffer } = require("../src/xlsx_write");

const DOCX = fs.readFileSync(
  path.join(__dirname, "fixtures/injection/hidden-white-text.docx")
);
const XLSX = Buffer.from(
  xlsxBuffer([
    { name: "Grid", rows: [["Document", "Term"], ["a.docx", "24 months"]] },
  ])
);

test("docx control: committed fixture extracts stable text", () => {
  assert.equal(docxText(DOCX).length, 312);
});

test("docx reject: truncations throw not-a-zip", () => {
  assert.throws(
    () => docxText(DOCX.subarray(0, Math.floor(DOCX.length * 0.5))),
    /not a zip file/
  );
  assert.throws(
    () => docxText(DOCX.subarray(0, Math.floor(DOCX.length * 0.1))),
    /not a zip file/
  );
});

test("docx reject: prepended garbage throws corrupt directory", () => {
  assert.throws(
    () => docxText(Buffer.concat([Buffer.from("GARBAGE"), DOCX])),
    /corrupt zip directory/
  );
});

test("docx reject: trailing junk beyond the EOCD window throws", () => {
  assert.throws(
    () => docxText(Buffer.concat([DOCX, Buffer.alloc(1024 * 1024)])),
    /not a zip file/
  );
});

test("docx lenient: small trailing junk returns control-identical text", () => {
  const control = docxText(DOCX);
  assert.equal(docxText(Buffer.concat([DOCX, Buffer.alloc(1024, 0x41)])), control);
});

test("docx lenient: zero-fill outside the extracted entry returns control-identical text", () => {
  const control = docxText(DOCX);
  const b = Buffer.from(DOCX);
  b.fill(0, 100, 164);
  assert.equal(docxText(b), control);
});

test("docx lenient: flipped trailing byte returns control-identical text", () => {
  const control = docxText(DOCX);
  const b = Buffer.from(DOCX);
  b[b.length - 30] ^= 0xff;
  assert.equal(docxText(b), control);
});

test("xlsx control: generated workbook extracts cell text", () => {
  const text = xlsxText(XLSX);
  assert.match(text, /a\.docx\t24 months/);
});

test("xlsx reject: truncation, prepend, and oversize trailing junk throw", () => {
  assert.throws(
    () => xlsxText(XLSX.subarray(0, Math.floor(XLSX.length * 0.5))),
    /not a zip file/
  );
  assert.throws(
    () => xlsxText(Buffer.concat([Buffer.from("GARBAGE"), XLSX])),
    /corrupt zip directory/
  );
  assert.throws(
    () => xlsxText(Buffer.concat([XLSX, Buffer.alloc(1024 * 1024)])),
    /not a zip file/
  );
});

const EML = Buffer.from(
  [
    "From: a@example.test",
    "To: b@example.test",
    "Subject: NDA review",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Please review the NDA draft.",
    "",
  ].join("\r\n")
);

test("eml control: headers and body extracted", async () => {
  const r = await readDocument({ buffer: EML, name: "m.eml" });
  assert.match(r.text, /Subject: NDA review/);
  assert.match(r.text, /Please review the NDA draft/);
});

test("eml lenient-empty: garbage input returns empty text, no throw", async () => {
  const r = await readDocument({
    buffer: Buffer.from("garbage no headers at all"),
    name: "m.eml",
  });
  assert.equal(r.text, "");
});

test("eml lenient-empty: truncated input returns empty text, no throw", async () => {
  const r = await readDocument({ buffer: EML.subarray(0, 40), name: "m.eml" });
  assert.equal(r.text, "");
});
