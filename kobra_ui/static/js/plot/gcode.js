/* Kobra UI plot: G-code writer. UMD: window.KobraPlotGcode in the browser, module.exports in Node.
 *
 * write(plan, job) -> {text, lines, estSeconds, nozzleBounds: [x0, y0, x1, y1]}      (spec section 4)
 * frame(plan, job) -> string   (board bounds rectangle at touchZ + lift; no start/end macros)
 *
 * job = {origin: [x, y], touchZ, press, lift, dwellMs, drawSpeed, travelSpeed, zSpeed (mm/s), penOffset: [dx, dy],
 *        limits: {x: [min, max], y: [min, max], z: [min, max]}, header: {design, revision, layer, settings}}
 * Placement: plate position = origin + (3, 3) + board point; nozzle = plate position - pen offset.
 * Throws {code: "limits", edge: "x-min"|"x-max"|"y-min"|"y-max"|"z-min"|"z-max", value} before any text is produced,
 * and {code: "zfloor"} if the pen would go lower than touchZ - 1 mm. No E words are ever written.
 * job.end: the closing macro, "_PLOT_END" (default) or "_PLOT_PEN_DONE" (pen art: another pen follows).
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPlotGcode = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";
    var MARGIN = 3, EPS = 1e-9, Z_FLOOR = 1, ENDS = ["_PLOT_END", "_PLOT_PEN_DONE"];

    function f3(v) { var s = (Math.round(v * 1000) / 1000).toFixed(3); return s === "-0.000" ? "0.000" : s; }
    function feed(mmPerSec) { return String(Math.round(mmPerSec * 60 * 1000) / 1000).replace(/\.0+$/, ""); }

    function bad(field) { return { code: "invalid", field: field }; }
    function validate(job, plan) {
        var fin = Number.isFinite;
        [["touchZ"], ["press"], ["lift"], ["dwellMs"], ["drawSpeed"], ["travelSpeed"], ["zSpeed"]].forEach(function (k) {
            if (!fin(job[k[0]])) throw bad(k[0]);
        });
        ["drawSpeed", "travelSpeed", "zSpeed"].forEach(function (k) { if (!(job[k] > 0)) throw bad(k); });
        if (job.dwellMs < 0) throw bad("dwellMs");
        if (!Array.isArray(job.origin) || !fin(job.origin[0]) || !fin(job.origin[1])) throw bad("origin");
        if (!Array.isArray(job.penOffset) || !fin(job.penOffset[0]) || !fin(job.penOffset[1])) throw bad("penOffset");
        if (job.lift < 0.5) throw bad("lift");
        if (job.end != null && ENDS.indexOf(job.end) < 0) throw bad("end");
        var L = job.limits;
        if (L) ["x", "y", "z"].forEach(function (a) {
            if (!Array.isArray(L[a]) || !fin(L[a][0]) || !fin(L[a][1])) throw bad("limits." + a);
        });
        (plan.strokes || []).forEach(function (s, i) {
            (s.pts || []).forEach(function (p) { if (!p || !fin(p[0]) || !fin(p[1])) throw bad("strokes[" + i + "]"); });
        });
        if (plan.bounds && !plan.bounds.every(fin)) throw bad("bounds");
    }

    // header text goes into a comment: no control characters, bounded length
    function clean(v) {
        var s = v == null ? "" : String(v);
        s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
        return s.length > 120 ? s.slice(0, 120) : s;
    }

    function mapper(job) {
        var ox = job.origin[0] + MARGIN - job.penOffset[0], oy = job.origin[1] + MARGIN - job.penOffset[1];
        return function (p) { return [ox + p[0], oy + p[1]]; };
    }

    function checkLimits(job, pts) {
        var L = job.limits;
        if (!L) return;
        pts.forEach(function (p) {
            if (p[0] < L.x[0] - EPS) throw { code: "limits", edge: "x-min", value: p[0] };
            if (p[0] > L.x[1] + EPS) throw { code: "limits", edge: "x-max", value: p[0] };
            if (p[1] < L.y[0] - EPS) throw { code: "limits", edge: "y-min", value: p[1] };
            if (p[1] > L.y[1] + EPS) throw { code: "limits", edge: "y-max", value: p[1] };
        });
    }

    function zLevels(job) {
        var up = job.touchZ + job.lift, down = job.touchZ - job.press;
        if (down < job.touchZ - Z_FLOOR - EPS) throw { code: "zfloor", value: down };
        if (job.limits && job.limits.z) {
            if (down < job.limits.z[0] - EPS) throw { code: "limits", edge: "z-min", value: down };
            if (up > job.limits.z[1] + EPS) throw { code: "limits", edge: "z-max", value: up };
        }
        return { up: up, down: down };
    }

    function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

    // a small recorder: lines plus a running time estimate and nozzle bounds
    function Out(job) {
        this.lines = []; this.sec = 0; this.pos = null; this.z = null; this.job = job;
        this.b = [Infinity, Infinity, -Infinity, -Infinity];
    }
    Out.prototype.c = function (s) { this.lines.push(s); };
    Out.prototype.xy = function (p, speed, g) {
        this.lines.push(g + " X" + f3(p[0]) + " Y" + f3(p[1]) + " F" + feed(speed));
        if (this.pos) this.sec += dist(this.pos, p) / speed;
        this.pos = p;
        this.b = [Math.min(this.b[0], p[0]), Math.min(this.b[1], p[1]), Math.max(this.b[2], p[0]), Math.max(this.b[3], p[1])];
    };
    Out.prototype.zmove = function (z) {
        this.lines.push("G1 Z" + f3(z) + " F" + feed(this.job.zSpeed));
        if (this.z !== null) this.sec += Math.abs(z - this.z) / this.job.zSpeed;
        this.z = z;
    };
    Out.prototype.dwell = function () { this.lines.push("G4 P" + Math.round(this.job.dwellMs)); this.sec += this.job.dwellMs / 1000; };

    function headerLines(job, nStrokes, nb) {
        var h = job.header || {}, out = ["; KOBRA_PLOT v1"];
        out.push("; design: " + clean(h.design));
        out.push("; revision: " + clean(h.revision));
        out.push("; layer: " + clean(h.layer));
        var s = h.settings || {};
        Object.keys(s).forEach(function (k) { out.push("; setting " + clean(k) + ": " + clean(typeof s[k] === "object" ? JSON.stringify(s[k]) : s[k])); });
        out.push("; origin: " + f3(job.origin[0]) + " " + f3(job.origin[1]));
        out.push("; touch-off Z: " + f3(job.touchZ));
        out.push("; pen offset: " + f3(job.penOffset[0]) + " " + f3(job.penOffset[1]));
        out.push("; press: " + f3(job.press) + " lift: " + f3(job.lift) + " dwell ms: " + Math.round(job.dwellMs));
        out.push("; speeds mm/s: draw " + job.drawSpeed + " travel " + job.travelSpeed + " z " + job.zSpeed);
        out.push("; strokes: " + nStrokes);
        out.push("; nozzle bounds: " + (nb ? nb.map(f3).join(" ") : "none"));
        return out;
    }

    function write(plan, job) {
        validate(job, plan);
        var map = mapper(job), z = zLevels(job);
        var strokes = plan.strokes.filter(function (s) { return s.pts && s.pts.length; }).map(function (s) { return s.pts.map(map); });
        var all = [];
        strokes.forEach(function (pts) { pts.forEach(function (p) { all.push(p); }); });
        checkLimits(job, all);
        var nb = [Infinity, Infinity, -Infinity, -Infinity];
        all.forEach(function (p) { nb = [Math.min(nb[0], p[0]), Math.min(nb[1], p[1]), Math.max(nb[2], p[0]), Math.max(nb[3], p[1])]; });
        if (!all.length) nb = null;

        var o = new Out(job);
        o.c("_PLOT_START");
        o.c("G90");
        o.zmove(z.up);
        strokes.forEach(function (pts) {
            o.xy(pts[0], job.travelSpeed, "G0");
            o.zmove(z.down);
            o.dwell();
            for (var i = 1; i < pts.length; i++) {
                if (dist(pts[i], o.pos) < 0.0005) continue;
                o.xy(pts[i], job.drawSpeed, "G1");
            }
            o.zmove(z.up);
        });
        o.c(job.end || "_PLOT_END");
        var lines = headerLines(job, strokes.length, nb).concat(o.lines);
        return { text: lines.join("\n") + "\n", lines: lines.length, estSeconds: o.sec, nozzleBounds: nb };
    }

    function frame(plan, job) {
        validate(job, plan);
        var map = mapper(job), z = zLevels(job), b = plan.bounds;
        var r = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]].map(map);
        checkLimits(job, r);
        var o = new Out(job);
        o.c("; KOBRA_PLOT v1 frame");
        o.c("G90");
        o.zmove(z.up);
        o.xy(r[0], job.travelSpeed, "G0");
        for (var i = 1; i < r.length; i++) o.xy(r[i], job.travelSpeed, "G1");
        return o.lines.join("\n") + "\n";
    }

    return { write: write, frame: frame };
});
