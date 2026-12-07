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

// Marker ink, with a 0.4 mm pen (half width 0.2 mm), must cover the black cells solidly and stay out of the white ones:
// a pen line on a cell edge would grow the marker and shrink its white cells, and the detector then misreads it.
const PEN = 0.4, HALF = PEN / 2;
function markerLines(m) {
    const s = V1.markerMm;
    return T.strokes(V1).filter((l) => l.every((p) => p[0] >= m.x - 1 && p[0] <= m.x + s + 1 && p[1] >= m.y - 1 && p[1] <= m.y + s + 1));
}

test("every black marker cell is covered solidly by the 0.4 mm pen", () => {
    [V1.markers.corners[0], V1.markers.template].forEach((m) => {
        const cells = T.markerCells(m.id), cell = V1.markerMm / 6, lines = markerLines(m);
        cells.forEach((row, r) => row.forEach((black, c) => {
            if (!black) return;
            for (let fy = 0.05; fy < 1; fy += 0.1) for (let fx = 0.05; fx < 1; fx += 0.1) {   // sample points in the cell
                const x = m.x + (c + fx) * cell, y = m.y + (r + fy) * cell;
                const inked = lines.some((l) => l.length === 2 && Math.abs(l[0][1] - y) <= HALF + 1e-9
                    && x >= Math.min(l[0][0], l[1][0]) - HALF - 1e-9 && x <= Math.max(l[0][0], l[1][0]) + HALF + 1e-9);
                assert.ok(inked, "marker " + m.id + " cell " + r + "," + c + " has a gap at " + x.toFixed(2) + "," + y.toFixed(2));
            }
        }));
    });
});

test("marker ink stays out of the white cells and inside the marker", () => {
    [V1.markers.corners[0], V1.markers.corners[2], V1.markers.template].forEach((m) => {
        const cells = T.markerCells(m.id), cell = V1.markerMm / 6;
        markerLines(m).forEach((l) => {
            const [a, b] = l, n = 40;
            for (let i = 0; i <= n; i++) {
                const x = a[0] + (b[0] - a[0]) * i / n, y = a[1] + (b[1] - a[1]) * i / n;
                for (const [dx, dy] of [[-HALF, 0], [HALF, 0], [0, -HALF], [0, HALF]]) {   // the pen's reach around the point
                    const px = x + dx * 0.999, py = y + dy * 0.999;
                    const c = Math.floor((px - m.x) / cell), r = Math.floor((py - m.y) / cell);
                    assert.ok(r >= 0 && r < 6 && c >= 0 && c < 6, "marker " + m.id + " ink outside the marker");
                    assert.equal(cells[r][c], 1, "marker " + m.id + " ink in white cell " + r + "," + c);
                }
            }
        });
    });
});

test("writes services/pen_hand/tests/data/template_v1.svg and it is unchanged", () => {
    const svg = T.sheet(V1);
    if (process.env.UPDATE) { fs.mkdirSync(path.dirname(SVG_PATH), { recursive: true }); fs.writeFileSync(SVG_PATH, svg); }
    assert.equal(fs.readFileSync(SVG_PATH, "utf8"), svg);
});

test("every marker keeps 3 mm of clear paper around it (ArUco needs a quiet zone)", () => {
    const ms = V1.markers.corners.concat([V1.markers.template]);
    const others = V1.boxes.map((b) => [b.x, b.y - V1.labelMm, b.w, b.h + V1.labelMm]);
    ms.forEach((m) => {
        const zone = [m.x - 3, m.y - 3, V1.markerMm + 6, V1.markerMm + 6];
        others.forEach((r) => assert.ok(!overlap(zone, r), "marker " + m.id + " crowded"));
    });
});

/* The download is a PDF (A4, the sheet at its true size in the middle, so a printer's margins never clip a marker). */
const PT = 72 / 25.4;
test("pdf(): a one-page A4 PDF whose xref points at every object", () => {
    const pdf = T.pdf(V1);
    assert.match(pdf, /^%PDF-1\.4\n/);
    assert.match(pdf, /%%EOF\n$/);
    assert.match(pdf, /\/MediaBox \[0 0 595\.28 841\.89\]/);
    assert.ok(/^[\x00-\x7f]*$/.test(pdf), "ASCII only, so string offsets are byte offsets");
    const xref = +pdf.match(/startxref\n(\d+)\n/)[1];
    assert.equal(pdf.slice(xref, xref + 4), "xref");
    const offs = pdf.slice(xref).match(/^\d{10} 00000 n $/gm).map((l) => +l.slice(0, 10));
    offs.forEach((o, i) => assert.equal(pdf.slice(o, o + String(i + 1).length + 6), (i + 1) + " 0 obj"));
    const len = +pdf.match(/\/Length (\d+)/)[1], s = pdf.indexOf("stream\n") + 7;
    assert.equal(pdf.slice(s + len, s + len + 10), "\nendstream");
});

test("pdf(): every stroke of the sheet, 0.4 mm round pen, centred at true size", () => {
    const pdf = T.pdf(V1), lines = T.strokes(V1);
    assert.equal((pdf.match(/ m\n/g) || []).length, lines.length);
    assert.match(pdf, new RegExp((0.4 * PT).toFixed(2) + " w 1 J 1 j"));
    const ox = (210 - V1.sheetMm[0]) / 2, oy = (297 - V1.sheetMm[1]) / 2, p = lines[0][0];
    const first = pdf.match(/([\d.]+) ([\d.]+) m\n/);
    assert.ok(Math.abs(+first[1] - (ox + p[0]) * PT) < 0.01 && Math.abs(+first[2] - (297 - oy - p[1]) * PT) < 0.01);
});

test("pdf(): pdf.js opens it as one A4 page with the strokes", async () => {
    const dir = path.join(__dirname, "../../kobra_ui/static/vendor/pdfjs/");
    const pj = await import(dir + "pdf.min.mjs");
    pj.GlobalWorkerOptions.workerSrc = dir + "pdf.worker.min.mjs";
    const doc = await pj.getDocument({ data: new Uint8Array(Buffer.from(T.pdf(V1), "latin1")), isEvalSupported: false, useWorkerFetch: false }).promise;
    assert.equal(doc.numPages, 1);
    const page = await doc.getPage(1);
    assert.deepEqual(page.view.map((v) => Math.round(v)), [0, 0, 595, 842]);
    const ops = await page.getOperatorList();
    assert.ok(ops.fnArray.length > T.strokes(V1).length);
});
