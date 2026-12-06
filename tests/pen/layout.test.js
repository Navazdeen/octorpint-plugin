"use strict";
/* Pen studio: handwriting pagination onto sheets (spec 2026-12-06 §3). Words are synthetic: one stroke each, x-height tall. */
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../../kobra_ui/static/js/pen/layout.js");

const O = { sheetMm: [180, 190], marginMm: 12, lineMm: 9, xHeightMm: 3, maxSheets: 20 };
const K = 3 / 0.123;                                   // mm per model unit at x-height 3 mm
// a word `w` model units wide: one stroke along its x-height box
const word = (w, block = 0, type = "p", text = "w") => ({ text, width: w, block, type, strokes: [[[0, 0], [w, -0.123], [w, 0]]] });
const words = (n, w, block = 0, type = "p") => Array.from({ length: n }, () => word(w, block, type));
const lineCount = (sheet) => new Set(sheet.lines.map((l) => l.y)).size;

test("scale is x-height over the model's 0.123", () => {
    assert.ok(Math.abs(L.scale(O) - K) < 1e-9);
});

test("toWord splits the engine's triplets into strokes", () => {
    const w = L.toWord("hi", new Float32Array([0, 0, 1, 0.1, -0.1, 1, 0.1, -0.1, 0, 0.2, 0, 1, 0.3, 0, 0]), 2, "li");
    assert.deepEqual(w.strokes.map((s) => s.length), [3, 2]);
    assert.ok(Math.abs(w.width - 0.3) < 1e-6);
    assert.deepEqual([w.text, w.block, w.type], ["hi", 2, "li"]);
});

test("fills a line then wraps", () => {
    // writable width 156 mm; a word of 1 unit is 24.4 mm, a space 0.16 units = 3.9 mm: 5 words fit (137 mm), 6 don't (165)
    const r = L.paginate(words(6, 1), O);
    assert.equal(r.lines, 2);
    assert.deepEqual(r.sheets[0].lines.map((l) => l.words), [5, 1]);
});

test("lines per sheet = floor((h - 2 margin) / lineMm)", () => {
    const r = L.paginate(words(20, 6), O);          // a 6-unit word fills a line alone; 20 so no line is left alone
    assert.equal(r.sheets.length, 2);
    assert.equal(lineCount(r.sheets[0]), 18);
});

test("paragraph gap is half a line", () => {
    const r = L.paginate([word(1, 0), word(1, 1)], O);
    const ys = r.sheets[0].lines.map((l) => l.y);
    assert.ok(Math.abs(ys[1] - ys[0] - 9 * 1.5) < 1e-9);
});

test("heading never last on a sheet", () => {
    // 16 body lines (0..16), gap, heading at 16.5..17.5 fits the 18.44 line units; gap, the next body line would end at
    // 19 > 18.44, so the heading would be last on the sheet: it moves to sheet 2 with its body.
    const ws = words(16, 6, 0).concat([word(6, 1, "h")]).concat(words(3, 6, 2));
    const r = L.paginate(ws, O);
    const lastOnFirst = r.sheets[0].lines[r.sheets[0].lines.length - 1];
    assert.notEqual(lastOnFirst.type, "h");
    assert.equal(r.sheets[1].lines[0].type, "h");
});

test("single last line never alone at top", () => {
    const r = L.paginate(words(19, 6, 0), O);       // 18 fit, the 19th would be alone on sheet 2
    assert.equal(lineCount(r.sheets[0]), 17);
    assert.equal(lineCount(r.sheets[1]), 2);
});

test("oversized word scaled to the line", () => {
    const r = L.paginate([word(10)], O);            // 244 mm wide on a 156 mm line
    const xs = r.sheets[0].strokes.flat().map((p) => p[0]);
    assert.ok(Math.abs(Math.min(...xs) - 12) < 1e-9 && Math.abs(Math.max(...xs) - 168) < 1e-9);
});

test("li indents 4 mm", () => {
    const r = L.paginate([word(1, 0, "li")], O);
    const xs = r.sheets[0].strokes.flat().map((p) => p[0]);
    assert.ok(Math.abs(Math.min(...xs) - 16) < 1e-9);
});

test("refuses past 20 sheets", () => {
    assert.throws(() => L.paginate(words(18 * 20 + 5, 6), O), (x) => x.code === "too-many-sheets" && x.sheets > 20);
});

test("strokes stay inside the margins", () => {
    const r = L.paginate(words(400, 1.3).map((w, i) => Object.assign(w, { block: Math.floor(i / 37) })), O);
    r.sheets.forEach((s) => s.strokes.forEach((st) => st.forEach(([x, y]) => {
        assert.ok(x >= 12 - 1e-9 && x <= 168 + 1e-9, "x " + x);
        assert.ok(y >= 12 - 1e-9 && y <= 178 + 1e-9, "y " + y);
    })));
});

test("estimate: the sheet count before writing, from the letters (never more than the real count)", () => {
    const blocks = [{ type: "p", text: "The quick brown fox jumps over the lazy dog. ".repeat(4).trim() }];
    assert.equal(L.estimateSheets(blocks, O), 1);
    const long = Array.from({ length: 60 }, () => ({ type: "p", text: "word ".repeat(400).trim() }));
    assert.ok(L.estimateSheets(long, O) > 20);
    // real words are wider than the estimate's letters: 4 letters at 0.12 units vs the measured ~0.14
    const ws = Array.from({ length: 400 }, () => word(4 * 0.14));
    const real = L.paginate(ws, Object.assign({}, O, { maxSheets: 99 })).sheets.length;
    assert.ok(L.estimateSheets([{ type: "p", text: "abcd ".repeat(400).trim() }], O) <= real);
});

test("no room for a line is refused, not Infinity sheets", () => {
    assert.throws(() => L.paginate([word(1)], Object.assign({}, O, { sheetMm: [180, 60], marginMm: 30 })), (x) => x.code === "no-room");
});
