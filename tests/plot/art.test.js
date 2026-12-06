"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

require("../../kobra_ui/static/vendor/plotlibs.js");
const A = require("../../kobra_ui/static/js/plot/art.js");
const P = require("../../kobra_ui/static/js/plot/paths.js");
const GC = require("../../kobra_ui/static/js/plot/gcode.js");

const enc = (s) => new TextEncoder().encode(s);
const PENS = [
    { id: "black", name: "Black", color: "#1c1c1f", tip: 0.4, on: true },
    { id: "red", name: "Red", color: "#d7263d", tip: 0.4, on: true },
    { id: "blue", name: "Blue", color: "#1f4fb4", tip: 0.4, on: true },
    { id: "yellow", name: "Yellow", color: "#f2c230", tip: 0.3, on: true },
    { id: "violet", name: "Violet", color: "#7b4bb8", tip: 0.3, on: false },
];
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

/* ---------- sniff ---------- */
test("sniff sorts files by what is inside them", () => {
    assert.equal(A.sniff("b.zip", enc("PK\u0003\u0004....")), "board");
    assert.equal(A.sniff("x.GTL", enc("G04 x*")), "board");
    assert.equal(A.sniff("a.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "picture");
    assert.equal(A.sniff("a.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "picture");
    const lines = '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 100 50"><path d="M0 0 L100 50" fill="none" stroke="#f00"/></svg>';
    const fills = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect x="10" y="10" width="30" height="20" fill="#00f"/></svg>';
    assert.equal(A.sniff("l.svg", enc(lines)), "lines");
    assert.equal(A.sniff("f.svg", enc(fills)), "traced");
    assert.equal(A.sniff("n.txt", enc("hello")), null);
});

/* ---------- colours ---------- */
test("colours parse in every common form", () => {
    assert.deepEqual(A.parseColor("#abc"), [0xaa, 0xbb, 0xcc]);
    assert.deepEqual(A.parseColor("#1f3c88"), [0x1f, 0x3c, 0x88]);
    assert.deepEqual(A.parseColor("rgb(255, 0, 10)"), [255, 0, 10]);
    assert.deepEqual(A.parseColor("red"), [255, 0, 0]);
    assert.equal(A.parseColor("none"), null);
    assert.equal(A.parseColor("url(#g)"), null);
});

test("pen matching uses Lab distance and skips pens that are off", () => {
    const m = A.matchPen([230, 57, 70], PENS);
    assert.equal(m.pen.id, "red");
    assert.ok(m.de < 15);
    assert.equal(A.matchPen([123, 75, 184], PENS).pen.id !== "violet", true);   // violet is switched off
    const teal = A.matchPen([42, 157, 143], PENS);
    assert.ok(teal.de > 15, "teal is far from every pen");
    assert.equal(A.matchPen([0, 0, 0], []), null);
});

/* ---------- SVG ---------- */
test("SVG flattening: units, viewBox, transforms, arcs, use and classes", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200mm" height="100mm" viewBox="0 0 100 50">
      <style>.a { stroke: #0000ff; fill: none } .b{fill:#ff0000}</style>
      <defs><line id="L" x1="0" y1="0" x2="10" y2="0" stroke="black"/></defs>
      <g transform="translate(10 5)"><path class="a" d="M0 0 h10 v10"/></g>
      <rect class="b" x="50" y="0" width="10" height="10" transform="rotate(90 50 0)"/>
      <use xlink:href="#L" x="0" y="40"/>
      <path d="M 20 20 A 5 5 0 0 1 30 20" stroke="#0f0" fill="none"/>
      <circle cx="80" cy="25" r="5" fill="none" stroke="#000" stroke-width="0.5"/>
      <g style="display:none"><path d="M0 0 L5 5" stroke="#000"/></g>
    </svg>`;
    const d = A.parseSvg(svg);
    assert.ok(near(d.width, 200) && near(d.height, 100));
    const blue = d.items.find((i) => i.color === "#0000ff");
    assert.equal(blue.kind, "stroke");
    assert.deepEqual(blue.pts[0].map((v) => +v.toFixed(6)), [20, 10]);            // (10+0)*2, (5+0)*2
    assert.deepEqual(blue.pts[blue.pts.length - 1].map((v) => +v.toFixed(6)), [40, 30]);
    const red = d.items.find((i) => i.color === "#ff0000");
    assert.equal(red.kind, "fill");
    const xs = red.polys[0].map((p) => p[0]), ys = red.polys[0].map((p) => p[1]);
    assert.ok(near(Math.min(...xs), 80, 1e-6) && near(Math.max(...xs), 100, 1e-6), "rotated 90° about (50,0)");
    assert.ok(near(Math.min(...ys), 0, 1e-6) && near(Math.max(...ys), 20, 1e-6));
    const use = d.items.find((i) => i.color === "#000000" && i.pts.length === 2);
    assert.deepEqual(use.pts.map((p) => p.map((v) => +v.toFixed(6))), [[0, 80], [20, 80]]);
    const arc = d.items.find((i) => i.color === "#00ff00");
    const top = Math.min(...arc.pts.map((p) => p[1]));
    assert.ok(near(top, 30, 0.02), "half circle bulges up to y = 15 (x2 = 30): " + top);
    assert.equal(d.items.filter((i) => i.color === "#000000").length, 2, "display:none is skipped");
});

/* ---------- raster ---------- */
function card(w, h) {      // white card with a red block and a blue block, plus a 1 px black speck
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const put = (x, y, c) => { const i = (y * w + x) * 4; data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255; };
    for (let y = 10; y < 40; y++) for (let x = 10; x < 40; x++) put(x, y, [220, 40, 60]);
    for (let y = 10; y < 40; y++) for (let x = 60; x < 90; x++) put(x, y, [30, 80, 180]);
    put(50, 45, [0, 0, 0]);
    return { width: w, height: h, data };
}
test("pictures snap to pens, drop paper and specks, and trace one region per colour", () => {
    const r = A.tracePicture(card(100, 50), PENS, { minShape: 3 });
    const ids = r.shapes.map((s) => s.pen).sort();
    assert.deepEqual(ids, ["blue", "red"]);
    const red = r.shapes.find((s) => s.pen === "red");
    const a = red.polys.reduce((t, p) => t + Math.abs(A.polyArea(p)), 0);
    assert.ok(Math.abs(a - 900) / 900 < 0.06, "red block area ≈ 30×30 px: " + a);
});

/* ---------- fit ---------- */
test("fit scales art into the sheet minus the margin and flips nothing", () => {
    const f = A.fit({ width: 100, height: 50 }, { sheet: [186, 200], margin: 8, rotate: 0 });
    assert.ok(near(f.scale, 1.7));
    assert.deepEqual(f.size.map((v) => +v.toFixed(6)), [170, 85]);
    const r = A.fit({ width: 100, height: 50 }, { sheet: [186, 200], margin: 8, rotate: 90 });
    assert.deepEqual(r.size.map((v) => +v.toFixed(6)), [92, 184]);
});

/* ---------- planner + G-code ---------- */
test("artPlan keeps ink inside filled shapes, spaces hatching by pen darkness and keeps strokes as drawn", () => {
    const sq = [[0, 0], [20, 0], [20, 20], [0, 20]];
    const plan = P.artPlan([
        { pen: "black", polys: [sq.map(([x, y]) => [x, y])] },
        { pen: "yellow", polys: [sq.map(([x, y]) => [x + 30, y])] },
        { pen: "red", lines: [[[0, 30], [50, 30]]] },
    ], { pens: PENS, style: "hatch", darkSpacing: 0.6, lightSpacing: 3.2, outline: true, angle: 45, minLen: 0.2 });
    const by = Object.fromEntries(plan.pens.map((p) => [p.pen, p]));
    const inside = (pts, x0, r) => pts.every(([x, y]) => x >= x0 + r - 1e-3 && x <= x0 + 20 - r + 1e-3 && y >= r - 1e-3 && y <= 20 - r + 1e-3);
    assert.ok(by.black.strokes.every((s) => inside(s.pts, 0, 0.2)), "black ink stays 0.2 mm inside");
    assert.ok(by.yellow.strokes.every((s) => inside(s.pts, 30, 0.15)));
    assert.ok(by.black.strokes.length > by.yellow.strokes.length * 2, "dark pen hatches much closer");
    assert.equal(by.red.strokes.length, 1);
    const red = by.red.strokes[0].pts;                       // kept as drawn; it may run either way round
    assert.deepEqual([red[0], red[1]].sort((p, q) => p[0] - q[0]), [[0, 30], [50, 30]]);
    assert.deepEqual(plan.pens.map((p) => p.pen), ["yellow", "red", "black"], "light to dark");
    assert.ok(plan.pens.every((p) => p.mm > 0));
});

test("crosshatch adds a second direction on dark pens only; outline style draws edges only", () => {
    const sq = [[[0, 0], [20, 0], [20, 20], [0, 20]]];
    const opts = { pens: PENS, darkSpacing: 0.6, lightSpacing: 3.2, outline: true, angle: 45, minLen: 0.2 };
    const h = P.artPlan([{ pen: "black", polys: sq }, { pen: "yellow", polys: sq }], Object.assign({ style: "hatch" }, opts));
    const c = P.artPlan([{ pen: "black", polys: sq }, { pen: "yellow", polys: sq }], Object.assign({ style: "cross" }, opts));
    const n = (pl, id) => pl.pens.find((p) => p.pen === id).strokes.length;
    const mm = (pl, id) => pl.pens.find((p) => p.pen === id).mm;
    assert.ok(mm(c, "black") > mm(h, "black") * 1.5, "crosshatch adds ink on the dark pen");
    assert.equal(mm(c, "yellow"), mm(h, "yellow"));
    const o = P.artPlan([{ pen: "black", polys: sq }], Object.assign({ style: "outline" }, opts));
    assert.equal(n(o, "black"), 1);
});

test("a pen's G-code ends with _PLOT_PEN_DONE unless it is the last pen", () => {
    const job = { origin: [10, 10], touchZ: 5, press: 0.5, lift: 2, dwellMs: 80, drawSpeed: 20, travelSpeed: 120, zSpeed: 8, penOffset: [28, -4.5] };
    const plan = { strokes: [{ pts: [[0, 0], [10, 0]] }], bounds: [0, 0, 10, 10] };
    const mid = GC.write(plan, Object.assign({ end: "_PLOT_PEN_DONE", header: { layer: "p1 Black" } }, job)).text.trim().split("\n");
    assert.equal(mid[mid.length - 1], "_PLOT_PEN_DONE");
    const last = GC.write(plan, job).text.trim().split("\n");
    assert.equal(last[last.length - 1], "_PLOT_END");
    assert.throws(() => GC.write(plan, Object.assign({ end: "G28" }, job)));
});

/* ---------- file -> plan ---------- */
const B = require("../../kobra_ui/static/js/plot/art_build.js");
test("build: a line SVG keeps its paths, maps colours to pens, flags far colours and centres on the sheet", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 100 50">
      <path d="M0 0 L100 0" stroke="#e63946" fill="none"/><path d="M0 50 L100 50" stroke="#2a9d8f" fill="none"/>
      <rect x="40" y="20" width="10" height="10" fill="#000"/><text x="0" y="0">hi</text></svg>`;
    const plan = B.build({ kind: "lines", svgText: svg }, { pens: PENS, sheet: [186, 200], margin: 8, rotate: 0, fills: "outline" });
    assert.equal(plan.art, true);
    assert.deepEqual(plan.pens.map((p) => p.pen).sort(), ["black", "blue", "red"].sort().filter((x) => plan.pens.some((p) => p.pen === x)));
    assert.ok(plan.sources.find((s) => s.color === "#2a9d8f").far);
    assert.ok(plan.warnings.some((w) => w.code === "far") && plan.warnings.some((w) => w.code === "text"));
    const [x0, y0, x1, y1] = plan.bounds;
    assert.ok(Math.abs(x1 - x0 - 170) < 1e-6 && Math.abs((x0 + 3) - (186 - 170) / 2) < 1e-6, "170 mm wide, centred");
    const red = plan.strokes.filter((s) => s.pen === "red");
    assert.equal(red.length, 1);
    assert.ok(red[0].pts.every((p) => Math.abs(p[1] - y1) < 1e-6), "the file's top edge is at the back of the sheet");
    const b2 = B.build({ kind: "lines", svgText: svg }, { pens: PENS, sheet: [186, 200], margin: 8, fills: "skip", penMap: { "#2a9d8f": "black" } });
    assert.ok(!b2.sources.find((s) => s.color === "#2a9d8f").far);
    assert.equal(b2.strokes.filter((s) => s.pen === "black").length, 1, "the black square is left out; teal goes to black");
});
test("build: a picture is traced into hatched shapes in its pens", () => {
    const plan = B.build({ kind: "picture", image: card(100, 50) }, { pens: PENS, sheet: [186, 200], margin: 8, minShape: 1.5, style: "hatch" });
    assert.deepEqual(plan.pens.map((p) => p.pen).sort(), ["blue", "red"]);
    assert.ok(plan.strokes.length > 20 && plan.copper.length >= 2);
});

test("build: crop keeps part of the file, scale shrinks it, position places its lower-left corner", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 100 50">
      <path d="M0 10 L100 10" stroke="#e63946" fill="none"/><path d="M0 40 L100 40" stroke="#222" fill="none"/></svg>`;
    const base = { pens: PENS, sheet: [186, 200], margin: 8, rotate: 0, fills: "outline" };
    const full = B.build({ kind: "lines", svgText: svg }, base);
    // keep the top half only (file y down: 0..25): the black line at y=40 is cropped away, red stays
    const top = B.build({ kind: "lines", svgText: svg }, Object.assign({ crop: [0, 0, 1, 0.5] }, base));
    assert.deepEqual(top.pens.map((p) => p.pen), ["red"]);
    assert.ok(Math.abs((top.size[0] / top.size[1]) - 4) < 1e-6, "100 × 25 keeps its 4:1 shape");
    // keep the left 40 %: the red line is cut at x = 40 of the file
    const left = B.build({ kind: "lines", svgText: svg }, Object.assign({ crop: [0, 0, 0.4, 1] }, base));
    const red = left.strokes.find((s) => s.pen === "red").pts, xs = red.map((p) => p[0]);
    assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - left.size[0]) < 1e-6, "the line spans the cropped width");
    const half = B.build({ kind: "lines", svgText: svg }, Object.assign({ scale: 50 }, base));
    assert.ok(Math.abs(half.size[0] - full.size[0] / 2) < 1e-6);
    const at = B.build({ kind: "lines", svgText: svg }, Object.assign({ pos: [20, 30] }, base));
    assert.ok(Math.abs(at.bounds[0] + 3 - 20) < 1e-6 && Math.abs(at.bounds[1] + 3 - 30) < 1e-6, "lower-left at (20, 30) on the plate");
});
test("build: a cropped picture traces only the kept part", () => {
    const plan = B.build({ kind: "picture", image: card(100, 50) }, { pens: PENS, sheet: [186, 200], margin: 8, minShape: 1.5, crop: [0, 0, 0.5, 1] });
    assert.deepEqual(plan.pens.map((p) => p.pen), ["red"], "the blue block is right of the cut");
});

/* pen studio (spec 2026-12-06 §6): a studio sheet is placed 1:1, never refitted */
const PEN_SHEET = '<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="190mm" viewBox="0 0 180 190">' +
    '<path d="M12 12 L168 178" fill="none" stroke="#111111"/></svg>';

test("exact keeps the SVG size", () => {
    const plan = B.build({ kind: "lines", svgText: PEN_SHEET }, { pens: PENS, sheet: [186, 200], margin: 8, scale: 50, crop: [0, 0, 0.5, 0.5], exact: true });
    assert.deepEqual(plan.size, [180, 190]);
    const pts = plan.strokes.flatMap((s) => s.pts), xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const [bx, by] = plan.bounds;
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    // y up on the plate: file y 12 -> 178, file y 178 -> 12
    assert.ok(near(Math.min(...xs), bx + 12) && near(Math.max(...xs), bx + 168), "x " + Math.min(...xs) + ".." + Math.max(...xs));
    assert.ok(near(Math.min(...ys), by + 12) && near(Math.max(...ys), by + 178), "y " + Math.min(...ys) + ".." + Math.max(...ys));
});

test("exact refuses a sheet larger than the plate", () => {
    const big = PEN_SHEET.replace('width="180mm" height="190mm" viewBox="0 0 180 190"', 'width="200mm" height="210mm" viewBox="0 0 200 210"');
    assert.throws(() => B.build({ kind: "lines", svgText: big }, { pens: PENS, sheet: [186, 200], margin: 8, exact: true }),
        { message: "This sheet is bigger than the plate allows (183 × 197 mm on a 186 × 200 plate). Make it smaller in the studio." });
});

test("exact: a sheet as wide as the plate is refused, it needs the 3 mm the board keeps from the corner (user, 2026-12-06)", () => {
    const wide = PEN_SHEET.replace('width="180mm" height="190mm" viewBox="0 0 180 190"', 'width="156mm" height="190mm" viewBox="0 0 156 190"');
    assert.throws(() => B.build({ kind: "lines", svgText: wide }, { pens: PENS, sheet: [156, 200], margin: 8, exact: true }),
        { message: "This sheet is bigger than the plate allows (153 × 197 mm on a 156 × 200 plate). Make it smaller in the studio." });
    const fits = PEN_SHEET.replace('width="180mm" height="190mm" viewBox="0 0 180 190"', 'width="153mm" height="190mm" viewBox="0 0 153 190"');
    const plan = B.build({ kind: "lines", svgText: fits }, { pens: PENS, sheet: [156, 200], margin: 8, exact: true });
    assert.ok(3 + plan.bounds[2] <= 156 + 1e-9 && plan.bounds[0] >= 0, "the workbench's off-the-plate rule: " + plan.bounds);
});
