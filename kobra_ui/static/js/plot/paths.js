/* Kobra UI plot: stroke planner. UMD: window.KobraPlotPaths in the browser, module.exports in Node.
 * Needs window.KobraPlotLibs.ClipperLib (kobra_ui/static/vendor/plotlibs.js); in Node it is required here.
 *
 * plan(layer, drill, opts, outline?) -> Plan          (spec §3, rules 0-6)
 *   layer   = Layer from KobraPlotGerber.importFiles (features in mm)
 *   drill   = {holes: [{x, y, d}]}
 *   opts    = {tip, overlap, passes, fill: "hatch"|"rings", holeMin, mirror, rotate: 0|90|180|270, plate: [w, h], sort?}
 *   outline = optional outline Layer; copper outside the board is clipped away (warning "outside")
 * Plan = {strokes: [{pass, kind: "pad"|"trace"|"outline"|"fill", pts, feature, narrow?, warn?}],
 *         warnings: [{code: "gap"|"thin"|"plate"|"outside"|"ring"|"neck", at, value, text}],
 *         warningGroups: [{code, value (rounded to 0.05 mm), count, at (first occurrence)}],
 *         guides: [{at, d}] (drill-guide dots left open),
 *         stats: {thinnest, narrowestGap, penDownMm, noGuide, counts: {traces, pads, pours, holes}}, bounds: [0, 0, w, h],
 *         copper: [poly], frame: {mirror, rotate, shift: [x, y]}}
 * Everything in the plan is mirrored (x -> -x), then rotated counter-clockwise, then moved by -shift so the board's
 * bounding box starts at (0, 0); toPlate(frame, [x, y]) maps a Gerber point the same way. A dot is a zero-length stroke
 * (two equal points). feature = index of the layer feature the stroke belongs to. narrow: the feature is narrower than the
 * pen (by design the ink is wider than the copper; the stroke runs on the feature's middle). warn: the feature has a
 * warning shown to the user (narrower than tip - 0.05 mm).
 * Holes leave an open drill-guide dot (spec §3 rule 4 as amended): d = min(holeMin, 2 (R_in - 2r)) with R_in the pad's
 * inscribed radius around the hole, so one ring always fits; strokes keep d/2 + r from the hole centre. Under 0.2 mm the
 * pad is drawn solid (stats.noGuide). A drilled pad narrower than the pen gets a "ring" warning.
 */
(function (root, factory) {
    "use strict";
    var api = factory(root);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPlotPaths = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
    "use strict";
    var SCALE = 1000;        // Clipper integer units per mm (1 um)
    var NU = 0.001;          // mm: strokes sit this much deeper than r, so rounding never puts them outside copper - r
    var HOLE_TOL = 0.003;    // mm: holes are cut at R - HOLE_TOL, so a ring drawn exactly on R survives rounding
    var SAG = 0.0002;        // mm: chord error of circles and arcs the planner draws itself
    var COPPER_ARC = 1;      // Clipper units: arc tolerance of trace outlines. Clipper's last step of an arc can be ~1.5x
    var COPPER_GROW = 3;     // longer (sag up to ~2.3x), so traces are buffered by w/2 + 3 um: the polygon never cuts
                             // inside the true round ends and corners (copper may read up to 3 um wide)
    var COPPER_SAG = 0.002;  // mm: round pads' copper is a polygon around the circle with this chord error
    var RING_ARC = 0.25;     // Clipper units: arc tolerance of inward offsets
    var EPS = 1e-9;
    var WTOL = 0.05;         // mm: widths within this of the tip are drawn with one stroke and not warned
    var TRACE_IN = 0.003;    // mm: wide-trace strokes sit this much inside the trace buffer they are clipped to
    var DEFAULTS = { tip: 0.4, overlap: 0.25, passes: 2, fill: "hatch", holeMin: 0.6, mirror: false, rotate: 0, plate: [70, 100], sort: true };
    var GROUPS = ["pad", "trace", "outline", "fill"];

    function libs() {
        if (!root.KobraPlotLibs && typeof module === "object" && module.exports && typeof require === "function") require("../../vendor/plotlibs.js");
        if (!root.KobraPlotLibs) throw new Error("The plot libraries are not loaded. Reload the page and open the Plot tab again.");
        return root.KobraPlotLibs.ClipperLib;
    }
    var CL;

    /* ------------------------------ small geometry ------------------------------ */
    function ip(p) { return { X: Math.round(p[0] * SCALE), Y: Math.round(p[1] * SCALE) }; }
    function toC(pts) { return pts.map(ip); }
    // open path in Clipper units without repeated points (clipper-lib 6.4.2 can loop forever on them in open paths)
    function toCOpen(pts) {
        var out = [];
        pts.forEach(function (p) { var q = ip(p), l = out[out.length - 1]; if (!l || l.X !== q.X || l.Y !== q.Y) out.push(q); });
        return out;
    }
    function fromC(path) { return path.map(function (q) { return [q.X / SCALE, q.Y / SCALE]; }); }
    function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
    function same(a, b) { return Math.abs(a[0] - b[0]) < EPS && Math.abs(a[1] - b[1]) < EPS; }
    function length(pts) { var l = 0; for (var i = 1; i < pts.length; i++) l += dist(pts[i - 1], pts[i]); return l; }
    function closeRing(pts) { var r = pts.slice(); r.push(pts[0].slice()); return r; }

    function bboxOf(pts, grow, box) {
        box = box || [Infinity, Infinity, -Infinity, -Infinity];
        grow = grow || 0;
        pts.forEach(function (p) {
            if (p[0] - grow < box[0]) box[0] = p[0] - grow; if (p[1] - grow < box[1]) box[1] = p[1] - grow;
            if (p[0] + grow > box[2]) box[2] = p[0] + grow; if (p[1] + grow > box[3]) box[3] = p[1] + grow;
        });
        return box;
    }
    function cBox(paths, box) {
        box = box || [Infinity, Infinity, -Infinity, -Infinity];
        paths.forEach(function (p) { p.forEach(function (q) {
            if (q.X < box[0]) box[0] = q.X; if (q.Y < box[1]) box[1] = q.Y; if (q.X > box[2]) box[2] = q.X; if (q.Y > box[3]) box[3] = q.Y;
        }); });
        return box;
    }
    function boxesTouch(a, b) { return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]; }

    // circle polygon (mm, no closing point); n is a multiple of 4 so the extremes are vertices.
    // outside = true makes the polygon contain the whole circle (vertices pushed out).
    function circle(c, R, outside, sag) {
        sag = sag || SAG;
        var n = R > sag ? Math.ceil(Math.PI / Math.acos(1 - sag / R)) : 8;
        n = Math.max(8, Math.ceil(n / 4) * 4);
        var Rv = outside ? R / Math.cos(Math.PI / n) : R, out = [];
        for (var i = 0; i < n; i++) out.push([c[0] + Rv * Math.cos(2 * Math.PI * i / n), c[1] + Rv * Math.sin(2 * Math.PI * i / n)]);
        return out;
    }

    /* ------------------------------ Clipper wrappers ------------------------------ */
    function offset(paths, deltaMm, arcTol) {
        var co = new CL.ClipperOffset(2, arcTol || RING_ARC), sol = new CL.Paths();
        co.AddPaths(paths, CL.JoinType.jtRound, CL.EndType.etClosedPolygon);
        co.Execute(sol, deltaMm * SCALE);
        return sol;
    }
    function bool(type, subj, clip, tree) {
        var c = new CL.Clipper(), out = tree ? new CL.PolyTree() : new CL.Paths();
        if (subj.length) c.AddPaths(subj, CL.PolyType.ptSubject, true);
        if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
        c.Execute(type, out, CL.PolyFillType.pftNonZero, CL.PolyFillType.pftNonZero);
        return out;
    }
    // Open polylines are clipped here rather than with Clipper: clipper-lib 6.4.2 can loop forever on repeated points
    // and reverses a horizontal first edge of an open path. Region = closed paths (Clipper units), non-zero fill.
    function Region(paths) {
        var edges = [], box = [Infinity, Infinity, -Infinity, -Infinity];
        paths.forEach(function (p) {
            for (var i = 0; i < p.length; i++) {
                var a = p[i], b = p[(i + 1) % p.length];
                if (a.X === b.X && a.Y === b.Y) continue;
                edges.push([a.X / SCALE, a.Y / SCALE, b.X / SCALE, b.Y / SCALE]);
            }
        });
        edges.forEach(function (e) { bboxOf([[e[0], e[1]], [e[2], e[3]]], 0, box); });
        var span = edges.length ? Math.max(box[2] - box[0], box[3] - box[1], 1e-3) : 1;
        this.cell = Math.max(0.05, span / Math.max(1, Math.sqrt(edges.length)));
        this.edges = edges; this.box = box; this.grid = new Grid(this.cell); this.rows = new Map(); this.stamp = 0;
        this.seen = new Uint32Array(edges.length);
        var self = this;
        edges.forEach(function (e, i) {
            self.grid.add([Math.min(e[0], e[2]), Math.min(e[1], e[3]), Math.max(e[0], e[2]), Math.max(e[1], e[3])], i);
            for (var r = Math.floor(Math.min(e[1], e[3]) / self.cell); r <= Math.floor(Math.max(e[1], e[3]) / self.cell); r++) {
                var l = self.rows.get(r); if (!l) self.rows.set(r, l = []); l.push(i);
            }
        });
    }
    Region.prototype.inside = function (x, y) {
        if (x < this.box[0] || x > this.box[2] || y < this.box[1] || y > this.box[3]) return false;
        var l = this.rows.get(Math.floor(y / this.cell)) || [], w = 0, E = this.edges;
        for (var k = 0; k < l.length; k++) {
            var e = E[l[k]], c = (e[2] - e[0]) * (y - e[1]) - (x - e[0]) * (e[3] - e[1]);
            if (e[1] <= y) { if (e[3] > y && c > 0) w++; } else if (e[3] <= y && c < 0) w--;
        }
        return w !== 0;
    };
    Region.prototype.crossings = function (a, b, ts) {     // parameters t in (0, 1) where a-b crosses an edge
        var self = this, dx = b[0] - a[0], dy = b[1] - a[1];
        if (!boxesTouch([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])], this.box)) return;
        var stamp = ++this.stamp, c = this.cell;
        // walk the cells along the segment's bbox only when it is short; long segments use the rows they cross
        var cand = Math.abs(dx) + Math.abs(dy) < 8 * c ? this.grid.query([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])])
            : this.cellsAlong(a, b);
        cand.forEach(function (i) {
            if (self.seen[i] === stamp) return;
            self.seen[i] = stamp;
            var e = self.edges[i], ex = e[2] - e[0], ey = e[3] - e[1], den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-18) return;
            var t = ((e[0] - a[0]) * ey - (e[1] - a[1]) * ex) / den, u = ((e[0] - a[0]) * dy - (e[1] - a[1]) * dx) / den;
            if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
        });
    };
    Region.prototype.cellsAlong = function (a, b) {
        var c = this.cell, n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / c) + 1, out = [], map = this.grid.map, grid = this.grid;
        for (var k = 0; k <= n; k++) {
            var x = a[0] + (b[0] - a[0]) * k / n, y = a[1] + (b[1] - a[1]) * k / n, gx = Math.floor(x / c), gy = Math.floor(y / c);
            for (var i = -1; i <= 1; i++) for (var j = -1; j <= 1; j++) { var l = map.get(grid.key(gx + i, gy + j)); if (l) out.push.apply(out, l); }
        }
        return out;
    };
    var regionCache = new WeakMap();
    function regionOf(paths) { var r = regionCache.get(paths); if (!r) regionCache.set(paths, r = new Region(paths)); return r; }

    // open polylines (mm) clipped by closed paths (Clipper units): ctIntersection keeps the inside, ctDifference the outside
    function clipLines(lines, clip, type) {
        var reg = regionOf(clip), keepIn = type === CL.ClipType.ctIntersection, out = [];
        lines.forEach(function (pts) {
            var cur = null;
            for (var i = 1; i < pts.length; i++) {
                var a = pts[i - 1], b = pts[i];
                if (dist(a, b) < 1e-9) continue;
                var ts = [0, 1];
                reg.crossings(a, b, ts);
                ts.sort(function (x, y) { return x - y; });
                for (var k = 1; k < ts.length; k++) {
                    var t0 = ts[k - 1], t1 = ts[k];
                    if (t1 - t0 < 1e-12) continue;
                    var tm = (t0 + t1) / 2;
                    if (reg.inside(a[0] + (b[0] - a[0]) * tm, a[1] + (b[1] - a[1]) * tm) !== keepIn) { cur = null; continue; }
                    var p0 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0], p1 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
                    if (cur && dist(cur[cur.length - 1], p0) < 1e-9) cur.push(p1);
                    else { cur = [p0, p1]; out.push(cur); }
                }
            }
        });
        return out.filter(function (l) { return length(l) > 1e-6; });
    }
    function area(paths) { var a = 0; paths.forEach(function (p) { a += CL.Clipper.Area(p); }); return a / (SCALE * SCALE); }
    function inside(paths, pt) {     // non-zero membership; on the edge counts as inside
        var q = ip(pt), w = 0;
        for (var i = 0; i < paths.length; i++) {
            var r = CL.Clipper.PointInPolygon(q, paths[i]);
            if (r === -1) return true;
            if (r === 1) w += CL.Clipper.Orientation(paths[i]) ? 1 : -1;
        }
        return w > 0;
    }

    function pointInPolyMm(p, poly) {
        var w = false;
        for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            var a = poly[i], b = poly[j];
            if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) w = !w;
        }
        return w;
    }

    /* ------------------------------ uniform grid ------------------------------ */
    function Grid(cell) { this.cell = cell; this.map = new Map(); }
    Grid.prototype.key = function (gx, gy) { return gx * 1048576 + gy; };
    Grid.prototype.add = function (box, item) {
        var c = this.cell;
        for (var gx = Math.floor(box[0] / c); gx <= Math.floor(box[2] / c); gx++)
            for (var gy = Math.floor(box[1] / c); gy <= Math.floor(box[3] / c); gy++) {
                var k = this.key(gx, gy), l = this.map.get(k);
                if (!l) this.map.set(k, l = []);
                l.push(item);
            }
    };
    Grid.prototype.query = function (box) {
        var c = this.cell, seen = new Set(), out = [];
        for (var gx = Math.floor(box[0] / c); gx <= Math.floor(box[2] / c); gx++)
            for (var gy = Math.floor(box[1] / c); gy <= Math.floor(box[3] / c); gy++) {
                var l = this.map.get(this.key(gx, gy));
                if (l) l.forEach(function (it) { if (!seen.has(it)) { seen.add(it); out.push(it); } });
            }
        return out;
    };

    /* ------------------------------ transform ------------------------------ */
    function transformer(mirror, rotate) {
        var rot = ((Number(rotate) || 0) % 360 + 360) % 360;
        return function (p) {
            var x = mirror ? -p[0] : p[0], y = p[1];
            if (rot === 90) return [-y, x];
            if (rot === 180) return [-x, -y];
            if (rot === 270) return [y, -x];
            return [x, y];
        };
    }
    function tPoly(T, poly, mirror) { var o = poly.map(T); if (mirror) o.reverse(); return o; }

    // true minimum width of a polygon (rotating calipers on its convex hull) and its long axis:
    // {w, u: unit long axis, n: unit normal, along: [min, max] on u, across: [min, max] on n}
    function caliper(poly) {
        var pts = poly.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; }), lo = [], hi = [];
        function cr(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
        pts.forEach(function (p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); });
        for (var i = pts.length - 1; i >= 0; i--) { var p = pts[i]; while (hi.length >= 2 && cr(hi[hi.length - 2], hi[hi.length - 1], p) <= 0) hi.pop(); hi.push(p); }
        var hull = lo.slice(0, -1).concat(hi.slice(0, -1)), best = null;
        function span(u) {
            var n = [-u[1], u[0]], a = [Infinity, -Infinity], c = [Infinity, -Infinity];
            hull.forEach(function (q) {
                var t = q[0] * u[0] + q[1] * u[1], v = q[0] * n[0] + q[1] * n[1];
                if (t < a[0]) a[0] = t; if (t > a[1]) a[1] = t; if (v < c[0]) c[0] = v; if (v > c[1]) c[1] = v;
            });
            return { w: c[1] - c[0], u: u, n: n, along: a, across: c };
        }
        for (var j = 0; j < hull.length; j++) {
            var a = hull[j], b = hull[(j + 1) % hull.length], l = dist(a, b);
            if (l < 1e-9) continue;
            var sp = span([(b[0] - a[0]) / l, (b[1] - a[1]) / l]);
            if (!best || sp.w < best.w - 1e-12) best = sp;
        }
        return best || span([1, 0]);
    }

    // Layer features -> internal records in the plate frame (before the final shift)
    function records(features, T, mirror, hairlines) {   // hairlines: keep zero-width traces (outline layers)
        var out = [];
        (features || []).forEach(function (f, i) {
            if (f.kind === "trace") {
                if (!f.path || !f.path.length || !(f.width > 0 || hairlines)) return;
                var path = [];
                f.path.map(T).forEach(function (p) { var q = path[path.length - 1]; if (!q || dist(q, p) > 1e-6) path.push(p); });
                if (path.length === 1) out.push({ kind: "pad", fid: i, from: "trace", round: true, center: path[0], D: f.width, w: f.width, poly: null });
                else out.push({ kind: "trace", fid: i, w: f.width || 0, path: path });
            } else if (f.kind === "pad") {
                var poly = tPoly(T, f.poly, mirror);
                out.push({ kind: "pad", fid: i, round: !!f.round, center: T(f.center), D: f.round ? f.size[0] : 0, poly: poly, hole: f.hole || 0,
                    cal: caliper(poly) });
            } else if (f.kind === "region") {
                out.push({ kind: "region", fid: i, outer: tPoly(T, f.outer, mirror), holes: (f.holes || []).map(function (h) { return tPoly(T, h, mirror); }) });
            }
        });
        return out;
    }

    function copperOf(rec) {
        if (rec.kind === "trace") {
            var co = new CL.ClipperOffset(2, COPPER_ARC), sol = new CL.Paths();
            co.AddPath(toC(rec.path), CL.JoinType.jtRound, CL.EndType.etOpenRound);
            co.Execute(sol, rec.w / 2 * SCALE + COPPER_GROW);
            return sol;
        }
        if (rec.kind === "pad") return [toC(rec.round ? circle(rec.center, rec.D / 2, true, COPPER_SAG) : rec.poly)];
        return [toC(rec.outer)].concat(rec.holes.map(toC));
    }
    function analyticBox(rec, box) {
        if (rec.kind === "trace") return bboxOf(rec.path, rec.w / 2, box);
        if (rec.kind === "pad") return rec.round ? bboxOf([rec.center], rec.D / 2, box) : bboxOf(rec.poly, 0, box);
        return bboxOf(rec.outer, 0, box);
    }

    /* ------------------------------ board outline ------------------------------ */
    // Closed loops of the outline layer -> filled board area (Clipper paths, outline centreline), or null
    function boardArea(outline, T, mirror) {
        if (!outline || !outline.features || !outline.features.length) return null;
        var recs = records(outline.features, T, mirror, true), fills = [], wmax = 0, box = null;
        var co = new CL.ClipperOffset(2, RING_ARC * 4);
        recs.forEach(function (r) {
            if (r.kind === "trace") {          // hairlines count as 0.05 mm so the ends of the lines overlap
                wmax = Math.max(wmax, r.w, 0.05);
                co.AddPath(toC(r.path), CL.JoinType.jtRound, CL.EndType.etOpenRound);
                box = bboxOf(r.path, 0, box || undefined);
            } else if (r.kind === "region") { fills.push(toC(r.outer)); box = bboxOf(r.outer, 0, box || undefined); }
            else if (r.kind === "pad" && r.poly) { fills.push(toC(r.poly)); box = bboxOf(r.poly, 0, box || undefined); }
        });
        // stroke the lines, keep the outer edge of every closed loop, then come back to the centreline
        var sol = new CL.Paths();
        co.Execute(sol, wmax / 2 * SCALE);
        // closed loops nest: the board, cutouts inside it, islands inside a cutout, ... (even depth adds, odd removes)
        var tree = bool(CL.ClipType.ctUnion, sol, null, true), add = [], cut = [];
        (function walk(nodes, depth) {
            nodes.forEach(function (n) {
                if (n.IsHole()) { walk(n.Childs(), depth); return; }
                var closed = n.Childs().some(function (h) { return Math.abs(CL.Clipper.Area(h.Contour())) / (SCALE * SCALE) > 1; });
                if (closed) (depth % 2 ? cut : add).push(n.Contour());
                n.Childs().forEach(function (h) { walk(h.Childs(), closed ? depth + 1 : depth); });
            });
        })(tree.Childs(), 0);
        var filled = add.length ? offset(add, -wmax / 2) : [];
        if (fills.length) filled = bool(CL.ClipType.ctUnion, filled.concat(fills), null);
        var outer = filled;
        if (cut.length && filled.length) filled = bool(CL.ClipType.ctDifference, filled, offset(cut, -wmax / 2));
        if (!filled.length) return null;
        return { paths: filled, outer: outer, box: box };
    }

    /* ------------------------------ per-feature strokes ------------------------------ */
    // polyline offset to the left by o: inner corners mitred, outer corners rounded (stays inside buffer(|o|))
    function offsetPolyline(path, o) {
        if (Math.abs(o) < EPS) return path.map(function (p) { return p.slice(); });
        var n = path.length, dirs = [], out = [];
        for (var i = 0; i < n - 1; i++) {
            var dx = path[i + 1][0] - path[i][0], dy = path[i + 1][1] - path[i][1], l = Math.hypot(dx, dy);
            dirs.push([dx / l, dy / l]);
        }
        function nrm(d) { return [-d[1], d[0]]; }
        var n0 = nrm(dirs[0]);
        out.push([path[0][0] + o * n0[0], path[0][1] + o * n0[1]]);
        for (var j = 1; j < n - 1; j++) {
            var a = dirs[j - 1], b = dirs[j], na = nrm(a), nb = nrm(b), p = path[j];
            var cross = a[0] * b[1] - a[1] * b[0], dot = a[0] * b[0] + a[1] * b[1];
            if (Math.abs(cross) < 1e-12 && dot > 0) { out.push([p[0] + o * na[0], p[1] + o * na[1]]); continue; }
            if (o * cross > 0 && 1 + dot > 0.1) {          // inner side: mitre
                var k = o / (1 + dot);
                out.push([p[0] + k * (na[0] + nb[0]), p[1] + k * (na[1] + nb[1])]);
            } else if (o * cross > 0) {                      // inner side of a hairpin: both offsets
                out.push([p[0] + o * na[0], p[1] + o * na[1]], [p[0] + o * nb[0], p[1] + o * nb[1]]);
            } else {                                         // outer side: arc around the vertex
                var th = Math.atan2(cross, dot), step = 2 * Math.acos(Math.max(-1, 1 - SAG / Math.abs(o)));
                var m = Math.max(1, Math.ceil(Math.abs(th) / step));
                for (var s = 0; s <= m; s++) {
                    var t = th * s / m, c = Math.cos(t), sn = Math.sin(t);
                    var nn = [na[0] * c - na[1] * sn, na[0] * sn + na[1] * c];
                    out.push([p[0] + o * nn[0], p[1] + o * nn[1]]);
                }
            }
        }
        var nl = nrm(dirs[n - 2]);
        out.push([path[n - 1][0] + o * nl[0], path[n - 1][1] + o * nl[1]]);
        return out;
    }

    function traceStrokes(rec, P) {
        var w = rec.w, path = rec.path, narrow = w < P.tip - EPS;
        var L = w / 2 - P.r - TRACE_IN;
        if (w <= P.tip + WTOL + EPS || L <= 0) return [{ kind: "trace", pts: path.map(function (p) { return p.slice(); }), narrow: narrow }];
        var n = Math.ceil((w - P.tip) / P.s - EPS) + 1, out = [];
        var open = !same(path[0], path[path.length - 1]);
        var d0 = [path[1][0] - path[0][0], path[1][1] - path[0][1]], l0 = Math.hypot(d0[0], d0[1]);
        var m = path.length, d1 = [path[m - 1][0] - path[m - 2][0], path[m - 1][1] - path[m - 2][1]], l1 = Math.hypot(d1[0], d1[1]);
        for (var k = 0; k < n; k++) {
            var o = -L + 2 * L * k / (n - 1), pts = offsetPolyline(path, o);
            var e = open ? Math.sqrt(Math.max(0, L * L - o * o)) : 0;
            if (e > 0.001) {          // reach into the round end caps
                pts.unshift([pts[0][0] - e * d0[0] / l0, pts[0][1] - e * d0[1] / l0]);
                pts.push([pts[pts.length - 1][0] + e * d1[0] / l1, pts[pts.length - 1][1] + e * d1[1] / l1]);
            }
            out.push(pts);
        }
        // inner mitres at short zig-zags can overshoot: clip every line to the trace's own buffer (copper - r)
        var co = new CL.ClipperOffset(2, RING_ARC), buf = new CL.Paths();
        co.AddPath(toCOpen(path), CL.JoinType.jtRound, CL.EndType.etOpenRound);
        co.Execute(buf, (w / 2 - P.r - NU) * SCALE);
        return clipLines(out, buf, CL.ClipType.ctIntersection).map(function (l) { return { kind: "trace", pts: l, narrow: false }; });
    }

    // inward rings of a shape (Clipper paths) at depth d0, d0 + s, ...; up to max rings; when the shape runs out before
    // max, a last ring at the deepest point fills the middle. -> {rings: [paths], depth: deepest ring depth or -1}
    function rings(paths, d0, max, P) {
        var out = [], d = d0, last = -1;
        while (out.length < max) {
            var r = offset(paths, -d);
            if (!r.length) break;
            out.push(r); last = d; d += P.s;
        }
        if (out.length < max && last >= 0) {
            var lo = last, hi = last + P.s;
            for (var i = 0; i < 8; i++) { var mid = (lo + hi) / 2; if (offset(paths, -mid).length) lo = mid; else hi = mid; }
            if (lo - last > P.r / 2) { var core = offset(paths, -Math.max(last, lo - 0.002)); if (core.length) out.push(core); }
        }
        return { rings: out, depth: last };
    }
    function maxDepth(paths, hi) {
        var lo = 0;
        for (var i = 0; i < 10; i++) { var mid = (lo + hi) / 2; if (offset(paths, -mid).length) lo = mid; else hi = mid; }
        return lo;
    }
    function ringStrokes(ringPaths, kind, narrow) {
        return ringPaths.map(function (p) { return { kind: kind, pts: closeRing(fromC(p)), narrow: !!narrow }; });
    }

    function padStrokes(rec, P, holeR) {
        if (rec.round) {
            var R = rec.D / 2, c = rec.center;
            if (rec.D <= 1.5 * P.tip + EPS) return [{ kind: "pad", pts: [c.slice(), c.slice()], narrow: rec.D < P.tip - EPS }];
            var b = R - P.r - NU, a = holeR > 0 ? holeR - HOLE_TOL / 1.5 : P.r;
            if (b < a) return holeR > 0 ? [] : [{ kind: "pad", pts: closeRing(circle(c, b)), narrow: false }];
            var d = b - a, n = d < 0.01 ? 1 : Math.ceil(d / P.s - EPS) + 1, out = [];
            for (var k = 0; k < n; k++) {
                var rho = n === 1 ? b : b - d * k / (n - 1);
                out.push({ kind: "pad", pts: rho < 1e-4 ? [c.slice(), c.slice()] : closeRing(circle(c, rho)), narrow: false });
            }
            return out;
        }
        var poly = [toC(rec.poly)], cal = rec.cal, mn = cal.w;
        if (mn <= 1.5 * P.tip + EPS) {            // one stroke along the long axis, through the middle of the short one
            var u = cal.u, nn = cal.n, t = (cal.across[0] + cal.across[1]) / 2;
            function at(v) { return [u[0] * v + nn[0] * t, u[1] * v + nn[1] * t]; }
            var line = [at(cal.along[0] - 1), at(cal.along[1] + 1)];
            var inner = offset(poly, -(P.r + NU)), got = inner.length ? clipLines([line], inner, CL.ClipType.ctIntersection) : [];
            if (got.length) return got.map(function (l) { return { kind: "pad", pts: l, narrow: false }; });
            var mid = (cal.along[0] + cal.along[1]) / 2, half = Math.max(0, (cal.along[1] - cal.along[0] - mn) / 2);
            return [{ kind: "pad", pts: [at(mid - half), at(mid + half)], narrow: true }];
        }
        return ringStrokes(rings(poly, P.r + NU, Infinity, P).rings.reduce(function (a, r) { return a.concat(r); }, []), "pad");
    }

    // region: rings and the polygon the hatch is clipped to (null when there is no room for hatch)
    function regionStrokes(rec, P) {
        var paths = [toC(rec.outer)].concat(rec.holes.map(toC));
        var first = offset(paths, -(P.r + NU));
        if (!first.length) {                     // narrower than the pen: one loop around its middle
            var D = maxDepth(paths, P.r + NU);
            var core = offset(paths, -Math.max(0, D - 0.002));
            return { strokes: ringStrokes(core, "outline", true), hatch: null, width: 2 * D, necks: [] };
        }
        var hatchMode = P.fill !== "rings";
        var rr = rings(paths, P.r + NU, hatchMode ? 2 : Infinity, P), out = [];
        rr.rings.forEach(function (ring, i) { out = out.concat(ringStrokes(ring, i < 2 ? "outline" : "fill")); });
        var hatch = null;
        if (hatchMode && rr.rings.length === 2 && rr.depth > P.r + NU) hatch = rr.rings[1];
        return { strokes: out, hatch: hatch, width: null, necks: necks(first, P) };
    }
    // the pour shrunk by r fell apart: a neck narrower than the pen is left without ink between the pieces.
    // -> [{at, d}] one per piece beyond the first (nearest pieces first, as a spanning tree)
    function necks(shrunk, P) {        // slivers (area < tip²) don't count as pieces
        var pieces = shrunk.filter(function (p) { return CL.Clipper.Orientation(p) && CL.Clipper.Area(p) / (SCALE * SCALE) >= P.tip * P.tip; }).map(fromC);
        if (pieces.length < 2) return [];
        var edges = [];
        for (var i = 0; i < pieces.length; i++) for (var j = i + 1; j < pieces.length; j++) {
            var best = [Infinity];
            pieces[i].forEach(function (a) { pieces[j].forEach(function (b) { var d = dist(a, b); if (d < best[0]) best = [d, a, b]; }); });
            edges.push({ i: i, j: j, d: best[0], at: [(best[1][0] + best[2][0]) / 2, (best[1][1] + best[2][1]) / 2] });
        }
        edges.sort(function (a, b) { return a.d - b.d; });
        var group = pieces.map(function (_, i) { return i; }), out = [];
        function root(i) { while (group[i] !== i) i = group[i]; return i; }
        edges.forEach(function (e) { var a = root(e.i), b = root(e.j); if (a !== b) { group[a] = b; out.push(e); } });
        return out;
    }

    function hatchLines(clip, angleDeg, phase, P) {
        var a = angleDeg * Math.PI / 180, u = [Math.cos(a), Math.sin(a)], n = [-u[1], u[0]];
        var tmin = Infinity, tmax = -Infinity, umin = Infinity, umax = -Infinity;
        clip.forEach(function (p) { p.forEach(function (q) {
            var x = q.X / SCALE, y = q.Y / SCALE, t = x * n[0] + y * n[1], v = x * u[0] + y * u[1];
            if (t < tmin) tmin = t; if (t > tmax) tmax = t; if (v < umin) umin = v; if (v > umax) umax = v;
        }); });
        var lines = [];
        for (var k = Math.ceil((tmin - phase) / P.s); k * P.s + phase <= tmax; k++) {
            var t = k * P.s + phase;
            lines.push([[t * n[0] + (umin - 1) * u[0], t * n[1] + (umin - 1) * u[1]], [t * n[0] + (umax + 1) * u[0], t * n[1] + (umax + 1) * u[1]]]);
        }
        return clipLines(lines, clip, CL.ClipType.ctIntersection).map(function (l) { return { kind: "fill", pts: l, narrow: false }; });
    }

    /* ------------------------------ gaps between separate copper ------------------------------ */
    // distance from point p to segment a-b
    function ptSeg(px, py, ax, ay, bx, by) {
        var vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy, t = l ? ((px - ax) * vx + (py - ay) * vy) / l : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        var dx = px - ax - t * vx, dy = py - ay - t * vy;
        return Math.sqrt(dx * dx + dy * dy);
    }
    // closest points of segments a-b and c-d (they never cross for separate copper): [distance, p, q]
    function segDist(ax, ay, bx, by, cx, cy, dx, dy) {
        function foot(px, py, x0, y0, x1, y1) {
            var vx = x1 - x0, vy = y1 - y0, l = vx * vx + vy * vy, t = l ? ((px - x0) * vx + (py - y0) * vy) / l : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            return [x0 + t * vx, y0 + t * vy];
        }
        var d1 = ptSeg(ax, ay, cx, cy, dx, dy), d2 = ptSeg(bx, by, cx, cy, dx, dy), d3 = ptSeg(cx, cy, ax, ay, bx, by), d4 = ptSeg(dx, dy, ax, ay, bx, by);
        var m = Math.min(d1, d2, d3, d4);
        if (m === d1) return [m, [ax, ay], foot(ax, ay, cx, cy, dx, dy)];
        if (m === d2) return [m, [bx, by], foot(bx, by, cx, cy, dx, dy)];
        if (m === d3) return [m, [cx, cy], foot(cx, cy, ax, ay, bx, by)];
        return [m, [dx, dy], foot(dx, dy, ax, ay, bx, by)];
    }
    function segSegDist(ax, ay, bx, by, cx, cy, dx, dy) {
        return Math.min(ptSeg(ax, ay, cx, cy, dx, dy), ptSeg(bx, by, cx, cy, dx, dy), ptSeg(cx, cy, ax, ay, bx, by), ptSeg(dx, dy, ax, ay, bx, by));
    }
    function gaps(tree, limit) {
        var segs = [], comp = 0;
        (function walk(nodes) {
            nodes.forEach(function (node) {
                if (node.IsHole()) { walk(node.Childs()); return; }
                var id = comp++;
                [node.Contour()].concat(node.Childs().map(function (h) { return h.Contour(); })).forEach(function (c) {
                    for (var i = 0; i < c.length; i++) { var a = c[i], b = c[(i + 1) % c.length]; segs.push([a.X, a.Y, b.X, b.Y, id]); }
                });
                node.Childs().forEach(function (h) { walk(h.Childs()); });
            });
        })(tree.Childs());
        if (comp < 2) return [];
        var S = limit * SCALE, grid = new Grid(S), best = new Map();
        segs.forEach(function (s, i) {
            grid.add([Math.min(s[0], s[2]) - S / 2, Math.min(s[1], s[3]) - S / 2, Math.max(s[0], s[2]) + S / 2, Math.max(s[1], s[3]) + S / 2], i);
        });
        grid.map.forEach(function (list) {
            for (var i = 0; i < list.length; i++) {
                var s = segs[list[i]];
                for (var j = i + 1; j < list.length; j++) {
                    var t = segs[list[j]];
                    if (s[4] === t[4]) continue;
                    if (Math.max(s[0], s[2]) + S < Math.min(t[0], t[2]) || Math.max(t[0], t[2]) + S < Math.min(s[0], s[2]) ||
                        Math.max(s[1], s[3]) + S < Math.min(t[1], t[3]) || Math.max(t[1], t[3]) + S < Math.min(s[1], s[3])) continue;
                    var d = segSegDist(s[0], s[1], s[2], s[3], t[0], t[1], t[2], t[3]);
                    if (d >= S) continue;
                    var key = Math.min(s[4], t[4]) * comp + Math.max(s[4], t[4]), b = best.get(key);
                    if (!b || d < b[0]) best.set(key, segDist(s[0], s[1], s[2], s[3], t[0], t[1], t[2], t[3]));
                }
            }
        });
        var out = [];
        best.forEach(function (r) { out.push({ d: r[0] / SCALE, at: [(r[1][0] + r[2][0]) / 2 / SCALE, (r[1][1] + r[2][1]) / 2 / SCALE] }); });
        return out;
    }

    /* ------------------------------ ordering ------------------------------ */
    function travel(strokes) {
        var t = 0;
        for (var i = 1; i < strokes.length; i++) t += dist(strokes[i - 1].pts[strokes[i - 1].pts.length - 1], strokes[i].pts[0]);
        return t;
    }

    // greedy nearest-next with reversal (open strokes) or a new start vertex (closed rings); joins strokes whose ends are
    // closer than s when the connecting move stays on the same feature and clear of the holes
    function order(strokes, P, holeGrid, start) {
        var out = [], cur = start.slice();
        var groups = new Map();
        strokes.forEach(function (s) {
            var k = s.pass * 10 + GROUPS.indexOf(s.kind);
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(s);
        });
        Array.from(groups.keys()).sort(function (a, b) { return a - b; }).forEach(function (k) {
            var items = groups.get(k), n = items.length, box = [Infinity, Infinity, -Infinity, -Infinity];
            items.forEach(function (s) { s.closed = s.pts.length > 3 && same(s.pts[0], s.pts[s.pts.length - 1]); bboxOf(s.pts, 0, box); });
            var cell = Math.min(20, Math.max(0.2, Math.sqrt(Math.max(1e-6, (box[2] - box[0]) * (box[3] - box[1])) / n) * 1.5));
            var cells = new Map(), used = new Uint8Array(n), left = n;
            function key(gx, gy) { return gx * 1048576 + gy; }
            function put(p, i, v) {
                var kk = key(Math.floor(p[0] / cell), Math.floor(p[1] / cell)), l = cells.get(kk);
                if (!l) cells.set(kk, l = []);
                l.push(i, v);
            }
            items.forEach(function (s, i) {
                if (!s.closed) { put(s.pts[0], i, 0); put(s.pts[s.pts.length - 1], i, s.pts.length - 1); return; }
                var m = s.pts.length - 1, step = Math.max(1, Math.floor(m / 16));
                for (var v = 0; v < m; v += step) put(s.pts[v], i, v);
            });
            var gx0 = Math.floor(box[0] / cell), gx1 = Math.floor(box[2] / cell), gy0 = Math.floor(box[1] / cell), gy1 = Math.floor(box[3] / cell);
            function nearest(p) {
                var cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell), bi = -1, bv = 0, bd = Infinity;
                var maxRing = Math.max(Math.abs(cx - gx0), Math.abs(cx - gx1), Math.abs(cy - gy0), Math.abs(cy - gy1)) + 1;
                for (var ring = 0; ring <= maxRing; ring++) {
                    for (var gx = cx - ring; gx <= cx + ring; gx++) {
                        var edge = gx === cx - ring || gx === cx + ring;
                        for (var gy = cy - ring; gy <= cy + ring; gy += edge ? 1 : 2 * ring) {
                            var l = cells.get(key(gx, gy));
                            if (!l) continue;
                            var w = 0;
                            for (var e = 0; e < l.length; e += 2) {
                                var i = l[e];
                                if (used[i]) continue;
                                l[w++] = i; l[w++] = l[e + 1];
                                var q = items[i].pts[l[e + 1]], d = Math.hypot(q[0] - p[0], q[1] - p[1]);
                                if (d < bd) { bd = d; bi = i; bv = l[e + 1]; }
                            }
                            l.length = w;
                            if (ring === 0) break;
                        }
                    }
                    if (bi >= 0 && bd <= ring * cell) break;
                }
                return bi < 0 ? null : { i: bi, v: bv };
            }
            var prev = null;
            while (left > 0) {
                var hit = nearest(cur);
                if (!hit) break;
                var s = items[hit.i], pts = s.pts;
                used[hit.i] = 1; left--;
                if (s.closed) {
                    var m = pts.length - 1, bi = hit.v, bd = Infinity;
                    for (var v = 0; v < m; v++) { var d = dist(pts[v], cur); if (d < bd) { bd = d; bi = v; } }
                    pts = pts.slice(bi, m).concat(pts.slice(0, bi + 1));
                } else if (hit.v !== 0) pts = pts.slice().reverse();
                var gap = dist(cur, pts[0]);
                if (prev && gap < P.s - 1e-6 && prev.narrow === s.narrow && (prev.fid === s.fid || (gap < 0.001 && !s.narrow)) &&
                    !hitsHole(cur, pts[0], holeGrid)) {
                    prev.pts = prev.pts.concat(same(cur, pts[0]) ? pts.slice(1) : pts);
                } else {
                    prev = { pass: s.pass, kind: s.kind, pts: pts.slice(), narrow: s.narrow, fid: s.fid };
                    out.push(prev);
                }
                cur = pts[pts.length - 1];
            }
            prev = null;
        });
        return out;
    }
    function hitsHole(a, b, holeGrid) {
        if (!holeGrid) return false;
        var box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
        return holeGrid.query(box).some(function (h) {
            return ptSeg(h.c[0], h.c[1], a[0], a[1], b[0], b[1]) < h.cut - EPS;
        });
    }

    /* ------------------------------ plan ------------------------------ */
    function fmt(v) { return (Math.round(v * 100) / 100).toFixed(2); }
    function fmtVs(v, tip) { return fmt(v) === fmt(tip) ? (Math.round(v * 1000) / 1000).toFixed(3) : fmt(v); }
    function fmt1(v) { return (Math.round(v * 10) / 10).toFixed(1); }

    function plan(layer, drill, opts, outline) {
        CL = libs();
        var P = {}, k;
        for (k in DEFAULTS) P[k] = DEFAULTS[k];
        for (k in (opts || {})) if (opts[k] !== undefined && opts[k] !== null) P[k] = opts[k];
        P.tip = Number(P.tip); P.r = P.tip / 2; P.s = P.tip * (1 - Number(P.overlap));
        P.passes = Math.max(1, Math.min(3, Math.round(Number(P.passes) || 1)));
        var T = transformer(!!P.mirror, P.rotate), mirror = !!P.mirror;
        var warnings = [];

        var recs = records(layer && layer.features, T, mirror);
        recs.forEach(function (r) { r.cbox = analyticBox(r).map(function (v) { return v * SCALE; }); });
        /* board outline: which features are on the board, which cross its edge */
        var board = boardArea(outline, T, mirror), shrunk = null, boardBox = null;
        if (board) {
            shrunk = offset(board.paths, -(P.r + NU));
            boardBox = cBox(board.paths);
            var shrunkPts = [].concat.apply([], shrunk);
            recs.forEach(function (r) {
                var b = r.cbox;
                r.keep = boxesTouch(b, boardBox); r.edge = r.keep;
                if (!r.keep || !shrunk.length) return;
                var inBox = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].every(function (q) { return inside(shrunk, [q[0] / SCALE, q[1] / SCALE]); }) &&
                    !shrunkPts.some(function (q) { return q.X >= b[0] && q.X <= b[2] && q.Y >= b[1] && q.Y <= b[3]; });
                if (inBox) r.edge = false;
            });
        } else recs.forEach(function (r) { r.keep = true; r.edge = false; });

        /* copper: traces of one width are buffered together; features crossing the board edge are clipped to it */
        function copperPaths(list) {
            var out = [], byWidth = new Map();
            list.forEach(function (r) {
                if (r.kind !== "trace") { out = out.concat(copperOf(r)); return; }
                if (!byWidth.has(r.w)) byWidth.set(r.w, []);
                byWidth.get(r.w).push(toCOpen(r.path));
            });
            byWidth.forEach(function (paths, w) {
                var co = new CL.ClipperOffset(2, COPPER_ARC), sol = new CL.Paths();
                co.AddPaths(paths, CL.JoinType.jtRound, CL.EndType.etOpenRound);
                co.Execute(sol, w / 2 * SCALE + COPPER_GROW);
                out = out.concat(sol);
            });
            return out;
        }
        var inner = recs.filter(function (r) { return r.keep && !r.edge; }), copperTree;
        if (board) {
            var edgy = recs.filter(function (r) { return r.edge; }), off = recs.filter(function (r) { return !r.keep || r.edge; });
            edgy.forEach(function (r) {
                r.copper = copperOf(r);
                r.keep = area(bool(CL.ClipType.ctIntersection, r.copper, board.paths)) > 1e-6;
            });
            var offPaths = copperPaths(off), outside = bool(CL.ClipType.ctDifference, offPaths, board.paths), lost = area(outside);
            if (lost > 0.01) {
                var big = outside.reduce(function (a, p) { return Math.abs(CL.Clipper.Area(p)) > Math.abs(CL.Clipper.Area(a)) ? p : a; }, outside[0]);
                warnings.push({ code: "outside", at: [big[0].X / SCALE, big[0].Y / SCALE], value: Math.round(lost * 100) / 100,
                    text: "Copper outside the board outline was left out" });
            }
            var clippedEdge = edgy.length ? bool(CL.ClipType.ctIntersection, copperPaths(edgy), board.paths) : [];
            copperTree = bool(CL.ClipType.ctUnion, copperPaths(inner).concat(clippedEdge), null, true);
        } else copperTree = bool(CL.ClipType.ctUnion, copperPaths(inner), null, true);
        var kept = recs.filter(function (r) { return r.keep; });
        /* holes: drill file, else the pads' own holes */
        var holes = [];
        var src = drill && drill.holes && drill.holes.length ? drill.holes.map(function (h) { return { c: T([h.x, h.y]), d: h.d }; })
            : recs.filter(function (r) { return r.kind === "pad" && r.hole > 0; }).map(function (r) { return { c: r.center, d: r.hole }; });
        // a drill-guide dot stays open: holeMin wide, or smaller so one ring still fits around it in the pad
        // (dot = min(holeMin, 2 (R_in - 2r)), R_in = pad's inscribed radius around the hole); under 0.2 mm the pad is solid
        var padGrid = new Grid(2), guides = [], noGuide = 0;
        kept.forEach(function (r) { if (r.kind === "pad") padGrid.add(r.round ? bboxOf([r.center], r.D / 2) : bboxOf(r.poly), r); });
        src.forEach(function (h) {
            // the hole's own pad (centred on it) decides; else the widest pad it lies in
            var rin = -1, own = -1;
            padGrid.query(bboxOf([h.c], 0)).forEach(function (r) {
                var v;
                if (r.round) v = r.D / 2 - dist(h.c, r.center);
                else if (pointInPolyMm(h.c, r.poly)) v = Math.min.apply(null, r.poly.map(function (a, i) { var b = r.poly[(i + 1) % r.poly.length]; return ptSeg(h.c[0], h.c[1], a[0], a[1], b[0], b[1]); }));
                else return;
                if (v <= 0) return;
                rin = Math.max(rin, v); r.drilled = true;
                if (dist(h.c, r.center) < 0.05) own = Math.max(own, v);
            });
            if (own > 0) rin = own;
            var dot = rin < 0 ? P.holeMin : Math.min(P.holeMin, 2 * (rin - 2 * P.r));
            if (dot < 0.2 - EPS) { noGuide++; return; }
            var R = dot / 2 + P.r;
            guides.push({ at: h.c, d: dot });
            holes.push({ c: h.c, R: R, cut: R - HOLE_TOL, poly: toC(circle(h.c, R - HOLE_TOL, true)) });
        });
        var holeGrid = new Grid(5);
        holes.forEach(function (h) { holeGrid.add(bboxOf([h.c], h.R), h); });
        var holesOnBoard = board ? src.filter(function (h) { return inside(board.outer, h.c); }).length : src.length;   // holes in cutouts count too
        /* strokes per feature (the same in every pass, except the hatch) */
        var thinnest = null, warned = new Set();
        function noteWidth(r, w, at, what) {
            if (thinnest === null || w < thinnest) thinnest = w;
            if (w < P.tip - WTOL - EPS) {
                warned.add(r.fid);
                warnings.push({ code: "thin", at: at, value: Math.round(w * 1000) / 1000,
                    text: what + " is " + fmtVs(w, P.tip) + " mm wide, narrower than the " + fmt(P.tip) + " mm pen" });
            }
        }
        kept.forEach(function (r) {
            if (r.kind === "trace") {
                var mid = r.path[Math.floor((r.path.length - 1) / 2)], nxt = r.path[Math.floor((r.path.length - 1) / 2) + 1];
                noteWidth(r, r.w, [(mid[0] + nxt[0]) / 2, (mid[1] + nxt[1]) / 2], "Trace");
                r.strokes = traceStrokes(r, P);
            } else if (r.kind === "pad") {
                var hr = 0;
                holeGrid.query(bboxOf([r.center], 0.05)).forEach(function (h) { if (dist(h.c, r.center) < 0.05) hr = Math.max(hr, h.R); });
                noteWidth(r, r.round ? r.D : r.cal.w, r.center.slice(), r.from === "trace" ? "Trace" : "Pad");
                r.hr = hr;
                r.strokes = padStrokes(r, P, hr);
                if (r.from === "trace") r.strokes.forEach(function (st) { st.kind = "trace"; });   // a zero-length trace is drawn like a round pad
            } else {
                var rs = regionStrokes(r, P);
                if (rs.width !== null) { var bb = bboxOf(r.outer); noteWidth(r, rs.width, [(bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2], "Copper area"); }
                r.strokes = rs.strokes; r.hatch = rs.hatch;
                rs.necks.forEach(function (n) {
                    warnings.push({ code: "neck", at: n.at, value: Math.round(n.d * 1000) / 1000,
                        text: "Copper narrows below the " + fmt(P.tip) + " mm pen here and is left without ink; the copper may etch through" });
                });
            }
        });
        /* holes and the board edge: clip the strokes that reach them (rule 4, outline ruling) */
        function reaches(pts, h) {       // does the polyline come closer than the cut radius to the hole?
            var cx = h.c[0], cy = h.c[1];
            for (var i = 0; i < pts.length; i++) {
                var a = pts[i], b = pts[i + 1] || a;
                if (ptSeg(cx, cy, a[0], a[1], b[0], b[1]) < h.cut) return true;
            }
            return false;
        }
        function cutStrokes(r, strokes) {
            var near = holes.length ? holeGrid.query(r.cbox.map(function (v) { return v / SCALE; })) : [];
            if (!near.length && !r.edge) return strokes;
            var out = [], groups = {}, hit = new Set();
            strokes.forEach(function (s) {
                if (s.pts.length === 2 && same(s.pts[0], s.pts[1])) {        // a dot
                    var p = s.pts[0], gone = near.some(function (h) { return dist(h.c, p) < h.cut; });
                    if (!gone && r.edge) gone = !inside(shrunk, p);
                    if (!gone) out.push(s);
                    return;
                }
                var hs = near.filter(function (h) { return reaches(s.pts, h); });
                if (!hs.length && !r.edge) { out.push(s); return; }
                hs.forEach(function (h) { hit.add(h); });
                var g = s.kind + (s.narrow ? "/narrow" : "");
                (groups[g] = groups[g] || { kind: s.kind, narrow: s.narrow, lines: [] }).lines.push(s.pts);
            });
            var keys = Object.keys(groups);
            if (!keys.length) return out;
            var polys = Array.from(hit).map(function (h) { return h.poly; }), type, clip;
            if (r.edge) { type = CL.ClipType.ctIntersection; clip = polys.length ? bool(CL.ClipType.ctDifference, shrunk, polys) : shrunk; }
            else { type = CL.ClipType.ctDifference; clip = polys; }
            keys.forEach(function (g) {
                var G = groups[g];
                clipLines(G.lines, clip, type).forEach(function (l) { out.push({ kind: G.kind, pts: l, narrow: G.narrow }); });
            });
            return out;
        }
        var all = [];
        kept.forEach(function (r) {
            r.strokes = cutStrokes(r, r.strokes);
            var pw = r.kind === "pad" ? (r.round ? r.D : r.cal.w) : 0;
            if (r.kind === "pad" && r.drilled && (pw < P.tip - EPS || !r.strokes.length)) {   // the pad can't hold the pen around a hole
                warnings.push({ code: "ring", at: r.center.slice(), value: Math.round(pw * 1000) / 1000,
                    text: "Annular ring too small for the pen: the pad is " + fmtVs(pw, P.tip) + " mm wide, the pen " + fmt(P.tip) + " mm" });
            }
        });
        for (var pass = 1; pass <= P.passes; pass++) {
            var angle = pass % 2 ? 45 : 135, phase = pass > 2 ? P.s / 2 : 0;
            kept.forEach(function (r) {
                r.strokes.forEach(function (s) { all.push({ pass: pass, kind: s.kind, pts: s.pts, narrow: !!s.narrow, fid: r.fid }); });
                if (r.hatch) cutStrokes(r, hatchLines(r.hatch, angle, phase, P)).forEach(function (s) {
                    all.push({ pass: pass, kind: "fill", pts: s.pts, narrow: false, fid: r.fid });
                });
            });
        }
        /* warnings: gaps between separate copper, board larger than the plate */
        var gl = gaps(copperTree, 2 * P.tip), narrowest = null;
        gl.forEach(function (g) {
            if (narrowest === null || g.d < narrowest) narrowest = g.d;
            // traces' copper reads up to COPPER_GROW wide on each side: a gap that is exactly the tip is not warned
            if (g.d < P.tip - 2 * COPPER_GROW / SCALE - EPS) warnings.push({ code: "gap", at: g.at, value: Math.round(g.d * 1000) / 1000,
                text: "Gap of " + fmtVs(g.d, P.tip) + " mm between copper is narrower than the " + fmt(P.tip) + " mm pen" });
        });
        /* bounds: outline centreline if there is one, else the copper; then shift so they start at (0, 0) */
        var box;
        if (board) box = board.box.slice();
        else { box = [Infinity, Infinity, -Infinity, -Infinity]; kept.forEach(function (r) { analyticBox(r, box); }); }
        if (box[0] === Infinity) box = [0, 0, 0, 0];
        var sx = Math.round(box[0] * SCALE) / SCALE, sy = Math.round(box[1] * SCALE) / SCALE;
        var W = box[2] - sx, H = box[3] - sy;
        function sh(p) { return [p[0] - sx, p[1] - sy]; }

        var plate = P.plate || DEFAULTS.plate;
        if (W > plate[0] + EPS || H > plate[1] + EPS) {
            warnings.push({ code: "plate", at: [W, H], value: Math.round(Math.max(W - plate[0], H - plate[1]) * 1000) / 1000,
                text: "The board is " + fmt1(W) + " × " + fmt1(H) + " mm, larger than the " + plate[0] + " × " + plate[1] + " mm plate" +
                    (H <= plate[0] + EPS && W <= plate[1] + EPS ? ". Rotate it 90° to fit." : ". Use a larger plate.") });
        }

        var ordered = P.sort === false ? all : order(all, P, holes.length ? holeGrid : null, [sx, sy]);
        var penDown = 0;
        var strokes = ordered.map(function (s) {
            var o = { pass: s.pass, kind: s.kind, pts: s.pts.map(sh), feature: s.fid };
            if (s.narrow) o.narrow = true;
            if (warned.has(s.fid)) o.warn = true;
            penDown += length(s.pts);
            return o;
        });
        warnings.forEach(function (w) { if (w.code !== "plate") w.at = sh(w.at); });
        var groups = new Map(), warningGroups = [];
        warnings.forEach(function (w) {
            var v = Math.round(w.value / 0.05) * 0.05, key = w.code + "|" + v.toFixed(2), g = groups.get(key);
            if (!g) { groups.set(key, g = { code: w.code, value: Math.round(v * 100) / 100, count: 0, at: w.at.slice() }); warningGroups.push(g); }
            g.count++;
        });

        return {
            strokes: strokes,
            warnings: warnings,
            warningGroups: warningGroups,
            guides: guides.map(function (g) { return { at: sh(g.at), d: g.d }; }),
            stats: {
                thinnest: thinnest,
                narrowestGap: narrowest,
                penDownMm: penDown,
                noGuide: noGuide,
                counts: {
                    traces: kept.filter(function (r) { return r.kind === "trace" || r.from === "trace"; }).length,
                    pads: kept.filter(function (r) { return r.kind === "pad" && r.from !== "trace"; }).length,
                    pours: kept.filter(function (r) { return r.kind === "region"; }).length,
                    holes: holesOnBoard,
                },
            },
            bounds: [0, 0, W, H],
            copper: CL.Clipper.PolyTreeToPaths(copperTree).map(function (p) { return fromC(p).map(sh); }),
            frame: { mirror: mirror, rotate: P.rotate, shift: [sx, sy] },
        };
    }

    // a Gerber point (mm) in a plan's coordinates
    /* ------------------------------ pen art (spec 2026-10-23-pen-art §1) ------------------------------ */
    // shapes: [{pen, polys?: [[x, y]...] (closed, mm, y up), rule?: "evenodd"|"nonzero", lines?: [[x, y]...]}]
    // opts: {pens: [{id, color, tip}], style: "hatch"|"cross"|"outline", darkSpacing, lightSpacing, outline, angle, minLen, join}
    // -> {pens: [{pen, strokes: [{pts}], mm, spacing, angle}] light to dark, bounds: [0, 0, maxX, maxY]}
    function penLightness(hex) {
        var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "")), c = m ? [0, 2, 4].map(function (i) { return parseInt(m[1].substr(i, 2), 16) / 255; }) : [0, 0, 0];
        var l = c.map(function (v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        var y = l[0] * 0.2126 + l[1] * 0.7152 + l[2] * 0.0722;
        return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
    }
    function artOrder(strokes, join, start) {
        var left = strokes.slice(), out = [], cur = start.slice();
        while (left.length) {
            var bi = 0, bd = Infinity, rev = false;
            for (var i = 0; i < left.length; i++) {
                var p = left[i].pts, d0 = dist(cur, p[0]), d1 = left[i].closed ? Infinity : dist(cur, p[p.length - 1]);
                if (d0 < bd) { bd = d0; bi = i; rev = false; }
                if (d1 < bd) { bd = d1; bi = i; rev = true; }
            }
            var s = left.splice(bi, 1)[0], pts = rev ? s.pts.slice().reverse() : s.pts;
            var last = out[out.length - 1];
            if (last && !last.closed && !s.closed && bd < join) last.pts = last.pts.concat(pts.slice(dist(last.pts[last.pts.length - 1], pts[0]) < 1e-9 ? 1 : 0));
            else out.push({ pts: pts.slice(), closed: !!s.closed });
            cur = out[out.length - 1].pts[out[out.length - 1].pts.length - 1];
        }
        return out.map(function (s) { return { pts: s.pts }; });
    }
    function artPlan(shapes, opts) {
        CL = CL || libs();
        var o = Object.assign({ style: "hatch", darkSpacing: 0.6, lightSpacing: 3.2, outline: true, angle: 45, minLen: 0.2, join: 0.2 }, opts || {});
        var penById = {}; (o.pens || []).forEach(function (p) { penById[p.id] = p; });
        var by = {};
        (shapes || []).forEach(function (sh) { (by[sh.pen] = by[sh.pen] || []).push(sh); });
        var ids = Object.keys(by).filter(function (id) { return penById[id]; });
        ids.sort(function (a, b) { return penLightness(penById[b].color) - penLightness(penById[a].color); });
        var maxX = 0, maxY = 0, at = [0, 0];
        var pens = ids.map(function (id, k) {
            var pen = penById[id], tip = Number(pen.tip) || 0.4, r = tip / 2, L = penLightness(pen.color);
            var t = Math.max(0, Math.min(1, (100 - L) / 85));
            var sp = Math.max(tip, o.lightSpacing - (o.lightSpacing - o.darkSpacing) * t), ang = o.angle + 30 * k;
            var fill = [], lines = [];
            by[id].forEach(function (sh) {
                if (sh.polys && sh.polys.length) {
                    var c = new CL.Clipper(), sol = new CL.Paths();
                    c.AddPaths(sh.polys.map(toC), CL.PolyType.ptSubject, true);
                    var ft = sh.rule === "nonzero" ? CL.PolyFillType.pftNonZero : CL.PolyFillType.pftEvenOdd;
                    c.Execute(CL.ClipType.ctUnion, sol, ft, ft);
                    fill = fill.concat(sol);
                }
                (sh.lines || []).forEach(function (l) { if (l.length > 1) lines.push({ pts: l.map(function (q) { return [q[0], q[1]]; }) }); });
            });
            var strokes = [];
            if (fill.length) {
                fill = bool(CL.ClipType.ctUnion, fill, null);
                var shrunk = offset(fill, -(r + NU));
                if (o.outline || o.style === "outline") shrunk.forEach(function (p) { strokes.push({ pts: closeRing(fromC(p)), closed: true }); });
                if (o.style !== "outline" && shrunk.length) {
                    var P = { s: sp };
                    hatchLines(shrunk, ang, 0, P).forEach(function (h) { strokes.push({ pts: h.pts }); });
                    if (o.style === "cross" && t > 0.5) hatchLines(shrunk, ang + 90, 0, { s: sp * 1.35 }).forEach(function (h) { strokes.push({ pts: h.pts }); });
                }
            }
            strokes = strokes.filter(function (s) { return s.closed || length(s.pts) >= o.minLen; }).concat(lines);
            var ordered = artOrder(strokes, o.join, at);
            var mm = 0;
            ordered.forEach(function (s) {
                mm += length(s.pts);
                s.pts.forEach(function (q) { if (q[0] > maxX) maxX = q[0]; if (q[1] > maxY) maxY = q[1]; });
            });
            if (ordered.length) { var ls = ordered[ordered.length - 1].pts; at = ls[ls.length - 1]; }
            return { pen: id, strokes: ordered, mm: mm, spacing: sp, angle: ang };
        }).filter(function (p) { return p.strokes.length; });
        return { pens: pens, bounds: [0, 0, maxX, maxY] };
    }

    function toPlate(frame, p) { var q = transformer(!!frame.mirror, frame.rotate)(p); return [q[0] - frame.shift[0], q[1] - frame.shift[1]]; }

    return { plan: plan, artPlan: artPlan, penLightness: penLightness, travel: travel, length: length, toPlate: toPlate, DEFAULTS: DEFAULTS };
});
