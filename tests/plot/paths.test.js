"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

require("../../kobra_ui/static/vendor/plotlibs.js");
const G = require("../../kobra_ui/static/js/plot/gerber.js");
const P = require("../../kobra_ui/static/js/plot/paths.js");

const ZIP555 = path.join(__dirname, "fixtures", "Gerber_PCB_555 timer_2026-10-21.zip");
const BOARDS_DIR = path.join(os.homedir(), "kobra-printer", "samples", "boards");
const HAVE_BOARDS = fs.existsSync(BOARDS_DIR);

const OPTS = { tip: 0.4, overlap: 0.25, passes: 1, fill: "hatch", holeMin: 0.6, mirror: false, rotate: 0, plate: [70, 100] };
const opts = (o) => Object.assign({}, OPTS, o || {});
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, (msg || "") + " expected " + b + " got " + a);

// ---------- synthetic features (mm, outer rings counter-clockwise) ----------
const layer = (features) => ({ features, bbox: [0, 0, 0, 0] });
const trace = (pts, width) => ({ kind: "trace", width, path: pts });
function rectPad(cx, cy, w, h) {
    return { kind: "pad", poly: [[cx - w / 2, cy - h / 2], [cx + w / 2, cy - h / 2], [cx + w / 2, cy + h / 2], [cx - w / 2, cy + h / 2]],
        center: [cx, cy], size: [w, h], round: false, hole: 0 };
}
function roundPad(cx, cy, d, hole) {
    const poly = [];
    for (let i = 0; i < 40; i++) poly.push([cx + d / 2 * Math.cos(i * Math.PI / 20), cy + d / 2 * Math.sin(i * Math.PI / 20)]);
    return { kind: "pad", poly, center: [cx, cy], size: [d, d], round: true, hole: hole || 0 };
}
const region = (x0, y0, x1, y1) => ({ kind: "region", outer: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: [] });

async function load555() {
    return G.importFiles(await G.unpack([{ name: path.basename(ZIP555), data: new Uint8Array(fs.readFileSync(ZIP555)) }]));
}
async function loadBoard(b) {
    const dir = path.join(BOARDS_DIR, b);
    const files = fs.readdirSync(dir).map((n) => ({ name: n, data: new Uint8Array(fs.readFileSync(path.join(dir, n))) }));
    return G.importFiles(await G.unpack(files));
}

// ---------- containment helpers ----------
// "inside offset(copper, -d)" checked exactly: the point is inside the copper and no copper edge is closer than d.
// (Offsetting the copper polygon with Clipper would add its own polygon error of a few um near round ends.)
function ptSeg(px, py, a, b) {
    const vx = b[0] - a[0], vy = b[1] - a[1], l = vx * vx + vy * vy;
    let t = l ? ((px - a[0]) * vx + (py - a[1]) * vy) / l : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - a[0] - t * vx, py - a[1] - t * vy);
}
function copperIndex(copper) {
    const cell = 0.5, grid = new Map(), segs = [];
    const add = (k, v) => { if (!grid.has(k)) grid.set(k, []); grid.get(k).push(v); };
    copper.forEach((c) => c.forEach((p, i) => {
        const q = c[(i + 1) % c.length], s = [p, q];
        segs.push(s);
        for (let gx = Math.floor(Math.min(p[0], q[0]) / cell); gx <= Math.floor(Math.max(p[0], q[0]) / cell); gx++)
            for (let gy = Math.floor(Math.min(p[1], q[1]) / cell); gy <= Math.floor(Math.max(p[1], q[1]) / cell); gy++) add(gx + "," + gy, s);
    }));
    // winding number (non-zero) with a crossing count on the segments of the point's row of cells
    const rows = new Map();
    segs.forEach((s) => {
        for (let gy = Math.floor(Math.min(s[0][1], s[1][1]) / cell); gy <= Math.floor(Math.max(s[0][1], s[1][1]) / cell); gy++) {
            if (!rows.has(gy)) rows.set(gy, []); rows.get(gy).push(s);
        }
    });
    function winding(x, y) {
        let w = 0;
        for (const [a, b] of rows.get(Math.floor(y / cell)) || []) {
            if (a[1] <= y) { if (b[1] > y && (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]) > 0) w++; }
            else if (b[1] <= y && (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]) < 0) w--;
        }
        return w;
    }
    function edgeDist(x, y, reach) {
        let best = Infinity;
        for (let gx = Math.floor((x - reach) / cell); gx <= Math.floor((x + reach) / cell); gx++)
            for (let gy = Math.floor((y - reach) / cell); gy <= Math.floor((y + reach) / cell); gy++)
                for (const s of grid.get(gx + "," + gy) || []) best = Math.min(best, ptSeg(x, y, s[0], s[1]));
        return best;
    }
    return { winding, edgeDist };
}
// every stroke point, plus points every 0.05 mm along every segment (joins included)
function samples(s, fn) {
    if (s.pts.length === 1) { fn(s.pts[0]); return; }
    for (let i = 1; i < s.pts.length; i++) {
        const a = s.pts[i - 1], b = s.pts[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.05));
        for (let k = i === 1 ? 0 : 1; k <= n; k++) fn([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
    }
}
function pointInPoly(x, y, poly) {
    let w = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) w = !w;
    }
    return w;
}
const polyEdge = (x, y, poly) => Math.min(...poly.map((a, i) => ptSeg(x, y, a, poly[(i + 1) % poly.length])));
// a narrow stroke stays inside its own feature (+ 0.001): within w/2 of a trace's centreline, inside a pad or pour
function insideOwnFeature(plan, layerIn, s) {
    const f = layerIn.features[s.feature], T = (q) => P.toPlate(plan.frame, q);
    if (f.kind === "trace") {
        const path = f.path.map(T);
        return (p) => (path.length === 1 ? Math.hypot(p[0] - path[0][0], p[1] - path[0][1]) :
            Math.min(...path.slice(1).map((b, i) => ptSeg(p[0], p[1], path[i], b)))) <= f.width / 2 + 0.001;
    }
    const poly = (f.kind === "pad" ? f.poly : f.outer).map(T);
    return (p) => pointInPoly(p[0], p[1], poly) || polyEdge(p[0], p[1], poly) <= 0.001;
}
function assertInsideCopperMinusR(plan, r, label, layerIn) {
    const idx = copperIndex(plan.copper);
    let checked = 0, narrow = 0;
    const bad = [];
    plan.strokes.forEach((s, i) => {
        const own = s.narrow ? insideOwnFeature(plan, layerIn, s) : null;
        if (s.narrow) narrow++;
        samples(s, (p) => {
            checked++;
            // normal strokes: inside offset(copper, -r + 0.001); narrow ones (the feature is narrower than the pen):
            // inside their own feature
            let ok, d = NaN;
            if (s.narrow) ok = own(p);
            else { d = idx.edgeDist(p[0], p[1], r); ok = idx.winding(p[0], p[1]) !== 0 && d >= r - 0.001; }
            if (!ok && bad.length < 5) bad.push(s.kind + "#" + i + (s.narrow ? "(narrow)" : "") + " at " + p.map((v) => v.toFixed(4)).join(",") + " edge " + d.toFixed(4));
        });
    });
    assert.ok(checked > 0, label + ": has stroke points");
    assert.deepEqual(bad, [], label + ": stroke points outside copper minus r");
    return { checked, narrow };
}
// no stroke (joins included) comes closer than d/2 + r to a drill-guide dot the plan keeps (plan.guides)
function assertClearOfHoles(plan, label) {
    plan.guides.forEach((g) => assert.ok(g.d >= 0.2 - 1e-9 && g.d <= 0.6 + 1e-9, label + ": dot " + g.d));
    plan.strokes.forEach((s) => samples(s, (p) => plan.guides.forEach((g) => {
        const R = g.d / 2 + 0.2;
        if (Math.abs(p[0] - g.at[0]) > R || Math.abs(p[1] - g.at[1]) > R) return;
        assert.ok(Math.hypot(p[0] - g.at[0], p[1] - g.at[1]) >= R - 0.004, label + ": point " + p + " too close to the dot at " + g.at);
    })));
}
const kinds = (plan, k) => plan.strokes.filter((s) => s.kind === k);
function segAngles(strokes, minLen) {
    const out = [];
    strokes.forEach((s) => { for (let i = 1; i < s.pts.length; i++) {
        const dx = s.pts[i][0] - s.pts[i - 1][0], dy = s.pts[i][1] - s.pts[i - 1][1];
        if (Math.hypot(dx, dy) > minLen) out.push(((Math.atan2(dy, dx) * 180 / Math.PI) % 180 + 180) % 180);
    } });
    return out;
}

// ------------------------------------------------------------------------------------------------
test("0.4 mm trace is one centreline stroke", () => {
    const plan = P.plan(layer([trace([[1, 1], [5, 1], [5, 4]], 0.4)]), { holes: [] }, opts());
    const tr = kinds(plan, "trace");
    assert.equal(tr.length, 1);
    // normalised: copper bbox starts at (0, 0), so the path moves by (-0.8, -0.8)
    const want = [[0.2, 0.2], [4.2, 0.2], [4.2, 3.2]];
    assert.equal(tr[0].pts.length, want.length);
    tr[0].pts.forEach((p, i) => { near(p[0], want[i][0], 1e-6); near(p[1], want[i][1], 1e-6); });
    assert.equal(plan.warnings.filter((w) => w.code === "thin").length, 0, "exactly the tip is not thin");
    assert.deepEqual(plan.bounds.map((v) => +v.toFixed(6)), [0, 0, 4.4, 3.4]);
});

test("1.0 mm trace: two edge strokes plus fillers", () => {
    const plan = P.plan(layer([trace([[1, 5], [9, 5]], 1.0)]), { holes: [] }, opts());
    const tr = kinds(plan, "trace");
    assert.equal(tr.length, Math.ceil((1.0 - 0.4) / 0.3) + 1);
    const ys = tr.map((s) => { s.pts.forEach((p) => near(p[1], s.pts[0][1], 1e-6, "straight")); return s.pts[0][1] - 0.5; }).sort((a, b) => a - b);
    near(ys[0], -0.3, 0.005, "lower edge stroke"); near(ys[1], 0, 1e-6, "filler on the centreline"); near(ys[2], 0.3, 0.005, "upper edge stroke");
    assertInsideCopperMinusR(plan, 0.2, "1.0 mm trace", layer([]));
});

test("every stroke inside copper minus r", async (t) => {
    const imp = await load555();
    for (const side of ["top", "bottom"]) {
        for (const fill of ["hatch", "rings"]) {
            const plan = P.plan(imp.layers[side], imp.drill, opts({ passes: 2, fill, mirror: side === "bottom" }), imp.layers.outline);
            assertInsideCopperMinusR(plan, 0.2, "555 " + side + " " + fill, imp.layers[side]);
        }
    }
    // a bent wide trace, an obround pad and a pour with a hole
    const odd = layer([trace([[0, 0], [5, 0], [8, 3], [8, 8], [3, 9]], 0.9),
        { kind: "region", outer: [[10, 0], [20, 0], [20, 10], [10, 10]], holes: [[[13, 3], [13, 7], [17, 7], [17, 3]]] }]);
    assertInsideCopperMinusR(P.plan(odd, { holes: [] }, opts({ passes: 2 })), 0.2, "odd shapes", odd);
    if (!HAVE_BOARDS) { t.skip("samples/boards missing"); return; }
    for (const b of fs.readdirSync(BOARDS_DIR)) {
        await t.test(b, async () => {
            const bi = await loadBoard(b);
            for (const side of ["top", "bottom"]) {
                const plan = P.plan(bi.layers[side], bi.drill, opts({ passes: 2, mirror: side === "bottom" }), bi.layers.outline);
                const n = assertInsideCopperMinusR(plan, 0.2, b + " " + side, bi.layers[side]);
                assertClearOfHoles(plan, b + " " + side);
                t.diagnostic(b + " " + side + ": " + n.checked + " points checked, " + n.narrow + " narrow strokes");
            }
        });
    }
});

test("touching features give no gap warning", async () => {
    const plan = P.plan(layer([rectPad(5, 5, 1.6, 1.6), trace([[5, 5], [10, 5], [10, 8]], 0.6), roundPad(10, 8, 1.6)]), { holes: [] }, opts());
    assert.deepEqual(plan.warnings.filter((w) => w.code === "gap"), []);
    assert.equal(plan.copper.length, 1, "merged into one piece of copper");
    const imp = await load555();
    assert.ok(P.plan(imp.layers.bottom, imp.drill, opts(), imp.layers.outline).strokes.length > 0);
});

test("gap narrower than the pen is warned with its position", () => {
    const plan = P.plan(layer([rectPad(5, 5, 1, 1), rectPad(6.3, 5, 1, 1)]), { holes: [] }, opts());
    const gaps = plan.warnings.filter((w) => w.code === "gap");
    assert.equal(gaps.length, 1);
    near(gaps[0].value, 0.30, 1e-9);
    near(gaps[0].at[0], 1.15, 1e-6, "between the pads (normalised x)");
    assert.ok(gaps[0].at[1] >= 0 && gaps[0].at[1] <= 1, "along the facing edges");
    assert.match(gaps[0].text, /0\.30 mm/);
    near(plan.stats.narrowestGap, 0.3, 1e-9);
    const wide = P.plan(layer([rectPad(5, 5, 1, 1), rectPad(6.5, 5, 1, 1)]), { holes: [] }, opts());
    assert.equal(wide.warnings.filter((w) => w.code === "gap").length, 0, "0.5 mm is wider than the pen");
});

test("thin trace warned", () => {
    const L = layer([trace([[1, 1], [6, 1]], 0.25), trace([[1, 3], [6, 3]], 0.6), trace([[1, 5], [6, 5]], 0.38), trace([[1, 7], [6, 7]], 0.44)]);
    const plan = P.plan(L, { holes: [] }, opts({ sort: false }));
    const thin = plan.warnings.filter((w) => w.code === "thin");
    assert.equal(thin.length, 1, "0.38 is within 0.05 mm of the tip: no warning");
    near(thin[0].value, 0.25, 1e-9);
    near(thin[0].at[1], 0.125, 1e-6, "on the thin trace");
    near(plan.stats.thinnest, 0.25, 1e-9);
    const tr = kinds(plan, "trace");
    const warned = tr.filter((s) => s.warn), narrow = tr.filter((s) => s.narrow);
    assert.equal(warned.length, 1, "the 0.25 trace's stroke is marked warn");
    assert.equal(warned[0].feature, 0);
    assert.deepEqual(narrow.map((s) => s.feature).sort(), [0, 2], "0.25 and 0.38 run on the centreline, wider than their copper");
    assert.equal(tr.filter((s) => s.feature === 3).length, 1, "0.44 (tip + 0.04) is one centreline stroke");
    assert.equal(tr.filter((s) => s.feature === 1).length, 2, "0.6 gets its two edge strokes");
    assertInsideCopperMinusR(plan, 0.2, "thin traces", L);
    assert.deepEqual(plan.warningGroups, [{ code: "thin", value: 0.25, count: 1, at: thin[0].at }]);
});

test("warnings are grouped by code and width", () => {
    const L = layer([0, 1, 2, 3].map((i) => trace([[1, 1 + i], [6, 1 + i]], i < 3 ? 0.2 + i * 0.01 : 0.1)));
    const plan = P.plan(L, { holes: [] }, opts());
    const g = plan.warningGroups.filter((w) => w.code === "thin");
    assert.deepEqual(g.map((w) => [w.value, w.count]), [[0.2, 3], [0.1, 1]]);
    assert.deepEqual(g[0].at, plan.warnings.find((w) => w.code === "thin").at, "at = first occurrence");
});

test("holes are cut out", async () => {
    const holes = [{ x: 5, y: 5, d: 0.8 }, { x: 12, y: 5, d: 0.3 }];
    const plan = P.plan(layer([roundPad(5, 5, 2.0), trace([[5, 5], [14, 5]], 1.0)]), { holes }, opts({ passes: 2 }));
    // the board's bounding box starts at (4, 4) (the pad), so holes move by (-4, -4)
    // holes leave a drill-guide dot of holeMin (0.6 mm) whatever the drill: no ink within 0.3 + r
    assertClearOfHoles(plan, "synthetic");
    assert.deepEqual(plan.guides.map((g) => [g.at[0], g.at[1], +g.d.toFixed(6)]), [[1, 1, 0.6], [8, 1, 0.6]], "holeMin dots: on the pad, and in the trace");
    const ring = kinds(plan, "pad").some((s) => s.pts.some((p) => Math.abs(Math.hypot(p[0] - 1, p[1] - 1) - 0.5) < 0.01));
    assert.ok(ring, "a pad ring right at the drill guide's edge is kept");
    assert.ok(kinds(plan, "pad").some((s) => s.pts.some((p) => Math.abs(Math.hypot(p[0] - 1, p[1] - 1) - 0.8) < 0.01)), "and the outer ring");
    // 555 board: the drill file's holes
    const imp = await load555();
    const pl = P.plan(imp.layers.top, imp.drill, opts(), imp.layers.outline);
    assert.equal(pl.stats.counts.holes, 21);
    // the 555 outline starts at (0, 0), so plan and drill coordinates agree
    assertClearOfHoles(pl, "555");
    assert.equal(pl.guides.length + pl.stats.noGuide, 21);
    const padIdx = imp.layers.top.features.map((f, i) => (f.kind === "pad" && f.size[0] >= 1.6 ? i : -1)).filter((i) => i >= 0);
    padIdx.forEach((i) => assert.ok(pl.strokes.some((s) => s.feature === i), "1.6 mm pad " + i + " has strokes"));
    // the dot shrinks so one ring fits: 1.0 mm pad, 0.5 mm drill -> dot 2 (0.5 - 0.4) = 0.2 mm, ring at 0.3
    const small = P.plan(layer([roundPad(5, 5, 1.0)]), { holes: [{ x: 5, y: 5, d: 0.5 }] }, opts());
    near(small.guides[0].d, 0.2, 1e-9);
    assert.ok(small.strokes.length > 0); assertClearOfHoles(small, "1.0 pad");
    assert.equal(small.warnings.length, 0);
    // under 0.2 mm the pad is drawn solid, no dot, no warning
    const solid = P.plan(layer([roundPad(5, 5, 0.9)]), { holes: [{ x: 5, y: 5, d: 0.5 }] }, opts());
    assert.equal(solid.guides.length, 0); assert.equal(solid.stats.noGuide, 1); assert.equal(solid.warnings.length, 0);
    assert.ok(solid.strokes.some((s) => s.pts.some((p) => Math.hypot(p[0] - 0.45, p[1] - 0.45) < 0.21)), "solid to the middle");
    // a square pad: the inscribed radius is the distance to the nearest edge
    const sq = P.plan(layer([rectPad(5, 5, 1.2, 1.6)]), { holes: [{ x: 5, y: 5, d: 0.8 }] }, opts());
    near(sq.guides[0].d, 2 * (0.6 - 0.4), 1e-9);
    assert.ok(sq.strokes.length > 0); assertClearOfHoles(sq, "1.2 x 1.6 pad");
    // a drilled pad narrower than the pen gets the ring warning
    const tiny = P.plan(layer([roundPad(5, 5, 0.35)]), { holes: [{ x: 5, y: 5, d: 0.2 }] }, opts());
    const rw = tiny.warnings.filter((w) => w.code === "ring");
    assert.equal(rw.length, 1); near(rw[0].value, 0.35, 1e-9);
    assert.match(rw[0].text, /Annular ring too small for the pen/);
});

test("pass 2 hatch crosses at 90 degrees", () => {
    const plan = P.plan(layer([region(0, 0, 10, 10)]), { holes: [] }, opts({ passes: 2 }));
    const f1 = plan.strokes.filter((s) => s.kind === "fill" && s.pass === 1);
    const f2 = plan.strokes.filter((s) => s.kind === "fill" && s.pass === 2);
    assert.ok(f1.length > 10 && f2.length > 10);
    segAngles(f1, 0.5).forEach((a) => near(a, 45, 1e-6, "pass 1"));
    segAngles(f2, 0.5).forEach((a) => near(a, 135, 1e-6, "pass 2"));
    assert.equal(plan.strokes.filter((s) => s.kind === "outline" && s.pass === 1).length, 2, "two outline rings");
    assert.deepEqual(plan.strokes.map((s) => s.pass), plan.strokes.map((s) => s.pass).slice().sort(), "pass 1 before pass 2");
    const order = plan.strokes.filter((s) => s.pass === 1).map((s) => s.kind);
    assert.ok(order.lastIndexOf("outline") < order.indexOf("fill"), "rings before hatch");
    assertInsideCopperMinusR(plan, 0.2, "pour");
    const rings = P.plan(layer([region(0, 0, 10, 10)]), { holes: [] }, opts({ fill: "rings" }));
    assert.equal(segAngles(kinds(rings, "fill"), 0.5).filter((a) => Math.abs(a - 45) < 1e-6).length, 0, "rings mode has no hatch");
    assert.ok(kinds(rings, "fill").length > 5);
});

test("mirror and rotate", () => {
    const L = layer([rectPad(1, 1, 1, 1), trace([[1, 1], [9, 1]], 0.4), rectPad(9, 4, 1, 1)]);
    const centroid = (s) => { const xs = s.pts.map((p) => p[0]), ys = s.pts.map((p) => p[1]);
        return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]; };
    const padAt = (plan, x, y) => kinds(plan, "pad").some((s) => { const c = centroid(s); return Math.hypot(c[0] - x, c[1] - y) < 0.05; });
    const plain = P.plan(L, { holes: [] }, opts());
    assert.deepEqual(plain.bounds, [0, 0, 9, 4]);
    assert.ok(padAt(plain, 0.5, 0.5) && padAt(plain, 8.5, 3.5));
    const m = P.plan(L, { holes: [] }, opts({ mirror: true }));
    assert.deepEqual(m.bounds, [0, 0, 9, 4]);
    assert.ok(padAt(m, 8.5, 0.5), "mirror flips x"); assert.ok(padAt(m, 0.5, 3.5));
    const r = P.plan(L, { holes: [] }, opts({ rotate: 90 }));
    assert.deepEqual(r.bounds, [0, 0, 4, 9], "rotate 90 swaps w/h");
    assert.ok(padAt(r, 3.5, 0.5) && padAt(r, 0.5, 8.5), "rotated counter-clockwise");
    const r180 = P.plan(L, { holes: [] }, opts({ rotate: 180 }));
    assert.ok(padAt(r180, 8.5, 3.5) && padAt(r180, 0.5, 0.5));
    [plain, m, r, r180].forEach((p) => {
        let x0 = Infinity, y0 = Infinity;
        p.copper.forEach((c) => c.forEach((q) => { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); }));
        near(x0, 0, 0.003); near(y0, 0, 0.003);
    });
});

test("board larger than the plate warns", async () => {
    const imp = await load555();
    const plan = P.plan(imp.layers.top, imp.drill, opts({ plate: [20, 20] }), imp.layers.outline);
    assert.deepEqual(plan.bounds.map((v) => +v.toFixed(6)), [0, 0, 30, 20], "outline centreline gives 30 x 20");
    const pw = plan.warnings.filter((w) => w.code === "plate");
    assert.equal(pw.length, 1);
    near(pw[0].value, 10, 1e-6);
    assert.match(pw[0].text, /30(\.0)? × 20(\.0)? mm/);
    assert.equal(P.plan(imp.layers.top, imp.drill, opts(), imp.layers.outline).warnings.filter((w) => w.code === "plate").length, 0);
});

test("ordering joins close strokes and shortens travel", async () => {
    const imp = await load555();
    const sorted = P.plan(imp.layers.top, imp.drill, opts({ passes: 2 }), imp.layers.outline);
    const raw = P.plan(imp.layers.top, imp.drill, opts({ passes: 2, sort: false }), imp.layers.outline);
    const ts = P.travel(sorted.strokes), tr = P.travel(raw.strokes);
    assert.ok(ts < 0.6 * tr, "travel " + ts.toFixed(1) + " vs unsorted " + tr.toFixed(1));
    // pad, trace, fill order within each pass
    const rank = { pad: 0, trace: 1, outline: 2, fill: 3 };
    sorted.strokes.reduce((prev, s) => { const k = s.pass * 10 + rank[s.kind]; assert.ok(k >= prev, "group order"); return k; }, 0);
    // three concentric rings of a 2 mm pad (spacing < s) are drawn without lifting
    const pad = P.plan(layer([roundPad(5, 5, 2.0)]), { holes: [] }, opts());
    const padRaw = P.plan(layer([roundPad(5, 5, 2.0)]), { holes: [] }, opts({ sort: false }));
    assert.equal(padRaw.strokes.length, 3);
    assert.equal(pad.strokes.length, 1, "joined");
    near(P.travel(pad.strokes), 0, 1e-9);
    // pen-down length counts the joins too
    assert.ok(pad.stats.penDownMm > padRaw.strokes.reduce((a, s) => a + P.length(s.pts), 0));
});

test("small pads: one stroke on the long axis, round ones a dot", () => {
    const plan = P.plan(layer([rectPad(2, 2, 0.5, 1.6), roundPad(5, 2, 0.6)]), { holes: [] }, opts());
    const pads = kinds(plan, "pad");
    assert.equal(pads.length, 2);
    const line = pads.find((s) => s.pts.length === 2 && Math.abs(s.pts[0][1] - s.pts[1][1]) > 0.1);
    assert.ok(line, "a stroke along y");
    near(Math.abs(line.pts[0][1] - line.pts[1][1]), 1.6 - 0.4, 0.003);
    near(line.pts[0][0], line.pts[1][0], 1e-6);
    const dot = pads.find((s) => s !== line);
    assert.equal(dot.pts.length, 2); assert.deepEqual(dot.pts[0], dot.pts[1], "zero-length stroke");
    near(dot.pts[0][0], 5 - 1.75, 1e-6);
});

test("copper outside the board outline is left out", async (t) => {
    const outline = layer([trace([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], 0.2)]);
    const plan = P.plan(layer([rectPad(5, 5, 2, 2), trace([[5, 5], [15, 5]], 0.6), rectPad(20, 5, 2, 2)]), { holes: [] }, opts(), outline);
    const out = plan.warnings.filter((w) => w.code === "outside");
    assert.equal(out.length, 1);
    assert.equal(out[0].text, "Copper outside the board outline was left out");
    assert.deepEqual(plan.bounds, [0, 0, 10, 10]);
    plan.strokes.forEach((s) => s.pts.forEach((p) => assert.ok(p[0] <= 10 - 0.2 + 0.002, "inside the board: " + p)));
    assert.equal(plan.stats.counts.pads, 1, "the pad outside is not counted");
    assertInsideCopperMinusR(plan, 0.2, "clipped", layer([]));
    const none = P.plan(layer([rectPad(5, 5, 2, 2)]), { holes: [] }, opts(), outline);
    assert.equal(none.warnings.filter((w) => w.code === "outside").length, 0);
    if (!HAVE_BOARDS) { t.skip("samples/boards missing"); return; }
    const uno = await loadBoard("arduino-uno");
    const up = P.plan(uno.layers.top, uno.drill, opts(), uno.layers.outline);
    assert.equal(up.warnings.filter((w) => w.code === "outside").length, 1);
    assert.ok(up.bounds[2] < 70, "uno is about 69 mm wide, not 151: " + up.bounds[2]);
});

// distance from a stroke point (plan frame) to a single trace's centreline
function excessOverTrace(plan, f) {
    const path = f.path.map((q) => P.toPlate(plan.frame, q));
    let worst = -Infinity;
    plan.strokes.forEach((s) => samples(s, (p) => {
        const d = Math.min(...path.slice(1).map((b, i) => ptSeg(p[0], p[1], path[i], b)));
        worst = Math.max(worst, d - (f.width / 2 - 0.2));
    }));
    return worst;
}

test("wide traces with short zig-zags stay inside copper minus r", () => {
    const probe = trace([[10, 10], [9.834, 9.806], [9.782, 9.796], [9.76, 9.673], [9.001, 9.504], [8.839, 9.571], [7.674, 9.812]], 1.9);
    const plan = P.plan(layer([probe]), { holes: [] }, opts({ sort: false }));
    assert.ok(plan.strokes.length >= 3);
    assert.ok(excessOverTrace(plan, probe) <= 0.001, "probe trace: " + excessOverTrace(plan, probe));
    // randomised zig-zags (fixed seed): widths 0.45-1.95 mm, 6 segments of 0.05-2 mm, turns up to +-150 degrees
    let seed = 12345;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let worst = -Infinity, total = 0;
    for (let trial = 0; trial < 250; trial++) {
        const w = 0.45 + rnd() * 1.5, pts = [[10, 10]];
        let ang = rnd() * 2 * Math.PI;
        for (let i = 0; i < 6; i++) {
            ang += (rnd() - 0.5) * 2.6;
            const l = 0.05 + rnd() * (rnd() < 0.5 ? 0.3 : 2), q = pts[pts.length - 1];
            pts.push([q[0] + l * Math.cos(ang), q[1] + l * Math.sin(ang)]);
        }
        const f = trace(pts, w), pl = P.plan(layer([f]), { holes: [] }, opts({ sort: trial % 2 === 0 }));
        total += pl.strokes.length;
        worst = Math.max(worst, excessOverTrace(pl, f));
    }
    assert.ok(total > 250);
    assert.ok(worst <= 0.001, "ink reaches " + worst.toFixed(4) + " mm past copper - r");
});

test("a rotated thin pad gets one stroke along its long axis", () => {
    const c = Math.SQRT1_2, mk = (hw) => [[-1, -hw], [1, -hw], [1, hw], [-1, hw]].map(([x, y]) => [5 + x * c - y * c, 5 + x * c + y * c]);
    for (const [hw, warn] of [[0.19, false], [0.15, true], [0.25, false]]) {
        const pad = { kind: "pad", poly: mk(hw), center: [5, 5], size: [1.6, 1.6], round: false, hole: 0 };
        const plan = P.plan(layer([pad]), { holes: [] }, opts());
        assert.equal(plan.strokes.length, 1, "width " + 2 * hw);
        const s = plan.strokes[0], dx = s.pts[1][0] - s.pts[0][0], dy = s.pts[1][1] - s.pts[0][1];
        near(Math.abs(Math.atan2(dy, dx) * 180 / Math.PI) % 180, 45, 0.5, "along the 45 degree axis");
        assert.ok(Math.hypot(dx, dy) > 1, "long stroke: " + Math.hypot(dx, dy));
        assert.equal(plan.warnings.filter((w) => w.code === "thin").length, warn ? 1 : 0, "width " + 2 * hw);
        if (warn) near(plan.warnings[0].value, 0.3, 1e-6, "true width, not the bbox");
        assertInsideCopperMinusR(plan, 0.2, "rotated pad " + 2 * hw, layer([pad]));
    }
});

test("a pour neck narrower than the pen is warned", () => {
    const db = { kind: "region", outer: [[0, 0], [3, 0], [3, 1.32], [4, 1.32], [4, 0], [7, 0], [7, 3], [4, 3], [4, 1.68], [3, 1.68], [3, 3], [0, 3]], holes: [] };
    for (const fill of ["rings", "hatch"]) {
        const plan = P.plan(layer([db]), { holes: [] }, opts({ fill }));
        const n = plan.warnings.filter((w) => w.code === "neck");
        assert.equal(n.length, 1, fill);
        assert.ok(n[0].at[0] > 2.9 && n[0].at[0] < 4.1 && Math.abs(n[0].at[1] - 1.5) < 0.05, "in the neck: " + n[0].at);
        assertInsideCopperMinusR(plan, 0.2, "dumbbell " + fill, layer([db]));
    }
    const wide = P.plan(layer([region(0, 0, 7, 3)]), { holes: [] }, opts());
    assert.equal(wide.warnings.filter((w) => w.code === "neck").length, 0);
});

test("copper inside an outline cutout is left out", () => {
    const outline = layer([trace([[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], 0.2), trace([[8, 8], [12, 8], [12, 12], [8, 12], [8, 8]], 0.2)]);
    const L = layer([rectPad(3, 3, 2, 2), rectPad(10, 10, 2, 2)]);
    const plan = P.plan(L, { holes: [] }, opts(), outline);
    assert.equal(plan.warnings.filter((w) => w.code === "outside").length, 1);
    assert.equal(plan.stats.counts.pads, 1);
    assert.ok(plan.strokes.every((s) => s.feature === 0), "only the pad on the board is drawn");
    assert.deepEqual(plan.bounds, [0, 0, 20, 20]);
    // a pad half in the cutout keeps the half on the board
    const half = P.plan(layer([rectPad(8, 10, 2, 2)]), { holes: [] }, opts(), outline);
    assert.ok(half.strokes.length > 0);
    half.strokes.forEach((s) => s.pts.forEach((p) => assert.ok(p[0] <= 8 - 0.2 + 0.002, "outside the cutout: " + p)));
});

test("every drilled pad on the sample boards at least as wide as the pen has strokes", { skip: !HAVE_BOARDS && "samples/boards missing" }, async (t) => {
    for (const b of fs.readdirSync(BOARDS_DIR)) {
        await t.test(b, async () => {
            const bi = await loadBoard(b);
            for (const side of ["top", "bottom"]) {
                const plan = P.plan(bi.layers[side], bi.drill, opts({ passes: 1, mirror: side === "bottom" }), bi.layers.outline);
                assertClearOfHoles(plan, b + " " + side);
                const drawn = new Set(plan.strokes.map((s) => s.feature));
                const rings = plan.warnings.filter((w) => w.code === "ring").map((w) => w.at);
                const [W, H] = [plan.bounds[2], plan.bounds[3]];
                const c = { drilled: 0, dot: 0, solid: 0, ring: 0 };
                bi.layers[side].features.forEach((f, i) => {
                    if (f.kind !== "pad" || !bi.drill.holes.some((h) => Math.hypot(h.x - f.center[0], h.y - f.center[1]) < 0.05)) return;
                    const at = P.toPlate(plan.frame, f.center);
                    if (at[0] < 0 || at[1] < 0 || at[0] > W || at[1] > H) return;          // off the board
                    c.drilled++;
                    const xs = f.poly.map((q) => q[0]), ys = f.poly.map((q) => q[1]);
                    const wide = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) >= 0.4;
                    if (rings.some((a) => Math.hypot(a[0] - at[0], a[1] - at[1]) < 1e-6)) c.ring++;
                    else if (plan.guides.some((g) => Math.hypot(g.at[0] - at[0], g.at[1] - at[1]) < 0.05)) c.dot++;
                    else c.solid++;
                    if (wide) assert.ok(drawn.has(i), b + " " + side + ": drilled pad " + i + " (" + f.size.map((v) => v.toFixed(2)).join(" x ") + ") has no stroke");
                });
                t.diagnostic(b + " " + side + ": drilled pads " + c.drilled + ": with a dot " + c.dot + ", solid " + c.solid + " (stats.noGuide " +
                    plan.stats.noGuide + "), ring-warned " + c.ring + "; neck warnings " + plan.warnings.filter((w) => w.code === "neck").length);
            }
        });
    }
});

test("sample boards plan in under 3 s", { skip: !HAVE_BOARDS && "samples/boards missing" }, async (t) => {
    for (const b of fs.readdirSync(BOARDS_DIR)) {
        await t.test(b, async () => {
            const bi = await loadBoard(b);
            for (const side of ["top", "bottom"]) {
                const t0 = Date.now();
                const plan = P.plan(bi.layers[side], bi.drill, opts({ passes: 2, mirror: side === "bottom" }), bi.layers.outline);
                const ms = Date.now() - t0;
                const w = {}; plan.warnings.forEach((x) => { w[x.code] = (w[x.code] || 0) + 1; });
                const k = {}; plan.strokes.forEach((s) => { k[s.kind] = (k[s.kind] || 0) + 1; });
                t.diagnostic(b + " " + side + ": " + ms + " ms, " + plan.strokes.length + " strokes " + JSON.stringify(k) +
                    ", counts " + JSON.stringify(plan.stats.counts) + ", warnings " + JSON.stringify(w) +
                    ", pen down " + plan.stats.penDownMm.toFixed(0) + " mm, travel " + P.travel(plan.strokes).toFixed(0) +
                    " mm, " + plan.bounds[2].toFixed(1) + " x " + plan.bounds[3].toFixed(1) + " mm");
                assert.ok(ms < 3000, b + " " + side + " took " + ms + " ms");
            }
        });
    }
});
