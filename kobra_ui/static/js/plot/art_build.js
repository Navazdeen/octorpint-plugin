/* Kobra UI plot: pen art, file -> plan. UMD: window.KobraPlotArtBuild (page and worker), module.exports in Node.
 * Needs KobraPlotArt (art.js), KobraPlotPaths (paths.js) and, for pictures, ImageTracer.
 *
 * build(input, o) -> plan                 (pen art spec §1-2)
 *   input = {kind: "picture", image: {width, height, data}} | {kind: "lines"|"traced", svgText}
 *   o     = {pens, style, minShape (mm), dark, light, fills: "outline"|"hatch"|"skip", sheet: [w, h], margin, rotate, penMap}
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

    function build(input, o) {
        var art = A(), paths = P(), pens = (o.pens || []).filter(function (p) { return p.on !== false; });
        if (!pens.length) throw new Error("Switch on at least one pen in the pen box");
        var penById = {}; pens.forEach(function (p) { penById[p.id] = p; });
        var shapes = [], copper = [], sources = [], dims, f, skipped = null;
        if (input.kind === "picture") {
            dims = { width: input.image.width, height: input.image.height };
            f = art.fit(dims, { sheet: o.sheet, margin: o.margin, rotate: o.rotate });
            var tr = art.tracePicture(input.image, pens, { minShape: Math.max(1, (o.minShape || 1.5) / f.scale) });
            tr.shapes.forEach(function (sh) {
                var polys = sh.polys.map(function (p) { return p.map(f.map); });
                shapes.push({ pen: sh.pen, polys: polys, rule: "evenodd" });
                copper = copper.concat(polys);
                sources.push({ color: penById[sh.pen].color, pen: sh.pen, de: 0, far: false });
            });
        } else {
            var d = art.parseSvg(input.svgText);
            skipped = d.skipped;
            dims = { width: d.width, height: d.height };
            f = art.fit(dims, { sheet: o.sheet, margin: o.margin, rotate: o.rotate });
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
