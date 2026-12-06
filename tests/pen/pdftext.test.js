"use strict";
/* Pen studio: PDF text items to blocks (spec 2026-12-06 §3). Items look like pdf.js getTextContent() items. */
const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../../kobra_ui/static/js/pen/pdftext.js");

// one text item at (x, y) in PDF points (y up), font size h
const it = (str, x, y, h = 11) => ({ str, transform: [h, 0, 0, h, x, y], height: h, width: str.length * h * 0.5, hasEOL: false });
// lines of body text, 14 pt apart from the top of a page
const body = (lines, top = 760, x = 72) => lines.map((s, i) => it(s, x, top - i * 14));

test("joins lines into paragraphs", () => {
    const b = T.joinItems([body(["The sun warms the sea and", "the vapour rises."])]);
    assert.deepEqual(b, [{ type: "p", text: "The sun warms the sea and the vapour rises." }]);
});

test("a wide gap starts a new paragraph", () => {
    const b = T.joinItems([[it("First paragraph.", 72, 760), it("Second one.", 72, 720)]]);
    assert.deepEqual(b.map((x) => x.text), ["First paragraph.", "Second one."]);
});

test("items on one baseline join in x order", () => {
    const b = T.joinItems([[it("world", 120, 760), it("hello", 72, 760)]]);
    assert.equal(b[0].text, "hello world");
});

test("bigger font is a heading", () => {
    const page = [it("The water cycle", 72, 780, 18)].concat(body(["Water moves around.", "It never stops.", "Rain falls."], 750));
    const b = T.joinItems([page]);
    assert.deepEqual(b[0], { type: "h", text: "The water cycle" });
    assert.equal(b[1].type, "p");
});

test("bullets become li", () => {
    const b = T.joinItems([body(["Key words", "• evaporation: liquid to gas", "- condensation: gas to liquid", "1. precipitation: rain"])]);
    assert.deepEqual(b.slice(1), [
        { type: "li", text: "evaporation: liquid to gas" },
        { type: "li", text: "condensation: gas to liquid" },
        { type: "li", text: "precipitation: rain" },
    ]);
});

test("hyphen at line end joins the word", () => {
    const b = T.joinItems([body(["the process of evapo-", "ration starts"])]);
    assert.equal(b[0].text, "the process of evaporation starts");
});

test("a paragraph runs on across a page break", () => {
    const b = T.joinItems([body(["It keeps going and"]), body(["going to the end."])]);
    assert.deepEqual(b.map((x) => x.text), ["It keeps going and going to the end."]);
});

test("round trip through the editable text", () => {
    const blocks = [{ type: "h", text: "Key words" }, { type: "p", text: "Water moves." }, { type: "li", text: "one" }, { type: "li", text: "two" }, { type: "p", text: "End." }];
    const text = T.blocksToText(blocks);
    assert.equal(text, "# Key words\n\nWater moves.\n\n- one\n- two\n\nEnd.");
    assert.deepEqual(T.textToBlocks(text), blocks);
});

test("typed text without markers is paragraphs", () => {
    assert.deepEqual(T.textToBlocks("Dear Nani,\nthank you.\n\nLove"), [{ type: "p", text: "Dear Nani, thank you." }, { type: "p", text: "Love" }]);
});

function fakeLib(pages) {
    return { getDocument: () => ({ promise: Promise.resolve({ numPages: pages.length,
        getPage: (n) => Promise.resolve({ getTextContent: () => Promise.resolve({ items: pages[n - 1] }) }) }) }) };
}

test("extract counts pages and words", async () => {
    const r = await T.extract(new ArrayBuffer(8), { lib: fakeLib([body(["one two three"]), body(["four five"])]) });
    assert.equal(r.pages, 2);
    assert.equal(r.words, 5);
    assert.equal(r.blocks[0].text, "one two three four five");
});

test("extract reports no text", async () => {
    await assert.rejects(T.extract(new ArrayBuffer(8), { lib: fakeLib([[], [it("   ", 72, 700)]]) }),
        { message: "This PDF has no text in it (a scan?). Type or paste the text instead." });
});

test("the vendored pdf.js reads a real PDF into blocks", async () => {
    const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");
    const lib = await import(pathToFileURL(path.join(__dirname, "../../kobra_ui/static/vendor/pdfjs/pdf.min.mjs")).href);
    lib.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(__dirname, "../../kobra_ui/static/vendor/pdfjs/pdf.worker.min.mjs")).href;
    const buf = fs.readFileSync(path.join(__dirname, "fixtures/notes.pdf"));
    const r = await T.extract(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), { lib });
    assert.equal(r.pages, 2);
    assert.deepEqual(r.blocks, [
        { type: "h", text: "The water cycle" },
        { type: "p", text: "The sun warms the sea and the vapour rises and cools into clouds." },
        { type: "p", text: "Key words" },
        { type: "li", text: "evaporation: liquid to gas" },
        { type: "li", text: "condensation: gas to liquid" },
        { type: "p", text: "Most of the rain that falls on land runs back to the sea in rivers." },
    ]);
});
