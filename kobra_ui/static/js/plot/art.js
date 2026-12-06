/* Kobra UI plot: pen-art import. UMD: window.KobraPlotArt in the browser and in the worker, module.exports in Node.
 * Needs ImageTracer (kobra_ui/static/vendor/imagetracer.js) for tracePicture only; in Node it is required here.
 *
 * sniff(name, bytes) -> "board" | "picture" | "lines" | "traced" | null       (spec §1: by content, not by name)
 * parseSvg(text) -> {width, height (mm), items: [{kind: "stroke", color, pts} | {kind: "fill", color, polys, rule}],
 *                    skipped: {text, image}}         y points down, as in the file
 * parseColor(css) -> [r, g, b] | null;  lab([r, g, b]) -> [L, a, b];  deltaE(rgb1, rgb2) (CIE76)
 * matchPen(rgb, pens) -> {pen, de} | null           only pens with on !== false
 * tracePicture(imageData, pens, {minShape (px)}) -> {width, height, shapes: [{pen, polys (px, y down)}]}
 * fit({width, height}, {sheet: [w, h], margin, rotate: 0|90|180|270, scale?}) -> {scale, size: [w, h], map(p)}
 *   map takes a file point (y down) and returns a sheet point in mm (y up, (0, 0) = the sheet's front-left corner).
 * polyArea(pts) signed area.
 */
(function (root, factory) {
    "use strict";
    var api = factory(root);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPlotArt = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
    "use strict";
    var PX = 25.4 / 96;                   // mm per CSS px
    var SEG_MM = 0.25;                    // curves are flattened to chords of about this length on the sheet
    var BOARD_EXT = /\.(zip|gtl|gbl|gko|gm1|drl)$/i;

    /* ------------------------------ colours ------------------------------ */
    var NAMES = { black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", yellow: "ffff00",
        orange: "ffa500", purple: "800080", gray: "808080", grey: "808080", navy: "000080", teal: "008080", maroon: "800000",
        olive: "808000", lime: "00ff00", aqua: "00ffff", cyan: "00ffff", fuchsia: "ff00ff", magenta: "ff00ff",
        silver: "c0c0c0", brown: "a52a2a", pink: "ffc0cb", gold: "ffd700", violet: "ee82ee", indigo: "4b0082" };
    function parseColor(v) {
        if (v == null) return null;
        var s = String(v).trim().toLowerCase();
        if (!s || s === "none" || s === "transparent" || s.indexOf("url(") === 0) return null;
        if (NAMES[s]) s = "#" + NAMES[s];
        var m = /^#([0-9a-f]{3})$/.exec(s);
        if (m) return m[1].split("").map(function (c) { return parseInt(c + c, 16); });
        m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s);
        if (m) return [0, 2, 4].map(function (i) { return parseInt(m[1].substr(i, 2), 16); });
        m = /^rgba?\(\s*([\d.]+)(%?)[\s,]+([\d.]+)(%?)[\s,]+([\d.]+)(%?)/.exec(s);
        if (m) return [1, 3, 5].map(function (i) { var x = parseFloat(m[i]); return Math.max(0, Math.min(255, Math.round(m[i + 1] ? x * 2.55 : x))); });
        return null;
    }
    function hex(rgb) { return "#" + rgb.map(function (c) { return (c < 16 ? "0" : "") + c.toString(16); }).join(""); }
    function lab(rgb) {
        var l = rgb.map(function (c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
        var x = (l[0] * 0.4124 + l[1] * 0.3576 + l[2] * 0.1805) / 0.95047, y = l[0] * 0.2126 + l[1] * 0.7152 + l[2] * 0.0722,
            z = (l[0] * 0.0193 + l[1] * 0.1192 + l[2] * 0.9505) / 1.08883;
        var f = function (t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; };
        var fx = f(x), fy = f(y), fz = f(z);
        return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
    }
    function dLab(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
    function deltaE(a, b) { return dLab(lab(a), lab(b)); }
    function matchPen(rgb, pens) {
        var best = null, L = lab(rgb);
        (pens || []).forEach(function (p) {
            if (p.on === false) return;
            var c = parseColor(p.color); if (!c) return;
            var d = dLab(L, lab(c));
            if (!best || d < best.de) best = { pen: p, de: d };
        });
        return best;
    }

    /* ------------------------------ tiny XML ------------------------------ */
    var ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    function unent(s) {
        return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, function (m, e) {
            if (e[0] === "#") return String.fromCharCode(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
            return ENT[e] != null ? ENT[e] : m;
        });
    }
    function parseXml(text) {
        var rootN = { name: "#root", attrs: {}, children: [] }, stack = [rootN];
        var re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<\/([^\s>]+)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[^\s=\/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
        var m;
        while ((m = re.exec(text))) {
            var top = stack[stack.length - 1];
            if (m[1] != null) top.text = (top.text || "") + m[1];
            else if (m[2]) { if (stack.length > 1) stack.pop(); }
            else if (m[3]) {
                var n = { name: m[3].replace(/^svg:/, ""), attrs: {}, children: [], parent: top };
                var ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g, a;
                while ((a = ar.exec(m[4] || ""))) n.attrs[a[1]] = unent(a[2] != null ? a[2] : a[3] != null ? a[3] : a[4]);
                top.children.push(n);
                if (!m[5]) stack.push(n);
            } else if (m[6] != null) top.text = (top.text || "") + unent(m[6]);
        }
        return rootN;
    }
    function walk(n, fn) { fn(n); n.children.forEach(function (c) { walk(c, fn); }); }

    /* ------------------------------ CSS ------------------------------ */
    function decls(s) {
        var o = {};
        String(s || "").split(";").forEach(function (d) {
            var i = d.indexOf(":"); if (i < 0) return;
            o[d.slice(0, i).trim().toLowerCase()] = d.slice(i + 1).replace(/!important/, "").trim();
        });
        return o;
    }
    function cssRules(xml) {
        var rules = [];
        walk(xml, function (n) {
            if (n.name !== "style" || !n.text) return;
            var src = n.text.replace(/\/\*[\s\S]*?\*\//g, ""), re = /([^{}]+)\{([^}]*)\}/g, m;
            while ((m = re.exec(src))) {
                var d = decls(m[2]);
                m[1].split(",").forEach(function (sel) {
                    sel = sel.trim(); if (!sel || /[\s>+~:[]/.test(sel)) return;      // simple selectors only
                    rules.push({ sel: sel, d: d, spec: sel[0] === "#" ? 100 : sel[0] === "." ? 10 : 1 });
                });
            }
        });
        return rules.sort(function (a, b) { return a.spec - b.spec; });
    }
    function matches(sel, n) {
        var parts = sel.match(/[#.]?[^#.]+/g) || [];
        return parts.every(function (p) {
            if (p[0] === "#") return n.attrs.id === p.slice(1);
            if (p[0] === ".") return (" " + (n.attrs["class"] || "") + " ").indexOf(" " + p.slice(1) + " ") >= 0;
            return n.name === p;
        });
    }
    var PROPS = ["fill", "stroke", "display", "visibility", "fill-rule", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "color"];
    var INHERIT = { fill: 1, stroke: 1, visibility: 1, "fill-rule": 1, "stroke-width": 1, color: 1 };
    function styleOf(n, rules, parent) {
        var own = {};
        PROPS.forEach(function (p) { if (n.attrs[p] != null) own[p] = n.attrs[p]; });
        rules.forEach(function (r) { if (matches(r.sel, n)) Object.keys(r.d).forEach(function (k) { own[k] = r.d[k]; }); });
        var inline = decls(n.attrs.style);
        Object.keys(inline).forEach(function (k) { own[k] = inline[k]; });
        var s = {};
        Object.keys(INHERIT).forEach(function (k) { s[k] = parent[k]; });
        Object.keys(own).forEach(function (k) { if (own[k] !== "inherit") s[k] = own[k]; });
        return s;
    }

    /* ------------------------------ geometry ------------------------------ */
    var I = [1, 0, 0, 1, 0, 0];
    function mul(m, n) {
        return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
            m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    }
    function ap(m, p) { return [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]]; }
    function nums(s) { return (String(s || "").match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || []).map(Number); }
    function parseTransform(s) {
        var m = I, re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g, t;
        while ((t = re.exec(String(s || "")))) {
            var v = nums(t[2]), k;
            if (t[1] === "matrix" && v.length === 6) k = v;
            else if (t[1] === "translate") k = [1, 0, 0, 1, v[0] || 0, v[1] || 0];
            else if (t[1] === "scale") k = [v[0], 0, 0, v.length > 1 ? v[1] : v[0], 0, 0];
            else if (t[1] === "rotate") {
                var a = (v[0] || 0) * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a), cx = v[1] || 0, cy = v[2] || 0;
                k = mul(mul([1, 0, 0, 1, cx, cy], [c, sn, -sn, c, 0, 0]), [1, 0, 0, 1, -cx, -cy]);
            } else if (t[1] === "skewX") k = [1, 0, Math.tan((v[0] || 0) * Math.PI / 180), 1, 0, 0];
            else if (t[1] === "skewY") k = [1, Math.tan((v[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
            if (k) m = mul(m, k);
        }
        return m;
    }
    function scaleOf(m) { return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1; }
    function len(v, ref) {
        var m = /^\s*([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)\s*(mm|cm|in|pt|pc|px|%)?\s*$/.exec(String(v == null ? "" : v));
        if (!m) return null;
        var x = parseFloat(m[1]), u = m[2] || "px";
        return u === "mm" ? x : u === "cm" ? x * 10 : u === "in" ? x * 25.4 : u === "pt" ? x * 25.4 / 72 : u === "pc" ? x * 25.4 / 6 :
            u === "%" ? (ref != null ? x / 100 * ref : null) : x * PX;
    }
    function num(v, d) { var x = parseFloat(v); return isFinite(x) ? x : d; }

    // segments per curve from its control polygon length on the sheet
    function nSeg(pts, k) { var l = 0; for (var i = 1; i < pts.length; i++) l += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return Math.max(2, Math.min(256, Math.ceil(l * k / SEG_MM))); }
    function cubic(p0, p1, p2, p3, k, out) {
        var n = nSeg([p0, p1, p2, p3], k);
        for (var i = 1; i <= n; i++) {
            var t = i / n, u = 1 - t;
            out.push([u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
                u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]);
        }
    }
    function quad(p0, p1, p2, k, out) {
        var n = nSeg([p0, p1, p2], k);
        for (var i = 1; i <= n; i++) { var t = i / n, u = 1 - t; out.push([u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]]); }
    }
    function arc(p0, rx, ry, phi, large, sweep, p1, k, out) {       // SVG 1.1 F.6.5
        rx = Math.abs(rx); ry = Math.abs(ry);
        if (!rx || !ry) { out.push(p1); return; }
        var ph = phi * Math.PI / 180, c = Math.cos(ph), s = Math.sin(ph);
        var dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2, x1 = c * dx + s * dy, y1 = -s * dx + c * dy;
        var lam = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry);
        if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
        var num_ = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1, den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
        var co = Math.sqrt(Math.max(0, num_ / den)) * (large === sweep ? -1 : 1);
        var cxp = co * rx * y1 / ry, cyp = -co * ry * x1 / rx;
        var cx = c * cxp - s * cyp + (p0[0] + p1[0]) / 2, cy = s * cxp + c * cyp + (p0[1] + p1[1]) / 2;
        var ang = function (ux, uy, vx, vy) { var a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
        var t1 = ang(1, 0, (x1 - cxp) / rx, (y1 - cyp) / ry), dt = ang((x1 - cxp) / rx, (y1 - cyp) / ry, (-x1 - cxp) / rx, (-y1 - cyp) / ry);
        if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
        var n = Math.max(4, Math.min(256, Math.ceil(Math.abs(dt) * Math.max(rx, ry) * k / SEG_MM)));
        for (var i = 1; i <= n; i++) {
            var t = t1 + dt * i / n;
            out.push([cx + rx * Math.cos(t) * c - ry * Math.sin(t) * s, cy + rx * Math.cos(t) * s + ry * Math.sin(t) * c]);
        }
    }
    // path data -> subpaths [{pts, closed}] in local units; k = sheet mm per local unit
    function pathData(d, k) {
        var tok = String(d || "").match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
        var subs = [], cur = null, p = [0, 0], start = [0, 0], cmd = null, i = 0, lastC = null, lastQ = null;
        function n() { return parseFloat(tok[i++]); }
        function flag() { return parseFloat(tok[i++]) ? 1 : 0; }
        function begin(q) { cur = { pts: [q], closed: false }; subs.push(cur); start = q; }
        function to(q) { if (!cur) begin(p); cur.pts.push(q); }
        while (i < tok.length) {
            if (/[A-Za-z]/.test(tok[i])) cmd = tok[i++];
            else if (!cmd) { i++; continue; }
            var rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), o = rel ? p : [0, 0], q;
            if (C === "Z") { if (cur) { cur.closed = true; if (cur.pts.length) to(start.slice()); } p = start.slice(); cur = null; lastC = lastQ = null; continue; }
            if (i >= tok.length || /[A-Za-z]/.test(tok[i])) { cmd = null; continue; }
            if (C === "M") { q = [o[0] + n(), o[1] + n()]; begin(q); p = q; cmd = rel ? "l" : "L"; lastC = lastQ = null; continue; }
            if (C === "L") { q = [o[0] + n(), o[1] + n()]; to(q); p = q; lastC = lastQ = null; }
            else if (C === "H") { q = [(rel ? p[0] : 0) + n(), p[1]]; to(q); p = q; lastC = lastQ = null; }
            else if (C === "V") { q = [p[0], (rel ? p[1] : 0) + n()]; to(q); p = q; lastC = lastQ = null; }
            else if (C === "C" || C === "S") {
                var c1 = C === "C" ? [o[0] + n(), o[1] + n()] : (lastC ? [2 * p[0] - lastC[0], 2 * p[1] - lastC[1]] : p.slice());
                var c2 = [o[0] + n(), o[1] + n()]; q = [o[0] + n(), o[1] + n()];
                if (!cur) begin(p); cubic(p, c1, c2, q, k, cur.pts); lastC = c2; lastQ = null; p = q;
            } else if (C === "Q" || C === "T") {
                var qc = C === "Q" ? [o[0] + n(), o[1] + n()] : (lastQ ? [2 * p[0] - lastQ[0], 2 * p[1] - lastQ[1]] : p.slice());
                q = [o[0] + n(), o[1] + n()];
                if (!cur) begin(p); quad(p, qc, q, k, cur.pts); lastQ = qc; lastC = null; p = q;
            } else if (C === "A") {
                var rx = n(), ry = n(), ph = n(), la = flag(), sw = flag(); q = [o[0] + n(), o[1] + n()];
                if (!cur) begin(p); arc(p, rx, ry, ph, la, sw, q, k, cur.pts); p = q; lastC = lastQ = null;
            } else { i++; }
        }
        return subs.filter(function (s) { return s.pts.length > 1; });
    }
    function ellipsePts(cx, cy, rx, ry, k) {
        var n = Math.max(12, Math.min(512, Math.ceil(2 * Math.PI * Math.max(rx, ry) * k / SEG_MM))), pts = [];
        for (var i = 0; i <= n; i++) { var t = i / n * 2 * Math.PI; pts.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]); }
        return [{ pts: pts, closed: true }];
    }
    function shapeSubs(n, k) {
        var a = n.attrs;
        switch (n.name) {
            case "path": return pathData(a.d, k);
            case "rect": {
                var x = num(a.x, 0), y = num(a.y, 0), w = num(a.width, 0), h = num(a.height, 0);
                return w > 0 && h > 0 ? [{ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], closed: true }] : [];
            }
            case "circle": { var r = num(a.r, 0); return r > 0 ? ellipsePts(num(a.cx, 0), num(a.cy, 0), r, r, k) : []; }
            case "ellipse": { var rx = num(a.rx, 0), ry = num(a.ry, 0); return rx > 0 && ry > 0 ? ellipsePts(num(a.cx, 0), num(a.cy, 0), rx, ry, k) : []; }
            case "line": return [{ pts: [[num(a.x1, 0), num(a.y1, 0)], [num(a.x2, 0), num(a.y2, 0)]], closed: false }];
            case "polyline": case "polygon": {
                var v = nums(a.points), pts = [];
                for (var i = 0; i + 1 < v.length; i += 2) pts.push([v[i], v[i + 1]]);
                if (n.name === "polygon" && pts.length > 2) pts.push(pts[0].slice());
                return pts.length > 1 ? [{ pts: pts, closed: n.name === "polygon" }] : [];
            }
        }
        return [];
    }

    var SKIP = { defs: 1, clipPath: 1, mask: 1, symbol: 1, pattern: 1, linearGradient: 1, radialGradient: 1, title: 1, desc: 1, metadata: 1, style: 1, marker: 1, filter: 1 };
    function parseSvg(text) {
        var xml = parseXml(String(text || "")), svg = null;
        walk(xml, function (n) { if (!svg && n.name === "svg") svg = n; });
        if (!svg) throw new Error("This SVG has no <svg> element. Export it again from the drawing program.");
        var ids = {};
        walk(xml, function (n) { if (n.attrs.id) ids[n.attrs.id] = n; });
        var rules = cssRules(xml);
        var vb = nums(svg.attrs.viewBox);
        var wmm = len(svg.attrs.width), hmm = len(svg.attrs.height);
        if (vb.length !== 4 || !(vb[2] > 0 && vb[3] > 0)) vb = [0, 0, wmm ? wmm / PX : 100, hmm ? hmm / PX : 100];
        if (!(wmm > 0)) wmm = hmm > 0 ? hmm * vb[2] / vb[3] : vb[2] * PX;
        if (!(hmm > 0)) hmm = wmm * vb[3] / vb[2];
        var rootM = mul([wmm / vb[2], 0, 0, hmm / vb[3], 0, 0], [1, 0, 0, 1, -vb[0], -vb[1]]);
        var items = [], skipped = { text: 0, image: 0 };
        function paint(v, s) {
            if (v == null) return null;
            if (String(v).trim() === "currentColor") v = s.color;
            var m = /url\(\s*#([^)\s]+)\s*\)/.exec(String(v));
            if (m && ids[m[1]]) {                                    // gradients: their first stop
                var stop = null; walk(ids[m[1]], function (c) { if (!stop && c.name === "stop") stop = c; });
                if (stop) return parseColor(decls(stop.attrs.style)["stop-color"] || stop.attrs["stop-color"]);
                return null;
            }
            return parseColor(v);
        }
        function visit(n, M, ps, depth) {
            if (depth > 40) return;
            var s = styleOf(n, rules, ps);
            if (s.display === "none" || n.name in SKIP) return;
            var m = mul(M, parseTransform(n.attrs.transform));
            if (n.name === "use") {
                var ref = ids[String(n.attrs.href || n.attrs["xlink:href"] || "").replace(/^#/, "")];
                if (ref) {
                    var mu = mul(m, [1, 0, 0, 1, num(n.attrs.x, 0), num(n.attrs.y, 0)]);
                    if (ref.name === "symbol") ref.children.forEach(function (c) { visit(c, mu, s, depth + 1); });
                    else visit(ref, mu, s, depth + 1);
                }
                return;
            }
            if (n.name === "text") { skipped.text++; return; }
            if (n.name === "image") { skipped.image++; return; }
            if (n.name === "svg" || n.name === "g" || n.name === "a" || n.name === "switch") {
                n.children.forEach(function (c) { visit(c, m, s, depth + 1); });
                return;
            }
            if (s.visibility === "hidden" || num(s.opacity, 1) === 0) return;
            var subs = shapeSubs(n, scaleOf(m));
            if (!subs.length) return;
            var fill = n.name === "line" ? null : paint(s.fill === undefined ? "black" : s.fill, s);   // SVG: shapes fill black by default
            if (num(s["fill-opacity"], 1) === 0) fill = null;
            var stroke = paint(s.stroke, s);
            if (num(s["stroke-opacity"], 1) === 0) stroke = null;
            var tp = subs.map(function (sp) { return { pts: sp.pts.map(function (q) { return ap(m, q); }), closed: sp.closed }; });
            if (fill) items.push({ kind: "fill", color: hex(fill), polys: tp.map(function (sp) { return sp.pts; }), rule: s["fill-rule"] === "evenodd" ? "evenodd" : "nonzero" });
            if (stroke) tp.forEach(function (sp) { items.push({ kind: "stroke", color: hex(stroke), pts: sp.pts }); });
        }
        visit(svg, rootM, { fill: undefined, stroke: undefined, color: "black" }, 0);
        return { width: wmm, height: hmm, items: items, skipped: skipped };
    }

    function plen(pts) { var l = 0; for (var i = 1; i < pts.length; i++) l += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return l; }
    function polyArea(pts) { var a = 0; for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]); return a / 2; }

    function sniff(name, bytes) {
        var b = bytes || new Uint8Array(0);
        if (BOARD_EXT.test(String(name || ""))) return "board";
        if (b[0] === 0x50 && b[1] === 0x4b) return "board";
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "picture";
        if (b[0] === 0xff && b[1] === 0xd8) return "picture";
        if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "picture";
        var head = "";
        for (var i = 0; i < Math.min(b.length, 2048); i++) head += String.fromCharCode(b[i]);
        if (!/<svg[\s>]/i.test(head)) return null;
        var text = typeof TextDecoder !== "undefined" ? new TextDecoder().decode(b) : head;
        var d;
        try { d = parseSvg(text); } catch (e) { return null; }
        var strokeLen = 0, fillPerim = 0;
        d.items.forEach(function (it) {
            if (it.kind === "stroke") strokeLen += plen(it.pts);
            else it.polys.forEach(function (p) { fillPerim += plen(p); });
        });
        return strokeLen > 0 && strokeLen >= fillPerim ? "lines" : "traced";
    }

    /* ------------------------------ pictures ------------------------------ */
    function tracer() {
        if (!root.ImageTracer && typeof module === "object" && module.exports && typeof require === "function") root.ImageTracer = require("../../vendor/imagetracer.js");
        if (!root.ImageTracer) throw new Error("The tracing library is not loaded. Reload the page and open the Plot tab again.");
        return root.ImageTracer;
    }
    var PAPER = [255, 255, 255];
    function tracePicture(img, pens, opts) {
        opts = opts || {};
        var on = (pens || []).filter(function (p) { return p.on !== false && parseColor(p.color); });
        if (!on.length) throw new Error("Switch on at least one pen in the pen box.");
        var pal = [PAPER].concat(on.map(function (p) { return parseColor(p.color); }));
        var labs = pal.map(lab), w = img.width, h = img.height, src = img.data, out = new Uint8ClampedArray(w * h * 4), cache = new Map();
        for (var i = 0; i < w * h; i++) {
            var o = i * 4, idx;
            if (src[o + 3] < 128) idx = 0;
            else {
                var key = (src[o] << 16) | (src[o + 1] << 8) | src[o + 2];
                idx = cache.get(key);
                if (idx === undefined) {
                    var L = lab([src[o], src[o + 1], src[o + 2]]), best = 0, bd = Infinity;
                    for (var k = 0; k < labs.length; k++) { var d = dLab(L, labs[k]); if (d < bd) { bd = d; best = k; } }
                    cache.set(key, idx = best);
                }
            }
            out[o] = pal[idx][0]; out[o + 1] = pal[idx][1]; out[o + 2] = pal[idx][2]; out[o + 3] = 255;
        }
        var min = Math.max(1, opts.minShape || 1);
        var td = tracer().imagedataToTracedata({ width: w, height: h, data: out }, {
            pal: pal.map(function (c) { return { r: c[0], g: c[1], b: c[2], a: 255 }; }), colorsampling: 0, numberofcolors: pal.length,
            colorquantcycles: 1, mincolorratio: 0, pathomit: Math.round(4 * min), ltres: 0.5, qtres: 0.5, blurradius: 0,
            rightangleenhance: true, linefilter: false, layering: 0, roundcoords: 2, viewbox: false, desc: false });
        var shapes = [];
        td.layers.forEach(function (layer, li) {
            if (li === 0 || li >= pal.length) return;
            var polys = [];
            layer.forEach(function (path) {
                var segs = path.segments || [], pts = [];
                if (!segs.length) return;
                pts.push([segs[0].x1, segs[0].y1]);
                segs.forEach(function (s) {
                    if (s.type === "Q") quad([s.x1, s.y1], [s.x2, s.y2], [s.x3, s.y3], 1, pts);
                    else pts.push([s.x2, s.y2]);
                });
                if (pts.length > 2) polys.push(pts);
            });
            if (polys.length) shapes.push({ pen: on[li - 1].id, polys: polys });
        });
        return { width: w, height: h, shapes: shapes };
    }

    /* ------------------------------ placement ------------------------------ */
    function fit(dims, o) {
        var rot = ((o.rotate || 0) % 360 + 360) % 360, sw = rot % 180 ? dims.height : dims.width, sh = rot % 180 ? dims.width : dims.height;
        var m = o.margin || 0, s = o.scale > 0 ? o.scale : Math.min((o.sheet[0] - 2 * m) / sw, (o.sheet[1] - 2 * m) / sh);
        var W = sw * s, H = sh * s;
        function map(p) {
            var x = p[0] * s, y = (dims.height - p[1]) * s, w = dims.width * s, h = dims.height * s;   // y up
            if (rot === 90) return [h - y, x];
            if (rot === 180) return [w - x, h - y];
            if (rot === 270) return [y, w - x];
            return [x, y];
        }
        return { scale: s, size: [W, H], map: map };
    }

    return { sniff: sniff, parseSvg: parseSvg, parseColor: parseColor, hex: hex, lab: lab, deltaE: deltaE, matchPen: matchPen,
        tracePicture: tracePicture, fit: fit, polyArea: polyArea, length: plen };
});
