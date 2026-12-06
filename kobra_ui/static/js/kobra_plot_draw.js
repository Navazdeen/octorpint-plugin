/* Kobra UI: PCB pen plotter, drawing (spec §1 steps 7-8, §2.2 "While drawing", §4, §5.3, §7).
   Extends KobraUiViewModel via KobraPlotDraw(self, h), called after KobraPlotBench (kobra_plot_bench.js: plotGenerate,
   plotJob, plotPlan, plotBlock, the preview SVG).

   Draw: generate -> POST .../revisions/<n>/gcode {layer, text, preview_png_b64} -> POST /plot/start {file}. Klipper runs the
   file from its virtual SD card; progress, pause and the end come from print_stats / virtual_sdcard / webhooks.
   When the plot ends: complete -> the result dialog (Etched clean / Touched up / Bridged / Pinholes + note); cancelled, error,
   a Klipper restart or another file -> recorded right away as "stopped" with "Stopped at N %". Either way one
   POST .../history with a stroke thumbnail. The server adds pen_mm to the pen-life counter (Task 7): this file never does.
   A failed history save is never retried by itself (a retried POST would count the pen metres twice): the dialog shows the
   error and a "Save again" button.

   The plot this browser started is kept in localStorage ("plot.run"), so a reload while drawing still records the result. */
window.KobraPlotDraw = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, store = h.store, k = h.k, esc = h.esc;
    var BASE = "plugin/" + PLUGIN + "/plot";
    var MARGIN = 3, STORE = "plot.run", START_WAIT = 60000;
    // one tab records a plot: the one that started it, or the last one (re)loaded while it ran. Others only show it.
    var TAB = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    var CAN_STORE = (function () { try { localStorage.setItem("kobra_ui.plot.t", "1"); localStorage.removeItem("kobra_ui.plot.t"); return true; } catch (e) { return false; } })();
    var COL = { sunk: "#0e0d11", plate: "#1a1410", edge: "#3a2c20", copper: "#5a3a1e", pen: "#e8792f", hole: "#ffffff" };   // as the Library's PNGs
    var THUMB_W = 640, THUMB_H = 480;
    self.plotResults = [
        { id: "clean", text: "Etched clean", icon: "fa-circle-check", cls: "good" },
        { id: "touched", text: "Touched up", icon: "fa-paintbrush", cls: "warn" },
        { id: "bridged", text: "Bridged", icon: "fa-bridge", cls: "warn" },
        { id: "pinholes", text: "Pinholes", icon: "fa-braille", cls: "warn" }
    ];

    function u(p) { return BASE + p; }
    function dpath(id) { return "/designs/" + encodeURIComponent(id); }
    function errText(x, fallback) {
        var j = x && x.responseJSON;
        if (j && j.error) return String(j.error);
        if (x && x.status === 0) return "OctoPrint didn't answer. Check the connection.";
        return (x && x.message) || fallback;
    }
    function dot(s) { return String(s).replace(/\.?$/, "."); }
    function post(path, body) { return new Promise(function (res, rej) { OctoPrint.postJson(u(path), body).done(res).fail(rej); }); }
    function f1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
    function zText(v) { var s = (Math.round(v * 100) / 100).toFixed(2); return s === "-0.00" ? "0.00" : s.replace("-", "−"); }
    function pad2(n) { return (n < 10 ? "0" : "") + n; }
    function clock(s) {                       // 5:20, 1:05:20
        s = Math.max(0, Math.round(s || 0));
        var hh = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
        return hh ? hh + ":" + pad2(m) + ":" + pad2(ss) : m + ":" + pad2(ss);
    }
    function durText(s) { var m = Math.max(1, Math.round((s || 0) / 60)); return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min"; }
    function metres(mm) { return f1((mm || 0) / 1000) + " m"; }

    /* ====================== the plot file's stroke map ====================== */
    // Klipper's progress is file position / file size in bytes. Each stroke starts with its pen-up travel ("G0 ", gcode.js),
    // so the byte offset of the n-th "G0 " line is where stroke n starts.
    function byteLen(s) { return /[^\x00-\x7f]/.test(s) ? new TextEncoder().encode(s).length : s.length; }
    function strokeMap(text, plan) {
        var lines = text.split("\n"), pos = 0, offsets = [];
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i];
            if (l.charCodeAt(0) === 71 && l.charCodeAt(1) === 48 && l.charCodeAt(2) === 32) offsets.push(pos);
            pos += byteLen(l) + 1;
        }
        var strokes = plan.strokes.filter(function (s) { return s.pts && s.pts.length; });
        var ok = offsets.length === strokes.length;
        return { size: pos - 1, offsets: ok ? offsets : [], passOf: ok ? strokes.map(function (s) { return s.pass || 1; }) : [] };
    }
    function P(q) { return (MARGIN + q[0]).toFixed(3) + " " + (-(MARGIN + q[1])).toFixed(3); }
    function strokePaths(plan) {
        return plan.strokes.filter(function (s) { return s.pts && s.pts.length; }).map(function (s) { return "M" + s.pts.map(P).join(" L"); });
    }
    function drawnCount(r, prog) {           // strokes started at this position: binary search over the offsets
        var o = r.offsets, pos = prog * r.size, lo = 0, hi = o.length;
        while (lo < hi) { var mid = (lo + hi) >> 1; if (o[mid] < pos) lo = mid + 1; else hi = mid; }
        return lo;
    }

    /* ====================== PNGs: the revision preview and the history thumbnail ====================== */
    function png(plan, upto, strokesOnly) {
        var cv = document.createElement("canvas"); cv.width = THUMB_W; cv.height = THUMB_H;
        var g = cv.getContext("2d"), W = plan.bounds[2] || 1, H = plan.bounds[3] || 1;
        var s = Math.min(THUMB_W * 0.84 / W, THUMB_H * 0.84 / H), ox = (THUMB_W - W * s) / 2, oy = (THUMB_H - H * s) / 2;
        function X(p) { return ox + p[0] * s; } function Y(p) { return oy + (H - p[1]) * s; }
        g.fillStyle = COL.sunk; g.fillRect(0, 0, THUMB_W, THUMB_H);
        var m = Math.max(4, 1.5 * s);
        g.fillStyle = COL.plate; g.fillRect(ox - m, oy - m, W * s + 2 * m, H * s + 2 * m);
        g.strokeStyle = COL.edge; g.lineWidth = 1; g.strokeRect(ox - m + 0.5, oy - m + 0.5, W * s + 2 * m - 1, H * s + 2 * m - 1);
        if (!strokesOnly) {
            g.beginPath();
            plan.copper.forEach(function (poly) { poly.forEach(function (p, i) { if (i) g.lineTo(X(p), Y(p)); else g.moveTo(X(p), Y(p)); }); g.closePath(); });
            g.fillStyle = COL.copper; g.fill("evenodd");
        }
        g.strokeStyle = COL.pen; g.fillStyle = COL.pen; g.lineCap = "round"; g.lineJoin = "round";
        g.lineWidth = Math.max(0.7, Math.min(1.6, 0.4 * s * 0.35)); g.globalAlpha = 0.9;
        var strokes = plan.strokes.filter(function (st) { return st.pts && st.pts.length; });
        if (upto !== null && upto !== undefined) strokes = strokes.slice(0, upto);
        strokes.forEach(function (st) {
            var pts = st.pts;
            if (pts.length === 1 || (pts.length === 2 && pts[0][0] === pts[1][0] && pts[0][1] === pts[1][1])) { g.beginPath(); g.arc(X(pts[0]), Y(pts[0]), g.lineWidth, 0, 2 * Math.PI); g.fill(); return; }
            g.beginPath(); pts.forEach(function (p, i) { if (i) g.lineTo(X(p), Y(p)); else g.moveTo(X(p), Y(p)); }); g.stroke();
        });
        g.globalAlpha = 1; g.fillStyle = COL.hole;
        (plan.guides || []).forEach(function (gd) { g.beginPath(); g.arc(X(gd.at), Y(gd.at), Math.max(1, gd.d * s / 2), 0, 2 * Math.PI); g.fill(); });
        return cv.toDataURL("image/png");
    }
    function safePng(plan, upto, strokesOnly) { try { return plan ? png(plan, upto, strokesOnly) : null; } catch (e) { return null; } }

    /* ====================== the run this browser started ====================== */
    // {v, design, name, rev, layer, file ("plot/<name>"), passes, penMm, estSec, touchZ, size, offsets, passOf, started,
    //  seen (Klipper reported it running), prog, dur, ending ("complete"|"stopped"), res ({kind, entry, png, pick, note})}
    var run = ko.observable(null);
    var runPaths = null;                                 // the drawn-stroke SVG paths of the running plan (memory only)
    var runPlan = null;
    var live = ko.observable({ prog: 0, dur: 0 });       // the last progress Klipper reported for our file
    var lastSave = 0;
    function stored() { try { var raw = store(STORE); return raw ? JSON.parse(raw) : null; } catch (e) { return null; } }
    function persist(r) {
        var st = stored();
        if (st && st.owner && st.owner !== TAB && !(r && r.owner === TAB && !st.ending && r.started > st.started)) return;   // another tab owns it
        try { if (r) store(STORE, JSON.stringify(r)); else store(STORE, ""); } catch (e) { /* the plot still runs; only a reload would forget it */ }
        lastSave = Date.now();
    }
    function setRun(r) { run(r); persist(r); }
    function clearRun() { runPaths = null; runPlan = null; run(null); live({ prog: 0, dur: 0 }); persist(null); }

    /* ====================== Draw ====================== */
    var stage = ko.observable("");                       // "" | "saving" | "starting"
    self.plotDrawBusy = ko.pureComputed(function () { return !!stage() || !!run(); });
    self.plotDrawStaging = ko.pureComputed(function () { return !!stage(); });
    self.plotDrawLabel = ko.pureComputed(function () {
        return stage() === "saving" ? "Saving the plot file…" : stage() === "starting" ? "Starting…" : self.plotDrawText();
    });
    self.plotDraw = function () {
        if (self.plotArt && self.plotArt()) { if (!stage() && !run() && !self.plotRunning() && !self.plotBlock()) artStart(0); return; }
        if (stage() || run() || self.plotRunning() || self.plotBlock()) return;
        var g, job = self.plotJob(), d = self.plotBenchDesign();
        if (!d || !job.rev) return;
        try { g = self.plotGenerate(); } catch (x) { self.toast("Can't draw the board", "bad", dot(errText(x, "The G-code couldn't be written"))); return; }
        var map = strokeMap(g.text, g.plan), s = self.plotEff(), plan = g.plan;
        var body = { layer: job.layer, text: g.text }, pv = safePng(plan, null, false);
        if (pv) body.preview_png_b64 = pv;
        var rec = { v: 1, owner: TAB, design: d.id, name: d.name || d.id, rev: job.rev, layer: job.layer, file: null,
                    passes: Math.max(1, Math.min(3, Math.round(Number(s.passes) || 1))), penMm: Number(plan.stats && plan.stats.penDownMm) || 0,
                    estSec: g.estSeconds || 0, touchZ: job.touchZ, size: map.size, offsets: map.offsets, passOf: map.passOf,
                    started: 0, seen: false, prog: 0, dur: 0, ending: null, res: null };
        stage("saving");
        post(dpath(d.id) + "/revisions/" + job.rev + "/gcode", body).then(function (r) {
            stage("starting");
            rec.file = "plot/" + r.file; rec.started = Date.now(); rec.pre = psKey(self.kstat().print_stats || {});
            runPlan = plan; runPaths = strokePaths(plan); live({ prog: 0, dur: 0 });
            setRun(rec);                                 // before the start: a start whose answer is lost is still watched
            return post("/start", { file: r.file }).then(null, function (x) { clearRun(); throw x; });
        }).then(function () { stage(""); }, function (x) {
            stage("");
            self.toast("Couldn't start the plot", "bad", dot(errText(x, "OctoPrint didn't answer")));
        });
    };

    /* ====================== watching Klipper ====================== */
    // print_duration only counts from the first extrusion, so it stays 0 for a plot: total_duration is the plot's time
    function elapsed(ps) { var t = Number(ps.total_duration); return isFinite(t) && ps.total_duration !== undefined ? t : Number(ps.print_duration); }
    function psKey(ps) { return [ps.state || "", ps.filename || "", ps.message || ""].join("|"); }
    function psState() { return k("print_stats", "state", ""); }
    function psFile() { return String(k("print_stats", "filename", "") || ""); }
    ko.computed(function () {
        var r = run(), st = self.kstat();
        self.now();
        if (!r || r.ending || !r.file || !self.kconnected()) return;      // no news while the socket is down: the plot may still run
        var ws = ((st.webhooks || {}).state) || "", ps = st.print_stats || {}, vs = st.virtual_sdcard || {};
        if (ws && ws !== "ready") { if (r.seen) later(end, "stopped"); return; }   // shutdown, error, restarting: the plot stopped
        var mine = ps.filename === r.file;
        if (mine && (ps.state === "printing" || ps.state === "paused")) {
            var p = Number(vs.progress), dur = elapsed(ps);
            var fileOk = !vs.file_path || String(vs.file_path).slice(-r.file.length) === r.file;
            if (isFinite(p) && fileOk) r.prog = Math.max(0, Math.min(1, p));
            if (isFinite(dur)) r.dur = dur;
            var first = !r.seen; r.seen = true;
            live({ prog: r.prog, dur: r.dur });
            if (first || Date.now() - lastSave > 5000) persist(r);
            return;
        }
        if (mine && r.seen && isFinite(elapsed(ps))) r.dur = elapsed(ps);   // the final time (complete, cancelled)
        if (!r.seen) {
            // refused at _PLOT_START (pen, heaters, homing): Klipper ends the file with an error before a stroke
            if (mine && ps.state === "error" && psKey(ps) !== r.pre) {
                var msg = String(ps.message || "").trim();
                later(function () { if (run.peek() === r && !r.seen) { clearRun(); self.toast("The plot didn't start", "bad", (msg ? dot(msg) + " " : "Klipper stopped it with an error. ") + "Fix that, then press Draw again."); } });
                return;
            }
            if (ws === "ready" && r.started && Date.now() - r.started > START_WAIT) {
                later(function () { if (run.peek() === r && !r.seen) { clearRun(); self.toast("The plot didn't start", "bad", "Klipper never reported it running. Check the console, then press Draw again."); } });
            }
            return;
        }
        later(end, mine && ps.state === "complete" ? "complete" : "stopped");
    });
    function later(fn, arg) { setTimeout(function () { fn(arg); }, 0); }   // out of the computed: these write run()
    function end(kind) {
        var r = run.peek(); if (!r || r.ending) return;
        if (self.plotDropTouch) self.plotDropTouch();    // the pen has been down and the head parked: touch off again before the next plot
        if (r.art && kind === "complete" && r.art.k + 1 < r.art.pens.length) {   // pen art: park for the swap, not the end
            var a = Object.assign({}, r.art, { done: r.art.done.concat([r.art.k]), dur: r.art.dur + (r.dur || 0), swap: true,
                                               times: (r.art.times || []).concat([r.dur || 0]) });
            setRun(Object.assign({}, r, { art: a, file: null, seen: false, prog: 0, dur: 0 }));
            live({ prog: 0, dur: 0 });
            return;
        }
        var st = stored();
        if (st && st.owner && st.owner !== TAB) { runPaths = null; runPlan = null; run(null); return; }   // another tab records it
        var prog = kind === "complete" ? 1 : r.prog, pct = Math.round(prog * 100);
        var n = r.offsets.length ? (kind === "complete" ? r.offsets.length : drawnCount(r, prog)) : null;
        var entry = { revision: r.rev, layer: r.layer, seconds: Math.round(r.dur || 0), passes: r.passes, pen_mm: Math.round(r.penMm * prog * 10) / 10 };
        if (r.art) entry = artEntry(r, kind, prog);
        if (kind === "stopped") { entry.result = "stopped"; entry.note = "Stopped at " + pct + " %"; }
        var thumb = runPlan && n !== null ? safePng(runPlan, n, true) : (runPlan ? safePng(runPlan, kind === "complete" ? null : 0, true) : null);
        r.ending = kind; r.prog = prog;
        r.res = { kind: kind, entry: entry, png: thumb, pick: "", note: "", pct: pct };
        live({ prog: prog, dur: r.dur });
        setRun(Object.assign({}, r));
        openRes(r);
        if (kind === "stopped") self.plotResSave();      // recorded right away; the dialog only shows if the save fails
    }

    /* ====================== pen art: one file per pen, a swap between them (spec 2026-10-23-pen-art §3) ====================== */
    // the chain's unit: a pen (pen art) or a sheet (a pen studio note: one file per sheet, a sheet swap between them)
    function sheetsOn() { return self.plotSheetCount ? self.plotSheetCount() : 0; }
    function artStart(k) {
        var d = self.plotBenchDesign(), job = self.plotJob(), plan = self.plotPlan();
        if (!d || !job.rev || !plan || !plan.art) return;
        if (self.plotTouchZ() === null) { self.toast("Touch off the pen first", "bad", "Jog Z down until the pen just touches the paper, then press the button again."); return; }
        if (sheetsOn()) {
            stage("saving");
            self.plotLibs().then(function () { stage(""); artGo(k, d, job, plan); }, function (x) { stage(""); self.toast("Can't draw sheet " + (k + 1), "bad", dot(errText(x, "The plot libraries didn't load"))); });
            return;
        }
        artGo(k, d, job, plan);
    }
    function artGo(k, d, job, plan) {
        var sheets = sheetsOn(), g;
        try { g = sheets ? self.plotSheetGcode(k, self.plotTouchZ()) : self.plotArtGcode(k, self.plotTouchZ()); } catch (x) {
            self.toast("Can't draw " + (sheets ? "sheet " + (k + 1) : plan.pens[k] ? plan.pens[k].name : "this pen"), "bad", dot(errText(x, "The G-code couldn't be written"))); return;
        }
        var prev = run.peek(), map = strokeMap(g.text, g.plan);
        var art = prev && prev.art && k > 0 ? Object.assign({}, prev.art) : sheets ?
            { unit: "sheet", pens: Array.apply(null, Array(sheets)).map(function (x, i) { return { id: "s" + (i + 1), name: "Sheet " + (i + 1), color: g.pen.color || "", mm: 0 }; }), done: [], skipped: [], dur: 0, times: [] } :
            { unit: "pen", pens: plan.pens.map(function (p) { return { id: p.pen, name: p.name, color: p.color, mm: p.mm }; }), done: [], skipped: [], dur: 0 };
        if (art.unit === "sheet") art.pens = art.pens.map(function (p, i) { return i === k ? Object.assign({}, p, { mm: g.pen.mm }) : p; });   // a sheet's metres are known once it's written
        art.k = k; art.swap = false;
        var body = { layer: g.layer, text: g.text };
        if (k === 0) { var pv = safePng(plan, null, false); if (pv) body.preview_png_b64 = pv; }
        var rec = { v: 1, owner: TAB, design: d.id, name: d.name || d.id, rev: job.rev, layer: g.layer, file: null, passes: 1,
                    penMm: g.pen.mm, estSec: g.estSeconds || 0, touchZ: self.plotTouchZ(), size: map.size, offsets: map.offsets, passOf: map.passOf,
                    started: 0, seen: false, prog: 0, dur: 0, ending: null, res: null, art: art };
        stage("saving");
        post(dpath(d.id) + "/revisions/" + job.rev + "/gcode", body).then(function (r) {
            stage("starting");
            rec.file = "plot/" + r.file; rec.started = Date.now(); rec.pre = psKey(self.kstat().print_stats || {});
            runPlan = g.plan; runPaths = strokePaths(g.plan); live({ prog: 0, dur: 0 });
            setRun(rec);
            return post("/start", { file: r.file }).then(null, function (x) {
                if (k > 0 && prev) setRun(prev); else clearRun();       // a failed start between pens keeps the swap card
                throw x;
            });
        }).then(function () { stage(""); }, function (x) {
            stage("");
            self.toast("Couldn't start " + g.pen.name, "bad", dot(errText(x, "OctoPrint didn't answer")));
        });
    }
    function artEntry(r, kind, prog) {
        var a = r.art, cur = a.swap ? -1 : a.k;
        var pens = a.pens.map(function (p, i) {
            var mm = a.done.indexOf(i) >= 0 ? p.mm : i === cur ? p.mm * prog : 0;
            return { id: p.id, name: p.name, mm: Math.round(mm * 10) / 10, skipped: a.skipped.indexOf(i) >= 0 };
        });
        var e = { revision: r.rev, layer: "art", seconds: Math.round(a.dur + (a.swap ? 0 : r.dur || 0)), passes: 1,
                  pen_mm: Math.round(pens.reduce(function (t, p) { return t + p.mm; }, 0) * 10) / 10, pens: pens };
        if (kind === "stopped") { e.result = "stopped"; e.note = "Stopped at " + (a.swap ? "the swap to " + a.pens[a.k + 1].name : a.pens[a.k].name); }
        return e;
    }
    var swapRun = ko.pureComputed(function () { var r = run(); return r && r.art && r.art.swap && !r.ending ? r : null; });
    self.plotArtSwap = ko.pureComputed(function () {
        var r = swapRun(); if (!r) return null;
        var a = r.art, prev = a.pens[a.k], next = a.pens[a.k + 1];
        if (!next) return null;
        return { sheet: a.unit === "sheet", prev: prev, prevSkipped: a.skipped.indexOf(a.k) >= 0, next: next, n: a.k + 2, of: a.pens.length, done: a.done.length,
                 took: durText((a.times || [])[a.times ? a.times.length - 1 : 0] || 0),
                 seq: a.pens.map(function (p, i) { return { name: p.name, color: p.color, m: f1(p.mm / 1000) + " m",
                     st: a.skipped.indexOf(i) >= 0 ? "skipped" : a.done.indexOf(i) >= 0 ? "done" : i === a.k + 1 ? "now" : "" }; }) };
    });
    self.plotArtGo = function () {
        var r = swapRun(); if (!r || stage()) return;
        if (self.plotSetZ) self.plotSetZ();
        artStart(r.art.k + 1);
    };
    self.plotArtSkip = function () {
        var r = swapRun(); if (!r || stage()) return;
        var a = Object.assign({}, r.art, { skipped: r.art.skipped.concat([r.art.k + 1]), k: r.art.k + 1 });
        if (a.k + 1 < a.pens.length) { setRun(Object.assign({}, r, { art: a })); return; }
        artFinish("complete", Object.assign({}, r, { art: a }));
    };
    self.plotArtStop = function () {
        if (!swapRun()) return;
        self.confirm("Stop the drawing?", "The pens left aren't drawn. What was drawn is recorded in the history.", "Stop", true, function () { artFinish("stopped"); });
    };
    function artFinish(kind, rec) {
        var r = rec || run.peek(); if (!r || r.ending) return;
        var entry = artEntry(r, kind, 0), thumb = safePng(self.plotPlan(), null, true);
        r.ending = kind; r.prog = 1;
        r.res = { kind: kind, entry: entry, png: thumb, pick: "", note: "", pct: 100 };
        setRun(Object.assign({}, r));
        openRes(r);
        if (kind === "stopped") self.plotResSave();
    }

    /* ====================== the result dialog and the history save ====================== */
    self.plotRes = ko.observable(null);
    function openRes(r) {
        var R = r.res;
        var parts = [durText(R.entry.seconds), R.entry.passes + (R.entry.passes === 1 ? " pass" : " passes"), "pen " + metres(R.entry.pen_mm), "r" + r.rev + " " + r.layer];
        self.plotRes({
            kind: R.kind, design: r.design,
            title: R.kind === "complete" ? "How did " + r.name + " come out?" : "Plot stopped at " + R.pct + " %",
            summary: parts.join(" · "),
            pick: ko.observable(R.pick || ""), note: ko.observable(R.note || ""), err: ko.observable(""), busy: ko.observable(false)
        });
    }
    self.plotResVisible = ko.pureComputed(function () { var R = self.plotRes(); return !!R && (R.kind === "complete" || !!R.err()); });
    self.plotResPick = function (id) { var R = self.plotRes(); if (R && !R.busy()) R.pick(R.pick() === id ? "" : id); };
    // one POST per press; never repeated by itself (a repeated POST would count the pen metres twice)
    self.plotResSave = function () {
        var R = self.plotRes(), r = run.peek();
        if (!R || R.busy() || !r || !r.res) return;
        var st = stored();
        if ((CAN_STORE && !st) || (st && st.owner && st.owner !== TAB)) {        // saved, or being saved, from another tab
            self.plotRes(null); runPaths = null; runPlan = null; run(null);
            self.toast("Recorded from another tab", "info", "This drawing is saved or being saved in another Kobra UI tab, so it isn't sent again from here.");
            return;
        }
        var body = Object.assign({}, r.res.entry);
        if (R.kind === "complete") {
            if (R.pick()) body.result = R.pick();
            var note = String(R.note() || "").trim().slice(0, 2000);
            if (note) body.note = note;
            r.res.pick = R.pick(); r.res.note = R.note(); persist(r);
        }
        if (r.res.png) body.stroke_png_b64 = r.res.png;
        R.busy(true); R.err("");
        OctoPrint.postJson(u(dpath(r.design) + "/history"), body).done(function () {
            R.busy(false); self.plotRes(null); clearRun();
            if (R.kind === "complete") self.toast("Saved to the history", "good", r.name + ": " + R.summary + ".");
            else self.toast("Plot stopped at " + r.res.pct + " %", "info", "Recorded in the history of " + r.name + ".");
            // the server counted the pen metres: read the counter back, and the library's history
            OctoPrint.get(u("/settings")).done(function (s) { self.plotSettings(s); });
            if (self.plotLoad && self.plotLoaded && self.plotLoaded()) self.plotLoad();
        }).fail(function (x) {
            R.busy(false);
            R.err("Couldn't save the drawing to the history: " + dot(errText(x, "OctoPrint didn't answer")) + " Nothing is retried by itself; press Save again.");
        });
    };

    // a save that keeps failing (the design was deleted, say) must not hold the dialog and Draw forever
    self.plotResDiscard = function () {
        var R = self.plotRes(); if (!R || R.busy()) return;
        self.confirm("Discard this drawing?", "It won't be in the history and its pen metres aren't counted. Use this only when saving keeps failing.", "Discard", true, function () {
            var r = run.peek();
            self.plotRes(null); clearRun();
            self.toast("Drawing discarded", "info", r ? r.name + " isn't in the history; the pen counter is unchanged." : "");
        });
    };

    /* ====================== the drawing panel ====================== */
    // the running file of the design on the workbench, also when another browser started it (no stroke map then)
    function benchFile() {
        var id = self.plotSub().design, f = psFile();
        return id && self.plotRunning() && f.indexOf("plot/" + id + "-r") === 0 ? f : "";
    }
    self.plotDrawingView = ko.pureComputed(function () {
        var r = run(), id = self.plotSub().design;
        if (r && !r.ending && r.design === id) return true;
        return !!benchFile() && !(r && !r.ending);
    });
    var mineRun = ko.pureComputed(function () { var r = run(); return r && !r.ending && r.design === self.plotSub().design ? r : null; });
    // a reload while drawing: the stroke map is in the record, the paths come back once the same plan is on the bench
    ko.computed(function () {
        var r = mineRun(), plan = self.plotPlan();
        if (!r || runPaths || !plan) return;
        if (self.plotBenchRev() === r.rev && self.plotLayer() === r.layer && strokePaths(plan).length === r.passOf.length) { runPlan = plan; runPaths = strokePaths(plan); live(Object.assign({}, live.peek())); }
    });
    var prog = ko.pureComputed(function () {
        if (mineRun()) return live().prog;
        return benchFile() ? Math.max(0, Math.min(1, Number(k("virtual_sdcard", "progress", 0)) || 0)) : 0;
    });
    var dur = ko.pureComputed(function () { return mineRun() ? live().dur : Number(elapsed(self.kstat().print_stats || {})) || 0; });
    self.plotPaused = ko.pureComputed(function () { return self.plotRunning() && psState() === "paused"; });
    self.plotDPct = ko.pureComputed(function () { return Math.round(prog() * 100) + "%"; });
    self.plotDLeft = ko.pureComputed(function () {
        var p = prog(), d = dur(), r = mineRun(), est = r ? r.estSec : self.plotEstSec();
        return clock(p >= 0.02 && d > 0 ? d * (1 - p) / p : Math.max(0, est - d));
    });
    var penTotal = ko.pureComputed(function () { var r = mineRun(); if (r) return r.penMm; var pl = self.plotPlan(); return pl ? Number(pl.stats.penDownMm) || 0 : 0; });
    self.plotDMetres = ko.pureComputed(function () { return metres(prog() * penTotal()); });
    self.plotDTotal = ko.pureComputed(function () { return "of " + metres(penTotal()); });
    var drawnN = ko.pureComputed(function () { var r = mineRun(); live(); return r && runPaths && r.offsets.length ? drawnCount(r, prog()) : 0; });
    self.plotHasMap = ko.pureComputed(function () { var r = mineRun(); live(); return !!(r && runPaths && r.offsets.length); });
    self.plotDrawnD = ko.pureComputed(function () { var n = drawnN(); return self.plotHasMap() && n ? runPaths.slice(0, n).join("") : ""; });
    var passNow = ko.pureComputed(function () {
        var r = mineRun(); if (!r || !r.passOf.length) return null;
        var n = drawnN(); return { now: r.passOf[Math.max(0, n - 1)], of: Math.max.apply(null, r.passOf) };
    });
    self.plotPassText = ko.pureComputed(function () { var p = passNow(); return p ? "pass " + p.now + " of " + p.of : ""; });
    self.plotPassShort = ko.pureComputed(function () { var p = passNow(); return p ? p.now + " / " + p.of : "—"; });
    self.plotDZ = ko.pureComputed(function () {
        var pos = k("gcode_move", "gcode_position", [0, 0, 0]) || [0, 0, 0], r = mineRun(), t = r ? r.touchZ : self.plotTouchZ();
        var z = Number(pos[2]) || 0;
        return zText(t !== null && t !== undefined ? z - t : z);
    });

    // Pause / Resume / Stop: the plugin sends PAUSE, RESUME or CANCEL_PRINT (plot-safe since Task 6) and refuses when no plot runs
    var ctl = ko.observable("");
    self.plotCtlOk = ko.pureComputed(function () { return self.plotRunning() && !ctl(); });
    function control(action, title) {
        if (!self.plotRunning() || ctl()) return;
        ctl(action);
        post("/" + action, {}).then(function () { ctl(""); }, function (x) { ctl(""); self.toast(title, "bad", dot(errText(x, "OctoPrint didn't answer"))); });
    }
    self.plotPauseClick = function () {
        if (self.plotPaused()) control("resume", "Couldn't resume the plot"); else control("pause", "Couldn't pause the plot");
    };
    self.plotStopClick = function () {
        if (!self.plotCtlOk()) return;
        self.confirm("Stop the plot?", "The pen lifts and parks off the plate. What is drawn so far is recorded in the history as stopped. This can't be undone.",
            "Stop", true, function () { control("stop", "Couldn't stop the plot"); });
    };

    /* ====================== the Printer screen while a plot runs (spec §5.3) ====================== */
    function runningId() { var m = /^plot\/(.+)-r(\d+)-(top|bottom|p\d+|s\d+)\.gcode$/.exec(psFile()); return m ? { id: m[1], rev: Number(m[2]), layer: m[3] } : null; }
    self.plotRunName = ko.pureComputed(function () {
        var r = run(), f = psFile();
        if (r && r.file === f) return r.name;
        var ri = runningId(); if (!ri) return f.replace(/^plot\//, "");
        var d = self.plotDesigns().filter(function (x) { return x.id === ri.id; })[0];
        return d ? d.name : ri.id;
    });
    self.plotRunPct = ko.pureComputed(function () { return Math.round(Math.max(0, Math.min(1, Number(k("virtual_sdcard", "progress", 0)) || 0)) * 100); });
    self.plotRunText = ko.pureComputed(function () {
        return (self.plotPaused() ? "Plot paused: " : "Plotting ") + "<b>" + esc(self.plotRunName()) + "</b>, " + self.plotRunPct() + " %";
    });
    self.plotRunOpen = function () {
        var r = run(), ri = runningId();
        if (r && r.file === psFile()) self.plotOpen(r.design, r.rev); else if (ri) self.plotOpen(ri.id, ri.rev);
    };

    /* ====================== a reload: pick the record up again ====================== */
    (function () {
        var raw = store(STORE), r = null;
        try { r = raw ? JSON.parse(raw) : null; } catch (e) { r = null; }
        // between pens or sheets the record has no file (the swap card waits for the next one): it is kept all the same
        if (!r || r.v !== 1 || !r.design || (!r.file && !(r.art && r.art.swap)) || !Array.isArray(r.offsets) || !Array.isArray(r.passOf)) { if (raw) persist(null); return; }
        r.owner = TAB;                                   // this tab records it from now on: written directly, persist() keeps
        try { store(STORE, JSON.stringify(r)); } catch (e) { /* no storage */ }   // other tabs' writes out (they see this owner)
        run(r); live({ prog: r.prog || 0, dur: r.dur || 0 });
        // a result that wasn't saved before the reload: asked again, never posted by itself (it may have reached the server)
        if (r.ending && r.res) { openRes(r); self.plotRes().err("This drawing isn't in the history yet, or its save didn't answer before the page reloaded. Check the Library's history; if it isn't there, press Save again."); }
    })();
};
