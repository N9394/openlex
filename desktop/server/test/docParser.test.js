"use strict";
/**
 * Desktop docParser contract tests (item 141, from the item-137 census P1).
 * Mirrors the sidecar readDocument contract: coded errors
 * (UNSUPPORTED / PARSE_FAILED / EMPTY_TEXT / FILE_TOO_LARGE) with the
 * underlying error preserved as `cause`, a parser-level size limit, and
 * NUL-byte binary detection for .txt.
 *
 * Run: node --test test/docParser.test.js   (from desktop/server/)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { parseDocument, PARSE_CODES } = require("../dist/services/docParser");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-docparser-"));
function fixture(name, content) {
  const p = path.join(DIR, name);
  fs.writeFileSync(p, content);
  return p;
}
function makePdf(text) {
  const PDFDocument = require("pdfkit");
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    if (text) doc.text(text);
    doc.end();
  });
}
async function makeDocx(text) {
  const { Document, Packer, Paragraph, TextRun } = require("docx");
  const doc = new Document({
    sections: [{ children: [new Paragraph({ children: [new TextRun(text || "")] })] }],
  });
  return Packer.toBuffer(doc);
}
async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
    return true;
  });
}

test("exports the four parse error codes", () => {
  assert.deepEqual([...PARSE_CODES].sort(), ["EMPTY_TEXT", "FILE_TOO_LARGE", "PARSE_FAILED", "UNSUPPORTED"]);
});

test("valid .txt returns its text", async () => {
  const p = fixture("valid.txt", "Lease agreement\nClause seven applies.\n");
  assert.match(await parseDocument(p), /Clause seven applies/);
});

test("binary .txt (NUL byte) is rejected as UNSUPPORTED", async () => {
  const p = fixture("binary.txt", Buffer.from([0x41, 0x00, 0x42, 0x43, 0x00, 0x44]));
  await rejectsWithCode(parseDocument(p), "UNSUPPORTED");
});

test("legacy .doc is rejected as UNSUPPORTED with save-as-.docx guidance", async () => {
  // OLE compound-file magic, as in a real legacy Word binary.
  const p = fixture("legacy.doc", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]));
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "UNSUPPORTED");
    assert.match(err.message, /save it as \.docx/);
    return true;
  });
});

test("unsupported extension is UNSUPPORTED and keeps the format in the message", async () => {
  const p = fixture("data.xyz", "whatever");
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "UNSUPPORTED");
    assert.match(err.message, /Unsupported file format: \.xyz/);
    return true;
  });
});

test("oversized file is FILE_TOO_LARGE (parser-level limit)", async () => {
  const p = fixture("big.txt", "x".repeat(200));
  await rejectsWithCode(parseDocument(p, { maxBytes: 64 }), "FILE_TOO_LARGE");
});

test("missing .txt is PARSE_FAILED with the underlying error as cause", async () => {
  const p = path.join(DIR, "nope.txt");
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "PARSE_FAILED");
    assert.equal(err.message, "Failed to read text file");
    assert.ok(err.cause instanceof Error, "cause preserved");
    return true;
  });
});

test("valid PDF returns its text", async () => {
  const p = fixture("valid.pdf", await makePdf("Lease clause seven applies."));
  assert.match(await parseDocument(p), /Lease clause seven/);
});

test("PDF with no text layer is EMPTY_TEXT and keeps the scanned-image message", async () => {
  const p = fixture("empty.pdf", await makePdf(null));
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "EMPTY_TEXT");
    assert.match(err.message, /scanned image requiring OCR/);
    return true;
  });
});

test("malformed PDF is PARSE_FAILED with cause", async () => {
  const p = fixture("broken.pdf", Buffer.from("%PDF-1.4 not really a pdf at all"));
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "PARSE_FAILED");
    assert.ok(err.cause instanceof Error, "cause preserved");
    return true;
  });
});

test("valid DOCX returns its text", async () => {
  const p = fixture("valid.docx", await makeDocx("Indemnity clause number four."));
  assert.match(await parseDocument(p), /Indemnity clause/);
});

test("DOCX with no text is EMPTY_TEXT", async () => {
  const p = fixture("empty.docx", await makeDocx(""));
  await rejectsWithCode(parseDocument(p), "EMPTY_TEXT");
});

test("malformed DOCX is PARSE_FAILED with cause", async () => {
  const p = fixture("broken.docx", Buffer.from("this is not a zip file"));
  await assert.rejects(parseDocument(p), (err) => {
    assert.equal(err.code, "PARSE_FAILED");
    assert.ok(err.cause instanceof Error, "cause preserved");
    return true;
  });
});
