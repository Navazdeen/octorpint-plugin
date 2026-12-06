/* Kobra UI plot: pen art, file -> plan. UMD: window.KobraPlotArtBuild (page and worker), module.exports in Node.
 * Needs KobraPlotArt (art.js), KobraPlotPaths (paths.js) and, for pictures, ImageTracer.
 *
 * build(input, o) -> plan                 (pen art spec §1-2)
 *   input = {kind: "picture", image: {width, height, data}} | {kind: "lines"|"traced", svgText}
 *   o     = {pens, style, minShape (mm), dark, light, fills: "outline"|"hatch"|"skip", sheet: [w, h], margin, rotate, penMap,
 *            crop: [l, t, r, b] fractions of the file, scale: % of the fitted size, pos: [x, y] lower-left on the plate or null (centred),
 *            exact: true = a pen studio sheet: drawn at its own mm size (scale 1, no margin, crop and scale ignored); sheet is the plate}
 * plan has the board plan's shape, so the workbench, the frame and the G-code writer take it as it is:
 *   {art: true, kind, strokes: [{pts, pen, pass: 1}], pens: [{pen, name, color, tip, mm, n}], bounds: [x0, y0, x1, y1],
 *    copper: [polys of the traced shapes, sheet mm], sources: [{color, pen, de, far}], warnings, warningGroups: [],
 *    guides: [], stats: {penDownMm, counts: {}}, frame: {mirror: false, rotate, shift: [0, 0]}, size: [w, h]}
 * Sheet points: the writer adds its 3 mm margin to the origin, so the art is centred on the sheet minus that.
 */
(function (root, factory) {
    "use strict";
    var api = factory(root);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPlotArtBuild = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
    "use strict";
    var WRITER_MARGIN = 3, FAR = 15;
    function A() { return root.KobraPlotArt || (typeof require === "function" ? require("./art.js") : null); }
    function P() { return root.KobraPlotPaths || (typeof require === "function" ? require("./paths.js") : null); }

    // crop helpers: polylines cut to a rectangle (Liang-Barsky per segment), polygons clipped to it (Sutherland-Hodgman)
    function clipLine(pts, r) {
        var out = [], cur = null;
        for (var i = 1; i < pts.length; i++) {
            var a = pts[i - 1], b = pts[i], dx = b[0] - a[0], dy = b[1] - a[1], t0 = 0, t1 = 1;
            var pq = [[-dx, a[0] - r[0]], [dx, r[2] - a[0]], [-dy, a[1] - r[1]], [dy, r[3] - a[1]]], keep = true;
            for (var k = 0; k < 4 && keep; k++) {
                var p = pq[k][0], q = pq[k][1];
                if (p === 0) { if (q < 0) keep = false; }
                else { var t = q / p; if (p < 0) { if (t > t1) keep = false; else if (t > t0) t0 = t; } else { if (t < t0) keep = false; else if (t < t1) t1 = t; } }
            }
            if (!keep) { cur = null; continue; }
            var p0 = [a[0] + dx * t0, a[1] + dy * t0], p1 = [a[0] + dx * t1, a[1] + dy * t1];
            if (cur && t0 === 0) cur.push(p1); else { cur = [p0, p1]; out.push(cur); }
            if (t1 < 1) cur = null;
        }
        return out;
    }
    function clipPoly(pts, r) {
        var edges = [[0, r[0], 1], [0, r[2], -1], [1, r[1], 1], [1, r[3], -1]], out = pts;
        edges.forEach(function (e) {
            var inp = out; out = [];
            var inside = function (p) { return (p[e[0]] - e[1]) * e[2] >= 0; };
            for (var i = 0; i < inp.length; i++) {
                var cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length], ci = inside(cur), pi = inside(prev);
                if (ci !== pi) { var t = (e[1] - prev[e[0]]) / (cur[e[0]] - prev[e[0]]); out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]); }
                if (ci) out.push(cur);
            }
        });
        return out.length > 2 ? out : null;
    }
    function cropImage(img, c) {
        var x0 = Math.floor(c[0] * img.width), y0 = Math.floor(c[1] * img.height), x1 = Math.ceil(c[2] * img.width), y1 = Math.ceil(c[3] * img.height);
        var w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0), data = new Uint8ClampedArray(w * h * 4);
        for (var y = 0; y < h; y++) data.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
        return { width: w, height: h, data: data };
    }
    var traced = { key: null, shapes: null };             // the last trace: moving or scaling the art doesn't trace again

    function build(input, o) {
        var art = A(), paths = P(), pens = (o.pens || []).filter(function (p) { return p.on !== false; });
        if (!pens.length) throw new Error("Switch on at least one pen in the pen box");
        var penById = {}; pens.forEach(function (p) { penById[p.id] = p; });
        var shapes = [], copper = [], sources = [], dims, f, skipped = null;
        var crop = !o.exact && o.crop && o.crop.length === 4 ? o.crop : [0, 0, 1, 1], pct = Math.max(10, Math.min(100, Number(o.scale) || 100)) / 100;
        function fitTo(d) {
            if (o.exact) {
                var f1 = art.fit(d, { sheet: [d.width, d.height], margin: 0, rotate: o.rotate, scale: 1 });
                // the workbench keeps the board WRITER_MARGIN in from the plate's corner, so that much less fits
                var room = [o.sheet[0] - WRITER_MARGIN, o.sheet[1] - WRITER_MARGIN];
                if (f1.size[0] > room[0] + 1e-6 || f1.size[1] > room[1] + 1e-6)
                    throw new Error("This sheet is bigger than the plate allows (" + room[0] + " \u00d7 " + room[1] + " mm on a " + o.sheet[0] + " \u00d7 " + o.sheet[1] + " plate). Make it smaller in the studio.");
                return f1;
            }
            var f0 = art.fit(d, { sheet: o.sheet, margin: o.margin, rotate: o.rotate });
            return art.fit(d, { sheet: o.sheet, margin: o.margin, rotate: o.rotate, scale: f0.scale * pct });
        }
        if (input.kind === "picture") {
            var img = crop.join() === "0,0,1,1" ? input.image : cropImage(input.image, crop);
            dims = { width: img.width, height: img.height };
            f = fitTo(dims);
            var minPx = Math.max(1, Math.round((o.minShape || 1.5) / f.scale * 4) / 4);
            var key = [input.name, input.image.width, input.image.height, crop.join(), minPx, pens.map(function (p) { return p.id + p.color; }).join()].join("|");
            if (traced.key !== key) traced = { key: key, shapes: art.tracePicture(img, pens, { minShape: minPx }).shapes };
            traced.shapes.forEach(function (sh) {
                var polys = sh.polys.map(function (p) { return p.map(f.map); });
                shapes.push({ pen: sh.pen, polys: polys, rule: "evenodd" });
                copper = copper.concat(polys);
                sources.push({ color: penById[sh.pen].color, pen: sh.pen, de: 0, far: false });
            });
        } else {
            var d = art.parseSvg(input.svgText);
            skipped = d.skipped;
            var cr = [crop[0] * d.width, crop[1] * d.height, crop[2] * d.width, crop[3] * d.height];
            if (crop.join() !== "0,0,1,1") {
                var move = function (q) { return [q[0] - cr[0], q[1] - cr[1]]; };
                d.items = d.items.reduce(function (acc, it) {
                    if (it.kind === "stroke") clipLine(it.pts, cr).forEach(function (l) { acc.push({ kind: "stroke", color: it.color, pts: l.map(move) }); });
                    else {
                        var ps = it.polys.map(function (p) { return clipPoly(p, cr); }).filter(Boolean);
                        if (ps.length) acc.push({ kind: "fill", color: it.color, rule: it.rule, polys: ps.map(function (p) { return p.map(move); }) });
                    }
                    return acc;
                }, []);
            }
            dims = { width: cr[2] - cr[0], height: cr[3] - cr[1] };
            f = fitTo(dims);
            var seen = {};
            function penFor(color) {
                if (!seen[color]) {
                    var want = (o.penMap || {})[color], m = art.matchPen(art.parseColor(color), pens);
                    var pid = want && penById[want] ? want : m.pen.id;
                    seen[color] = { color: color, pen: pid, de: m.de, far: !(want && penById[want]) && m.de > FAR };
                    sources.push(seen[color]);
                }
                return seen[color].pen;
            }
            d.items.forEach(function (it) {
                if (it.kind === "stroke") { shapes.push({ pen: penFor(it.color), lines: [it.pts.map(f.map)] }); return; }
                var polys = it.polys.map(function (p) { return p.map(f.map); });
                copper = copper.concat(polys);
                if (input.kind === "lines") {                     // a line drawing's stray fills: as the Lines step says
                    if (o.fills === "skip") return;
                    if (o.fills === "outline") { shapes.push({ pen: penFor(it.color), lines: polys.map(function (p) { return p.concat([p[0]]); }) }); return; }
                }
                shapes.push({ pen: penFor(it.color), polys: polys, rule: it.rule });
            });
        }
        var outlineOnly = input.kind === "lines";
        var plan = paths.artPlan(shapes, { pens: pens, style: o.style || "hatch", darkSpacing: o.dark || 0.6, lightSpacing: o.light || 3.2,
            outline: true, angle: 45, minLen: outlineOnly ? 0 : 0.2 });
        var W = f.size[0], H = f.size[1];
        var sx = Math.max(0, (o.sheet[0] - W) / 2 - WRITER_MARGIN), sy = Math.max(0, (o.sheet[1] - H) / 2 - WRITER_MARGIN);
        if (o.pos && o.pos.length === 2) { sx = o.pos[0] - WRITER_MARGIN; sy = o.pos[1] - WRITER_MARGIN; }
        function sh(q) { return [q[0] + sx, q[1] + sy]; }
        var strokes = [], penList = [], total = 0;
        plan.pens.forEach(function (pp) {
            var pen = penById[pp.pen];
            pp.strokes.forEach(function (s) { strokes.push({ pts: s.pts.map(sh), pen: pp.pen, pass: 1 }); });
            penList.push({ pen: pp.pen, name: pen.name, color: pen.color, tip: pen.tip, mm: pp.mm, n: pp.strokes.length });
            total += pp.mm;
        });
        var warnings = sources.filter(function (s) { return s.far; }).map(function (s) {
            return { code: "far", at: [0, 0], value: s.de, text: s.color + " has no close pen: drawn in " + penById[s.pen].name };
        });
        if (skipped && skipped.text) warnings.push({ code: "text", at: [0, 0], value: skipped.text, text: skipped.text + " text " + (skipped.text === 1 ? "element was" : "elements were") + " left out: convert text to paths" });
        if (skipped && skipped.image) warnings.push({ code: "image", at: [0, 0], value: skipped.image, text: "Pictures inside the SVG were left out" });
        return {
            art: true, kind: input.kind, strokes: strokes, pens: penList, bounds: [sx, sy, sx + W, sy + H], size: [W, H],
            copper: copper.map(function (p) { return p.map(sh); }), sources: sources, warnings: warnings, warningGroups: [], guides: [],
            stats: { penDownMm: total, counts: {} }, frame: { mirror: false, rotate: o.rotate || 0, shift: [0, 0] }
        };
    }
    return { build: build };
});
