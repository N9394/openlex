"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  splitSections,
  compressSection,
  extractDefinedTerms,
  lawDigest,
  estimateTokens,
  isHighSignal,
  isHeading,
} = require("../src/compress");

// ---- isHeading ----

test("isHeading: returns false for empty/null", () => {
  assert.equal(isHeading(""), false);
  assert.equal(isHeading(null), false);
  assert.equal(isHeading(undefined), false);
});

test("isHeading: returns false for lines longer than 120 chars", () => {
  const long = "A".repeat(121);
  assert.equal(isHeading(long), false);
});

test("isHeading: numbered section form", () => {
  assert.equal(isHeading("Section 2: Force Majeure"), true);
  assert.equal(isHeading("SECTION 3 — TERMINATION"), true);
  assert.equal(isHeading("Art. 4.1 Rights"), true);
  assert.equal(isHeading("Clause 5 Obligations"), true);
});

test("isHeading: dotted number form", () => {
  assert.equal(isHeading("4. Intellectual Property"), true);
  assert.equal(isHeading("1.1 Definitions"), true);
});

test("isHeading: roman numeral form", () => {
  assert.equal(isHeading("I. Parties"), true);
  assert.equal(isHeading("II. Scope"), true);
});

test("isHeading: all-caps title", () => {
  assert.equal(isHeading("SERVICE AGREEMENT"), true);
});

test("isHeading: body sentence is not heading", () => {
  assert.equal(isHeading("The party shall comply with all obligations."), false);
});

// ---- splitSections ----

test("splitSections: empty/null text returns []", () => {
  assert.deepEqual(splitSections(""), []);
  assert.deepEqual(splitSections(null), []);
  assert.deepEqual(splitSections(undefined), []);
});

test("splitSections: single paragraph becomes one section", () => {
  const secs = splitSections("This is a single paragraph of text.");
  assert.equal(secs.length, 1);
  assert.equal(secs[0].text, "This is a single paragraph of text.");
  assert.equal(secs[0].index, 0);
  assert.equal(secs[0].paraStart, 0);
  assert.equal(secs[0].paraCount, 1);
});

test("splitSections: heading starts a new section (section boundary)", () => {
  const text = "Intro paragraph here.\n\nSection 1: Scope\n\nBody of scope.\n\nSection 2: Term\n\nBody of term.";
  const secs = splitSections(text);
  assert.ok(secs.length >= 3, `expected >=3 sections, got ${secs.length}`);
  assert.match(secs[0].text, /Intro paragraph/);
  assert.ok(secs.some((s) => /Section 1: Scope/.test(s.text)), "section heading not found");
  assert.ok(secs.some((s) => /Section 2: Term/.test(s.text)), "section heading not found");
});

test("splitSections: heading breaks even when under maxChars (mutation target: break section boundary)", () => {
  const text = "Short intro.\n\nHEADING ONE\n\nShort body one.\n\nHEADING TWO\n\nShort body two.";
  const secs = splitSections(text, 2000);
  assert.equal(secs.length, 3, `expected 3 sections, got ${secs.length}: ${JSON.stringify(secs.map(s=>s.text))}`);
});

test("splitSections: paraStyles styled heading breaks section", () => {
  const text = "Intro.\n\nStyled Heading\n\nBody.";
  const styles = [null, "Heading1", null];
  const secs = splitSections(text, 2000, styles);
  assert.ok(secs.length >= 2, `expected >=2, got ${secs.length}`);
  assert.ok(secs.some((s) => /Styled Heading/.test(s.text)));
});

test("splitSections: styleLevel propagated", () => {
  const text = "Intro.\n\nH1\n\nBody.";
  const styles = [null, "Heading1", null];
  const secs = splitSections(text, 2000, styles);
  const styled = secs.find((s) => /H1/.test(s.text));
  assert.ok(styled, "styled section missing");
  assert.equal(styled.styleLevel, 1);
});

test("splitSections: long paragraph becomes own section", () => {
  const long = "x".repeat(2000);
  const text = `Short.\n\n${long}\n\nShort2.`;
  const secs = splitSections(text, 2000);
  assert.ok(secs.some((s) => s.text === long), "long paragraph not isolated");
});

test("splitSections: maxChars splits accumulated paragraphs", () => {
  const paras = Array.from({ length: 5 }, (_, i) => "para " + i + " " + "y".repeat(500));
  const text = paras.join("\n\n");
  const secs = splitSections(text, 1000);
  assert.ok(secs.length > 1, `expected >1 section, got ${secs.length}`);
});

test("splitSections: normalizes CRLF (Word) to paragraph boundaries", () => {
  const text = "Para one.\r\n\r\nPara two.\r\nPara three.";
  const secs = splitSections(text);
  const all = secs.map((s) => s.text).join(" ");
  assert.ok(!all.includes("\r"), "CR remains");
  assert.match(all, /Para one/);
  assert.match(all, /Para two/);
  assert.match(all, /Para three/);
});

test("splitSections: paraStart/paraCount track paragraph indices", () => {
  const text = "A.\n\nB.\n\nC.";
  const secs = splitSections(text);
  assert.equal(secs.length, 1);
  assert.equal(secs[0].paraStart, 0);
  assert.equal(secs[0].paraCount, 3);
});

test("splitSections: section index sequential", () => {
  const text = "H1\n\na.\n\nH2\n\nb.";
  const secs = splitSections(text);
  secs.forEach((s, i) => assert.equal(s.index, i));
});

// ---- isHighSignal / sentence scoring ----

test("isHighSignal: modal signal makes short sentence high-signal (mutation target: drop modal signal)", () => {
  assert.equal(isHighSignal("The licensee shall comply."), true);
});

test("isHighSignal: 'must' modal", () => {
  assert.equal(isHighSignal("Party must deliver."), true);
});

test("isHighSignal: 'may not' modal", () => {
  assert.equal(isHighSignal("Licensee may not sublicense."), true);
});

test("isHighSignal: numeric signal", () => {
  assert.equal(isHighSignal("Payment due in 30 days."), true);
});

test("isHighSignal: currency signal", () => {
  assert.equal(isHighSignal("Fee of €1000 applies."), true);
});

test("isHighSignal: substantial clause without keywords (>=40 chars)", () => {
  const s = "This clause describes the general framework for cooperation between the parties involved.";
  assert.ok(s.length >= 40);
  assert.equal(isHighSignal(s), true);
});

test("isHighSignal: short non-signal sentence is low", () => {
  assert.equal(isHighSignal("Hello world."), false);
});

test("isHighSignal: boilerplate prefix returns false", () => {
  assert.equal(isHighSignal("Party a is the seller."), false);
});

test("isHighSignal: 'in witness whereof' boilerplate false", () => {
  assert.equal(isHighSignal("In witness whereof the parties have signed."), false);
});

// ---- compressSection ----

test("compressSection: returns same text if all sentences high-signal", () => {
  const text = "Payment due in 30 days. Fee of €1000 applies.";
  assert.equal(compressSection(text), text);
});

test("compressSection: drops low-signal sentences", () => {
  const text = "Hello world. Payment due in 30 days. Fee of €1000 applies. Foo bar. Baz qux.";
  const out = compressSection(text);
  assert.match(out, /Payment due in 30 days/);
  assert.ok(!out.includes("Hello world"), "low-signal not dropped");
  assert.ok(!out.includes("Foo bar"), "low-signal not dropped");
});

test("compressSection: floor guard returns original when too few kept", () => {
  const text = "Hello world. Foo bar. Baz qux. Qux baz. Payment due in 30 days.";
  const out = compressSection(text);
  assert.equal(out, text);
});

test("compressSection: joins kept sentences with space", () => {
  const text = "Hello world. Payment due in 30 days. Fee of €1000 applies. Foo bar.";
  const out = compressSection(text);
  assert.equal(out, "Payment due in 30 days. Fee of €1000 applies.");
});

test("compressSection: handles single sentence", () => {
  const text = "Payment due in 30 days.";
  assert.equal(compressSection(text), text);
});

test("compressSection: normalizes newlines to spaces", () => {
  const text = "Hello world.\nPayment due in 30 days.";
  const out = compressSection(text);
  assert.match(out, /Payment due in 30 days/);
});

// ---- extractDefinedTerms ----

test("extractDefinedTerms: quoted term + means", () => {
  const text = "\u201CAffiliate\u201D means any entity controlling the Company.";
  const terms = extractDefinedTerms(text);
  assert.equal(terms.length, 1);
  assert.equal(terms[0].term, "Affiliate");
  assert.match(terms[0].definition, /Affiliate/);
});

test("extractDefinedTerms: as defined in", () => {
  const text = "\u201CCompany\u201D as defined in Section 1 of this Agreement.";
  const terms = extractDefinedTerms(text);
  assert.equal(terms.length, 1);
  assert.equal(terms[0].term, "Company");
});

test("extractDefinedTerms: shall mean", () => {
  const text = "\u201CLicensee\u201D shall mean the party receiving the license.";
  const terms = extractDefinedTerms(text);
  assert.equal(terms.length, 1);
  assert.equal(terms[0].term, "Licensee");
});

test("extractDefinedTerms: multiple terms", () => {
  const text = "\u201CAffiliate\u201D means X. \u201CCompany\u201D means Y.";
  const terms = extractDefinedTerms(text);
  assert.equal(terms.length, 2);
  assert.deepEqual(terms.map((t) => t.term), ["Affiliate", "Company"]);
});

test("extractDefinedTerms: no terms returns []", () => {
  const terms = extractDefinedTerms("No defined terms here.");
  assert.deepEqual(terms, []);
});

test("extractDefinedTerms: ascii quotes", () => {
  const text = '"Vendor" means the supplier of goods.';
  const terms = extractDefinedTerms(text);
  assert.equal(terms.length, 1);
  assert.equal(terms[0].term, "Vendor");
});

test("extractDefinedTerms: definition capped at 220 chars", () => {
  const longDef = "means " + "x".repeat(300);
  const text = `\u201CTerm\u201D ${longDef}.`;
  const terms = extractDefinedTerms(text);
  assert.ok(terms.length >= 1);
  assert.ok(terms[0].definition.length <= 220);
});

// ---- lawDigest ----

test("lawDigest: source + section + first 2 sentences", () => {
  const chunk = { source_name: "GDPR", section: "Art. 5", content: "Principle one. Principle two. Principle three." };
  const out = lawDigest(chunk);
  assert.equal(out, "GDPR - Art. 5: Principle one. Principle two.");
});

test("lawDigest: without section", () => {
  const chunk = { source_name: "GDPR", content: "Principle one. Principle two." };
  const out = lawDigest(chunk);
  assert.equal(out, "GDPR: Principle one. Principle two.");
});

test("lawDigest: custom sentence count", () => {
  const chunk = { source_name: "X", content: "A. B. C. D." };
  const out = lawDigest(chunk, 1);
  assert.equal(out, "X: A.");
});

test("lawDigest: handles missing content", () => {
  const chunk = { source_name: "X", section: "S1" };
  const out = lawDigest(chunk);
  assert.equal(out, "X - S1: ");
});

test("lawDigest: collapses whitespace", () => {
  const chunk = { source_name: "X", content: "Line   one.\n  Line two." };
  const out = lawDigest(chunk);
  assert.equal(out, "X: Line one. Line two.");
});

// ---- estimateTokens ----

test("estimateTokens: ceil(len/4)", () => {
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
});

test("estimateTokens: empty string is 0", () => {
  assert.equal(estimateTokens(""), 0);
});

test("estimateTokens: coerces non-string", () => {
  assert.equal(estimateTokens(1234), 1);
});
