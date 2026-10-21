"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

require("../../kobra_ui/static/vendor/plotlibs.js");
const G = require("../../kobra_ui/static/js/plot/gerber.js");
const P = require("../../kobra_ui/static/js/plot/paths.js");
const GC = require("../../kobra_ui/static/js/plot/gcode.js");

const ZIP555 = path.join(__dirname, "fixtures", "Gerber_PCB_555 timer_2026-10-21.zip");
const JOB = {
    origin: [42, 31.5], touchZ: 10, press: 0.5, lift: 2.0, dwellMs: 80, drawSpeed: 20, travelSpeed: 120, zSpeed: 8,
    penOffset: [28, -4.5], limits: { x: [-14, 235], y: [-3, 240], z: [-4, 250] },
    header: { design: "555 timer", revision: 2, layer: "top", settings: { tip: 0.4, overlap: 25 } },
};
const job = (o) => Object.assign({}, JOB, o || {});
const plan = (strokes, w, h) => ({ strokes: strokes.map((pts) => ({ pass: 1, kind: "trace", pts, feature: 0 })), bounds: [0, 0, w || 10, h || 10], warnings: [] });
const body = (text) => text.split("\n").filter((l) => l && !l.startsWith(";"));

async function plan555() {
    const imp = await G.importFiles(await G.unpack([{ name: path.basename(ZIP555), data: new Uint8Array(fs.readFileSync(ZIP555)) }]));
    return P.plan(imp.layers.top, imp.drill, { tip: 0.4, overlap: 0.25, passes: 1, fill: "hatch", holeMin: 0.6, mirror: false, rotate: 0, plate: [70, 100] }, imp.layers.outline);
}

test("no E words anywhere", async () => {
    const r = GC.write(await plan555(), job());
    assert.ok(!/\bE[-\d.]/.test(r.text));
    assert.ok(!/\bE[-\d.]/.test(GC.frame(plan([[[0, 0]]], 20, 20), job())));
});

test("Z never below touch-off minus 1 mm", async () => {
    const r = GC.write(await plan555(), job());
    const zs = [...r.text.matchAll(/\bZ(-?[\d.]+)/g)].map((m) => +m[1]);
    assert.ok(zs.length > 10);
    assert.ok(zs.every((z) => z >= JOB.touchZ - 1));
    assert.throws(() => GC.write(plan([[[0, 0], [1, 1]]]), job({ press: 1.5 })), { code: "zfloor" });
});

test("pen down, dwell, draw, lift per stroke", () => {
    const r = GC.write(plan([[[0, 0], [5, 0], [5, 5]], [[8, 8], [8, 8]]]), job());
    assert.deepEqual(body(r.text), [
        "_PLOT_START", "G90", "G1 Z12.000 F480",
        "G0 X17.000 Y39.000 F7200", "G1 Z9.500 F480", "G4 P80",
        "G1 X22.000 Y39.000 F1200", "G1 X22.000 Y44.000 F1200", "G1 Z12.000 F480",
        "G0 X25.000 Y47.000 F7200", "G1 Z9.500 F480", "G4 P80", "G1 Z12.000 F480",
        "_PLOT_END",
    ]);
    assert.equal(r.text.split("\n")[0], "; KOBRA_PLOT v1");
});

test("nozzle = origin + 3 mm + point - pen offset", () => {
    const r = GC.write(plan([[[0, 0], [1, 2]]]), job());
    assert.match(r.text, /G0 X17\.000 Y39\.000/);
    assert.match(r.text, /G1 X18\.000 Y41\.000/);
    assert.deepEqual(r.nozzleBounds, [17, 39, 18, 41]);
});

test("refuses x-max with edge named", () => {
    assert.throws(() => GC.write(plan([[[0, 0], [220, 0]]], 220, 10), job()), (e) => e.code === "limits" && e.edge === "x-max");
    assert.throws(() => GC.write(plan([[[0, 0], [0, 300]]], 10, 300), job()), (e) => e.edge === "y-max");
    assert.throws(() => GC.write(plan([[[0, 0], [1, 1]]]), job({ origin: [-60, 31.5] })), (e) => e.edge === "x-min");
    assert.throws(() => GC.write(plan([[[0, 0], [1, 1]]]), job({ origin: [42, -20] })), (e) => e.edge === "y-min");
    assert.throws(() => GC.frame(plan([], 220, 10), job()), (e) => e.edge === "x-max");
});

test("header names design, revision, layer", () => {
    const t = GC.write(plan([[[0, 0], [1, 1]]]), job()).text;
    assert.match(t, /^; design: 555 timer$/m);
    assert.match(t, /^; revision: 2$/m);
    assert.match(t, /^; layer: top$/m);
    assert.match(t, /^; origin: 42\.000 31\.500$/m);
    assert.match(t, /^; touch-off Z: 10\.000$/m);
});

test("frame traces the bounds at touch-off + lift", () => {
    const f = GC.frame(plan([], 10, 20), job());
    assert.deepEqual(body(f), ["G90", "G1 Z12.000 F480", "G0 X17.000 Y39.000 F7200", "G1 X27.000 Y39.000 F7200",
        "G1 X27.000 Y59.000 F7200", "G1 X17.000 Y59.000 F7200", "G1 X17.000 Y39.000 F7200"]);
});

test("estimate within 10 % of summed move times", async () => {
    const r = GC.write(await plan555(), job());
    let x = null, y = null, z = null, sum = 0;
    for (const l of body(r.text)) {
        const g = /^G(\d)/.exec(l); if (!g) continue;
        const F = +/ F([\d.]+)/.exec(l)?.[1] / 60;
        const nx = /X(-?[\d.]+)/.exec(l), ny = /Y(-?[\d.]+)/.exec(l), nz = /Z(-?[\d.]+)/.exec(l);
        if (g[1] === "4") { sum += +/P(\d+)/.exec(l)[1] / 1000; continue; }
        if (nz) { if (z !== null) sum += Math.abs(+nz[1] - z) / F; z = +nz[1]; }
        if (nx) { if (x !== null) sum += Math.hypot(+nx[1] - x, +ny[1] - y) / F; x = +nx[1]; y = +ny[1]; }
    }
    assert.ok(r.estSeconds > 10);
    assert.ok(Math.abs(r.estSeconds - sum) / sum <= 0.1, r.estSeconds + " vs " + sum);
});

test("header values cannot inject G-code", () => {
    const nasty = "x\nG1 Z-50\r\nG1 Z-50 G1 Z-50";
    const t = GC.write(plan([[[0, 0], [1, 1]]]), job({ header: { design: nasty, revision: "1\nG1 Z-50", layer: "top\x00", settings: { "k\nG1 Z-50": "v\nG1 Z-50" } } })).text;
    assert.equal(t.split("\n").filter((l) => l.startsWith("; design:")).length, 1);
    assert.ok(!t.split(/[\r\n\u2028]/).some((l) => l.startsWith("G1 Z-50")));
    assert.ok(!t.split("\n").some((l) => l.startsWith("G1 Z-50")));
    const long = GC.write(plan([[[0, 0], [1, 1]]]), job({ header: { design: "a".repeat(500) } })).text;
    assert.equal(long.split("\n").find((l) => l.startsWith("; design:")).length, "; design: ".length + 120);
});

test("invalid numbers are refused before any text", () => {
    const p = plan([[[0, 0], [1, 1]]]);
    for (const [o, field] of [[{ press: NaN }, "press"], [{ lift: NaN }, "lift"], [{ lift: -2 }, "lift"], [{ lift: 0.2 }, "lift"],
        [{ touchZ: NaN }, "touchZ"], [{ drawSpeed: 0 }, "drawSpeed"], [{ origin: [NaN, 1] }, "origin"], [{ penOffset: [1, undefined] }, "penOffset"]]) {
        assert.throws(() => GC.write(p, job(o)), (e) => e.code === "invalid" && e.field === field, JSON.stringify(o));
    }
    assert.throws(() => GC.write(plan([[[0, 0], [NaN, 1]]]), job()), (e) => e.code === "invalid" && /^strokes/.test(e.field));
    assert.throws(() => GC.frame(p, job({ lift: NaN })), { code: "invalid" });
});

test("empty strokes skipped, duplicates compared to last emitted, empty plan has null bounds", () => {
    const r = GC.write(plan([[], [[0, 0], [0.0003, 0], [0.0006, 0], [1, 0]]]), job());
    assert.equal(body(r.text).filter((l) => l.startsWith("G1 X")).length, 2);
    assert.match(r.text, /^; strokes: 1$/m);
    const e = GC.write(plan([]), job());
    assert.equal(e.nozzleBounds, null);
    assert.deepEqual(body(e.text), ["_PLOT_START", "G90", "G1 Z12.000 F480", "_PLOT_END"]);
});
