"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

require("../../kobra_ui/static/vendor/plotlibs.js");
const G = require("../../kobra_ui/static/js/plot/gerber.js");
const { detect, unpack, importFiles, projectFromName } = G;

const ZIP555 = path.join(__dirname, "fixtures", "Gerber_PCB_555 timer_2026-10-21.zip");
const SAMPLES = path.join(os.homedir(), "kobra-printer", "samples");
const HAVE_SAMPLES = fs.existsSync(SAMPLES);
const zip555 = { name: path.basename(ZIP555), data: new Uint8Array(fs.readFileSync(ZIP555)) };

function file(name, text) { return { name, data: new Uint8Array(Buffer.from(text, "latin1")) }; }
function sample(rel) { const p = path.join(SAMPLES, rel); return { name: path.basename(p), data: new Uint8Array(fs.readFileSync(p)) }; }
function near(a, b, eps, msg) { assert.ok(Math.abs(a - b) <= eps, (msg || "") + " expected " + b + " got " + a); }
const MM_HEAD = "G04 EasyEDA v6.5.22, 2026-10-21 10:00:00*\n%FSLAX45Y45*%\n%MOMM*%\n";
const OUTLINE = file("Gerber_BoardOutlineLayer.GKO", MM_HEAD + "%ADD10C,0.2540*%\nD10*\nX0Y0D02*\nX1000000Y0D01*\nM02*\n");

test("detects EasyEDA layer names", () => {
    assert.equal(detect("Gerber_TopLayer.GTL"), "top"); assert.equal(detect("x.gbl"), "bottom");
    assert.equal(detect("Gerber_BoardOutlineLayer.GKO"), "outline"); assert.equal(detect("Drill_PTH_Through.DRL"), "drill");
    assert.equal(detect("Gerber_TopSilkscreenLayer.GTO"), null);
    assert.equal(detect("Drill_NPTH_Through.DRL"), "drill");
    assert.equal(detect("Gerber_BoardOutlineLayer.gm1"), "outline");
});

test(".TXT is a drill file only when its text is Excellon", () => {
    assert.equal(detect("board.TXT", "M48\nMETRIC\n"), "drill");
    assert.equal(detect("board.txt", "%\nM48\nM72\n"), "drill");
    assert.equal(detect("board.txt", ";comment\nM48\n"), "drill");
    assert.equal(detect("readme.txt", "How to order this board\n"), null);
    assert.equal(detect("readme.txt"), null);
});

test("projectFromName strips the EasyEDA prefix, date and extension", () => {
    assert.equal(projectFromName("Gerber_PCB_555 timer_2026-10-21.zip"), "555 timer");
    assert.equal(projectFromName("Gerber_PCB_Motor driver.zip"), "Motor driver");
    assert.equal(projectFromName("Gerber_Motor driver_2026-10-22.zip"), "Motor driver");
    assert.equal(projectFromName("mixtape.gtl"), "mixtape");
});

test("unpack expands zips, keeps loose files, drops directories", async () => {
    const JSZip = globalThis.KobraPlotLibs.JSZip;
    const z = new JSZip();
    z.folder("gerbers");
    z.file("gerbers/a.GTL", "x");
    z.file("b.GBL", "y");
    const data = new Uint8Array(await z.generateAsync({ type: "uint8array" }));
    const out = await unpack([{ name: "board.zip", data }, file("loose.DRL", "M48\n")]);
    assert.deepEqual(out.map((f) => f.name).sort(), ["a.GTL", "b.GBL", "loose.DRL"]);
    out.forEach((f) => assert.ok(f.data instanceof Uint8Array));
});

test("imports the 555 zip", async () => {
    const imp = await importFiles(await unpack([zip555]));
    assert.equal(imp.project, "555 timer"); assert.equal(imp.generated, "2026-10-21 10:00:00");
    assert.deepEqual(Object.keys(imp.layers).sort(), ["bottom", "outline", "top"]);
    assert.equal(imp.drill.holes.length, 8 + 12 + 1);
    assert.ok(imp.ignored.length === 0);
    assert.equal(imp.units, "mm");

    const top = imp.layers.top.features;
    const pads = top.filter((f) => f.kind === "pad");
    const traces = top.filter((f) => f.kind === "trace");
    assert.equal(pads.length, 8 + 12 + 1);
    const dip1 = pads.find((p) => Math.hypot(p.center[0] - 11.19, p.center[1] - 6.19) < 1e-6);
    assert.ok(dip1 && dip1.round, "DIP pin 1 is a round pad");
    near(dip1.size[0], 1.6, 1e-6); near(dip1.size[1], 1.6, 1e-6);
    const j1 = pads.find((p) => Math.hypot(p.center[0] - 24, p.center[1] - 15.81) < 1e-6);
    assert.equal(j1.round, false); assert.equal(j1.poly.length, 4);
    assert.deepEqual(traces.map((t) => t.width).sort(), [0.6, 0.6, 0.6, 0.6, 1.0]);
    const supply = traces.find((t) => t.width === 1.0);
    assert.equal(supply.path.length, 3);
    near(Math.abs(supply.path[2][0] - supply.path[1][0]), Math.abs(supply.path[2][1] - supply.path[1][1]), 1e-6, "45 degree bend");

    const pour = imp.layers.bottom.features.filter((f) => f.kind === "region");
    assert.equal(pour.length, 1);
    assert.equal(pour[0].outer.length, 4); assert.deepEqual(pour[0].holes, []);
    const xs = pour[0].outer.map((p) => p[0]), ys = pour[0].outer.map((p) => p[1]);
    near(Math.max(...xs) - Math.min(...xs), 6, 1e-6); near(Math.max(...ys) - Math.min(...ys), 4, 1e-6);

    const ob = imp.layers.outline.bbox;
    [-0.127, -0.127, 30.127, 20.127].forEach((v, i) => near(ob[i], v, 1e-6, "outline bbox " + i));
    const via = imp.drill.holes.find((h) => Math.hypot(h.x - 21, h.y - 9) < 1e-6);
    assert.ok(via, "via hole at (21, 9)"); near(via.d, 0.4, 1e-9);
    assert.equal(imp.drill.holes.filter((h) => Math.abs(h.d - 0.8) < 1e-9).length, 18);
});

test("PTH and NPTH drill files are merged", async () => {
    const npth = file("Drill_NPTH_Through.DRL", "M48\nMETRIC,LZ,000.000\nT01C3.000\n%\nT01\nX002000Y002000\nX028000Y018000\nM30\n");
    const imp = await importFiles((await unpack([zip555])).concat([npth]));
    assert.equal(imp.drill.holes.length, 21 + 2);
    const m = imp.drill.holes.find((h) => h.d === 3);
    near(m.x, 2, 1e-9); near(m.y, 2, 1e-9);
});

test("inch board converts to mm", async () => {
    // trailing-zero suppression (FSTAX) and inch units: 0.1 in pad at (1.0 in, 0.5 in)
    const gtl = file("board.GTL", "%FSTAX24Y24*%\n%MOIN*%\n%ADD10C,0.1*%\nD10*\nX01Y005D03*\nM02*\n");
    const imp = await importFiles([gtl]);
    const pad = imp.layers.top.features[0];
    assert.equal(pad.kind, "pad"); assert.equal(pad.round, true);
    near(pad.size[0], 2.54, 1e-9); near(pad.size[1], 2.54, 1e-9);
    near(pad.center[0], 25.4, 1e-9); near(pad.center[1], 12.7, 1e-9);
    near(imp.layers.top.bbox[0], 25.4 - 1.27, 0.02); near(imp.layers.top.bbox[3], 12.7 + 1.27, 0.02);
});

function checkArc(trace, cx, cy, r, tol) {
    assert.ok(trace.path.length > 8, "arc has many segments");
    for (let i = 0; i < trace.path.length; i++) {
        const p = trace.path[i];
        near(Math.hypot(p[0] - cx, p[1] - cy), r, 1e-6, "vertex " + i + " on the arc");
        if (i > 0) {
            const q = trace.path[i - 1];
            const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
            assert.ok(r - Math.hypot(m[0] - cx, m[1] - cy) <= tol, "segment " + i + " midpoint within " + tol + " mm");
        }
    }
}

test("arc stroke flattened within 0.05 mm", async () => {
    const imp = await importFiles(await unpack([zip555]));
    const arc = imp.layers.top.features.find((f) => f.kind === "trace" && Math.hypot(f.path[0][0] - 26.54, f.path[0][1] - 4) < 1e-6);
    assert.ok(arc, "555 arc trace present");
    checkArc(arc, 26.54, 6.5, 2.5, 0.05);
    near(Math.max(...arc.path.map((p) => p[0])), 29.04, 0.05, "bulges right (counter-clockwise)");

    // inch, multi-quadrant G75, clockwise half circle of radius 0.5 in around (1, 1) in
    const gtl = file("arc.GTL", "%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.01*%\nD10*\nG75*\nX5000Y10000D02*\nG02X15000Y10000I5000J0D01*\nM02*\n");
    const inch = (await importFiles([gtl])).layers.top.features[0];
    checkArc(inch, 25.4, 25.4, 12.7, 0.05);
    assert.ok(Math.max(...inch.path.map((p) => p[1])) > 25.4 + 12.7 - 0.05, "clockwise from left goes over the top");
    near(inch.width, 0.254, 1e-9);
});

test("pad with hole keeps its hole", { skip: !HAVE_SAMPLES && "samples folder missing" }, async () => {
    const imp = await importFiles([Object.assign(sample("primitives/pads/circle-with-hole.gbr"), { name: "circle-with-hole.GTL" })]);
    const pad = imp.layers.top.features[0];
    assert.equal(pad.kind, "pad"); assert.equal(pad.round, true);
    near(pad.hole, 0.25 * 25.4, 1e-6); near(pad.size[0], 0.5 * 25.4, 1e-6);
    const plain = await importFiles([Object.assign(sample("primitives/pads/circle.gbr"), { name: "circle.GTL" })]);
    assert.equal(plain.layers.top.features[0].hole, 0);
});

test("region with cut-out", { skip: !HAVE_SAMPLES && "samples folder missing" }, async () => {
    const arcCut = await importFiles([Object.assign(sample("primitives/regions/region-with-arc-cut-in.gbr"), { name: "r.GTL" })]);
    const r = arcCut.layers.top.features;
    assert.equal(r.length, 1); assert.equal(r[0].kind, "region");
    assert.equal(r[0].holes.length, 1, "circular cut-in becomes a hole");
    const h = r[0].holes[0];
    h.forEach((p) => near(Math.hypot(p[0] - 0.8 * 25.4, p[1] - 0.6 * 25.4), 0.3 * 25.4, 0.05, "hole on the circle"));

    const lineCut = await importFiles([Object.assign(sample("primitives/regions/region-with-cut-in-line.gbr"), { name: "r.GTL" })]);
    const l = lineCut.layers.top.features;
    assert.equal(l.length, 1); assert.equal(l[0].holes.length, 2, "two square cut-ins");
});

test("zip without copper is reported", async () => {
    const JSZip = globalThis.KobraPlotLibs.JSZip;
    const z = new JSZip();
    z.file("Gerber_TopSilkscreenLayer.GTO", MM_HEAD + "M02*\n");
    z.file("Gerber_BoardOutlineLayer.GKO", MM_HEAD + "M02*\n");
    const data = new Uint8Array(await z.generateAsync({ type: "uint8array" }));
    const files = await unpack([{ name: "Gerber_PCB_x.zip", data }]);
    await assert.rejects(importFiles(files), (e) => {
        assert.match(e.message, /No top or bottom copper/);
        assert.match(e.message, /Gerber_TopSilkscreenLayer\.GTO/);
        assert.match(e.message, /Gerber_BoardOutlineLayer\.GKO/);
        return true;
    });
});

test("unreadable Gerber names the file and line", async () => {
    const bad = file("Gerber_TopLayer.GTL", MM_HEAD + "%ADD10C,1*%\nD10*\nX100000Y100000D02*\nGARBAGE@@@!!*\nX200000Y100000D01*\nM02*\n");
    await assert.rejects(importFiles([bad, OUTLINE]), (e) => {
        assert.match(e.message, /Gerber_TopLayer\.GTL/); assert.match(e.message, /line 7\b/); return true;
    });
    const pct = file("Gerber_TopLayer.GTL", MM_HEAD + "G04 Scale: 100% *\n%ADD10C,1*%\nD10*\nX0Y0D03*\nM02*\n");
    assert.equal((await importFiles([pct])).layers.top.features.length, 1, "a % inside a G04 comment is fine");
    const noise = file("Gerber_BottomLayer.GBL", "\u0001\u0002 not a gerber at all ÿ\n");
    await assert.rejects(importFiles([noise]), (e) => {
        assert.match(e.message, /Gerber_BottomLayer\.GBL/); assert.match(e.message, /line 1\b/); return true;
    });
});

const BOARDS = HAVE_SAMPLES ? fs.readdirSync(path.join(SAMPLES, "boards")) : [];
test("sample boards import with top and bottom copper", { skip: !HAVE_SAMPLES && "samples folder missing" }, async (t) => {
    for (const b of BOARDS) {
        await t.test(b, async () => {
            const dir = path.join(SAMPLES, "boards", b);
            const files = fs.readdirSync(dir).map((n) => sample(path.join("boards", b, n)));
            const t0 = Date.now();
            const imp = await importFiles(await unpack(files));
            const ms = Date.now() - t0;
            assert.ok(imp.layers.top && imp.layers.bottom, b + " has top and bottom");
            assert.ok(imp.layers.top.features.length > 0 && imp.layers.bottom.features.length > 0);
            assert.ok(imp.drill.holes.length > 0, b + " has holes");
            const bb = imp.layers.top.bbox;
            assert.ok(bb[2] - bb[0] > 10 && bb[2] - bb[0] < 300, b + " width in mm plausible: " + (bb[2] - bb[0]));
            t.diagnostic(b + ": top " + imp.layers.top.features.length + ", bottom " + imp.layers.bottom.features.length +
                ", holes " + imp.drill.holes.length + ", outline " + !!imp.layers.outline + ", " +
                (bb[2] - bb[0]).toFixed(1) + " x " + (bb[3] - bb[1]).toFixed(1) + " mm, " + ms + " ms");
        });
    }
});
