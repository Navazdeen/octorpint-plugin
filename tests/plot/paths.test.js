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
function assertInsideCopperMinusR(plan, r, label) {
    const idx = copperIndex(plan.copper);
    let checked = 0;
    const bad = [];
    plan.strokes.forEach((s, i) => s.pts.forEach((p) => {
        checked++;
        const d = idx.edgeDist(p[0], p[1], r), inCu = idx.winding(p[0], p[1]) !== 0;
        // normal strokes: inside offset(copper, -r + 0.001); thin ones (narrower than the pen): inside the copper + 0.001
        const ok = s.thin ? inCu || d <= 0.001 : inCu && d >= r - 0.001;
        if (!ok && bad.length < 5) bad.push(s.kind + "#" + i + (s.thin ? "(thin)" : "") + " at " + p.map((v) => v.toFixed(4)).join(",") + " edge " + d.toFixed(4));
    }));
    assert.ok(checked > 0, label + ": has stroke points");
    assert.deepEqual(bad, [], label + ": stroke points outside copper minus r");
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
    near(ys[0], -0.3, 0.002, "lower edge stroke"); near(ys[1], 0, 1e-6, "filler on the centreline"); near(ys[2], 0.3, 0.002, "upper edge stroke");
    assertInsideCopperMinusR(plan, 0.2, "1.0 mm trace");
});

test("every stroke inside copper minus r", async (t) => {
    const imp = await load555();
    for (const side of ["top", "bottom"]) {
        for (const fill of ["hatch", "rings"]) {
            const plan = P.plan(imp.layers[side], imp.drill, opts({ passes: 2, fill, mirror: side === "bottom" }), imp.layers.outline);
            assertInsideCopperMinusR(plan, 0.2, "555 " + side + " " + fill);
        }
    }
    // a bent wide trace, an obround pad and a pour with a hole
    const odd = layer([trace([[0, 0], [5, 0], [8, 3], [8, 8], [3, 9]], 0.9),
        { kind: "region", outer: [[10, 0], [20, 0], [20, 10], [10, 10]], holes: [[[13, 3], [13, 7], [17, 7], [17, 3]]] }]);
    assertInsideCopperMinusR(P.plan(odd, { holes: [] }, opts({ passes: 2 })), 0.2, "odd shapes");
    if (!HAVE_BOARDS) { t.skip("samples/boards missing"); return; }
    for (const b of fs.readdirSync(BOARDS_DIR)) {
        await t.test(b, async () => {
            const bi = await loadBoard(b);
            for (const side of ["top", "bottom"]) {
                const plan = P.plan(bi.layers[side], bi.drill, opts({ passes: 2, mirror: side === "bottom" }), bi.layers.outline);
                assertInsideCopperMinusR(plan, 0.2, b + " " + side);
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
    const plan = P.plan(layer([trace([[1, 1], [6, 1]], 0.25), trace([[1, 3], [6, 3]], 0.6)]), { holes: [] }, opts());
    const thin = plan.warnings.filter((w) => w.code === "thin");
    assert.equal(thin.length, 1);
    near(thin[0].value, 0.25, 1e-9);
    near(thin[0].at[1], 0.125, 1e-6, "on the thin trace");
    near(plan.stats.thinnest, 0.25, 1e-9);
    const tr = kinds(plan, "trace").filter((s) => s.thin);
    assert.equal(tr.length, 1, "still drawn on its centreline");
});

test("holes are cut out", async () => {
    const holes = [{ x: 5, y: 5, d: 0.8 }, { x: 12, y: 5, d: 0.3 }];
    const plan = P.plan(layer([roundPad(5, 5, 2.0), trace([[5, 5], [14, 5]], 1.0)]), { holes }, opts({ passes: 2 }));
    // the board's bounding box starts at (4, 4) (the pad), so holes move by (-4, -4)
    const cut = holes.map((h) => ({ x: h.x - 4, y: h.y - 4, R: Math.max(h.d, 0.6) / 2 + 0.2 }));
    plan.strokes.forEach((s) => s.pts.forEach((p) => cut.forEach((c) => {
        assert.ok(Math.hypot(p[0] - c.x, p[1] - c.y) >= c.R - 0.004, "point " + p + " too close to hole at " + c.x + "," + c.y);
    })));
    const ring = kinds(plan, "pad").some((s) => s.pts.some((p) => Math.abs(Math.hypot(p[0] - 1, p[1] - 1) - 0.6) < 0.01));
    assert.ok(ring, "a pad ring right at the hole's edge is kept");
    // 555 board: the drill file's holes
    const imp = await load555();
    const pl = P.plan(imp.layers.top, imp.drill, opts(), imp.layers.outline);
    assert.equal(pl.stats.counts.holes, 21);
    // the 555 outline starts at (0, 0), so plan and drill coordinates agree
    pl.strokes.forEach((s) => s.pts.forEach((p) => imp.drill.holes.forEach((h) => {
        const R = Math.max(h.d, 0.6) / 2 + 0.2;
        assert.ok(Math.hypot(p[0] - h.x, p[1] - h.y) >= R - 0.004, "555: point " + p + " too close to hole at " + h.x + "," + h.y);
    })));
    assert.ok(kinds(pl, "pad").length > 0, "DIP pads still get their ring");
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
    assertInsideCopperMinusR(plan, 0.2, "clipped");
    const none = P.plan(layer([rectPad(5, 5, 2, 2)]), { holes: [] }, opts(), outline);
    assert.equal(none.warnings.filter((w) => w.code === "outside").length, 0);
    if (!HAVE_BOARDS) { t.skip("samples/boards missing"); return; }
    const uno = await loadBoard("arduino-uno");
    const up = P.plan(uno.layers.top, uno.drill, opts(), uno.layers.outline);
    assert.equal(up.warnings.filter((w) => w.code === "outside").length, 1);
    assert.ok(up.bounds[2] < 70, "uno is about 69 mm wide, not 151: " + up.bounds[2]);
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
