/* Kobra UI: PCB pen plotter, the workbench (?kui=plot&design=<id>&rev=<n>; spec §1, §2.2, §2.3).
   Extends KobraUiViewModel via KobraPlotBench(self, h), called after KobraPlot (kobra_plot.js: the Library, self.plotSub,
   self.plotSettings, self.plotLoadImport). Board preview, the seven set-up steps, Frame, the settings drawer and the pen
   calibration. Drawing itself (Draw -> store -> start, progress, history) is self.plotDraw, added by Task 10.

   Placement (Decision 4): plate position = origin + (3, 3) + board point; nozzle = plate position - pen offset.
   The pen's position is nozzle + pen offset (gcode_move.gcode_position). Every command goes through self.gcode. */
window.KobraPlotBench = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, store = h.store, k = h.k;
    var BASE = "plugin/" + PLUGIN + "/plot";
    var MARGIN = 3, Z_FLOOR = 1, JOG_F = 3000, MOUNT_Z = 15;     // MOUNT_Z: nozzle height after probing, room to put the pen in
    var BED = [0, 0, 220, 220], SAFE = 10;   // the bed in Klipper's coordinates; the plate keeps 10 mm inside the pen's reach
    // Klipper's travel (printer.cfg) and the mesh's reach, used when configfile doesn't say
    var LIMITS = { x: [-14, 235], y: [-3, 240], z: [-4, 250] }, MESH = [14, 11, 210, 215], PROBE_OFF = [24, 13.35];
    var EDGE = { "x-min": "X min", "x-max": "X max", "y-min": "Y min", "y-max": "Y max", "z-min": "Z min", "z-max": "Z max" };
    var FILL_KEYS = ["passes", "fill", "holeMin", "plate", "mirror"];      // a design's own (spec §2.3: fill and placement)
    var GLOBAL_KEYS = ["tip", "overlap", "drawSpeed", "travelSpeed", "press", "lift", "dwellMs", "zSpeed"];

    function u(p) { return BASE + p; }
    function errText(x, fallback) { var j = x && x.responseJSON; return (j && j.error) || (x && x.message) || fallback; }
    function r1(v) { return Math.round(v * 10) / 10; }
    function f1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
    function f2(v) { return (Math.round(v * 100) / 100).toFixed(2); }
    function f3(v) { var s = (Math.round(v * 1000) / 1000).toFixed(3); return s === "-0.000" ? "0.000" : s; }
    function g3(v) { return String(Math.round(v * 1000) / 1000); }
    function feed(mmPerSec) { return String(Math.round(mmPerSec * 60)); }
    function mmText(v) { return String(r1(v)); }
    function durText(s) {
        if (!(s > 0)) return "";
        var m = Math.max(1, Math.round(s / 60));
        return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min";
    }
    function agoText(t) {
        var m = Math.round((self.now() - t) / 60000);
        return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago";
    }

    /* ====================== printer state ====================== */
    var kst = function () { return self.kstat(); };
    var homed = ko.pureComputed(function () { var a = k("toolhead", "homed_axes", "") || ""; return a.indexOf("x") >= 0 && a.indexOf("y") >= 0 && a.indexOf("z") >= 0; });
    var nozzle = ko.pureComputed(function () { var p = k("gcode_move", "gcode_position", [0, 0, 0]) || [0, 0, 0]; return [Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0]; });
    var running = ko.pureComputed(function () {
        var st = k("print_stats", "state", "standby");
        return st === "printing" || st === "paused" || self.isPrinting() || self.isPaused();
    });
    self.plotBusy = running;
    var heatersOn = ko.pureComputed(function () {
        var e = kst().extruder, b = kst().heater_bed;
        var te = e && e.target !== undefined ? Number(e.target) : self.toolTarget(), tb = b && b.target !== undefined ? Number(b.target) : self.bedTarget();
        return te > 0 || tb > 0;
    });
    function cfg() { return ((kst().configfile || {}).settings) || {}; }
    var limits = ko.pureComputed(function () {
        var s = cfg(), out = {};
        ["x", "y", "z"].forEach(function (a) {
            var st = s["stepper_" + a] || {}, lo = Number(st.position_min), hi = Number(st.position_max);
            out[a] = isFinite(lo) && isFinite(hi) && st.position_min !== undefined ? [lo, hi] : LIMITS[a].slice();
        });
        return out;
    });
    function pairOf(v, dflt) {
        if (Array.isArray(v)) return [Number(v[0]), Number(v[1])];
        if (typeof v === "string") { var m = v.split(","); if (m.length === 2 && isFinite(m[0]) && isFinite(m[1])) return [Number(m[0]), Number(m[1])]; }
        return dflt;
    }
    // where the probe can measure: the mesh's limits, within the probe's reach (nozzle travel + probe offset)
    var meshBox = ko.pureComputed(function () {
        var bm = cfg().bed_mesh || {}, pr = cfg().probe || {}, L = limits();
        var lo = pairOf(bm.mesh_min, [MESH[0], MESH[1]]), hi = pairOf(bm.mesh_max, [MESH[2], MESH[3]]);
        var ox = isFinite(Number(pr.x_offset)) && pr.x_offset !== undefined ? Number(pr.x_offset) : PROBE_OFF[0];
        var oy = isFinite(Number(pr.y_offset)) && pr.y_offset !== undefined ? Number(pr.y_offset) : PROBE_OFF[1];
        return [Math.max(lo[0], L.x[0] + ox), Math.max(lo[1], L.y[0] + oy), Math.min(hi[0], L.x[1] + ox), Math.min(hi[1], L.y[1] + oy)];
    });

    /* ====================== settings ====================== */
    function globalS() { var s = self.plotSettings(); return (s && s.settings) || {}; }
    function defaultsS() { var s = self.plotSettings(); return (s && s.defaults) || {}; }
    function limitsS() { var s = self.plotSettings(); return (s && s.limits) || {}; }
    self.plotBenchDesign = ko.observable(null);          // the design on the workbench, in full
    self.plotBenchRev = ko.observable(null);             // its revision number
    var eff = ko.pureComputed(function () {              // global settings with the design's own on top
        var d = self.plotBenchDesign();
        return Object.assign({}, defaultsS(), globalS(), (d && d.settings) || {});
    });
    self.plotEff = eff;
    var penOffset = ko.pureComputed(function () { var o = globalS().penOffset; return Array.isArray(o) && o.length === 2 ? [Number(o[0]), Number(o[1])] : null; });
    var pen = ko.pureComputed(function () { var n = nozzle(), o = penOffset() || [0, 0]; return [n[0] + o[0], n[1] + o[1], n[2]]; });
    // where the pen can draw: the nozzle's travel moved by the pen offset, within the bed; the safe area keeps SAFE mm
    // inside it on every side. A design without its own plate size uses the whole safe area.
    var safeArea = ko.pureComputed(function () {
        var L = limits(), o = penOffset() || [0, 0];
        var x0 = Math.max(BED[0], L.x[0] + o[0]) + SAFE, x1 = Math.min(BED[2], L.x[1] + o[0]) - SAFE;
        var y0 = Math.max(BED[1], L.y[0] + o[1]) + SAFE, y1 = Math.min(BED[3], L.y[1] + o[1]) - SAFE;
        return { x0: x0, y0: y0, x1: x1, y1: y1, w: Math.max(10, Math.floor(x1 - x0)), h: Math.max(10, Math.floor(y1 - y0)) };
    });
    function plate() { var p = eff().plate; return Array.isArray(p) && p.length === 2 ? [Number(p[0]), Number(p[1])] : [safeArea().w, safeArea().h]; }
    self.plotPlateAuto = ko.pureComputed(function () { var p = eff().plate; return !(Array.isArray(p) && p.length === 2); });
    self.plotSafeText = ko.pureComputed(function () {
        var a = safeArea();
        return "Largest safe plate " + a.w + " × " + a.h + " mm: the pen reaches X " + f1(a.x0 - SAFE) + "–" + f1(a.x1 + SAFE) + ", Y " + f1(a.y0 - SAFE) + "–" + f1(a.y1 + SAFE) +
            (penOffset() ? "" : " (no pen offset yet: calibrate it for the real reach)") + ", less " + SAFE + " mm on each side.";
    });
    // the plate for any design's settings (the library's previews have no bench open)
    // the most a design can measure on that plate: the board sits MARGIN in from the plate's corner
    self.plotArtRoom = function (st) { var p = self.plotPlateFor(st); return [p[0] - MARGIN, p[1] - MARGIN]; };
    self.plotPlateFor = function (st) { var p = st && st.plate; return Array.isArray(p) && p.length === 2 ? [Number(p[0]), Number(p[1])] : [safeArea().w, safeArea().h]; };
    self.plotPlateLargest = function () { saveDesignSettings({ plate: null }, true).then(refreshFields, function () {}); };

    /* ====================== the design, its import and plan ====================== */
    self.plotLayer = ko.observable("top");
    self.plotView = ko.observable(store("plot.view") || "strokes");
    self.plotView.subscribe(function (v) { store("plot.view", v); });
    self.plotPlan = ko.observable(null);
    self.plotPlanErr = ko.observable("");
    self.plotPlanning = ko.observable(false);
    self.plotEstSec = ko.observable(0);
    var imp = ko.observable(null);                       // {key, imp}
    var benchKey = null;

    function loadBench() {
        var sub = self.plotSub(), id = sub.design;
        if (!id || self.route() !== "plot") return;
        var key = id + "/" + (sub.rev || "latest");
        if (key === benchKey) return;
        benchKey = key;
        self.plotPlan(null); self.plotPlanErr(""); imp(null); self.plotFramed(false); self.plotCalOn(false);
        OctoPrint.get(u("/designs/" + encodeURIComponent(id))).done(function (d) {
            if (benchKey !== key) return;
            var revs = d.revisions || [], r = sub.rev ? revs.filter(function (x) { return x.n === sub.rev; })[0] : revs[revs.length - 1];
            if (!r) { self.plotPlanErr("This design has no revision " + (sub.rev ? "r" + sub.rev : "yet") + ". Go back to the library and open it again."); return; }
            self.plotBenchDesign(d); self.plotBenchRev(r.n);
            self.plotLoadImport(d.id, r.n).then(function (got) {
                if (benchKey !== key) return;
                if (!got.art && !got.layers[self.plotLayer()]) self.plotLayer(got.layers.top ? "top" : "bottom");
                imp({ key: key, imp: got });
            }, function (e) { if (benchKey === key) self.plotPlanErr("Couldn't read the Gerbers: " + errText(e, "the files didn't load").replace(/\.?$/, ".")); });
        }).fail(function (x) {
            if (benchKey === key) self.plotPlanErr("Couldn't open the design: " + errText(x, "OctoPrint didn't answer").replace(/\.?$/, ".") + " Go back to the library and try again.");
        });
    }
    self.plotSub.subscribe(function (s) { if (!s.design) benchKey = null; loadBench(); if (s.design && self.plotWantSettings()) { self.plotWantSettings(false); self.plotDrawerOpen(true); } });
    self.route.subscribe(function (r) { if (r === "plot") loadBench(); else benchKey = null; });
    if (self.route() === "plot") setTimeout(loadBench, 0);

    var planOpts = ko.pureComputed(function () {
        var s = eff(), layer = self.plotLayer();
        return { tip: s.tip, overlap: s.overlap, passes: s.passes, fill: s.fill, holeMin: s.holeMin, plate: plate(),
                 mirror: layer === "bottom" ? s.mirror !== false : false, rotate: Number(s.rotate) || 0 };
    });
    var planTimer = null, planKey = null;
    // pen art: the plan comes from the worker (kobra_plot.js plotArtBuild); the newest request wins
    ko.computed(function () {
        var got = imp();
        if (!got || !got.imp.art || !self.plotSettings()) return;
        var o = self.plotArtOpts(eff(), got.imp.art), key = got.key + "|art|" + JSON.stringify(o);
        if (key === planKey) return;
        planKey = key; self.plotPlanning(true);
        clearTimeout(planTimer);
        planTimer = setTimeout(function () {
            if (planKey !== key) return;
            self.plotArtBuild(got.imp.art, o).then(function (plan) {
                if (planKey !== key) return;
                self.plotPlan(plan); self.plotPlanErr(""); self.plotPlanning(false);
            }, function (e) {
                if (planKey !== key) return;
                self.plotPlan(null); self.plotPlanErr("Couldn't turn the file into pen lines: " + errText(e, "the tracer stopped").replace(/\.?$/, ".")); self.plotPlanning(false);
            });
        }, 120);
    });
    ko.computed(function () {
        var got = imp(), o = planOpts(), layer = self.plotLayer();
        if (!got || got.imp.art || !self.plotSettings()) return;
        var key = got.key + "|" + layer + "|" + JSON.stringify(o);
        if (key === planKey) return;
        planKey = key; self.plotPlanning(true);
        clearTimeout(planTimer);
        planTimer = setTimeout(function () {
            if (planKey !== key) return;
            try {
                var L = got.imp.layers[layer];
                if (!L) throw new Error("This revision has no " + layer + " copper");
                self.plotPlan(window.KobraPlotPaths.plan(L, got.imp.drill, o, got.imp.layers.outline));
                self.plotPlanErr("");
            } catch (e) { self.plotPlan(null); self.plotPlanErr("Couldn't plan the strokes: " + errText(e, "the planner stopped").replace(/\.?$/, ".")); }
            self.plotPlanning(false);
        }, 30);
    });
    // time estimate: the writer's own, with the motion settings (origin and offset don't change the time)
    ko.computed(function () {
        var plan = self.plotPlan(), s = eff();
        if (!plan) { self.plotEstSec(0); return; }
        try {
            self.plotEstSec(window.KobraPlotGcode.write(plan, { origin: [0, 0], penOffset: [0, 0], touchZ: 5, press: Math.min(Number(s.press) || 0, Z_FLOOR), lift: Number(s.lift) || 2,
                dwellMs: Number(s.dwellMs) || 0, drawSpeed: Number(s.drawSpeed) || 20, travelSpeed: Number(s.travelSpeed) || 120, zSpeed: Number(s.zSpeed) || 8 }).estSeconds);
        } catch (e) { self.plotEstSec(0); }
    }).extend({ rateLimit: 150 });
    self.plotEstText = ko.pureComputed(function () { return durText(self.plotEstSec()); });
    self.plotSize = ko.pureComputed(function () { var p = self.plotPlan(); return p ? [p.bounds[2], p.bounds[3]] : null; });
    self.plotFinding = ko.pureComputed(function () {
        var sz = self.plotSize(), pl = plate();
        return sz ? mmText(sz[0]) + " × " + mmText(sz[1]) + " mm on a " + pl[0] + " × " + pl[1] + " plate" : "";
    });
    self.plotLayers = ko.pureComputed(function () {
        var got = imp(), L = got && !got.imp.art ? got.imp.layers : {};
        return [{ id: "top", text: "Top", has: !!L.top }, { id: "bottom", text: "Bottom (mirrored)", has: !!L.bottom }];
    });
    self.plotPickLayer = function (l) { if (l.has) self.plotLayer(l.id); };
    self.plotLayerFile = ko.pureComputed(function () {
        var got = imp(), L = got && !got.imp.art && got.imp.layers[self.plotLayer()];
        if (got && got.imp.art) return got.imp.art.name || (self.plotBenchDesign() || {}).name || "";
        return L && L.name ? L.name : (self.plotBenchDesign() || {}).name || "";
    });

    /* ====================== job: origin, touch-off ====================== */
    self.plotOrigin = ko.observable(null);               // [x, y]: the plate's lower-left corner, as the pen sees it
    self.plotTouchZ = ko.observable(null);               // Z where the pen just touches
    self.plotFramed = ko.observable(false);
    self.plotProbe = ko.observable(null);                // null | {skipped: true} | {probed: true}
    self.plotProbing = ko.observable(false);
    var homedAt = ko.observable(null);
    homed.subscribe(function (v) { homedAt(v ? Date.now() : null); });
    self.plotOrigin.subscribe(function () { self.plotFramed(false); });
    self.plotTouchZ.subscribe(function () { self.plotFramed(false); });
    self.plotPlan.subscribe(function () { self.plotFramed(false); });
    // the touch-off Z only holds for this mounting, this homing and this mesh; the origin only for this pen offset
    function dropTouch() { self.plotTouchZ(null); self.plotFramed(false); }
    var penWas = self.plotPen();
    self.plotPen.subscribe(function (v) { if (v && !penWas) dropTouch(); penWas = v; });
    homed.subscribe(function (v) { if (!v) dropTouch(); });
    var meshKey = ko.pureComputed(function () { var m = kst().bed_mesh || {}; return JSON.stringify([m.profile_name || "", m.probed_matrix || []]); });
    meshKey.subscribe(dropTouch);
    var offKey = ko.pureComputed(function () { return JSON.stringify(penOffset()); });
    offKey.subscribe(function () { self.plotFramed(false); });   // the corner is marked with the nozzle: it survives a new offset
    self.plotDropTouch = dropTouch;
    // leave the setup half-way: confirm, clear this session's steps (touch-off, probe, frame), back to the library.
    // Nothing is sent to the printer; the pen flag stays, so homing keeps refusing until the pen is marked off.
    self.plotExitSetup = function () {
        var pen = self.plotPen();
        self.confirm("Leave the setup?", "The touch-off, probe and frame are cleared. Nothing moves." + (pen ? " The pen is still marked as mounted: take it off and press 'The pen is off' before homing again." : ""),
            "Leave", false, function () {
                dropTouch(); self.plotProbe(null); self.plotOpenStep(null); self.plotDrawerOpen(false);
                self.plotToLibrary();
            });
    };                      // after every plot (kobra_plot_draw.js): touch off again

    self.plotJob = ko.pureComputed(function () {
        return { origin: self.plotOrigin(), touchZ: self.plotTouchZ(), penOffset: penOffset(), settings: eff(),
                 layer: self.plotLayer(), rotate: Number(eff().rotate) || 0, design: (self.plotBenchDesign() || {}).id || null, rev: self.plotBenchRev() };
    });
    function jobFor(origin, touchZ) {
        var s = eff(), d = self.plotBenchDesign() || {};
        var settings = {};
        GLOBAL_KEYS.concat(FILL_KEYS, ["rotate"]).forEach(function (key) { if (s[key] !== undefined) settings[key] = s[key]; });
        return { origin: origin, touchZ: touchZ, press: Number(s.press), lift: Number(s.lift), dwellMs: Number(s.dwellMs),
                 drawSpeed: Number(s.drawSpeed), travelSpeed: Number(s.travelSpeed), zSpeed: Number(s.zSpeed), penOffset: penOffset(),
                 limits: limits(), header: { design: d.name || d.id, revision: self.plotBenchRev(), layer: self.plotLayer(), settings: settings } };
    }
    // the nozzle box of the board (plan bounds) for an origin: the edge Klipper can't reach, or ""
    function reachEdge(origin, touchZ) {
        var plan = self.plotPlan(), off = penOffset(), L = limits(), s = eff();
        if (!plan || !origin || !off) return "";
        var bx = origin[0] + MARGIN - off[0], by = origin[1] + MARGIN - off[1], b = plan.bounds;
        var x0 = bx + b[0], y0 = by + b[1], x1 = bx + b[2], y1 = by + b[3];      // pen art doesn't start at the corner
        if (x0 < L.x[0] - 1e-9) return "x-min";
        if (x1 > L.x[1] + 1e-9) return "x-max";
        if (y0 < L.y[0] - 1e-9) return "y-min";
        if (y1 > L.y[1] + 1e-9) return "y-max";
        if (touchZ !== null && touchZ !== undefined) {
            if (touchZ - Number(s.press) < L.z[0] - 1e-9) return "z-min";
            if (touchZ + Number(s.lift) > L.z[1] + 1e-9) return "z-max";
        }
        return "";
    }
    function edgeText(e) { return "Out of reach at " + EDGE[e] + (e.charAt(0) === "z" ? ": touch off again" : ": move the origin"); }
    function offPlate() {
        var plan = self.plotPlan(), pl = plate();
        return !!plan && (MARGIN + plan.bounds[2] > pl[0] + 1e-9 || MARGIN + plan.bounds[3] > pl[1] + 1e-9);
    }
    function pressTooDeep() { return Number(eff().press) > Z_FLOOR + 1e-9; }
    var PRESS_TEXT = "Press into the spring is over 1 mm: set it to 1 mm or less (the pen never goes more than 1 mm below the touch-off)";

    // why Draw is off; "" when it can start. Frame and the calibration cross have their own lists (fewer needs).
    function machineWhy() {
        if (!self.klipperReady()) return "Klipper is " + self.klipperState();
        if (running()) return "A print or plot is running";
        if (!homed()) return "Home first (with the pen off)";
        if (!self.plotPen()) return "Mount the pen and confirm it";
        return "";
    }
    self.plotBlock = ko.pureComputed(function () {
        var w = machineWhy(); if (w) return w;
        if (!penOffset()) return "Calibrate the pen offset";
        if (!self.plotOrigin()) return "Mark the plate corner";
        if (self.plotTouchZ() === null) return "Set the pen Z";
        if (heatersOn()) return "Turn the hotend and bed off";
        if (!self.plotPlan()) return self.plotPlanErr() || "Planning the strokes…";
        if (offPlate()) return "Board is off the plate";
        var e = reachEdge(self.plotOrigin(), self.plotTouchZ()); if (e) return edgeText(e);
        if (pressTooDeep()) return PRESS_TEXT;
        return "";
    });
    self.plotFrameBlock = ko.pureComputed(function () {
        var w = machineWhy(); if (w) return w;
        if (!penOffset()) return "Calibrate the pen offset";
        if (!self.plotOrigin()) return "Mark the plate corner";
        if (self.plotTouchZ() === null) return "Set the pen Z";
        if (!self.plotPlan()) return self.plotPlanErr() || "Planning the strokes…";
        var e = reachEdge(self.plotOrigin(), self.plotTouchZ()); if (e) return edgeText(e);
        return "";
    });
    self.plotWhy = ko.pureComputed(function () { return self.plotBlock() || ""; });

    /* ====================== steps ====================== */
    var done = {
        1: function () { return homed(); },
        2: function () { return !!self.plotOrigin(); },       // pen art: set from the pen's reach, nothing to do
        3: function () { return !!self.plotProbe() || self.plotPen(); },
        4: function () { return self.plotPen(); },
        5: function () { return self.plotTouchZ() !== null; },
        6: function () { return self.plotFramed(); },
        7: function () { return false; }
    };
    self.plotStep = ko.pureComputed(function () { for (var n = 1; n <= 7; n++) if (!done[n]()) return n; return 7; });
    self.plotOpenStep = ko.observable(null);             // a finished step opened again by its header; null: the current one
    self.plotStep.subscribe(function () { self.plotOpenStep(null); });
    self.plotStepState = function (n) { var c = self.plotStep(); return done[n]() && n !== c ? "done" : n === c ? "now" : n < c ? "done" : "later"; };
    self.plotStepCss = function (n) { var s = self.plotStepState(n); return "kp-step " + s; };
    self.plotIsOpen = function (n) { var o = self.plotOpenStep(); return o !== null ? o === n : n === self.plotStep(); };
    self.plotToggleStep = function (n) {
        if (self.plotStepState(n) === "later") return;
        self.plotOpenStep(self.plotIsOpen(n) && n !== self.plotStep() ? null : n === self.plotStep() ? null : n);
    };
    var probeRange = ko.pureComputed(function () {
        var m = (kst().bed_mesh || {}).probed_matrix || [], lo = Infinity, hi = -Infinity;
        m.forEach(function (row) { (row || []).forEach(function (v) { v = Number(v); if (isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }); });
        return lo === Infinity ? null : hi - lo;
    });
    self.plotFlatness = ko.pureComputed(function () { var p = self.plotProbe(); return p && p.probed ? probeRange() : null; });
    self.plotStepResult = function (n) {
        var st = self.plotStepState(n), s = eff(), o = self.plotOrigin(), p = pen();
        switch (n) {
            case 1: self.now(); return st === "done" ? (homedAt() ? agoText(homedAt()) : "Homed") : "";
            case 2: { var nz = nozzle(); return o ? "X " + mmText(o[0]) + " Y " + mmText(o[1]) : st === "now" ? "X " + mmText(nz[0]) + " Y " + mmText(nz[1]) : ""; }
            case 3: if (self.plotFlatness() !== null) return f2(self.plotFlatness()) + " mm";
                    return st === "done" ? "Skipped" : "5 × 5 points";
            case 4: return st === "done" ? "Z homing off" : "";
            case 5: return self.plotTouchZ() !== null ? "Z " + f2(self.plotTouchZ()) : "Z jog";
            case 6: return mmText(Number(s.lift) || 2) + " mm up";
            case 7: return self.plotEstText();
        }
        return "";
    };
    // numbers as shown: pen art has no corner step (2), so its steps count 1-6
    self.plotStepNum = function (n) { return self.plotArt && self.plotArt() && n > 2 ? n - 1 : n; };
    self.plotStepCount = ko.pureComputed(function () { var art = self.plotArt && self.plotArt(); return self.plotStepNum(self.plotStep()) + " of " + (art ? 6 : 7); });

    /* ====================== step actions ====================== */
    function btn(e) { return e && e.currentTarget ? e.currentTarget : null; }
    self.plotHomeWhy = ko.pureComputed(function () {
        if (self.plotPen()) return "Take the pen off first: homing lowers Z until the probe triggers, and the pen would hit the plate.";
        if (!self.canMachine() || running()) return self.klipperReady() ? "The printer is busy." : "Klipper is " + self.klipperState() + ".";
        return "";
    });
    self.plotHome = function (d, e) {
        if (self.plotHomeWhy()) return;                  // G28 only while the pen flag is 0
        self.gcode("G28", null, btn(e));
    };
    self.plotPenSet = function (mounted, e) {
        var b = btn(e); if (b) b.classList.add("is-busy");
        OctoPrint.postJson(u("/pen"), { mounted: mounted }).fail(function (x) {
            self.toast(mounted ? "Couldn't mark the pen mounted" : "Couldn't mark the pen off", "bad", errText(x, "OctoPrint didn't answer").replace(/\.?$/, "."));
        }).always(function () { if (b) b.classList.remove("is-busy"); });
    };
    self.plotMount = function (d, e) { if (!self.plotPen()) self.plotPenSet(true, e); };
    self.plotUnmount = function (d, e) { if (self.plotPen()) self.plotPenSet(false, e); };

    // the probe box: the board's area on the plate (from the last origin of this design, else the pen's position now), in
    // bed coordinates (which are the probe's: nozzle + probe offset), clamped to the mesh's reach
    // probing comes after the corner is marked (step 2), so it measures where the board will be
    var probeOrigin = ko.pureComputed(function () {
        if (self.plotOrigin()) return { at: self.plotOrigin(), from: "the marked corner" };
        var d = self.plotBenchDesign(), o = d && d.settings && d.settings.origin;
        if (Array.isArray(o) && o.length === 2) return { at: [Number(o[0]), Number(o[1])], from: "the corner marked last time" };
        var n = nozzle(); return { at: [n[0], n[1]], from: "the nozzle's position now" };
    });
    self.plotProbeBox = ko.pureComputed(function () {
        var plan = self.plotPlan(); if (!plan) return null;
        var o = probeOrigin().at, M = meshBox();
        var x0 = Math.max(M[0], o[0] + MARGIN), y0 = Math.max(M[1], o[1] + MARGIN);
        var x1 = Math.min(M[2], o[0] + MARGIN + plan.bounds[2]), y1 = Math.min(M[3], o[1] + MARGIN + plan.bounds[3]);
        return x1 > x0 + 1 && y1 > y0 + 1 ? [x0, y0, x1, y1] : null;
    });
    self.plotProbeText = ko.pureComputed(function () {
        var b = self.plotProbeBox();
        if (!self.plotPlan()) return "Waiting for the board's size…";
        if (!b) { var M = meshBox(); return "The board's area is outside the probe's reach (X " + f1(M[0]) + "–" + f1(M[2]) + ", Y " + f1(M[1]) + "–" + f1(M[3]) + "). Jog the pen over the plate and try again."; }
        return "Probes X " + f1(b[0]) + "–" + f1(b[2]) + ", Y " + f1(b[1]) + "–" + f1(b[3]) + ": the board's area, placed from " + probeOrigin().from +
            ". The probe senses the steel sheet through the board; the spread shows against the holder's spring travel.";
    });
    self.plotProbeWhy = ko.pureComputed(function () {
        if (self.plotPen()) return "Only before the pen is mounted: probing is blocked while it is on.";
        if (!homed()) return "Home first.";
        if (!self.plotOrigin()) return "Mark the plate corner first (step 2): the probe measures the board's area from it.";
        if (!self.canMachine() || running()) return "The printer is busy.";
        if (!self.plotProbeBox()) return " ";
        return "";
    });
    self.plotProbeCmd = ko.pureComputed(function () {
        var b = self.plotProbeBox(); if (!b) return "";
        var o = self.plotOrigin(), pb = self.plotPlan();
        if (o && pb && pb.art) o = [o[0] + MARGIN + pb.bounds[0], o[1] + MARGIN + pb.bounds[1]];     // pen art: back over the drawing's corner
        var back = o ? "\nG90\nG0 Z" + MOUNT_Z + " F" + feed(Number(eff().zSpeed) || 8) + "\nG0 X" + f1(o[0]) + " Y" + f1(o[1]) + " F" + JOG_F : "";
        // its own profile: the printing mesh ("default") stays as it was; then up to mounting height, back over the marked corner
        return "BED_MESH_CALIBRATE MESH_MIN=" + f1(b[0]) + "," + f1(b[1]) + " MESH_MAX=" + f1(b[2]) + "," + f1(b[3]) + " PROBE_COUNT=5,5 PROFILE=plot" + back;
    });
    self.plotProbeRun = function (d, e) {
        if (self.plotProbeWhy() || self.plotProbing()) return;
        self.plotProbing(true);
        self.gcode(self.plotProbeCmd(), function (ok) { self.plotProbing(false); if (ok) self.plotProbe({ probed: true }); }, btn(e));
    };
    self.plotProbeSkip = function () { self.plotProbe({ skipped: true }); };

    // jogging: relative moves through self.gcode, XY at 50 mm/s, Z at the pen up/down speed
    self.plotJogSizes = [0.1, 1, 10];
    self.plotZSizes = [0.02, 0.1, 1];
    self.plotJogSize = ko.observable(Number(store("plot.jog")) || 1);
    self.plotJogSize.subscribe(function (v) { store("plot.jog", v); });
    self.plotZSize = ko.observable(Number(store("plot.zjog")) || 0.1);
    self.plotZSize.subscribe(function (v) { store("plot.zjog", v); });
    self.plotCanJog = ko.pureComputed(function () { return self.canJog() && homed() && !running(); });
    self.plotJog = function (axis, dir) {
        if (!self.plotCanJog()) return;
        var z = axis === "z", d = dir * (z ? self.plotZSize() : self.plotJogSize());
        self.gcode("G91\nG0 " + axis.toUpperCase() + g3(d) + " F" + (z ? feed(Number(eff().zSpeed) || 8) : JOG_F) + "\nG90", null, null);
    };
    // the corner that puts the plate in the middle of the pen's safe area: the nozzle goes there to show where the plate goes
    self.plotCentreCorner = ko.pureComputed(function () {
        var a = safeArea(), pl = plate();
        return [Math.round(((a.x0 + a.x1) / 2 - pl[0] / 2) * 10) / 10, Math.round(((a.y0 + a.y1) / 2 - pl[1] / 2) * 10) / 10];
    });
    self.plotGoCentre = function () {
        if (!self.plotCanJog()) return;
        var c = self.plotCentreCorner(), L = limits(), s = eff(), zNow = nozzle()[2], lines = ["G90"];
        if (zNow < 5 && L.z[1] >= 5) lines.push("G1 Z5 F" + feed(Number(s.zSpeed) || 8));
        lines.push("G0 X" + f3(Math.max(L.x[0], Math.min(L.x[1], c[0]))) + " Y" + f3(Math.max(L.y[0], Math.min(L.y[1], c[1]))) + " F" + feed(Number(s.travelSpeed) || 120));
        self.gcode(lines.join("\n"), null, null);
    };
    // touch-off: the pen over the middle of the board's area (not the plate's edge), lifted
    self.plotGoBoard = function () {
        var o = self.plotOrigin(), off = penOffset(), plan = self.plotPlan(), s = eff();
        if (!o || !off || !self.plotCanJog()) return;
        var b = plan ? plan.bounds : [0, 0, 0, 0], L = limits(), zNow = nozzle()[2];      // the middle of the drawing (pen art isn't at the corner)
        var x = o[0] + MARGIN + (b[0] + b[2]) / 2 - off[0], y = o[1] + MARGIN + (b[1] + b[3]) / 2 - off[1], lines = ["G90"];
        var up = self.plotTouchZ() !== null ? self.plotTouchZ() + Number(s.lift) : zNow + (Number(s.lift) || 2);
        lines.push("G1 Z" + f3(Math.min(L.z[1], Math.max(up, zNow))) + " F" + feed(Number(s.zSpeed) || 8));
        lines.push("G0 X" + f3(Math.max(L.x[0], Math.min(L.x[1], x))) + " Y" + f3(Math.max(L.y[0], Math.min(L.y[1], y))) + " F" + feed(Number(s.travelSpeed) || 120));
        self.gcode(lines.join("\n"), null, null);
    };
    self.plotGoOrigin = function () {
        var o = self.plotOrigin(), off = penOffset() || [0, 0], s = eff();
        if (!o || !self.plotCanJog()) return;
        var lines = ["G90"], zf = " F" + feed(Number(s.zSpeed) || 8), zmax = limits().z[1], zNow = nozzle()[2];
        if (self.plotTouchZ() !== null) lines.push("G1 Z" + f3(Math.min(zmax, Math.max(self.plotTouchZ() + Number(s.lift), zNow))) + zf);
        else {                                           // no pen Z yet: lift by the pen lift first (within Klipper's Z limit)
            var up = Math.min(Number(s.lift) || 2, zmax - zNow);
            if (up > 0.001) lines.push("G91", "G1 Z" + g3(up) + zf, "G90");
        }
        lines.push("G0 X" + f3(o[0] - off[0]) + " Y" + f3(o[1] - off[1]) + " F" + feed(Number(s.travelSpeed) || 120));
        self.gcode(lines.join("\n"), null, null);
    };
    self.plotPenX = ko.pureComputed(function () { return f1(pen()[0]); });
    self.plotPenY = ko.pureComputed(function () { return f1(pen()[1]); });
    self.plotPenZ = ko.pureComputed(function () { return f2(pen()[2]); });
    self.plotNozX = ko.pureComputed(function () { return f1(nozzle()[0]); });
    self.plotNozY = ko.pureComputed(function () { return f1(nozzle()[1]); });
    // the corner is where the nozzle tip points (no pen needed yet): bed coordinates, the same ones the pen is sent to
    // live, while jogging to the corner: would the drawing fit if the corner were marked here?
    self.plotMarkFit = ko.pureComputed(function () {
        var plan = self.plotPlan(), off = penOffset(), L = limits();
        if (!plan || !homed()) return null;
        if (!off) return { ok: false, text: "Calibrate the pen offset (settings, Pen) to check the reach from here." };
        var n = nozzle(), b = plan.bounds, bx = n[0] + MARGIN - off[0], by = n[1] + MARGIN - off[1];
        var over = { left: L.x[0] - (bx + b[0]), right: (bx + b[2]) - L.x[1], front: L.y[0] - (by + b[1]), back: (by + b[3]) - L.y[1] };
        var w = b[2] - b[0], h = b[3] - b[1], rw = L.x[1] - L.x[0], rh = L.y[1] - L.y[0];
        if (w > rw + 1e-6 || h > rh + 1e-6) {
            return { ok: false, text: "The drawing is " + mmText(w) + " × " + mmText(h) + " mm; the pen reaches " + mmText(rw) + " × " + mmText(rh) +
                     " mm. Scale it down" + (plan.art ? " (Size and crop)." : ".") };
        }
        var moves = [];
        if (over.right > 1e-6) moves.push("left " + mmText(over.right) + " mm");
        if (over.left > 1e-6) moves.push("right " + mmText(over.left) + " mm");
        if (over.back > 1e-6) moves.push("to the front " + mmText(over.back) + " mm");
        if (over.front > 1e-6) moves.push("to the back " + mmText(over.front) + " mm");
        if (!moves.length) {
            var spare = Math.min(-over.left, -over.right, -over.front, -over.back);
            return { ok: true, text: "Fits from here, with " + mmText(Math.max(0, spare)) + " mm to spare at the tightest edge." };
        }
        return { ok: false, text: "From here the drawing would run out of reach. Move the corner " + moves.join(" and ") + ", or scale it down." };
    });
    self.plotSetOrigin = function () {
        if (!homed()) return;
        var n = nozzle(), o = [Math.round(n[0] * 1000) / 1000, Math.round(n[1] * 1000) / 1000];
        self.plotOrigin(o);
        saveDesignSettings({ origin: o }, true);   // placement is kept with the design (spec §2.3); this session's job uses it now
    };
    self.plotSetZ = function () { if (homed()) self.plotTouchZ(Math.round(nozzle()[2] * 1000) / 1000); };

    // Frame: KobraPlotGcode.frame (the board's bounds at touch-off + lift), sent as one script
    self.plotFrame = function (d, e) {
        if (self.plotFrameBlock()) return;
        var text;
        try { text = window.KobraPlotGcode.frame(self.plotPlan(), jobFor(self.plotOrigin(), self.plotTouchZ())); }
        catch (x) { self.toast("Can't frame the board", "bad", gcodeErr(x)); return; }
        self.gcode(text.replace(/\n$/, ""), function (ok) { if (ok) self.plotFramed(true); }, btn(e));
    };
    function gcodeErr(x) {
        if (x && x.code === "limits") return edgeText(x.edge) + ".";
        if (x && x.code === "zfloor") return PRESS_TEXT + ".";
        if (x && x.code === "invalid") return "A setting is missing or out of range (" + x.field + "). Check the settings.";
        return errText(x, "The G-code couldn't be written") + "";
    }
    // Task 10: the whole plot file for this job
    self.plotGenerate = function () {
        var why = self.plotBlock();
        if (why) throw new Error(why);
        var job = jobFor(self.plotOrigin(), self.plotTouchZ()), out;
        try { out = window.KobraPlotGcode.write(self.plotPlan(), job); }
        catch (x) { throw new Error(gcodeErr(x)); }
        return Object.assign(out, { plan: self.plotPlan(), job: job });
    };
    self.plotDrawClick = function (d, e) {
        if (self.plotBlock()) return;
        if (self.plotDraw) self.plotDraw(d, e);
        else self.toast("Drawing comes with the next update", "info", "Frame and calibration work already; Draw starts the plot from Klipper's SD card once it is in.");
    };
    self.plotDrawText = ko.pureComputed(function () { var t = self.plotEstText(); return t ? "Draw " + t : "Draw"; });

    /* ====================== preview ====================== */
    var originEff = ko.pureComputed(function () { var o = self.plotOrigin(); if (o) return o; var n = nozzle(); return [n[0], n[1]]; });
    // the view follows the reference: the board with its 3 mm margin to the origin (dashed, the part of the plate in use),
    // padded for the labels and the legend; a board that doesn't fit the plate also shows the real plate, in warning colour
    var view = ko.pureComputed(function () {
        var plan = self.plotPlan(), pl = plate(), W = plan ? plan.bounds[2] : 52, H = plan ? plan.bounds[3] : 38;
        if (plan && plan.art) { W = pl[0] - 2 * MARGIN; H = pl[1] - 2 * MARGIN; }      // pen art: the plate is the pen's reach
        var bx = W + 2 * MARGIN, by = H + 2 * MARGIN, R = Math.max(bx, by) / 58, ru = R / 9;          // ru: one reference unit in mm
        var box = [-26 * ru, -64 * ru, bx + 26 * ru, by + 40 * ru];
        var o = self.plotOrigin();
        if (plan && plan.art && o) {                     // pen art: the whole bed, in its own coordinates, around the reach
            R = (BED[2] - BED[0]) / 58; ru = R / 9;
            box = [BED[0] - o[0] - 40 * ru, BED[1] - o[1] - 52 * ru, BED[2] - o[0] + 26 * ru, BED[3] - o[1] + 30 * ru];
            return { box: box, ru: ru, bx: bx, by: by, bed: true };
        }
        if (offPlate()) box = [Math.min(box[0], -4 * ru), box[1], Math.max(box[2], pl[0] + 26 * ru), Math.max(box[3], pl[1] + 40 * ru)];
        return { box: box, ru: ru, bx: bx, by: by };
    });
    self.plotVB = ko.pureComputed(function () { var b = view().box; return [b[0], -b[3], b[2] - b[0], b[3] - b[1]].map(function (v) { return v.toFixed(3); }).join(" "); });
    self.plotPenAt = ko.pureComputed(function () { var p = pen(), o = originEff(); return [p[0] - o[0], p[1] - o[1]]; });
    self.plotPenShow = ko.pureComputed(function () { var a = self.plotPenAt(), b = view().box; return a[0] >= b[0] && a[0] <= b[2] && a[1] >= b[1] && a[1] <= b[3]; });
    self.plotPenTf = ko.pureComputed(function () { var a = self.plotPenAt(); return "translate(" + a[0].toFixed(3) + " " + (-a[1]).toFixed(3) + ")"; });
    // labels, the origin cross and the pen ring keep the reference's on-screen size (px) whatever the board's size
    var boardPx = ko.observable({ w: 0, h: 0 });
    function measure() { var el = document.querySelector("#kui-plot-work .kp-board"); if (el && el.clientWidth) boardPx({ w: el.clientWidth, h: el.clientHeight }); }
    if (window.ResizeObserver) setTimeout(function () { var el = document.querySelector("#kui-plot-work .kp-board"); if (el) new ResizeObserver(measure).observe(el); }, 0);
    var px = ko.pureComputed(function () {     // mm per screen pixel
        var b = view().box, bp = boardPx(), w = b[2] - b[0], hh = b[3] - b[1];
        if (!bp.w || !bp.h) return view().ru / 0.88;
        return 1 / Math.min(bp.w / w, bp.h / hh);
    });
    function pxs(n) { return (n * px()).toFixed(3); }
    self.plotRingR = ko.pureComputed(function () { return pxs(5.3); });
    self.plotLblSize = ko.pureComputed(function () { return pxs(7); });
    self.plotLblX = ko.pureComputed(function () { return pxs(8.8); });
    self.plotLblY = ko.pureComputed(function () { return pxs(-7); });
    self.plotOrgD = ko.pureComputed(function () { var c = pxs(10.5), m = pxs(-10.5); return "M" + m + " 0 L" + c + " 0 M0 " + m + " L0 " + c; });
    self.plotOrgLbl = ko.pureComputed(function () { return { x: pxs(7), y: pxs(14), fs: pxs(7) }; });
    self.plotPlateLbl = ko.pureComputed(function () {
        var v = view(), pl = plate();
        return { x: v.bx.toFixed(3), y: (-v.by - 5 * px()).toFixed(3), fs: pxs(7), text: "plate " + pl[0] + " × " + pl[1] + " mm" };
    });
    function P(x, y) { return (MARGIN + x).toFixed(3) + " " + (-(MARGIN + y)).toFixed(3); }
    function pathOf(polys, close) {
        var out = [];
        polys.forEach(function (pts) { if (!pts.length) return; out.push("M" + pts.map(function (q) { return P(q[0], q[1]); }).join(" L") + (close ? "Z" : "")); });
        return out.join("");
    }
    self.plotArtDragging = ko.observable(false);          // while a drag is on, the board isn't redrawn under the pointer
    ko.computed(function () {
        if (self.plotArtDragging()) return;
        var plan = self.plotPlan(), pl = plate(), v = view(), ru = v.ru, host = document.getElementById("kui-plot-g");
        if (!host) return;
        if (!plan) { host.innerHTML = ""; return; }
        var o = [], W = plan.bounds[2], H = plan.bounds[3];
        o.push('<rect class="kp-g-plate" x="0" y="' + (-v.by).toFixed(3) + '" width="' + v.bx.toFixed(3) + '" height="' + v.by.toFixed(3) + '"/>');
        function grid(w, h, cls) {                          // a 5 mm grid, every 10 mm stronger
            var mi = [], ma = [];
            for (var gx = GRID; gx < w - 1e-6; gx += GRID) (Math.round(gx / GRID) % 2 ? mi : ma).push("M" + gx.toFixed(2) + " 0V" + (-h).toFixed(2));
            for (var gy = GRID; gy < h - 1e-6; gy += GRID) (Math.round(gy / GRID) % 2 ? mi : ma).push("M0 " + (-gy).toFixed(2) + "H" + w.toFixed(2));
            return '<path class="kp-g-grid ' + cls + '" d="' + mi.join("") + '"/><path class="kp-g-grid major ' + cls + '" d="' + ma.join("") + '"/>';
        }
        if (!plan.art) o.push(grid(v.bx, v.by, ""));
        if (offPlate()) o.push('<rect class="kp-g-plateoff" x="0" y="' + (-pl[1]) + '" width="' + pl[0] + '" height="' + pl[1] + '"/>');
        if (plan.art) {                                  // pen art: the sheet, the file's shapes, one path per pen in its own colour
            // the bed as a cutting mat: paper, a three-level grid on bed coordinates, the out-of-reach band hatched,
            // ruler ticks on the front and left edges, a chip naming the pen's reach
            var og = self.plotOrigin() || [0, 0], bx0 = BED[0] - og[0], by0 = BED[1] - og[1], bw = BED[2] - BED[0], bh = BED[3] - BED[1];
            var P1 = Number(pxs(1)), fs = P1 * 11, fsn = P1 * 10.5, top = -(by0 + bh), rr = 3;
            var X = function (bx) { return (bx - og[0]).toFixed(3); }, Y = function (by) { return (-(by - og[1])).toFixed(3); };
            o.push('<defs><pattern id="kp-hatch" patternUnits="userSpaceOnUse" width="' + (P1 * 7).toFixed(3) + '" height="' + (P1 * 7).toFixed(3) + '" patternTransform="rotate(45)">' +
                   '<line x1="0" y1="0" x2="0" y2="' + (P1 * 7).toFixed(3) + '" class="kp-g-hatchline"/></pattern></defs>');
            o.push('<rect class="kp-g-bedshadow" x="' + bx0.toFixed(3) + '" y="' + (top + P1 * 3).toFixed(3) + '" width="' + bw + '" height="' + bh + '" rx="' + rr + '"/>');
            o.push('<rect class="kp-g-sheet" x="' + bx0.toFixed(3) + '" y="' + top.toFixed(3) + '" width="' + bw + '" height="' + bh + '" rx="' + rr + '"/>');
            var reach = "M0 " + (-pl[1]).toFixed(3) + "h" + pl[0].toFixed(3) + "v" + pl[1].toFixed(3) + "h" + (-pl[0]).toFixed(3) + "Z";
            var band = 'd="M' + bx0.toFixed(3) + ' ' + top.toFixed(3) + 'h' + bw + 'v' + bh + 'h' + (-bw) + 'Z' + reach + '"';
            o.push('<path class="kp-g-offtint" fill-rule="evenodd" ' + band + '/><path class="kp-g-offreach" fill-rule="evenodd" ' + band + '/>');
            var g5 = [], g10 = [], g50 = [];
            for (var gx = BED[0] + 5; gx < BED[2] - 1e-6; gx += 5) (gx % 50 === 0 ? g50 : gx % 10 === 0 ? g10 : g5).push("M" + X(gx) + " " + Y(BED[1]) + "V" + Y(BED[3]));
            for (var gy = BED[1] + 5; gy < BED[3] - 1e-6; gy += 5) (gy % 50 === 0 ? g50 : gy % 10 === 0 ? g10 : g5).push("M" + X(BED[0]) + " " + Y(gy) + "H" + X(BED[2]));
            o.push('<path class="kp-g-mat m5" d="' + g5.join("") + '"/><path class="kp-g-mat m10" d="' + g10.join("") + '"/><path class="kp-g-mat m50" d="' + g50.join("") + '"/>');
            o.push('<path class="kp-g-reach" d="' + reach + '"/>');
            var ticks = [];
            for (var t = 0; t <= bw + 1e-6; t += 10) {
                var long = t % 50 === 0, L = P1 * (long ? 9 : 4);
                ticks.push("M" + (bx0 + t).toFixed(3) + " " + (-by0).toFixed(3) + "v" + L.toFixed(3));
                ticks.push("M" + bx0.toFixed(3) + " " + (-(by0 + t)).toFixed(3) + "h" + (-L).toFixed(3));
                if (long) {
                    o.push('<text class="kp-g-num" text-anchor="middle" x="' + (bx0 + t).toFixed(3) + '" y="' + (-by0 + P1 * 21).toFixed(3) + '" font-size="' + fsn.toFixed(3) + '">' + (BED[0] + t) + '</text>');
                    o.push('<text class="kp-g-num" text-anchor="end" x="' + (bx0 - P1 * 13).toFixed(3) + '" y="' + (-(by0 + t) + P1 * 3.5).toFixed(3) + '" font-size="' + fsn.toFixed(3) + '">' + (BED[1] + t) + '</text>');
                }
            }
            o.push('<path class="kp-g-tick" d="' + ticks.join("") + '"/>');
            o.push('<text class="kp-g-lbl kp-g-edge" text-anchor="middle" x="' + (bx0 + bw / 2).toFixed(3) + '" y="' + (-by0 + P1 * 38).toFixed(3) + '" font-size="' + fs.toFixed(3) + '">Front of the bed</text>');
            var chip = function (x, y, text, cls, anchor) {          // a pill label: x, y = its left (or right) middle
                var w = text.length * fs * 0.6 + P1 * 16, h = fs + P1 * 9, x0 = anchor === "end" ? x - w : x;
                return '<g class="kp-g-chip ' + cls + '"><rect x="' + x0.toFixed(3) + '" y="' + (y - h / 2).toFixed(3) + '" width="' + w.toFixed(3) + '" height="' + h.toFixed(3) + '" rx="' + (h / 2).toFixed(3) + '"/>' +
                       '<text x="' + (x0 + P1 * 8).toFixed(3) + '" y="' + (y + fs * 0.36).toFixed(3) + '" font-size="' + fs.toFixed(3) + '">' + text + '</text></g>';
            };
            o.push(chip(bx0, top - P1 * 16, "Pen reach  X " + f1(og[0]) + " to " + f1(og[0] + pl[0]) + "  Y " + f1(og[1]) + " to " + f1(og[1] + pl[1]), "reach"));
            o.push('<path class="kp-g-src" d="' + pathOf(plan.copper, true) + '"/>');
            o.push('<g id="kui-plot-artg">');
            plan.pens.forEach(function (pp) {
                if (self.plotArtIso() && self.plotArtIso() !== pp.pen) return;
                o.push('<path class="kp-g-pen kp-g-art" style="stroke:' + pp.color + '" d="' + pathOf(plan.strokes.filter(function (st) { return st.pen === pp.pen; }).map(function (st) { return st.pts; }), false) + '"/>');
            });
            o.push('<rect class="kp-g-artbox" x="' + (MARGIN + plan.bounds[0]).toFixed(3) + '" y="' + (-(MARGIN + plan.bounds[3])).toFixed(3) + '" width="' + (plan.bounds[2] - plan.bounds[0]).toFixed(3) + '" height="' + (plan.bounds[3] - plan.bounds[1]).toFixed(3) + '"/>');
            var hs = P1 * 11, sx0 = og[0] + MARGIN + plan.bounds[0], sy0 = og[1] + MARGIN + plan.bounds[1];
            var cxs = MARGIN + plan.bounds[0], cys = -(MARGIN + plan.bounds[1]), ck = P1 * 7;
            o.push('<path class="kp-g-startx" d="M' + (cxs - ck).toFixed(3) + ' ' + cys.toFixed(3) + 'h' + (2 * ck).toFixed(3) + 'M' + cxs.toFixed(3) + ' ' + (cys - ck).toFixed(3) + 'v' + (2 * ck).toFixed(3) + '"/>');
            o.push(chip(cxs + P1 * 6, cys + P1 * 16, "Starts at X " + f1(sx0) + "  Y " + f1(sy0), "start"));
            if (!self.plotPenKind()) o.push('<circle class="kp-g-arthandle" cx="' + (MARGIN + plan.bounds[2]).toFixed(3) + '" cy="' + (-(MARGIN + plan.bounds[3])).toFixed(3) + '" r="' + (hs / 2).toFixed(3) + '"/>');
            o.push('</g>');
        } else {
        o.push('<rect class="kp-g-board" x="' + MARGIN + '" y="' + (-(MARGIN + H)).toFixed(3) + '" width="' + W.toFixed(3) + '" height="' + H.toFixed(3) + '"/>');
        o.push('<path class="kp-g-cu" d="' + pathOf(plan.copper, true) + '"/>');
        o.push('<path class="kp-g-pen" d="' + pathOf(plan.strokes.map(function (s) { return s.pts; }), false) + '"/>');
        }
        var trv = [];
        for (var i = 1; i < plan.strokes.length; i++) { var a = plan.strokes[i - 1].pts, b = plan.strokes[i].pts; trv.push([a[a.length - 1], b[0]]); }
        o.push('<path class="kp-g-trv" d="' + pathOf(trv, false) + '"/>');
        plan.guides.forEach(function (g) { o.push('<circle class="kp-g-hole" cx="' + (MARGIN + g.at[0]).toFixed(3) + '" cy="' + (-(MARGIN + g.at[1])).toFixed(3) + '" r="' + Math.max(0.1, g.d / 2).toFixed(3) + '"/>'); });
        plan.warnings.forEach(function (w) {
            if (w.code === "plate" || w.code === "outside" || plan.art) return;
            o.push('<circle class="kp-warncircle" cx="' + (MARGIN + w.at[0]).toFixed(3) + '" cy="' + (-(MARGIN + w.at[1])).toFixed(3) + '" r="' + (ru * 14).toFixed(3) + '"/>');
        });
        host.innerHTML = o.join("");
    }).extend({ rateLimit: 0 });
    self.plotViewPick = function (v) { self.plotView(v); };

    // warnings: one badge per kind, the count and the narrowest value
    var WARN = {
        gap: function (n, v) { return n + (n === 1 ? " gap" : " gaps") + " narrower than the pen (" + f2(v) + " mm)"; },
        thin: function (n, v) { return n + (n === 1 ? " feature" : " features") + " narrower than the pen (" + f2(v) + " mm)"; },
        ring: function (n) { return n + (n === 1 ? " annular ring" : " annular rings") + " too small for the pen"; },
        neck: function (n) { return n + (n === 1 ? " copper neck" : " copper necks") + " left without ink"; },
        outside: function () { return "Copper outside the board outline was left out"; }
    };
    self.plotBadges = ko.pureComputed(function () {
        var plan = self.plotPlan(); if (!plan) return [];
        var by = {}, order = [];
        plan.warnings.forEach(function (w) {
            if (!by[w.code]) { by[w.code] = { n: 0, v: Infinity, text: w.text }; order.push(w.code); }
            by[w.code].n++; by[w.code].v = Math.min(by[w.code].v, w.value);
        });
        return order.map(function (c) { var g = by[c]; return { code: c, text: WARN[c] ? WARN[c](g.n, g.v) : g.text }; });
    });
    self.plotStrip = ko.pureComputed(function () {
        var plan = self.plotPlan(); if (!plan || plan.art) return null;
        var st = plan.stats, tip = Number(eff().tip) || 0.4, s = eff(), passes = Number(s.passes) || 1, c = st.counts, fl = self.plotFlatness();
        return {
            thin: st.thinnest === null ? "none" : f2(st.thinnest), thinWarn: st.thinnest !== null && st.thinnest < tip - 0.05,
            gap: st.narrowestGap === null ? "none" : f2(st.narrowestGap), gapWarn: st.narrowestGap !== null && plan.warnings.some(function (w) { return w.code === "gap"; }),
            pen: f1(st.penDownMm / 1000) + " m", passes: "pen down, " + passes + (passes === 1 ? " pass" : " passes"),
            flat: fl === null ? "none" : f2(fl), flatSub: fl === null ? "plate not probed" : "plate flatness, mm",
            feats: [
                c.traces ? { icon: "fa-solid fa-grip-lines", text: c.traces + (c.traces === 1 ? " trace" : " traces") + " · strokes" } : null,
                c.pads ? { icon: "fa-regular fa-circle-dot", text: c.pads + (c.pads === 1 ? " pad" : " pads") + " · rings" } : null,
                c.pours ? { icon: "fa-solid fa-bars", text: c.pours + (c.pours === 1 ? " pour" : " pours") + " · " + (s.fill === "rings" ? "rings" : "hatch") } : null,
                c.holes ? { icon: "fa-regular fa-circle", text: c.holes + (c.holes === 1 ? " hole" : " holes") + " · open" } : null
            ].filter(Boolean)
        };
    });

    /* ====================== rotate, load ====================== */
    function saveDesignSettings(changes, quiet) {
        var d = self.plotBenchDesign(); if (!d) return Promise.resolve(null);
        var next = Object.assign({}, d.settings || {}, changes);
        Object.keys(next).forEach(function (key) { if (next[key] === null || next[key] === undefined) delete next[key]; });
        self.plotBenchDesign(Object.assign({}, d, { settings: next }));    // the preview follows at once
        return new Promise(function (res, rej) {
            OctoPrint.postJson(u("/designs/" + encodeURIComponent(d.id)), { settings: next }).done(function (nd) {
                var cur = self.plotBenchDesign();
                if (cur && cur.id === nd.id) self.plotBenchDesign(Object.assign({}, cur, { settings: nd.settings || next }));
                res(nd);
            }).fail(function (x) {
                if (!quiet) self.toast("Couldn't save the design's settings", "bad", errText(x, "OctoPrint didn't answer").replace(/\.?$/, "."));
                rej(x);
            });
        });
    }
    self.plotRotate = function () { saveDesignSettings({ rotate: ((Number(eff().rotate) || 0) + 90) % 360 }).catch(function () {}); };
    self.plotLoadGerber = function () { self.plotPick(); };

    /* ====================== settings drawer ====================== */
    self.plotDrawerOpen = ko.observable(false);
    self.plotGear = function () { refreshFields(); self.plotDrawerOpen(true); };
    self.plotDrawerClose = function () { self.plotDrawerOpen(false); };
    // fields: key in the settings, how it shows (scale, decimals, unit) and where it is kept (global or the design)
    var FIELDS = [
        { id: "tip", key: "tip", dec: 2, unit: "mm" },
        { id: "overlap", key: "overlap", dec: 0, scale: 100, unit: "%" },
        { id: "offx", key: "penOffset", idx: 0, dec: 1, unit: "mm" },
        { id: "offy", key: "penOffset", idx: 1, dec: 1, unit: "mm" },
        { id: "drawSpeed", key: "drawSpeed", dec: 0, unit: "mm/s" },
        { id: "travelSpeed", key: "travelSpeed", dec: 0, unit: "mm/s" },
        { id: "press", key: "press", dec: 1, unit: "mm" },
        { id: "lift", key: "lift", dec: 1, unit: "mm" },
        { id: "dwellMs", key: "dwellMs", dec: 0, unit: "ms" },
        { id: "zSpeed", key: "zSpeed", dec: 0, unit: "mm/s" },
        { id: "passes", key: "passes", dec: 0, design: true },
        { id: "holeMin", key: "holeMin", dec: 1, unit: "mm", design: true },
        { id: "plateW", key: "plate", idx: 0, dec: 0, unit: "mm", design: true },
        { id: "plateH", key: "plate", idx: 1, dec: 0, unit: "mm", design: true }
    ];
    var F = {};
    FIELDS.forEach(function (f) { f.text = ko.observable(""); f.err = ko.observable(""); F[f.id] = f; });
    function valOf(f, src) {
        var v = src[f.key];
        if (f.key === "plate" && !Array.isArray(v) && src === eff()) v = plate();       // no size of its own: the largest safe area
        if (f.idx !== undefined) v = Array.isArray(v) ? v[f.idx] : null;
        return v === null || v === undefined ? null : Number(v);
    }
    function show(f, v) {
        if (v === null || !isFinite(v)) return "";
        var t = (v * (f.scale || 1)).toFixed(f.dec);
        return f.key === "penOffset" ? (v > 0 ? "+" + t : v < 0 ? "\u2212" + t.slice(1) : t) : t;   // offsets show their sign, like the reference
    }
    function refreshFields() { var s = eff(); FIELDS.forEach(function (f) { f.text(show(f, valOf(f, s))); f.err(""); }); self.plotCalErr(""); }
    ko.computed(function () { eff(); if (!self.plotDrawerOpen()) return; ko.ignoreDependencies(refreshFields); });
    self.plotF = function (id) { return F[id]; };
    self.plotFChg = function (id) { var f = F[id], d = valOf(f, defaultsS()), v = valOf(f, eff()); return d !== null && v !== null && Math.abs(d - v) > 1e-9; };
    self.plotOverlapHint = ko.pureComputed(function () { var s = eff(); return "Strokes every " + f2(Number(s.tip) * (1 - Number(s.overlap))) + " mm"; });
    function parseNum(t) { t = String(t).trim().replace(/−/g, "-").replace(",", "."); return t === "" || !/^[-+]?\d*\.?\d+$/.test(t) ? NaN : Number(t); }
    function limText(f, lim) {
        var sc = f.scale || 1;
        return "Use " + (lim.integer ? "a whole number" : "a number") + " from " + g3(lim.min * sc) + " to " + g3(lim.max * sc) + (f.unit ? " " + f.unit : "") + ".";
    }
    self.plotFSave = function (id) {
        var f = F[id], lim = limitsS()[f.key] || {}, raw = parseNum(f.text());
        if (isNaN(raw)) {
            if (f.key === "penOffset" && String(f.text()).trim() === "" && !penOffset()) { f.err(""); return true; }
            f.err(limText(f, lim)); return true;
        }
        var v = raw / (f.scale || 1);
        if (lim.min !== undefined && (v < lim.min - 1e-9 || v > lim.max + 1e-9 || (lim.integer && Math.round(v) !== v))) { f.err(limText(f, lim)); return true; }
        f.err("");
        var cur = eff(), value = v;
        if (f.idx !== undefined) {
            var other = FIELDS.filter(function (g) { return g.key === f.key && g.idx !== f.idx; })[0], ov = parseNum(other.text());
            if (isNaN(ov)) { f.err("Enter " + (f.key === "penOffset" ? (f.idx ? "X" : "Y") : (f.idx ? "the width" : "the height")) + " too."); return true; }
            value = [];
            value[f.idx] = Math.round(v * 1000) / 1000; value[other.idx] = Math.round(ov / (other.scale || 1) * 1000) / 1000;
            var was = cur[f.key];
            if (Array.isArray(was) && Math.abs(was[0] - value[0]) < 1e-9 && Math.abs(was[1] - value[1]) < 1e-9) { f.text(show(f, v)); return true; }
        } else {
            value = Math.round(v * 1e6) / 1e6;
            if (Math.abs(Number(cur[f.key]) - value) < 1e-12) { f.text(show(f, v)); return true; }
        }
        var ch = {}; ch[f.key] = value;
        (f.design ? saveDesignSettings(ch, true) : saveGlobal(ch)).then(function () { f.text(show(f, v)); }, function (x) { f.err(errText(x, "OctoPrint didn't take it").replace(/\.?$/, ".")); });
        return true;
    };
    self.plotFKey = function (id, d, e) { if (e.key === "Enter") { self.plotFSave(id); return false; } return true; };
    /* ====================== pen art: Lines, Pens and the pen box (spec 2026-10-23-pen-art §2) ====================== */
    self.plotArt = ko.pureComputed(function () { var got = imp(); return !!(got && got.imp.art); });
    self.plotArtKind = ko.pureComputed(function () { var got = imp(); return got && got.imp.art ? got.imp.art.kind : ""; });
    // a pen studio design (pen-note / pen-drawing): placed 1:1, so no resizing, scaling or cropping (pen studio spec §6)
    self.plotPenKind = ko.pureComputed(function () { var got = imp(); return !!(got && got.imp.art && got.imp.art.exact); });
    self.plotSheetCount = ko.pureComputed(function () { var got = imp(); return got && got.imp.art && got.imp.art.sheets ? got.imp.art.sheets.length : 0; });
    self.plotArtLines = ko.pureComputed(function () { return self.plotArtKind() === "lines"; });
    self.plotArtTag = ko.pureComputed(function () { return self.plotArtLines() ? "Drawn as is" : "Traced into lines"; });
    self.plotArtIso = ko.observable(null);                 // a pen shown alone on the board
    self.plotArtIsoPick = function (p) { self.plotArtIso(self.plotArtIso() === p.pen ? null : p.pen); };
    self.plotArtStyle = ko.pureComputed(function () { return eff().artStyle || "hatch"; });
    self.plotArtFills = ko.pureComputed(function () { return eff().artFills || "outline"; });
    self.plotArtSet = function (key, v) { var ch = {}; ch[key] = v; if (eff()[key] !== v) saveDesignSettings(ch).catch(function () {}); };
    function slider(key, dflt) {
        var o = ko.observable(Number(eff()[key]) || dflt);
        ko.computed(function () { var v = Number(eff()[key]); if (isFinite(v) && v > 0) o(v); });
        o.save = function () { self.plotArtSet(key, Math.round(Number(o()) * 10) / 10); };
        return o;
    }
    self.plotArtMin = slider("artMinShape", 1.5);
    self.plotArtDark = slider("artDark", 0.6);
    self.plotArtLight = slider("artLight", 3.2);
    var ART_STEPS = ["File", "Trace to lines", "Match to pens", "Order strokes", "G-code"];
    self.plotArtRibbon = ko.pureComputed(function () {
        var plan = self.plotPlan(), lines = self.plotArtLines(), got = imp(), a = got && got.imp.art;
        var px = a && a.px ? (a.name.split(".").pop().toUpperCase() + " " + a.px[0] + " × " + a.px[1]) : "SVG";
        var n = plan && plan.art ? plan.pens.length : 0;
        var vals = [px, lines ? "Already lines" : (plan ? plan.strokes.length + " strokes" : "…"),
                    plan && plan.art ? plan.sources.length + (plan.sources.length === 1 ? " colour to " : " colours to ") + n + (n === 1 ? " pen" : " pens") : "…",
                    Math.max(0, n - 1) + (n === 2 ? " pen swap" : " pen swaps"), self.plotEstText() || "…"];
        return ART_STEPS.map(function (t, i) { return { t: t, v: vals[i], skip: lines && i === 1, key: (lines ? i === 2 : i === 1) }; });
    });
    self.plotArtPens = ko.pureComputed(function () {
        var plan = self.plotPlan(); if (!plan || !plan.art) return [];
        return plan.pens.map(function (p, i) { return Object.assign({ n: i + 1, m: f1(p.mm / 1000) + " m" }, p); });
    });
    self.plotArtRows = ko.pureComputed(function () {
        var plan = self.plotPlan(), pens = (globalS().pens || []).filter(function (p) { return p.on !== false; });
        if (!plan || !plan.art) return [];
        return plan.sources.map(function (s) {
            var pen = pens.filter(function (p) { return p.id === s.pen; })[0] || {};
            return { color: s.color, pen: s.pen, penName: pen.name || s.pen, penColor: pen.color || "#000000", far: s.far, de: Math.round(s.de),
                     choices: pens.map(function (p) { return { id: p.id, text: p.name + " " + p.tip }; }) };
        });
    });
    self.plotArtMap = function (row, e) {
        var v = e && e.target ? e.target.value : row.pen, map = Object.assign({}, eff().artPenMap || {});
        map[row.color] = v; self.plotArtSet("artPenMap", map);
    };
    self.plotArtFar = ko.pureComputed(function () { return self.plotArtRows().filter(function (r) { return r.far; }); });

    // size and crop (spec 2026-10-23-pen-art §2, added after the first test): % of the fitted size, trims per side in %
    self.plotArtScale = slider("artScale", 100);
    function trim(i) {
        var o = ko.observable(0);
        ko.computed(function () { var c = eff().artCrop || [0, 0, 1, 1]; o(Math.round((i < 2 ? c[i] : 1 - c[i]) * 100)); });
        o.save = function () {
            var c = (eff().artCrop || [0, 0, 1, 1]).slice(), v = Math.max(0, Math.min(45, Number(o()) || 0)) / 100;
            c[i] = i < 2 ? v : 1 - v; self.plotArtSet("artCrop", c);
        };
        return o;
    }
    self.plotArtCropL = trim(0); self.plotArtCropT = trim(1); self.plotArtCropR = trim(2); self.plotArtCropB = trim(3);
    self.plotArtSizeText = ko.pureComputed(function () { var p = self.plotPlan(); return p && p.art ? mmText(p.size[0]) + " × " + mmText(p.size[1]) + " mm" : ""; });
    self.plotArtPlaced = ko.pureComputed(function () { return !!eff().artPos; });
    self.plotArtDragText = ko.observable("");             // what a drag would set, shown on the board while dragging
    self.plotArtCentre = function () { saveDesignSettings({ artPos: null }).catch(function () {}); };
    self.plotArtCropReset = function () { saveDesignSettings({ artCrop: null }).catch(function () {}); };
    // drag the drawing to move it, or its top-right handle to resize it; both snap to the plate's grid (Alt: no snap).
    // While dragging only the drawing's frame moves (the strokes are hidden), one update per frame: thousands of
    // strokes redrawn on every pointer move made it lag.
    var GRID = 5;                                       // mm: the plate grid and the snap
    self.plotGrid = GRID;
    (function () {
        var drag = null, raf = 0;
        function svgOf(e) { return e.target && e.target.closest ? e.target.closest("#kui-plot-svg") : null; }
        function snap(v, free) { return free ? v : Math.round(v / GRID) * GRID; }
        function r1(v) { return Math.round(v * 10) / 10; }
        function paint() {
            raf = 0;
            var d = drag, g = document.getElementById("kui-plot-artg"); if (!d || !g) return;
            var b = d.b, llx = MARGIN + b[0], lly = -(MARGIN + b[1]);
            if (d.mode === "move") {
                var og = self.plotOrigin() || [0, 0];        // snap on bed coordinates, so the drawing starts on round bed numbers
                d.pos = [snap(og[0] + b[0] + MARGIN + d.dx, d.free) - og[0], snap(og[1] + b[1] + MARGIN + d.dy, d.free) - og[1]];
                g.setAttribute("transform", "translate(" + (d.pos[0] - (b[0] + MARGIN)).toFixed(3) + " " + (-(d.pos[1] - (b[1] + MARGIN))).toFixed(3) + ")");
            } else {
                var W0 = b[2] - b[0], H0 = b[3] - b[1], k = ((W0 + d.dx) / W0 + (H0 + d.dy) / H0) / 2;
                var w = Math.max(GRID, snap(W0 * k, d.free)), pct = Math.max(10, Math.min(100, d.pct * w / W0));
                d.k = pct / d.pct; d.newPct = pct;
                g.setAttribute("transform", "translate(" + llx.toFixed(3) + " " + lly.toFixed(3) + ") scale(" + d.k.toFixed(5) + ") translate(" + (-llx).toFixed(3) + " " + (-lly).toFixed(3) + ")");
            }
            var oo = self.plotOrigin() || [0, 0];
            self.plotArtDragText(d.mode === "move" ? "starts at X " + r1(oo[0] + d.pos[0]) + "  Y " + r1(oo[1] + d.pos[1]) + " on the bed" : mmText(W0 * d.k) + " × " + mmText(H0 * d.k) + " mm (" + Math.round(d.newPct) + " %)");
        }
        document.addEventListener("pointerdown", function (e) {
            var svg = svgOf(e), plan = self.plotPlan();
            if (!svg || !plan || !plan.art || self.plotDrawingView() || e.button !== 0) return;
            var m = svg.getScreenCTM(); if (!m) return;
            var pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY; var u = pt.matrixTransform(m.inverse());
            var x = u.x - MARGIN, y = -u.y - MARGIN, b = plan.bounds, handle = e.target.classList && e.target.classList.contains("kp-g-arthandle");
            if (!handle && (x < b[0] || x > b[2] || y < b[1] || y > b[3])) return;
            drag = { mode: handle ? "size" : "move", x: e.clientX, y: e.clientY, k: 1, px: m.a, b: b, id: e.pointerId, svg: svg, dx: 0, dy: 0,
                     pct: Number(eff().artScale) || 100, free: e.altKey };
            drag.newPct = drag.pct; drag.pos = [b[0] + MARGIN, b[1] + MARGIN];
            svg.classList.add("kp-dragging"); self.plotArtDragging(true);
            svg.setPointerCapture(e.pointerId); e.preventDefault();
        });
        document.addEventListener("pointermove", function (e) {
            if (!drag || e.pointerId !== drag.id) return;
            drag.dx = (e.clientX - drag.x) / drag.px; drag.dy = -(e.clientY - drag.y) / drag.px; drag.free = e.altKey;
            if (!raf) raf = requestAnimationFrame(paint);
        });
        function end(e) {
            if (!drag || e.pointerId !== drag.id) return;
            if (raf) { cancelAnimationFrame(raf); raf = 0; paint(); }
            var d = drag; drag = null;
            d.svg.classList.remove("kp-dragging"); self.plotArtDragText("");
            var plan0 = self.plotPlan();
            var back = function () { if (self.plotPlan() !== plan0) self.plotPlan(plan0); };
            var ch = d.mode === "move" ? (Math.abs(d.pos[0] - d.b[0] - MARGIN) < 0.05 && Math.abs(d.pos[1] - d.b[1] - MARGIN) < 0.05 ? null : { artPos: [r1(d.pos[0]), r1(d.pos[1])] })
                : (Math.abs(d.newPct - d.pct) < 0.05 ? null : { artScale: r1(d.newPct), artPos: [r1(d.b[0] + MARGIN), r1(d.b[1] + MARGIN)] });
            if (ch) self.plotPlan(placed(plan0, d));       // the board shows the new place at once; the worker's plan follows
            self.plotArtDragging(false);
            if (ch) saveDesignSettings(ch).catch(back);   // one save, on release
        }
        // the plan moved or scaled about its lower-left corner, as the drag left it (exact for a move; a preview for a resize)
        function placed(plan, d) {
            var b = plan.bounds, k = d.mode === "move" ? 1 : d.k, ox = b[0], oy = b[1];
            var tx = d.mode === "move" ? d.pos[0] - (b[0] + MARGIN) : 0, ty = d.mode === "move" ? d.pos[1] - (b[1] + MARGIN) : 0;
            var f = function (q) { return [ox + (q[0] - ox) * k + tx, oy + (q[1] - oy) * k + ty]; };
            return Object.assign({}, plan, {
                strokes: plan.strokes.map(function (st) { return Object.assign({}, st, { pts: st.pts.map(f) }); }),
                copper: plan.copper.map(function (poly) { return poly.map(f); }),
                bounds: [ox + tx, oy + ty, ox + (b[2] - ox) * k + tx, oy + (b[3] - oy) * k + ty],
                size: [plan.size[0] * k, plan.size[1] * k]
            });
        }
        document.addEventListener("pointerup", end);
        document.addEventListener("pointercancel", end);
    })();

    // pen art needs no marked corner: the whole bed is taken as paper, the plate is the pen's reach (safe area, bed
    // coordinates) and the drawing is placed on it on the board, so its place on the bed is known
    ko.computed(function () {
        if (!self.plotArt()) return;
        var a = safeArea(), o = self.plotOrigin.peek(), want = [Math.round(a.x0 * 1000) / 1000, Math.round(a.y0 * 1000) / 1000];
        if (!o || o[0] !== want[0] || o[1] !== want[1]) self.plotOrigin(want);
    });

    // the pen box: global, edited in the settings drawer
    self.plotPens = ko.pureComputed(function () { return (globalS().pens || []).map(function (p) { return Object.assign({}, p); }); });
    self.plotPenErr = ko.observable("");
    function savePens(list) {
        self.plotPenErr("");
        return saveGlobal({ pens: list }).catch(function (x) { self.plotPenErr(errText(x, "OctoPrint didn't answer").replace(/\.?$/, ".")); });
    }
    self.plotPenEdit = function (p, key, e) {
        var list = self.plotPens(), i = list.map(function (x) { return x.id; }).indexOf(p.id); if (i < 0) return;
        var v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
        if (key === "tip") v = Number(v);
        if (key === "name") v = String(v).trim().slice(0, 32) || list[i].name;
        list[i][key] = v; savePens(list);
    };
    self.plotPenAdd = function () {
        var list = self.plotPens(); if (list.length >= 16) { self.plotPenErr("The pen box holds up to 16 pens."); return; }
        var n = 1; while (list.some(function (x) { return x.id === "pen" + n; })) n++;
        list.push({ id: "pen" + n, name: "Pen " + n, color: "#1f4fb4", tip: 0.4, on: true }); savePens(list);
    };
    self.plotPenDel = function (p) {
        var list = self.plotPens().filter(function (x) { return x.id !== p.id; });
        if (!list.length) { self.plotPenErr("Keep at least one pen in the box."); return; }
        savePens(list);
    };
    self.plotPenMove = function (p, d) {
        var list = self.plotPens(), i = list.map(function (x) { return x.id; }).indexOf(p.id), j = i + d;
        if (i < 0 || j < 0 || j >= list.length) return;
        var t = list[i]; list[i] = list[j]; list[j] = t; savePens(list);
    };
    // one pen's file: its strokes only, ended by _PLOT_PEN_DONE unless it is the last pen
    self.plotArtGcode = function (k, touchZ) {
        var plan = self.plotPlan(); if (!plan || !plan.art) throw new Error("No pen art on the workbench");
        var pp = plan.pens[k]; if (!pp) throw new Error("No pen " + (k + 1));
        var sub = { strokes: plan.strokes.filter(function (s) { return s.pen === pp.pen; }), bounds: plan.bounds };
        var job = jobFor(self.plotOrigin(), touchZ);
        job.end = k < plan.pens.length - 1 ? "_PLOT_PEN_DONE" : "_PLOT_END";
        job.header.layer = "p" + (k + 1) + " " + pp.name;
        var out;
        try { out = window.KobraPlotGcode.write(sub, job); } catch (x) { throw new Error(gcodeErr(x)); }
        return Object.assign(out, { plan: sub, job: job, pen: pp, layer: "p" + (k + 1) });
    };
    // one studio sheet -> its own file: built here at the design's placement, every stroke in the sheet's one pen
    // (pen studio spec §6). The page's art libraries must be loaded (the draw chain waits for plotLibs first).
    self.plotSheetGcode = function (k, touchZ) {
        var got = imp(), sheets = got && got.imp.art && got.imp.art.sheets;
        if (!sheets || !sheets[k]) throw new Error("No sheet " + (k + 1));
        var plan = window.KobraPlotArtBuild.build(sheets[k], self.plotArtOpts(eff(), sheets[k]));
        if (plan.pens.length > 1) throw new Error("Sheet " + (k + 1) + " uses more than one pen. Make it again in the studio");
        var pp = plan.pens[0] || { pen: "", name: "", mm: 0 };
        var sub = { strokes: plan.strokes, bounds: plan.bounds };
        var job = jobFor(self.plotOrigin(), touchZ);
        job.end = k < sheets.length - 1 ? "_PLOT_PEN_DONE" : "_PLOT_END";
        job.header.layer = "s" + (k + 1) + " Sheet " + (k + 1) + (pp.name ? " (" + pp.name + ")" : "");
        var out;
        try { out = window.KobraPlotGcode.write(sub, job); } catch (x) { throw new Error(gcodeErr(x)); }
        return Object.assign(out, { plan: sub, job: job, pen: { pen: pp.pen, name: "Sheet " + (k + 1), ink: pp.name, color: pp.color, mm: pp.mm }, layer: "s" + (k + 1) });
    };
    function saveGlobal(ch) {
        return new Promise(function (res, rej) {
            OctoPrint.postJson(u("/settings"), { settings: ch }).done(function (r) {
                var cur = self.plotSettings() || {};
                self.plotSettings(Object.assign({}, cur, { settings: r.settings || Object.assign({}, cur.settings, ch) }));
                res(r);
            }).fail(rej);
        });
    }
    self.plotFill = ko.pureComputed(function () { return eff().fill === "rings" ? "rings" : "hatch"; });
    self.plotFillPick = function (v) { if (self.plotFill() !== v) saveDesignSettings({ fill: v }).catch(function () {}); };
    self.plotMirror = ko.pureComputed({ read: function () { return eff().mirror !== false; }, write: function (v) { saveDesignSettings({ mirror: !!v }).catch(function () {}); } });
    self.plotDefaults = function () {
        self.confirm("Back to the defaults?", "Pen, motion and fill settings go back to their defaults, and this design's own fill settings are cleared. " +
            "The pen offset and the pen's drawn metres stay.", "Use defaults", false, function () {
            var d = defaultsS(), ch = {};
            GLOBAL_KEYS.concat(FILL_KEYS).forEach(function (key) { if (d[key] !== undefined) ch[key] = d[key]; });
            var clear = {}; FILL_KEYS.forEach(function (key) { clear[key] = null; });
            Promise.all([saveGlobal(ch), saveDesignSettings(clear, true)]).then(refreshFields, function (x) {
                self.toast("Couldn't reset the settings", "bad", errText(x, "OctoPrint didn't answer").replace(/\.?$/, "."));
            });
        });
    };
    self.plotLife = ko.pureComputed(function () {
        var s = globalS(), used = Number(s.penUsedM) || 0, life = Number(s.penLifeM) || 100;
        return { text: mmText(used) + " m", of: " drawn of about " + mmText(life) + " m", pct: Math.max(0, Math.min(100, Math.round(used / life * 100))) + "%" };
    });
    self.plotNewPen = function () {
        self.confirm("New pen?", "The pen's drawn metres go back to 0.", "New pen", false, function () {
            OctoPrint.postJson(u("/pen/new"), {}).done(function () {
                var cur = self.plotSettings() || {};
                self.plotSettings(Object.assign({}, cur, { settings: Object.assign({}, cur.settings, { penUsedM: 0 }) }));
                self.toast("New pen: 0 m drawn", "good");
            }).fail(function (x) { self.toast("Couldn't reset the pen counter", "bad", errText(x, "OctoPrint didn't answer").replace(/\.?$/, ".")); });
        });
    };

    /* ====================== pen calibration ====================== */
    // a 10 mm cross at the plate centre as the pen sees it: nozzle = centre - offset (no offset yet: the nozzle's own
    // position), drawn at touch-off - press; the user measures where the real cross landed and enters the difference
    self.plotCalOn = ko.observable(false);
    self.plotCalDx = ko.observable("");
    self.plotCalDy = ko.observable("");
    self.plotCalErr = ko.observable("");
    function calCentre() { var o = self.plotOrigin(), pl = plate(); return o ? [o[0] + pl[0] / 2, o[1] + pl[1] / 2] : null; }
    function calNozzle() { var c = calCentre(), off = penOffset() || [0, 0]; return c ? [c[0] - off[0], c[1] - off[1]] : null; }
    self.plotCalWhy = ko.pureComputed(function () {
        var w = machineWhy(); if (w) return w;
        if (!self.plotOrigin()) return "Mark the plate corner first (step 2)";
        if (self.plotTouchZ() === null) return "Set the pen Z first (step 5)";
        if (heatersOn()) return "Turn the hotend and bed off";
        if (pressTooDeep()) return PRESS_TEXT;
        var n = calNozzle(), L = limits(), tz = self.plotTouchZ(), s = eff();
        var pts = [[n[0] - 5, n[1]], [n[0] + 5, n[1]], [n[0], n[1] - 5], [n[0], n[1] + 5]];
        for (var i = 0; i < pts.length; i++) {
            var q = pts[i];
            if (q[0] < L.x[0]) return edgeText("x-min"); if (q[0] > L.x[1]) return edgeText("x-max");
            if (q[1] < L.y[0]) return edgeText("y-min"); if (q[1] > L.y[1]) return edgeText("y-max");
        }
        if (tz - Number(s.press) < L.z[0]) return edgeText("z-min");
        if (tz + Number(s.lift) > L.z[1]) return edgeText("z-max");
        return "";
    });
    function crossGcode() {
        var n = calNozzle(), s = eff(), tz = self.plotTouchZ(), up = tz + Number(s.lift), down = tz - Number(s.press);
        if (down < tz - Z_FLOOR - 1e-9) throw { code: "zfloor" };
        var zf = feed(Number(s.zSpeed)), tf = feed(Number(s.travelSpeed)), df = feed(Number(s.drawSpeed)), dw = "G4 P" + Math.round(Number(s.dwellMs));
        function line(a, b) { return ["G0 X" + f3(a[0]) + " Y" + f3(a[1]) + " F" + tf, "G1 Z" + f3(down) + " F" + zf, dw, "G1 X" + f3(b[0]) + " Y" + f3(b[1]) + " F" + df, "G1 Z" + f3(up) + " F" + zf]; }
        return ["; KOBRA_PLOT v1 calibration cross", "G90", "G1 Z" + f3(up) + " F" + zf]
            .concat(line([n[0] - 5, n[1]], [n[0] + 5, n[1]]), line([n[0], n[1] - 5], [n[0], n[1] + 5])).join("\n");
    }
    self.plotCalibrate = function () {
        if (self.plotCalWhy()) return;
        var c = calCentre(), pl = plate(), text;
        try { text = crossGcode(); } catch (x) { self.plotCalErr(gcodeErr(x)); return; }
        self.confirm("Draw the calibration cross?", "The pen draws a 10 mm cross at the plate centre (X " + mmText(c[0]) + " Y " + mmText(c[1]) + ", " +
            mmText(pl[0] / 2) + " × " + mmText(pl[1] / 2) + " mm from the origin), pressing " + mmText(Number(eff().press)) + " mm below the touch-off.", "Draw the cross", false, function () {
            if (self.plotCalWhy()) return;
            self.gcode(text, function (ok) { if (ok) { self.plotCalDx(""); self.plotCalDy(""); self.plotCalErr(""); self.plotCalOn(true); } }, null);
        });
    };
    self.plotCalSave = function () {
        var dx = parseNum(self.plotCalDx()), dy = parseNum(self.plotCalDy()), old = penOffset() || [0, 0], lim = limitsS().penOffset || { min: -60, max: 60 };
        if (isNaN(dx) || isNaN(dy)) { self.plotCalErr("Enter both differences in mm, like 1.5 or -0.5 (0 when it landed on the mark)."); return; }
        var nx = Math.round((old[0] + dx) * 1000) / 1000, ny = Math.round((old[1] + dy) * 1000) / 1000;
        if (nx < lim.min || nx > lim.max || ny < lim.min || ny > lim.max) { self.plotCalErr("That makes the offset " + g3(nx) + ", " + g3(ny) + " mm, outside " + lim.min + "…" + lim.max + " mm. Measure again."); return; }
        saveGlobal({ penOffset: [nx, ny] }).then(function () {
            self.plotCalOn(false); refreshFields();
            self.toast("Pen offset saved", "good", "X " + g3(nx) + " Y " + g3(ny) + " mm.");
        }, function (x) { self.plotCalErr(errText(x, "OctoPrint didn't take it").replace(/\.?$/, ".")); });
    };
    self.plotCalCancel = function () { self.plotCalOn(false); };

    // mark and match: the nozzle tip on a mark, then (pen mounted) the pen tip on the same mark; the offset is the
    // difference of the two nozzle positions. No drawing and no measuring.
    self.plotMatchAt = ko.observable(null);              // [x, y]: the nozzle on the mark
    self.plotMatchOn = ko.observable(false);
    self.plotMatchErr = ko.observable("");
    self.plotMatchWhy = ko.pureComputed(function () {
        if (!homed()) return "Home first (step 1)";
        if (!self.plotCanJog()) return "The printer is busy";
        return "";
    });
    self.plotMatchStart = function () { self.plotMatchAt(null); self.plotMatchErr(""); self.plotMatchOn(true); };
    self.plotMatchCancel = function () { self.plotMatchOn(false); self.plotMatchAt(null); self.plotMatchErr(""); };
    self.plotMatchNozzle = function () {
        if (self.plotMatchWhy()) return;
        var n = nozzle();
        self.plotMatchAt([Math.round(n[0] * 1000) / 1000, Math.round(n[1] * 1000) / 1000]);
        var L = limits(), up = Math.min(10, L.z[1] - n[2]);          // room to clip the pen on
        if (up > 0.001) self.gcode("G91\nG1 Z" + g3(up) + " F" + feed(Number(eff().zSpeed) || 8) + "\nG90", null, null);
    };
    self.plotMatchPen = function () {
        var m = self.plotMatchAt(); if (!m || self.plotMatchWhy()) return;
        var n = nozzle(), lim = limitsS().penOffset || { min: -60, max: 60 };
        var off = [Math.round((m[0] - n[0]) * 1000) / 1000, Math.round((m[1] - n[1]) * 1000) / 1000];
        if (off[0] < lim.min || off[0] > lim.max || off[1] < lim.min || off[1] > lim.max) {
            self.plotMatchErr("That gives an offset of " + g3(off[0]) + ", " + g3(off[1]) + " mm, outside " + lim.min + "…" + lim.max + " mm. Check the pen tip is on the same mark.");
            return;
        }
        saveGlobal({ penOffset: off }).then(function () {
            self.plotMatchOn(false); self.plotMatchAt(null); refreshFields();
            self.toast("Pen offset saved", "good", "X " + g3(off[0]) + " Y " + g3(off[1]) + " mm from the nozzle.");
        }, function (x) { self.plotMatchErr(errText(x, "OctoPrint didn't take it").replace(/\.?$/, ".")); });
    };
};
