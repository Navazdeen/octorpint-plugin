"use strict";
/* Pen studio phase 2: the handwriting template sheet (spec 2026-12-06-pen-hand §1, plan Task 2). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const T = require("../../kobra_ui/static/js/pen/template.js");
const A = require("../../kobra_ui/static/js/plot/art.js");

const JSON_PATH = path.join(__dirname, "../../services/pen_hand/pen_hand/template_v1.json");
const SVG_PATH = path.join(__dirname, "../../services/pen_hand/tests/data/template_v1.svg");
const ARUCO = require("./fixtures/aruco_4x4_50.json").markers;
const V1 = JSON.parse(fs.readFileSync(JSON_PATH, "utf8"));

const rects = () => [
    ...V1.markers.corners.map((m) => [m.x, m.y, V1.markerMm, V1.markerMm]),
    [V1.markers.template.x, V1.markers.template.y, V1.markerMm, V1.markerMm],
    ...V1.boxes.map((b) => [b.x, b.y - V1.labelMm, b.w, b.h + V1.labelMm]),   // a box with its printed word above it
];
const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

test("V1 equals template_v1.json", () => {
    assert.deepEqual(T.V1, V1);
});

test("16 words, each 2–12 lowercase letters, covering a–z and the common joins", () => {
    const words = V1.boxes.map((b) => b.word);
    assert.equal(words.length, 16);
    words.forEach((w) => assert.match(w, /^[a-z]{2,12}$/, w));
    const all = words.join(" ");
    "abcdefghijklmnopqrstuvwxyz".split("").forEach((c) => assert.ok(all.includes(c), "letter " + c));
    ["th", "he", "in", "er", "an", "ou", "ing", "tion"].forEach((j) => assert.ok(all.includes(j), "join " + j));
    assert.ok(words.some((w) => w.includes("d")) && words.some((w) => w.includes("t")));
});

test("boxes and markers inside 153 × 190 and not overlapping", () => {
    assert.deepEqual(V1.sheetMm, [153, 190]);
    assert.deepEqual(V1.markers.corners.map((m) => m.id), [0, 1, 2, 3]);
    assert.equal(V1.markers.template.id, 10 + V1.version);
    const r = rects();
    r.forEach((a) => assert.ok(a[0] >= 0 && a[1] >= 0 && a[0] + a[2] <= 153 && a[1] + a[3] <= 190, JSON.stringify(a)));
    for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) assert.ok(!overlap(r[i], r[j]), i + " overlaps " + j);
    V1.boxes.forEach((b) => assert.ok(b.w >= 55 && b.h >= 12, "box " + b.word + " is roomy enough"));
});

test("parses as lines at 153 × 190", () => {
    const svg = T.sheet(V1);
    const p = A.parseSvg(svg);
    assert.equal(p.width, 153);
    assert.equal(p.height, 190);
    assert.ok(p.items.length > 100);
    p.items.forEach((it) => assert.equal(it.kind, "stroke"));
    assert.equal(A.sniff("template.svg", new TextEncoder().encode(svg)), "lines");
});

test("marker bits match DICT_4X4_50 ids 0, 1, 2, 3 and 11", () => {
    [0, 1, 2, 3, 11].forEach((id) => assert.deepEqual(T.markerCells(id), ARUCO[String(id)], "marker " + id));
});

test("every black marker cell is hatched solid (lines at most 0.4 mm apart)", () => {
    const m = V1.markers.corners[0], cell = V1.markerMm / 6;
    const strokes = T.strokes(V1);
    const ys = new Set([m.y, m.y + cell]);              // the run's outline draws the cell's top and bottom edges
    strokes.forEach((s) => {
        if (s.length === 2 && s[0][1] === s[1][1] && s[0][1] > m.y && s[0][1] < m.y + cell
            && Math.min(s[0][0], s[1][0]) <= m.x + 0.01 && Math.max(s[0][0], s[1][0]) >= m.x + V1.markerMm - 0.01) ys.add(s[0][1]);
    });
    const sorted = [...ys].sort((a, b) => a - b);
    assert.ok(sorted.length >= Math.ceil(cell / 0.4) + 1, "lines across the top border row: " + sorted.length);
    for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i] - sorted[i - 1] <= 0.4 + 1e-9);
});

test("writes services/pen_hand/tests/data/template_v1.svg and it is unchanged", () => {
    const svg = T.sheet(V1);
    if (process.env.UPDATE) { fs.mkdirSync(path.dirname(SVG_PATH), { recursive: true }); fs.writeFileSync(SVG_PATH, svg); }
    assert.equal(fs.readFileSync(SVG_PATH, "utf8"), svg);
});
