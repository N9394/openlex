"use strict"
/**
 * Word parts that carry legal text outside word/document.xml: footnotes and
 * endnotes are read (in marked sections), comments are skipped by decision.
 * Built here with the repo's own zip writer, so the fixture is inspectable.
 */

const test = require("node:test")
const assert = require("node:assert/strict")
const { zip } = require("../src/docx_write")
const { docxText } = require("../src/docx_text")

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const para = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`
const document = `<w:document ${W}><w:body>${para("Main text.")}</w:body></w:document>`
const part = (body) => `<w:${body} ${W}></w:${body}>`

const docx = (extra = []) => zip([{ name: "word/document.xml", data: document }, ...extra])
const text = (buf) => docxText(buf)

test("footnotes are appended in a marked section", () => {
  const out = text(docx([{ name: "word/footnotes.xml", data: part("footnotes") + para("A definition lives here.") + "</w:footnotes>" }]))
  assert.match(out, /^Main text\./)
  assert.match(out, /\[Footnotes\]\nA definition lives here\./)
})

test("endnotes follow footnotes", () => {
  const out = text(docx([
    { name: "word/endnotes.xml", data: part("endnotes") + para("End note.") + "</w:endnotes>" },
    { name: "word/footnotes.xml", data: part("footnotes") + para("Foot note.") + "</w:footnotes>" },
  ]))
  assert.ok(out.indexOf("[Footnotes]") < out.indexOf("[Endnotes]"))
  assert.match(out, /Foot note\./)
  assert.match(out, /End note\./)
})

test("comments are never read as document text", () => {
  const out = text(docx([{ name: "word/comments.xml", data: part("comments") + para("Reviewer chatter.") + "</w:comments>" }]))
  assert.equal(out, "Main text.")
})

test("a document without extra parts is unchanged", () => {
  assert.equal(text(docx()), "Main text.")
})

test("separator-only footnotes add no empty section", () => {
  const out = text(docx([{ name: "word/footnotes.xml", data: `<w:footnotes ${W}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:sep/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote></w:footnotes>` }]))
  assert.equal(out, "Main text.")
})

test("entities and paragraph breaks inside a footnote survive", () => {
  const out = text(docx([{ name: "word/footnotes.xml", data: part("footnotes") + para("Haftung &amp; Gewährleistung") + para("Second line.") + "</w:footnotes>" }]))
  assert.match(out, /Haftung & Gewährleistung\nSecond line\./)
})
