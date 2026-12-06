"use strict";
/* Pen studio: SVG sheets and drawing placement (spec 2026-12-06 §4, §5). Output is read back with the plotter's own parser. */
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../kobra_ui/static/js/pen/svg.js");
const A = require("../../kobra_ui/static/js/plot/art.js");

const SHEET = [180, 190];
const strokes = [[[12, 12], [40, 20], [60, 12]], [[100, 50], [120, 60]], [[30, 170], [150, 175]]];
const bbox = (ss) => {
    const p = ss.flat();
    const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

test("round-trips through KobraPlotArt.parseSvg", () => {
    const text = S.sheetSvg(strokes, { sheetMm: SHEET, color: "#1a237e" });
    const p = A.parseSvg(text);
    assert.equal(p.width, 180);
    assert.equal(p.height, 190);
    assert.equal(p.items.length, 3);
    p.items.forEach((it) => { assert.equal(it.kind, "stroke"); assert.equal(it.color, "#1a237e"); });
    assert.ok(near(p.items[0].pts[0][0], 12) && near(p.items[0].pts[0][1], 12));
    assert.ok(near(p.items[2].pts[1][0], 150) && near(p.items[2].pts[1][1], 175));
});

test("sniffs as lines", () => {
    const text = S.sheetSvg(strokes, { sheetMm: SHEET, color: "#111111" });
    assert.equal(A.sniff("sheet-01.svg", new TextEncoder().encode(text)), "lines");
});

test("numbers have at most 3 decimals and paths start with M", () => {
    const text = S.sheetSvg([[[1 / 3, 2 / 3], [10.123456, 5]]], { sheetMm: SHEET, color: "#000000" });
    assert.match(text, /d="M0\.333 0\.667 L10\.123 5"/);
    assert.match(text, /width="180mm" height="190mm" viewBox="0 0 180 190"/);
});

test("refuses a colour that isn't #rrggbb", () => {
    assert.throws(() => S.sheetSvg(strokes, { sheetMm: SHEET, color: "red" }), /colour/);
});

// a drawing in engine units, roughly centred on 0 with its longer side ~1 (like PenGPT's sketches): 2 wide, 1 tall here
const drawing = [[[-1, -0.5], [1, 0.5]], [[-1, 0.5], [1, -0.5]]];

test("drawing centred and sized", () => {
    const out = S.drawingSheet(drawing, { sheetMm: SHEET, marginMm: 12, longestMm: 120 });
    const b = bbox(out);
    assert.ok(near(b[2] - b[0], 120), "width " + (b[2] - b[0]));
    assert.ok(near(b[3] - b[1], 60), "height " + (b[3] - b[1]));
    assert.ok(near((b[0] + b[2]) / 2, 90) && near((b[1] + b[3]) / 2, 95));
});

test("caption below and inside margins", () => {
    const caption = [[[0, 0], [50, 0], [50, -4]]];                // 50 x 4 mm, any origin
    const out = S.drawingSheet(drawing, { sheetMm: SHEET, marginMm: 12, longestMm: 170, caption });
    const pic = bbox(out.slice(0, 2)), cap = bbox(out.slice(2));
    assert.ok(cap[1] >= pic[3] + 6 - 0.01, "caption sits 6 mm under the drawing");
    assert.ok(near((cap[0] + cap[2]) / 2, 90));
    const all = bbox(out);
    assert.ok(all[0] >= 12 - 0.01 && all[2] <= 168 + 0.01 && all[1] >= 12 - 0.01 && all[3] <= 178 + 0.01);
});

test("a drawing that can't fit with its caption shrinks", () => {
    const tall = [[[0, -1], [0, 1]], [[-0.2, 0], [0.2, 0]]];        // 0.4 wide, 2 tall
    const caption = [[[0, 0], [60, 0], [60, -8]]];
    const out = S.drawingSheet(tall, { sheetMm: SHEET, marginMm: 12, longestMm: 170, caption });
    const all = bbox(out);
    assert.ok(all[1] >= 12 - 0.01 && all[3] <= 178 + 0.01);
    const pic = bbox(out.slice(0, 2));
    assert.ok(near(pic[3] - pic[1], 166 - 6 - 8), "drawing height " + (pic[3] - pic[1]));
});
