"use strict"
/**
 * A PDF over the read cap is truncated visibly: the text ends with the exact
 * unread range and the read result carries pagesRead/pagesTotal. The cap is
 * driven through maxPages on a small generated PDF - the same Math.min
 * branch a 2,050-page file takes.
 *
 *   node --test test/pdf_page_cap.test.js
 *
 * Offline, no dependency.
 */
const test = require("node:test");
const assert = require("node:assert");

const { renderPdf } = require("../src/pdf");
const { pdfRead, pdfText } = require("../src/pdf_text");
const { readDocument } = require("../src/read");

// Enough rows to overflow the A4 layout into several pages.
const rows = Array.from({ length: 200 }, (_, i) => [
  `§ ${i + 1}`,
  `Clause number ${i + 1} with enough words to wrap once or twice on the page.`,
]);
const PDF = Buffer.from(renderPdf([{ title: "Long agreement", rows }]), "latin1");

test("over the cap: the text names the exact unread range", async () => {
  const r = await pdfRead(PDF, { maxPages: 2, ocr: false });
  assert.ok(r.pagesTotal > 2, `expected more than 2 pages, got ${r.pagesTotal}`);
  assert.strictEqual(r.pagesRead, 2);
  assert.match(r.text, new RegExp(`\\[Pages 3-${r.pagesTotal} not read\\]$`));
});

test("the string API keeps its return type and carries the marker", async () => {
  const text = await pdfText(PDF, { maxPages: 1, ocr: false });
  assert.strictEqual(typeof text, "string");
  assert.match(text, /\[Pages 2-\d+ not read\]$/);
});

test("at or under the cap: no marker, counts equal, and the read result records them", async () => {
  const r = await pdfRead(PDF, { ocr: false });
  assert.strictEqual(r.pagesRead, r.pagesTotal);
  assert.doesNotMatch(r.text, /not read/);
  const doc = await readDocument({ buffer: PDF, name: "long.pdf" }, { ocr: false });
  assert.strictEqual(doc.pagesRead, r.pagesTotal);
  assert.strictEqual(doc.pagesTotal, r.pagesTotal);
  assert.strictEqual(doc.pages, r.pagesTotal);
  assert.doesNotMatch(doc.text, /not read/);
});
