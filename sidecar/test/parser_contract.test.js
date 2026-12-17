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
const { xlsxText, readDocument, htmlText, rtfText } = require("../src/read");
const { pdfText } = require("../src/pdf_text");
const { renderPdf } = require("../src/pdf");
const zlib = require("node:zlib");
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

test("xlsx bound: a crafted cell ref cannot allocate past Excel's 16,384 columns", () => {
  const { zip } = require("../src/docx_write");
  const { spawnSync } = require("node:child_process");
  const crafted = zip([
    { name: "xl/workbook.xml", data: '<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: "xl/_rels/workbook.xml.rels", data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: "xl/worksheets/sheet1.xml", data: '<worksheet><sheetData><row r="1"><c r="ZZZZZZZZ1"><v>1</v></c></row></sheetData></worksheet>' },
  ]);
  // A child with a small heap: on the unbounded code this aborts with a V8 OOM
  // (exit 134) in under two seconds; the bound makes it a one-row read.
  const script = `const read = require(${JSON.stringify(require.resolve("../src/read"))});const t = read.xlsxText(require("fs").readFileSync(0));process.stdout.write(String(t.split("\\n")[1].length))`;
  const r = spawnSync(process.execPath, ["--max-old-space-size=64", "-e", script], { input: crafted, timeout: 20000 });
  assert.equal(r.status, 0, `child failed: status=${r.status} signal=${r.signal} ${String(r.stderr).slice(0, 300)}`);
  assert.ok(Number(r.stdout) <= 16384, `row grew to ${r.stdout} columns`);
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

// ---- PDF malformed legs (measured 2026-12-15: clean InvalidPDF reject, no hang) ----
test("pdf reject: garbage and empty buffers throw Invalid PDF, no hang", async () => {
  await assert.rejects(pdfText(Buffer.from("not a pdf at all"), { ocr: false }), (e) => e.name === "InvalidPDFException");
  await assert.rejects(pdfText(Buffer.alloc(0), { ocr: false }), (e) => e.name === "InvalidPDFException");
});

test("pdf reject: truncated valid PDF throws Invalid PDF, no hang", async () => {
  const good = Buffer.from(renderPdf([{ title: "Lease", rows: [["Term", "24 months"]] }]), "latin1");
  await assert.rejects(pdfText(good.subarray(0, Math.floor(good.length * 0.5)), { ocr: false }), (e) => e.name === "InvalidPDFException");
  await assert.rejects(pdfText(good.subarray(0, 40), { ocr: false }), (e) => e.name === "InvalidPDFException");
});

// ---- Zip-bomb cap (docx_text MAX_INFLATED) ----
function minimalZip(name, deflated) {
  const nameB = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(deflated.length, 18); local.writeUInt16LE(nameB.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10); central.writeUInt32LE(deflated.length, 20); central.writeUInt16LE(nameB.length, 28);
  const cdStart = 30 + nameB.length + deflated.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([Buffer.concat([local, nameB]), deflated, central, nameB, eocd]);
}

test("zip-bomb: entry inflating past the cap throws ERR_BUFFER_TOO_LARGE", async () => {
  const def = zlib.createDeflateRaw();
  const chunks = []; def.on("data", (c) => chunks.push(c));
  const done = new Promise((r) => def.on("end", r));
  const MB = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 300; i++) def.write(MB); // ~300MB inflated, ~300KB compressed
  def.end(); await done;
  const zip = minimalZip("word/document.xml", Buffer.concat(chunks));
  assert.throws(() => docxText(zip), (e) => e.code === "ERR_BUFFER_TOO_LARGE");
});

// ---- EML nesting depth + attached-.eml recursion exclusion ----
function nestedEml(depth, inner) {
  let body = inner;
  for (let i = depth; i >= 1; i--) {
    body = `Content-Type: multipart/mixed; boundary="B${i}"\r\n\r\n--B${i}\r\n${body}\r\n--B${i}--\r\n`;
  }
  return Buffer.from(`From: a@example.test\r\nSubject: nest\r\nMIME-Version: 1.0\r\n${body}`);
}
const LEAF = "Content-Type: text/plain; charset=utf-8\r\n\r\nDEEPSECRET";

test("eml nesting: body at depth 5 surfaces; depth 6 is not descended into", async () => {
  const at5 = await readDocument({ buffer: nestedEml(5, LEAF), name: "n.eml" });
  assert.match(at5.text, /DEEPSECRET/);
  const at6 = await readDocument({ buffer: nestedEml(6, LEAF), name: "n.eml" });
  assert.ok(!at6.text.includes("DEEPSECRET"), "beyond the depth cap the body must not surface");
  assert.match(at6.text, /Subject: nest/, "headers still survive at depth 6");
});

test("eml attached .eml: listed by name, never recursed into", async () => {
  const inner = Buffer.from("From: x@example.test\r\nSubject: inner\r\nContent-Type: text/plain\r\n\r\nINNERSECRET").toString("base64");
  const outer = Buffer.from([
    "From: a@example.test", "Subject: outer", "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="OUT"', "",
    "--OUT", "Content-Type: text/plain; charset=utf-8", "", "outer body", "",
    "--OUT", 'Content-Type: application/octet-stream; name="inner.eml"',
    'Content-Disposition: attachment; filename="inner.eml"', "Content-Transfer-Encoding: base64", "", inner, "",
    "--OUT--", "",
  ].join("\r\n"));
  const r = await readDocument({ buffer: outer, name: "o.eml" });
  assert.match(r.text, /Attachments: inner\.eml/);
  assert.ok(!r.text.includes("INNERSECRET"), "attached .eml body must not be extracted");
  assert.match(r.text, /outer body/, "outer body still surfaces");
});

// ---- HTML / RTF adversarial legs ----
test("html: closed script/style stripped; unclosed script leaks as inert text, no hang", () => {
  assert.equal(htmlText("<p>before</p><script>alert(1)</script><style>x{}</style><p>after</p>"), "before\nafter");
  assert.equal(htmlText("<p>before</p><script>alert(1)<p>after</p>"), "before\nalert(1)after");
});

test("html: entities decoded; malformed markup returns text, no throw", () => {
  assert.equal(htmlText("<p>caf&#233; &amp; &#x41;</p>"), "caf\u00e9 & A");
  assert.equal(htmlText("<div<><p>text"), "text");
});

test("rtf: destinations stripped, hex and \\u escapes decoded, unbalanced braces no-throw", () => {
  assert.equal(rtfText("{\\rtf1 {\\*\\generator Foo} caf\\'e9 \\u233? end"), "caf\u00e9 \u00e9 end");
  assert.equal(rtfText("{\\rtf1 hello {{{ \\par world"), "hello  \nworld");
});
