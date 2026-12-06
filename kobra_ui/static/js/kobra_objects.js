/* Kobra UI: cancel objects (Klipper's exclude_object) by clicking them in the 2D layer or 3D toolpath view,
 * or from the Objects dropdown in the Live view header.
 *
 * KobraObjects.util: pure helpers, also loaded by Node for the unit tests.
 * KobraObjects(self, h): extends KobraUiViewModel, like KobraHero.
 *
 * Both viewers draw raw G-code X/Y, so an object's exclude_object polygon maps to the screen through the viewer's
 * own transform: the 2D canvas context's matrix, or PrettyGCode's three.js camera. The overlay is pointer-events: none;
 * a short click (no drag) on the viewer canvas is hit-tested here, so panning, zooming and orbiting stay the viewers'.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else { root.KobraObjects = api.mixin; root.KobraObjects.util = api.util; api.capturePretty(root); }
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";
    var CLICK_PX = 6, CLICK_MS = 600;   // a press that moves less than this, this quickly, is a click (more is a drag)

    // Klipper upper-cases names: "CAPS_3_.STL_1_ID_0_COPY_0" -> "Caps 3 #1"; "Cube_id_0_copy_1" -> "Cube copy 2"
    function objLabel(name) {
        var n = String(name || ""), copy = 0, m;
        if ((m = /_id_\d+_copy_(\d+)$/i.exec(n))) { copy = +m[1]; n = n.slice(0, m.index); }
        var idx = null;
        if ((m = /\.(stl|3mf|obj|step|stp|amf)(_(\d+))?$/i.exec(n))) { idx = m[3] || null; n = n.slice(0, m.index); }
        n = n.replace(/[_\s]+/g, " ").trim();
        if (n === n.toUpperCase()) n = n.toLowerCase();
        n = n ? n.charAt(0).toUpperCase() + n.slice(1) : String(name || "");
        return n + (idx ? " #" + idx : "") + (copy ? " copy " + (copy + 1) : "");
    }

    // ray casting; poly is [[x, y], ...] in any one coordinate space
    function pointInPoly(x, y, poly) {
        var inside = false;
        for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
            if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }

    // convex hull (monotone chain): the screen silhouette of a printed object seen at an angle
    function hull(points) {
        var p = points.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
        if (p.length < 3) return p;
        function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
        var lower = [], upper = [], i;
        for (i = 0; i < p.length; i++) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p[i]) <= 0) lower.pop(); lower.push(p[i]); }
        for (i = p.length - 1; i >= 0; i--) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p[i]) <= 0) upper.pop(); upper.push(p[i]); }
        upper.pop(); lower.pop();
        return lower.concat(upper);
    }

    // 2D viewer: G-code (x, y) through the canvas matrix {a,b,c,d,e,f} to canvas pixels, then to CSS pixels
    function map2d(m, sx, sy, x, y) { return [(m.a * x + m.c * y + m.e) * sx, (m.b * x + m.d * y + m.f) * sy]; }

    // 3D viewer: column-major 4x4 view (V) and projection (P) matrices to CSS pixels in a w x h canvas; null behind the camera
    function project(V, P, w, h, x, y, z) {
        var ex = V[0] * x + V[4] * y + V[8] * z + V[12], ey = V[1] * x + V[5] * y + V[9] * z + V[13],
            ez = V[2] * x + V[6] * y + V[10] * z + V[14], ew = V[3] * x + V[7] * y + V[11] * z + V[15];
        var cx = P[0] * ex + P[4] * ey + P[8] * ez + P[12] * ew, cy = P[1] * ex + P[5] * ey + P[9] * ez + P[13] * ew,
            cw = P[3] * ex + P[7] * ey + P[11] * ez + P[15] * ew;
        if (cw <= 1e-6) return null;
        return [(cx / cw * 0.5 + 0.5) * w, (-cy / cw * 0.5 + 0.5) * h];
    }

    // the object under (x, y): the smallest outline containing the point wins (a small part inside a big one's hull)
    function pick(shapes, x, y) {
        var best = null, bestArea = Infinity;
        shapes.forEach(function (s) {
            if (!s.pts || s.pts.length < 3 || !pointInPoly(x, y, s.pts)) return;
            var a = Math.abs(area(s.pts));
            if (a < bestArea) { bestArea = a; best = s.name; }
        });
        return best;
    }
    function area(pts) { var s = 0; for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]); return s / 2; }

    // Klipper can hold one name twice (a job started again after a cancel defines its objects again): keep the latest
    function uniqueByName(objs) {
        var seen = {}, out = [];
        for (var i = objs.length - 1; i >= 0; i--) { var n = objs[i] && objs[i].name; if (n && !seen[n]) { seen[n] = true; out.unshift(objs[i]); } }
        return out;
    }

    var util = { objLabel: objLabel, uniqueByName: uniqueByName, pointInPoly: pointInPoly, hull: hull, map2d: map2d, project: project, pick: pick, CLICK_PX: CLICK_PX, CLICK_MS: CLICK_MS };

    // PrettyGCode keeps its app private to its view model; wrap the class it publishes so the instance (and its camera)
    // can be read. Runs when this file loads, before any view model is constructed, whichever bundle loads first.
    function capturePretty(root) {
        function wrap(pg) {
            if (!pg || !pg.App || pg.App.__kui) return pg;
            var Orig = pg.App;
            var Wrapped = function (o) { var a = new Orig(o); root.__kuiPrettyApp = a; return a; };
            Wrapped.prototype = Orig.prototype; Wrapped.__kui = true;
            pg.App = Wrapped;
            return pg;
        }
        try {
            if (root.PrettyGCode) { wrap(root.PrettyGCode); return; }
            var held;
            Object.defineProperty(root, "PrettyGCode", { configurable: true, enumerable: true,
                get: function () { return held; }, set: function (v) { held = wrap(v); } });
        } catch (e) { /* no 3D clicks then; the dropdown still works */ }
    }

    function mixin(self, h) {
        var k = h.k, ko = window.ko;

        self.objects = ko.pureComputed(function () {
            var eo = self.kstat().exclude_object || {}, skipped = eo.excluded_objects || [], cur = eo.current_object;
            return uniqueByName(eo.objects || []).map(function (o) {
                return { name: o.name, label: objLabel(o.name), skipped: skipped.indexOf(o.name) >= 0, current: o.name === cur,
                         polygon: o.polygon || [], center: o.center || null };
            });
        });
        // Klipper keeps the last job's objects after it ends: only offer them while a print runs
        self.objectsLive = ko.pureComputed(function () { return (self.isPrinting() || self.isPaused()) && self.objects().length > 0; });
        self.objectsActive = ko.pureComputed(function () { return self.objects().filter(function (o) { return !o.skipped; }).length; });
        self.objHover = ko.observable(null);     // name outlined in the view (dropdown row hover or pointer over it)
        self.objPick = ko.observable(null);      // { name, x, y } of the popover, in pane pixels
        self.objShapes = ko.observable([]);      // [{ name, pts, skipped, current }] in pane pixels, for the overlay
        self.objPicked = ko.pureComputed(function () {
            var p = self.objPick(); if (!p) return null;
            return self.objects().filter(function (o) { return o.name === p.name; })[0] || null;
        });
        self.objPickStyle = ko.pureComputed(function () {
            var p = self.objPick(), pane = paneEl(); if (!p || !pane) return {};
            var w = pane.clientWidth, hgt = pane.clientHeight, cw = 260, ch = 132;
            var left = Math.max(8, Math.min(p.x + 12, w - cw - 8)), top = p.y + 12 + ch > hgt - 8 ? Math.max(8, p.y - ch - 12) : p.y + 12;
            return { left: left + "px", top: top + "px" };
        });

        self.skipObject = function (o) {
            self.openMenu(null); self.objPick(null);
            if (!o || o.skipped || !(self.isPrinting() || self.isPaused())) return;
            if (self.objectsActive() <= 1) {
                self.inform("This is the only object left", "Cancelling it would leave nothing to print. To stop this print, use Cancel print instead.");
                return;
            }
            self.confirm("Cancel " + o.label + "?", "Klipper stops printing this object for the rest of the job. The other objects carry on. This can't be undone.", "Cancel object", true, function () {
                self.gcode("EXCLUDE_OBJECT NAME=" + o.name);
            });
        };
        self.objPickClose = function () { self.objPick(null); };

        /* ---------------- geometry: object outlines in pane pixels ---------------- */
        function paneEl() { return document.querySelector("#kui .kc-live .pane"); }
        function viewCanvas() {
            var m = self.viewMode();
            return document.getElementById(m === "2d" ? "gcode_canvas" : m === "3d" ? "pg-canvas" : "");
        }
        function shapes2d(cv, off) {
            var ctx = cv.getContext && cv.getContext("2d"); if (!ctx || !ctx.getTransform || !cv.width) return null;
            var m = ctx.getTransform(), sx = cv.clientWidth / cv.width, sy = cv.clientHeight / cv.height;
            return self.objects().map(function (o) {
                return { name: o.name, skipped: o.skipped, current: o.current,
                         pts: o.polygon.map(function (p) { var q = map2d(m, sx, sy, p[0], p[1]); return [q[0] + off[0], q[1] + off[1]]; }) };
            });
        }
        function shapes3d(cv, off) {
            var app = window.__kuiPrettyApp, cam = app && app.viewer && app.viewer.camera;
            var c = cam && (cam.activeCamera || cam.active); if (!c || !c.projectionMatrix || !cv.clientWidth) return null;
            if (c.updateMatrixWorld) c.updateMatrixWorld();
            var V = c.matrixWorldInverse.elements, P = c.projectionMatrix.elements, w = cv.clientWidth, hh = cv.clientHeight;
            var top = Math.max(0.2, parseFloat(self.zNow()) || 0);
            return self.objects().map(function (o) {
                var pts = [];
                o.polygon.forEach(function (p) {
                    var a = project(V, P, w, hh, p[0], p[1], 0), b = project(V, P, w, hh, p[0], p[1], top);
                    if (a) pts.push([a[0] + off[0], a[1] + off[1]]);
                    if (b) pts.push([b[0] + off[0], b[1] + off[1]]);
                });
                return { name: o.name, skipped: o.skipped, current: o.current, pts: hull(pts) };
            });
        }
        function measure() {
            var pane = paneEl(), cv = viewCanvas();
            if (!pane || !cv || !self.objectsLive() || self.route() !== "printer" || !cv.offsetParent) return [];
            var pr = pane.getBoundingClientRect(), cr = cv.getBoundingClientRect(), off = [cr.left - pr.left, cr.top - pr.top];
            try { return (self.viewMode() === "2d" ? shapes2d(cv, off) : shapes3d(cv, off)) || []; } catch (e) { return []; }
        }
        self.objPoints = function (pts) { return pts.map(function (p) { return p[0].toFixed(1) + "," + p[1].toFixed(1); }).join(" "); };

        // follow pan, zoom and orbit: re-measure every frame while there is something to show, write only on change
        var lastKey = "";
        function frame() {
            requestAnimationFrame(frame);
            if (!self.objectsLive() || self.viewMode() === "webcam" || document.hidden) { if (lastKey) { lastKey = ""; self.objShapes([]); } return; }
            var s = measure(), key = JSON.stringify(s);
            if (key !== lastKey) { lastKey = key; self.objShapes(s); }
        }
        requestAnimationFrame(frame);
        self.objectsLive.subscribe(function (on) { if (!on) { self.objPick(null); self.objHover(null); } });
        self.viewMode.subscribe(function () { self.objPick(null); });

        /* ---------------- pointer: hover outlines, a click opens the popover ---------------- */
        var down = null;
        function local(e) { var r = paneEl().getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
        function onCanvas(e) { var cv = viewCanvas(); return cv && e.target === cv; }
        document.addEventListener("pointerdown", function (e) {
            if (!self.objectsLive() || !onCanvas(e) || e.button !== 0) { down = null; return; }
            down = { x: e.clientX, y: e.clientY, t: Date.now() };
        }, true);
        document.addEventListener("pointerup", function (e) {
            var d = down; down = null;
            if (!d || !onCanvas(e) || Math.hypot(e.clientX - d.x, e.clientY - d.y) > CLICK_PX || Date.now() - d.t > CLICK_MS) return;
            var p = local(e), name = pick(measure(), p[0], p[1]);
            self.objPick(name ? { name: name, x: p[0], y: p[1] } : null);
        }, true);
        document.addEventListener("pointermove", function (e) {
            if (!self.objectsLive() || down || e.buttons) return;
            var cv = viewCanvas();
            if (!cv || e.target !== cv) { if (self.objHover() && !self.openMenu()) self.objHover(null); return; }
            var p = local(e), name = pick(self.objShapes(), p[0], p[1]);
            if (name !== self.objHover()) self.objHover(name);
            cv.style.cursor = name ? "pointer" : "";
        }, true);
        // a press anywhere else (not on the popover, not on the viewer) closes the popover
        document.addEventListener("pointerdown", function (e) {
            if (self.objPick() && !e.target.closest(".objpick") && !onCanvas(e)) self.objPick(null);
        });
        document.addEventListener("keydown", function (e) { if (e.key === "Escape" && self.objPick()) self.objPick(null); });
    }

    return { util: util, mixin: mixin, capturePretty: capturePretty };
});
