/* Kobra UI plot: Gerber / Excellon import and layer detection. UMD: window.KobraPlotGerber in the browser,
 * module.exports in Node. Needs window.KobraPlotLibs (kobra_ui/static/vendor/plotlibs.js); in Node it is required here.
 *
 * Output is all mm. Polygons are [[x, y], ...] without the closing point; outer rings counter-clockwise, holes clockwise.
 * Feature = {kind: "trace", width, path} | {kind: "pad", poly, center, size: [w, h], round, hole}
 *         | {kind: "region", outer, holes}
 * Clear polarity (LPC) is subtracted from the regions drawn before it (pours with clearances); traces and pads under a
 * clear object are kept as they are.
 */
(function (root, factory) {
    "use strict";
    var api = factory(root);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPlotGerber = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
    "use strict";
    var TOL = 0.01;          // mm, max chord error for arcs and circles (spec allows 0.05)
    var SCALE = 1e4;         // Clipper integer units per mm (0.1 um; keeps boards < 4.7 m in Clipper's fast range)
    var EPS = 1e-9;

    function tryLibs() {
        if (!root.KobraPlotLibs && typeof module === "object" && module.exports && typeof require === "function") require("../../vendor/plotlibs.js");
        return root.KobraPlotLibs || null;
    }
    function libs() {
        var L = tryLibs();
        if (!L) throw new Error("The plot libraries are not loaded. Reload the page and open the Plot tab again.");
        return L;
    }

    /* ------------------------------ names ------------------------------ */
    function baseName(name) { return String(name).split(/[\\/]/).pop(); }
    function extOf(name) { var m = /\.([^.]+)$/.exec(baseName(name)); return m ? m[1].toLowerCase() : ""; }

    function isExcellon(text) {
        if (typeof text !== "string") return false;
        var lines = text.split(/\r?\n/, 60);
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i].trim();
            if (!l || l === "%" || l.charAt(0) === ";") continue;
            return /^M48/.test(l);
        }
        return false;
    }

    // "top" | "bottom" | "outline" | "drill" | null. text is only needed for .TXT (drill only when it is Excellon).
    // Names outside the EasyEDA set fall back to whats-that-gerber; its guess improves with all names of the board
    // (allNames), and a file whose text is Excellon is a drill file whatever it guessed.
    function detect(name, text, allNames) {
        var base = baseName(name), ext = extOf(base);
        if (ext === "gtl") return "top";
        if (ext === "gbl") return "bottom";
        if (ext === "gko" || ext === "gm1") return "outline";
        if (ext === "drl") return "drill";
        if (ext === "txt") return isExcellon(text) ? "drill" : null;
        // other CAD naming (KiCad F_Cu/B_Cu/Edge_Cuts, Eagle .cmp/.sol/.drd, ...) via whats-that-gerber
        var L = tryLibs();
        if (!L) return null;
        var names = (allNames || []).map(baseName);
        if (names.indexOf(base) < 0) names.push(base);
        var t = L.whatsThatGerber(names)[base] || {};
        if (t.type === "drill" || (t.type && isExcellon(text))) return "drill";
        if (t.type === "copper" && (t.side === "top" || t.side === "bottom")) return t.side;
        if (t.type === "outline") return "outline";
        return null;
    }

    function projectFromName(name) {
        var s = baseName(name).replace(/\.[^.]+$/, "");
        s = s.replace(/^Gerber_PCB_/i, "").replace(/^Gerber_/i, "").replace(/_\d{4}-\d{2}-\d{2}$/, "");
        return s.trim();
    }

    function decode(data) {
        if (typeof data === "string") return data;
        if (typeof TextDecoder !== "undefined") return new TextDecoder("utf-8").decode(data);
        var s = ""; for (var i = 0; i < data.length; i++) s += String.fromCharCode(data[i]); return s;
    }

    /* ------------------------------ unpack ------------------------------ */
    function isZip(f) {
        var d = f.data;
        return /\.zip$/i.test(f.name) || !!(d && d.length > 3 && d[0] === 0x50 && d[1] === 0x4b && d[2] === 3 && d[3] === 4);
    }

    // Expands zips (entries carry zip: <zip name>), keeps loose files, drops directories and macOS metadata.
    function unpack(input) {
        return Promise.all((input || []).map(function (f) {
            if (!isZip(f)) return Promise.resolve([{ name: baseName(f.name), data: f.data }]);
            return libs().JSZip.loadAsync(f.data).then(function (zip) {
                var entries = [];
                zip.forEach(function (p, entry) {
                    var b = baseName(p);
                    if (entry.dir || !b || /(^|\/)__MACOSX\//.test(p) || b.indexOf("._") === 0) return;
                    entries.push(entry.async("uint8array").then(function (data) { return { name: b, data: data, zip: baseName(f.name) }; }));
                });
                return Promise.all(entries);
            }, function () {
                throw new Error("Can't open " + baseName(f.name) + ": it is not a readable zip. Download the Gerber zip again and upload it.");
            });
        })).then(function (lists) { return [].concat.apply([], lists); });
    }

    /* ------------------------------ validation ------------------------------ */
    var WORDS = /^(?:[GDMNXYIJ][+-]?(?:\d+\.?\d*|\.\d+))+$/;

    function unreadable(name, line, what) {
        return new Error("Can't read " + name + ": line " + line + " " + what + ". Export the Gerbers again from your PCB tool and upload them.");
    }

    // gerber-parser skips blocks it doesn't understand; a corrupt copper file must not import silently.
    // Checks every data block outside %...% parameters (G04 comments allowed) is plain word-address data.
    function checkGerber(name, text) {
        var line = 1, start = 1, buf = "", inExt = false;
        function block() {
            var b = buf.trim(); buf = "";
            if (!b || /^G0*4(?!\d)/.test(b) || WORDS.test(b)) return;
            throw unreadable(name, start, "is not valid Gerber (" + JSON.stringify(b.slice(0, 40)) + ")");
        }
        for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (ch === "\n") { line++; continue; }
            if (ch === "\r") continue;
            if (ch === "%") {
                if (!inExt) { if (buf.trim()) block(); buf = ""; }
                inExt = !inExt; continue;
            }
            if (inExt) continue;
            if (ch === "*") { block(); continue; }
            if (!buf.trim()) start = line;
            buf += ch;
        }
        if (inExt) throw unreadable(name, line, "ends inside a % parameter block");
        if (buf.trim()) block();
    }

    /* ------------------------------ plotting ------------------------------ */
    function plotText(name, text, filetype) {
        var L = libs();
        var parser = L.gerberParser({ filetype: filetype });
        var cmds;
        try { cmds = parser.parseSync(text); }
        catch (e) { throw unreadable(name, parser.line + 1, "could not be parsed (" + e.message + ")"); }
        var plotter = L.gerberPlotter({ optimizePaths: false });
        var out = [];
        plotter.push = function (o) { if (o) out.push(o); return true; };
        cmds.forEach(function (c) {
            try { plotter._transform(c, null, function (e) { if (e) throw e; }); }
            catch (e) { throw unreadable(name, (c.line || 0) + 1, "could not be plotted (" + e.message + ")"); }
        });
        plotter._flush(function () {});
        var size = out.length && out[out.length - 1].type === "size" ? out[out.length - 1] : null;
        var units = (size && size.units) || plotter.format.units || "in";
        return { objs: out, k: units === "mm" ? 1 : 25.4 };
    }

    /* ------------------------------ geometry ------------------------------ */
    function arcSteps(r, sweep) {
        if (sweep <= EPS) return 0;
        var step = r > TOL ? 2 * Math.acos(1 - TOL / r) : Math.PI / 2;
        return Math.max(1, Math.ceil(sweep / step - 1e-9));
    }

    function circlePoly(cx, cy, r) {
        var n = Math.max(8, arcSteps(r, 2 * Math.PI)), pts = [];
        for (var i = 0; i < n; i++) { var a = 2 * Math.PI * i / n; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
        return pts;
    }

    function rectPoly(cx, cy, w, h, r) {
        var x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
        r = Math.min(r || 0, w / 2, h / 2);
        if (r <= EPS) return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        var pts = [], n = Math.max(2, arcSteps(r, Math.PI / 2));
        [[x1 - r, y0 + r, -Math.PI / 2], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, Math.PI / 2], [x0 + r, y0 + r, Math.PI]].forEach(function (c) {
            for (var i = 0; i <= n; i++) { var a = c[2] + Math.PI / 2 * i / n; pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); }
        });
        return dedupe(pts);
    }

    function dedupe(pts) {
        var out = [];
        pts.forEach(function (p) { var q = out[out.length - 1]; if (!q || Math.abs(q[0] - p[0]) > EPS || Math.abs(q[1] - p[1]) > EPS) out.push(p); });
        if (out.length > 1) { var a = out[0], z = out[out.length - 1]; if (Math.abs(a[0] - z[0]) <= EPS && Math.abs(a[1] - z[1]) <= EPS) out.pop(); }
        return out;
    }

    function area(poly) {
        var s = 0;
        for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) s += (poly[j][0] - poly[i][0]) * (poly[j][1] + poly[i][1]);
        return s / 2;
    }
    function orient(poly, ccw) { return (area(poly) > 0) === ccw ? poly : poly.slice().reverse(); }

    function bboxOf(points, pad, box) {
        box = box || [Infinity, Infinity, -Infinity, -Infinity];
        pad = pad || 0;
        points.forEach(function (p) {
            if (p[0] - pad < box[0]) box[0] = p[0] - pad; if (p[1] - pad < box[1]) box[1] = p[1] - pad;
            if (p[0] + pad > box[2]) box[2] = p[0] + pad; if (p[1] + pad > box[3]) box[3] = p[1] + pad;
        });
        return box;
    }
    function overlaps(a, b) { return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]; }

    // plotter segments (file units) -> contiguous point runs in mm, arcs flattened to TOL
    function runs(path, k, dx, dy) {
        var out = [], cur = null;
        function P(x, y) { return [(x + dx) * k, (y + dy) * k]; }
        path.forEach(function (seg) {
            var s = P(seg.start[0], seg.start[1]);
            var last = cur && cur[cur.length - 1];
            if (!last || Math.abs(last[0] - s[0]) > 1e-7 || Math.abs(last[1] - s[1]) > 1e-7) { cur = [s]; out.push(cur); }
            if (seg.type === "arc") {
                var r = seg.radius * k, n = arcSteps(r, seg.sweep), dir = seg.dir === "ccw" ? 1 : -1;
                var c = P(seg.center[0], seg.center[1]), a0 = seg.start[2];
                for (var i = 1; i < n; i++) {
                    var a = a0 + dir * seg.sweep * i / n;
                    cur.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
                }
            }
            cur.push(P(seg.end[0], seg.end[1]));
        });
        return out;
    }

    /* ------------------------------ clipper ------------------------------ */
    function C() { return libs().ClipperLib; }
    function toC(poly) { return poly.map(function (p) { return { X: Math.round(p[0] * SCALE), Y: Math.round(p[1] * SCALE) }; }); }
    function fromC(path) { return path.map(function (p) { return [p.X / SCALE, p.Y / SCALE]; }); }

    function boolOp(type, subj, clip, fill) {
        var CL = C(), c = new CL.Clipper(), tree = new CL.PolyTree();
        if (subj.length) c.AddPaths(subj, CL.PolyType.ptSubject, true);
        if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
        var f = fill || CL.PolyFillType.pftNonZero;
        c.Execute(type, tree, f, f);
        return tree;
    }
    function treePaths(tree) { return C().Clipper.PolyTreeToPaths(tree); }

    // PolyTree -> [{outer, holes}] in mm (islands inside holes become their own entries)
    function treeRegions(tree) {
        var out = [];
        (function walk(nodes) {
            nodes.forEach(function (n) {
                if (n.IsHole()) { walk(n.Childs()); return; }
                var outer = orient(fromC(n.Contour()), true);
                var holes = n.Childs().map(function (h) { return orient(fromC(h.Contour()), false); });
                if (outer.length >= 3) out.push({ outer: outer, holes: holes.filter(function (h) { return h.length >= 3; }) });
                n.Childs().forEach(function (h) { walk(h.Childs()); });
            });
        })(tree.Childs());
        return out;
    }

    function region(r) { return { kind: "region", outer: r.outer, holes: r.holes }; }
    function regionPaths(f) { return [toC(f.outer)].concat(f.holes.map(toC)); }

    // one Gerber region (G36/G37) -> regions; each contour even-odd (cut-ins become holes), contours unioned
    function fillRegions(objPath, k, dx, dy) {
        var CL = C(), all = [];
        runs(objPath, k, dx, dy).forEach(function (loop) {
            loop = dedupe(loop);
            if (loop.length < 3) return;
            var simple = CL.Clipper.SimplifyPolygon(toC(loop), CL.PolyFillType.pftEvenOdd);
            all = all.concat(simple);
        });
        return treeRegions(boolOp(CL.ClipType.ctUnion, all, null, CL.PolyFillType.pftNonZero));
    }

    /* ------------------------------ apertures ------------------------------ */
    function primPolys(p, k) {
        var CL = C();
        switch (p.type) {
            case "circle": return [circlePoly(p.cx * k, p.cy * k, p.r * k)];
            case "rect": return [rectPoly(p.cx * k, p.cy * k, p.width * k, p.height * k, p.r * k)];
            case "poly": return [orient(dedupe(p.points.map(function (q) { return [q[0] * k, q[1] * k]; })), true)];
            case "ring":
                var ro = (p.r + p.width / 2) * k, ri = (p.r - p.width / 2) * k;
                var rings = [orient(circlePoly(p.cx * k, p.cy * k, ro), true)];
                if (ri > EPS) rings.push(orient(circlePoly(p.cx * k, p.cy * k, ri), false));
                return rings;
            case "clip":
                var subj = [];
                p.shape.forEach(function (s) { primPolys(s, k).forEach(function (q) { subj.push(toC(orient(q, true))); }); });
                var clip = primPolys(p.clip, k).map(toC);
                return treePaths(boolOp(CL.ClipType.ctIntersection, subj, clip)).map(fromC);
            default: return [];
        }
    }

    function primSize(p, k) {
        if (p.type === "circle") return [2 * p.r * k, 2 * p.r * k];
        if (p.type === "rect") return [p.width * k, p.height * k];
        var b = bboxOf(primPolys(p, k)[0] || []); return [b[2] - b[0], b[3] - b[1]];
    }

    // tool shape -> {pad: {poly, offset, size, round, hole}} for a simple aperture, else {regions} (macros, thermals)
    function toolGeometry(shape, k) {
        // every primitive polygon is counter-clockwise (ring holes clockwise) so non-zero unions never cancel out
        var simple = shape.length >= 1 && ["circle", "rect", "poly"].indexOf(shape[0].type) >= 0 &&
            (shape.length === 1 || (shape.length === 3 && shape[1].type === "layer" && shape[1].polarity === "clear" &&
                (shape[2].type === "circle" || shape[2].type === "rect")));
        if (simple) {
            var p = shape[0], hole = 0, h = shape[2];
            if (h) hole = h.type === "circle" ? 2 * h.r * k : Math.min(h.width, h.height) * k;
            var cx = (p.cx || 0) * k, cy = (p.cy || 0) * k;
            return { pad: { poly: orient(primPolys(p, k)[0], true), offset: [cx, cy], size: primSize(p, k), round: p.type === "circle", hole: hole } };
        }
        var CL = C(), acc = [], darkPol = true;
        shape.forEach(function (p) {
            if (p.type === "layer") { darkPol = p.polarity !== "clear"; return; }
            var polys = primPolys(p, k).map(function (q) { return toC(q); });
            acc = treePaths(boolOp(darkPol ? CL.ClipType.ctUnion : CL.ClipType.ctDifference, acc, polys));
        });
        var regs = treeRegions(boolOp(CL.ClipType.ctUnion, acc, null));
        if (regs.length === 1 && regs[0].holes.length === 0) {
            var b = bboxOf(regs[0].outer);
            return { pad: { poly: regs[0].outer, offset: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], size: [b[2] - b[0], b[3] - b[1]], round: false, hole: 0 } };
        }
        return { regions: regs };
    }

    function shift(poly, x, y) { return poly.map(function (p) { return [p[0] + x, p[1] + y]; }); }

    /* ------------------------------ layers ------------------------------ */
    // flattens step-and-repeat blocks into a list of {polarity, o, dx, dy}
    function operations(objs) {
        var ops = [], block = null, polarity = "dark", shapes = {};
        function flush() {
            if (!block) return;
            block.offsets.forEach(function (off) {
                block.ops.forEach(function (op) { ops.push({ polarity: op.polarity, o: op.o, dx: op.dx + off[0], dy: op.dy + off[1] }); });
            });
            block = null;
        }
        objs.forEach(function (o) {
            if (o.type === "shape") shapes[o.tool] = o.shape;
            else if (o.type === "polarity") polarity = o.polarity;
            else if (o.type === "repeat") { flush(); if (o.offsets && o.offsets.length) block = { offsets: o.offsets, ops: [] }; }
            else if (o.type === "pad" || o.type === "stroke" || o.type === "fill") {
                (block ? block.ops : ops).push({ polarity: polarity, o: o, dx: 0, dy: 0 });
            }
        });
        flush();
        return { ops: ops, shapes: shapes };
    }

    function buildLayer(name, text) {
        // gerber-parser takes a % inside a G04 comment for a parameter block; it is only text there
        text = text.replace(/(^|[*%\n])([ \t\r]*G0*4(?!\d)[^*]*)/g, function (m, a, b) { return a + b.replace(/%/g, " "); });
        checkGerber(name, text);
        var plot = plotText(name, text, "gerber"), k = plot.k;
        var parsed = operations(plot.objs), tools = {}, features = [], clear = [];

        function tool(code) {
            if (!tools[code]) tools[code] = toolGeometry(parsed.shapes[code] || [], k);
            return tools[code];
        }
        function darkFeatures(op) {
            var o = op.o, out = [];
            if (o.type === "stroke") {
                runs(o.path, k, op.dx, op.dy).forEach(function (pts) {
                    out.push({ kind: "trace", width: o.width * k, path: pts.length > 2 ? dedupeOpen(pts) : pts });
                });
            } else if (o.type === "fill") {
                fillRegions(o.path, k, op.dx, op.dy).forEach(function (r) { out.push(region(r)); });
            } else if (o.type === "pad") {
                var g = tool(o.tool), x = (o.x + op.dx) * k, y = (o.y + op.dy) * k;
                if (g.pad) {
                    out.push({ kind: "pad", poly: shift(g.pad.poly, x, y), center: [x + g.pad.offset[0], y + g.pad.offset[1]],
                        size: g.pad.size.slice(), round: g.pad.round, hole: g.pad.hole });
                } else {
                    g.regions.forEach(function (r) {
                        out.push({ kind: "region", outer: shift(r.outer, x, y), holes: r.holes.map(function (h) { return shift(h, x, y); }) });
                    });
                }
            }
            return out;
        }
        function clearPaths(op) {
            var CL = C(), o = op.o;
            if (o.type === "stroke") {
                var co = new CL.ClipperOffset(2, TOL * SCALE), sol = new CL.Paths();
                runs(o.path, k, op.dx, op.dy).forEach(function (pts) { co.AddPath(toC(pts), CL.JoinType.jtRound, CL.EndType.etOpenRound); });
                co.Execute(sol, o.width * k / 2 * SCALE);
                return sol;
            }
            var fs = darkFeatures(op), paths = [];
            fs.forEach(function (f) { if (f.kind === "pad") paths.push(toC(f.poly)); else paths = paths.concat(regionPaths(f)); });
            return paths;
        }
        function applyClear() {
            if (!clear.length) return;
            var CL = C(), cut = treePaths(boolOp(CL.ClipType.ctUnion, clear, null)), cutBox = bboxOf([].concat.apply([], cut.map(fromC)));
            clear = [];
            var next = [];
            features.forEach(function (f) {
                if (f.kind !== "region" || !overlaps(bboxOf(f.outer), cutBox)) { next.push(f); return; }
                treeRegions(boolOp(CL.ClipType.ctDifference, regionPaths(f), cut)).forEach(function (r) { next.push(region(r)); });
            });
            features = next;
        }

        parsed.ops.forEach(function (op) {
            if (op.polarity === "clear") { clear = clear.concat(clearPaths(op)); return; }
            applyClear();
            features = features.concat(darkFeatures(op));
        });
        applyClear();
        return { features: features, bbox: layerBox(features), name: name };
    }

    function dedupeOpen(pts) {
        var out = [];
        pts.forEach(function (p) { var q = out[out.length - 1]; if (!q || Math.abs(q[0] - p[0]) > EPS || Math.abs(q[1] - p[1]) > EPS) out.push(p); });
        return out.length >= 2 ? out : [pts[0], pts[pts.length - 1]];
    }

    function layerBox(features) {
        var box = [Infinity, Infinity, -Infinity, -Infinity];
        features.forEach(function (f) {
            if (f.kind === "trace") bboxOf(f.path, f.width / 2, box);
            else if (f.kind === "pad") bboxOf(f.poly, 0, box);
            else bboxOf(f.outer, 0, box);
        });
        return box[0] === Infinity ? [0, 0, 0, 0] : box;
    }

    function drillHoles(name, text) {
        var plot = plotText(name, text, "drill"), k = plot.k, shapes = {}, holes = [];
        function dia(tool) {
            var s = (shapes[tool] || []).filter(function (p) { return p.type === "circle"; })[0];
            return s ? 2 * s.r * k : 0;
        }
        plot.objs.forEach(function (o) {
            if (o.type === "shape") shapes[o.tool] = o.shape;
            else if (o.type === "pad") holes.push({ x: o.x * k, y: o.y * k, d: dia(o.tool) });
            else if (o.type === "stroke") {        // routed slot: a hole at each end of every segment
                o.path.forEach(function (seg) {
                    holes.push({ x: seg.start[0] * k, y: seg.start[1] * k, d: o.width * k });
                    holes.push({ x: seg.end[0] * k, y: seg.end[1] * k, d: o.width * k });
                });
            }
        });
        return holes;
    }

    var GENERATED = /G04 EasyEDA[^,*]*,\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;

    // files: [{name, data: Uint8Array|string, zip?}] (as returned by unpack) -> Promise<Import>
    function importFiles(files) {
        return Promise.resolve().then(function () {
            libs();
            files = files || [];
            var picked = {}, drills = [], ignored = [], names = files.map(function (f) { return f.name; });
            files.forEach(function (f) {
                var text = decode(f.data), kind = detect(f.name, text, names);
                if (kind === "drill") drills.push({ name: f.name, text: text });
                else if (kind && !picked[kind]) picked[kind] = { name: f.name, text: text };
                else ignored.push(f.name);
            });
            var zipName = null;
            files.some(function (f) { return (zipName = f.zip || null); });
            if (!picked.top && !picked.bottom) {
                throw new Error("No top or bottom copper in this " + (zipName ? "zip" : "upload") + " (found: " +
                    (files.length ? files.map(function (f) { return f.name; }).join(", ") : "no files") +
                    "). Export the Gerbers again with the top and bottom copper layers (.GTL, .GBL).");
            }
            var layers = {}, generated = null;
            ["top", "bottom", "outline"].forEach(function (kind) {
                var f = picked[kind];
                if (!f) return;
                if (!generated) { var m = GENERATED.exec(f.text.slice(0, 2000)); if (m) generated = m[1]; }
                layers[kind] = buildLayer(f.name, f.text);
            });
            var holes = [];
            drills.forEach(function (d) { holes = holes.concat(drillHoles(d.name, d.text)); });
            return {
                layers: layers,
                drill: { holes: holes },
                ignored: ignored,
                project: projectFromName(zipName || (picked.top || picked.bottom).name) || null,
                generated: generated,
                units: "mm",
            };
        });
    }

    return { detect: detect, unpack: unpack, importFiles: importFiles, projectFromName: projectFromName, TOLERANCE: TOL };
});
