"use strict"
/**
 * The Excel reader returns what a lawyer sees: a date from its number format,
 * TRUE/FALSE for booleans, and a named marker for a formula with no stored
 * result. The workbook is written by hand because the repo's xlsx_write cannot
 * emit number formats, boolean cells or formulas - the exact cases here.
 */
const assert = require("node:assert");
const { test } = require("node:test");

const { zip } = require("../src/docx_write");
const { xlsxText } = require("../src/read");

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Deadlines" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
// cellXfs: 0 general, 1 built-in date (14), 2 built-in datetime (22),
// 3 custom dd/mm/yyyy (164), 4 custom #,##0.00 (165, not a date).
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="#,##0.00"/></numFmts>
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
</styleSheet>`;
const SHARED_STRINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Bank guarantee</t></si></sst>`;

// One row per case: the A cell is the case, the B cell is its label.
const CASES = [
  [`<c r="A1" s="1"><v>45292</v></c>`, "2024-01-01", "date, built-in 14"],
  [`<c r="A2" s="2"><v>45292.5</v></c>`, "2024-01-01 12:00:00", "datetime, built-in 22"],
  [`<c r="A3" s="3"><v>45292</v></c>`, "2024-01-01", "date, custom dd/mm/yyyy"],
  [`<c r="A4" s="4"><v>45292</v></c>`, "45292", "number, custom #,##0.00 stays raw"],
  [`<c r="A5" t="b"><v>1</v></c>`, "TRUE", "boolean true"],
  [`<c r="A6" t="b"><v>0</v></c>`, "FALSE", "boolean false"],
  [`<c r="A7"><f>SUM(C1:C2)</f></c>`, "[uncached formula: SUM(C1:C2)]", "formula without a stored result"],
  [`<c r="A8"><f>1+1</f><v>2</v></c>`, "2", "formula with a cached result"],
  [`<c r="A9" t="e"><v>#DIV/0!</v></c>`, "#DIV/0!", "error cell"],
  [`<c r="A10" t="s"><v>0</v></c>`, "Bank guarantee", "shared string"],
  [`<c r="A11" t="inlineStr"><is><t>inline text</t></is></c>`, "inline text", "inline string"],
  [`<c r="A12" t="str"><f>&quot;x&quot;</f><v>result</v></c>`, "result", "formula string result"],
  [`<c r="A13" s="1"><v>1</v></c>`, "1900-01-01", "serial 1"],
  [`<c r="A14" s="1"><v>59</v></c>`, "1900-02-28", "serial 59"],
  [`<c r="A15" s="1"><v>60</v></c>`, "1900-03-01", "serial 60, the non-existent 1900-02-29"],
  [`<c r="A16" s="1"><v>61</v></c>`, "1900-03-01", "serial 61"],
];

const SHEET = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${CASES.map(
  ([cell, , label], i) => `<row r="${i + 1}">${cell}<c r="B${i + 1}" t="inlineStr"><is><t>${label}</t></is></c></row>`
).join("")}</sheetData></worksheet>`;

const WORKBOOK_BUF = zip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES },
  { name: "_rels/.rels", data: ROOT_RELS },
  { name: "xl/workbook.xml", data: WORKBOOK },
  { name: "xl/_rels/workbook.xml.rels", data: WORKBOOK_RELS },
  { name: "xl/styles.xml", data: STYLES },
  { name: "xl/sharedStrings.xml", data: SHARED_STRINGS },
  { name: "xl/worksheets/sheet1.xml", data: SHEET },
]);

test("xlsx cells: typed and formatted cells read as the value a lawyer sees", async () => {
  const lines = (await xlsxText(WORKBOOK_BUF)).split("\n").slice(1); // drop the sheet header
  assert.equal(lines.length, CASES.length);
  const got = lines.map((line) => line.split("\t")[0]);
  const want = CASES.map(([, value]) => value);
  assert.deepStrictEqual(got, want);
});

test("xlsx cells: the same workbook reads the same way twice", async () => {
  assert.equal(await xlsxText(WORKBOOK_BUF), await xlsxText(WORKBOOK_BUF));
});
