/* Kobra UI: the printing hero (Printer screen while a print runs) and skeleton loading for every view
 * (spec: docs/superpowers/specs/2026-10-23-printing-hero-design.md).
 *
 * KobraHero.util: pure helpers, also loaded by Node for the unit tests.
 * KobraHero(self, h): extends KobraUiViewModel, like KobraTune.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else { root.KobraHero = api.mixin; root.KobraHero.util = api.util; }
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";
    var RING_R = 70, RING_C = 2 * Math.PI * RING_R;
    var SPARK_W = 300, SPARK_H = 56;
    var SHOW_AFTER = 150, GIVE_UP = 10000;   // ms: no skeleton for data that lands quickly; never one forever
    var RANGE_SECONDS = { "10m": 600, "1h": 3600 };

    function pad2(n) { return ("0" + n).slice(-2); }

    // stroke-dashoffset of the progress ring for 0-100
    function ringOffset(pct) {
        var p = Math.max(0, Math.min(100, Number(pct) || 0));
        return +(RING_C * (1 - p / 100)).toFixed(1);
    }

    // "14:52", or "tomorrow 01:10" when the print runs past midnight
    function finishText(nowMs, leftS) {
        if (leftS === null || leftS === undefined || isNaN(leftS)) return "—";
        var now = new Date(nowMs), end = new Date(nowMs + leftS * 1000);
        var clock = pad2(end.getHours()) + ":" + pad2(end.getMinutes());
        if (end.toDateString() === now.toDateString()) return clock;
        var next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        return (end.toDateString() === next.toDateString() ? "tomorrow " : end.getDate() + "/" + (end.getMonth() + 1) + " ") + clock;
    }

    // the header's status pill: {text, kind} where kind is "run" (pulses) or "warn"
    function pillText(s) {
        var at = s.total > 0 && s.layer > 0 ? " at layer " + s.layer : "";
        if (s.paused && s.m600) return { text: "Filament change" + at, kind: "warn" };
        if (s.paused) return { text: "Paused" + at, kind: "warn" };
        if (s.starting) return { text: "Starting: heating and probing", kind: "run" };
        if (s.total > 0 && s.layer > 0) return { text: "Printing layer " + s.layer + " of " + s.total, kind: "run" };
        return { text: "Printing " + Math.floor(Number(s.progress) || 0) + "%", kind: "run" };
    }

    // y scale for a sparkline: covers the values and the target, at least minSpan tall, with a little air
    function scale(vals, target, minSpan) {
        var lo = Infinity, hi = -Infinity;
        vals.forEach(function (v) { if (v !== null && v !== undefined) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
        if (target > 0) { lo = Math.min(lo, target); hi = Math.max(hi, target); }
        if (lo === Infinity) return null;
        if (hi - lo < minSpan) { var mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
        var air = (hi - lo) * 0.1;
        return { lo: lo - air, hi: hi + air };
    }

    // SVG path (viewBox 0 0 300 56) for values over times; a missing value or a jump in time breaks the line.
    // t0/t1: the window's start and end (seconds). Returns {d, target (y or null), lo, hi} or null without data.
    function spark(ts, vals, opts) {
        opts = opts || {};
        var sc = scale(vals, opts.target, opts.minSpan || 1);
        if (!sc || !ts.length) return null;
        var t1 = opts.t1 !== undefined ? opts.t1 : ts[ts.length - 1], t0 = opts.t0 !== undefined ? opts.t0 : ts[0];
        var span = Math.max(1e-6, t1 - t0), gap = opts.gap || Infinity;
        var x = function (t) { return ((t - t0) / span * SPARK_W).toFixed(1); };
        var y = function (v) { return ((sc.hi - v) / (sc.hi - sc.lo) * SPARK_H).toFixed(1); };
        var d = "", pen = false, prevT = null;
        for (var i = 0; i < ts.length; i++) {
            var v = vals[i];
            if (v === null || v === undefined || ts[i] < t0) { pen = false; continue; }
            if (prevT !== null && ts[i] - prevT > gap) pen = false;
            d += (pen ? "L" : "M") + x(ts[i]) + "," + y(v);
            pen = true; prevT = ts[i];
        }
        return { d: d, target: opts.target > 0 ? +y(opts.target) : null, lo: sc.lo, hi: sc.hi };
    }

    // what a loading area shows: "hidden" (nothing yet), "skeleton", "failed" or "ready"
    function readyPhase(sinceMs, nowMs, done, failed) {
        if (done) return "ready";
        if (failed || nowMs - sinceMs >= GIVE_UP) return "failed";
        return nowMs - sinceMs >= SHOW_AFTER ? "skeleton" : "hidden";
    }

    var util = { ringOffset: ringOffset, finishText: finishText, pillText: pillText, scale: scale, spark: spark, readyPhase: readyPhase,
                 RING_C: RING_C, SHOW_AFTER: SHOW_AFTER, GIVE_UP: GIVE_UP };

    function mixin(self, h) {
        var PLUGIN = h.PLUGIN, k = h.k, ko = window.ko;

        /* ====================== loading states ====================== */
        // one entry per data source; a source starts when its fetch starts and ends with ready() or fail()
        var sources = {};
        function source(name) {
            if (!sources[name]) sources[name] = { phase: ko.observable("hidden"), fresh: ko.observable(false), since: 0, done: false, failed: false, timers: [] };
            return sources[name];
        }
        function settle(s) { s.phase(readyPhase(s.since, Date.now(), s.done, s.failed)); }
        self.loadStart = function (name) {
            var s = source(name);
            if (s.done) return;                       // a refresh of loaded data never brings the skeleton back
            s.failed = false; s.since = Date.now();
            s.timers.forEach(clearTimeout);
            s.timers = [setTimeout(function () { settle(s); }, SHOW_AFTER), setTimeout(function () { settle(s); }, GIVE_UP)];
            settle(s);
        };
        self.loadDone = function (name) {
            var s = source(name), shown = s.phase() === "skeleton";
            s.done = true; s.timers.forEach(clearTimeout); settle(s);
            // content that replaces a visible skeleton fades in once (a class, so it doesn't replay on every route switch)
            if (shown) { s.fresh(true); setTimeout(function () { s.fresh(false); }, 400); }
        };
        self.fresh = function (name) { return source(name).fresh(); };
        self.loadFail = function (name) { var s = source(name); if (s.done) return; s.failed = true; s.timers.forEach(clearTimeout); settle(s); };
        self.skel = function (name) { return source(name).phase() === "skeleton"; };
        // nothing to show yet: hide empty-state messages too (no "No files" flash before the list arrives)
        self.loading = function (name) { var p = source(name).phase(); return p === "hidden" || p === "skeleton"; };
        self.loadFailed = function (name) { return source(name).phase() === "failed"; };
        self.loadRetry = function (name) {
            var s = source(name); s.done = false; self.loadStart(name);
            ({ files: self.loadFiles, macros: self.loadDeck, plot: self.plotLoad, klipper: self.loadKlipper, temps: self.loadTemps, tune: self.loadTune, rules: self.rulesLoad })[name]();
        };
        self.skelRows = function (n) { var a = []; for (var i = 0; i < n; i++) a.push(i); return a; };

        // wrap the existing loaders so every fetch reports in (jQuery deferreds and promises; ok() can veto a success)
        function track(name, fnName, ok) {
            var orig = self[fnName];
            if (typeof orig !== "function") return;
            self[fnName] = function () {
                self.loadStart(name);
                var r = orig.apply(self, arguments);
                var good = function () { if (!ok || ok()) self.loadDone(name); else self.loadFail(name); }, bad = function () { self.loadFail(name); };
                if (r && typeof r.done === "function") r.done(good).fail(bad);
                else if (r && typeof r.then === "function") r.then(good, bad);
                return r;
            };
        }
        track("files", "loadFiles");
        track("macros", "loadDeck");
        track("plot", "plotLoad");
        track("tune", "loadTune");
        // the rules module answers a failed load with a toast and an empty list: a drawn list is the success signal
        track("rules", "rulesLoad", function () { return !!document.querySelector("#kui-rules-list .kr-new"); });
        if (self.tuneLoaded) self.tuneLoaded.subscribe(function (v) { if (v) self.loadDone("tune"); });
        if (self.deckLoaded) self.deckLoaded.subscribe(function (v) { if (v) self.loadDone("macros"); });
        if (self.plotLoaded) self.plotLoaded.subscribe(function (v) { if (v) self.loadDone("plot"); });
        if (self.edLoaded) self.edLoaded.subscribe(function (v) { if (v) self.loadDone("editor"); });
        if (self.loadEditor) { var le = self.loadEditor; self.loadEditor = function () { source("editor").done = false; self.loadStart("editor"); return le.apply(self, arguments); }; }
        // Klipper status: ready once OctoPrint's state and the plugin's Klipper snapshot have both arrived (offline counts)
        var gotFlags = false, gotKlipper = false;
        function statusCheck() { if (gotFlags && gotKlipper) self.loadDone("status"); }
        var fcd = self.fromCurrentData;
        self.fromCurrentData = function (data) { fcd(data); if (data && data.state) { gotFlags = true; statusCheck(); } };
        self.fromHistoryData = self.fromCurrentData;
        var ak = self.applyKlipper;
        self.applyKlipper = function (p) { ak(p); if (p) { gotKlipper = true; statusCheck(); } };
        // the Klipper screen: messages and config files come with the plugin's GET
        self.loadKlipper = function () {
            self.loadStart("klipper");
            return OctoPrint.simpleApiGet(PLUGIN).done(function (r) {
                self.applyKlipper(r.klipper); self.addConsole(r.console || []); self.configFiles(r.configs || []); self.hostLoad(r.load);
                self.loadDone("klipper");
            }).fail(function () { self.loadFail("klipper"); });
        };
        var osc = self.onStartupComplete;
        self.onStartupComplete = function () {
            self.loadStart("status"); self.loadStart("klipper");
            osc.apply(self, arguments);
        };
        self.configFiles.subscribe(function () { self.loadDone("klipper"); });

        /* ====================== the hero ============================ */
        self.hero = ko.pureComputed(function () { return (self.isPrinting() || self.isPaused()) && !self.plotRunning(); });
        self.hero.subscribe(function (on) { if (on) self.loadTemps(); h.schedulePack(); });
        self.heroPill = ko.pureComputed(function () {
            return pillText({ paused: self.isPaused(), m600: self.kPaused() && self.pauseReason() === "m600", layer: self.layerCurrent(),
                              total: self.layerTotal(), progress: self.progress(), starting: self.heroStarting() });
        });
        // a tracked file before its first layer: START_PRINT is heating, homing and probing
        self.heroStarting = ko.pureComputed(function () { return self.isPrinting() && self.layerTracking() && !(self.kLayerTotal() > 0); });
        self.heroFinish = ko.pureComputed(function () { return finishText(self.now(), self.timeLeft()); });
        self.heroRing = ko.pureComputed(function () { return ringOffset(self.progress()); });
        self.heroRingC = +RING_C.toFixed(1);
        self.heroPct = ko.pureComputed(function () { return Math.floor(self.progress() || 0) + "%"; });
        self.heroFilament = ko.pureComputed(function () {
            var mm = Number(k("print_stats", "filament_used", 0)) || 0;
            return mm >= 1000 ? (mm / 1000).toFixed(1) : (mm / 1000).toFixed(2);
        });
        self.heroSpeed = ko.pureComputed(function () { return Math.round((Number(k("gcode_move", "speed_factor", 1)) || 1) * 100); });
        self.heroLeft = ko.pureComputed(function () { return self.fmtDur(self.timeLeft()); });
        self.heroElapsed = ko.pureComputed(function () { return self.fmtDur(self.printTime()); });
        // the bar under the views counts in seconds: run on from OctoPrint's last push until the next one (not while paused)
        var timesAt = Date.now();
        self.printTime.subscribe(function () { timesAt = Date.now(); });
        function sinceTimes() { return self.isPrinting() && !self.isPaused() ? Math.max(0, Math.floor((self.now() - timesAt) / 1000)) : 0; }
        self.heroElapsedS = ko.pureComputed(function () { var t = self.printTime(); return t === null || t === undefined ? "—" : self.fmtDurS(t + sinceTimes()); });
        self.heroLeftS = ko.pureComputed(function () { var t = self.timeLeft(); return t === null || t === undefined ? "—" : self.fmtDurS(Math.max(0, t - sinceTimes())); });

        // webcam tools
        self.camSnapshot = function () {
            var a = document.createElement("a"), d = new Date();
            a.href = BASEURL + "plugin/" + PLUGIN + "/snapshot?t=" + d.getTime();
            a.download = "kobra-" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds()) + ".jpg";
            document.body.appendChild(a); a.click(); a.remove();
        };
        self.camFullscreen = function () {
            var el = document.getElementById("kui-v-webcam");
            if (document.fullscreenElement) document.exitFullscreen();
            else if (el && el.requestFullscreen) el.requestFullscreen().catch(function () { self.toast("This browser won't show the camera full screen.", "bad"); });
        };

        /* ====================== temperature history ================= */
        var tdata = { t: [], n: [], nt: [], b: [], bt: [], cpu: [], load: [], rtx: [] }, FIELDS = Object.keys(tdata);
        self.tempsRange = ko.observable(h.store("tempsRange") || "10m");
        self.tempsRanges = [{ k: "10m", l: "10 min" }, { k: "1h", l: "1 h" }, { k: "print", l: "This print" }];
        self.tempsVer = ko.observable(0);
        self.tempsRange.subscribe(function (v) { h.store("tempsRange", v); self.loadTemps(); });
        var tempsSeq = 0;
        self.loadTemps = function () {
            var seq = ++tempsSeq, rng = self.tempsRange();
            self.loadStart("temps");
            return OctoPrint.get("plugin/" + PLUGIN + "/temps?range=" + rng).done(function (r) {
                if (seq !== tempsSeq) return;
                FIELDS.forEach(function (f) { tdata[f] = (r.series && r.series[f]) || []; });
                self.loadDone("temps"); self.tempsVer(self.tempsVer() + 1);
            }).fail(function () { if (seq === tempsSeq) self.loadFail("temps"); });
        };
        self.tempsPush = function (smp) {
            if (!smp || !self.hero()) return;
            var rng = self.tempsRange(), span = RANGE_SECONDS[rng];
            FIELDS.forEach(function (f) { tdata[f].push(smp[f] === undefined ? null : smp[f]); });
            if (span) {
                var cut = 0; while (cut < tdata.t.length && tdata.t[cut] <= smp.t - span) cut++;
                if (cut) FIELDS.forEach(function (f) { tdata[f].splice(0, cut); });
            }
            if (self.route() === "printer") self.tempsVer(self.tempsVer() + 1);
        };
        self.route.subscribe(function (r) { if (r === "printer" && self.hero()) self.tempsVer(self.tempsVer() + 1); });
        function last(f) { for (var i = tdata[f].length - 1; i >= 0; i--) if (tdata[f][i] !== null) return tdata[f][i]; return null; }
        function tile(field, target, minSpan, unit, label) {
            return ko.pureComputed(function () {
                self.tempsVer();
                var rng = self.tempsRange(), ts = tdata.t, now = ts.length ? ts[ts.length - 1] : 0;
                var span = RANGE_SECONDS[rng], t0 = span ? now - span : (ts[0] || 0);
                var tgt = target ? (last(target) || 0) : 0;
                var sp = spark(ts, tdata[field], { t0: t0, t1: now, target: tgt, minSpan: minSpan, gap: 20 * (span ? span / 600 : Math.max(1, (now - t0) / 600)) });
                var when = rng === "10m" ? "over the last 10 minutes" : (rng === "1h" ? "over the last hour" : "since the print started");
                var vals = tdata[field].filter(function (v) { return v !== null; });
                var lo = vals.length ? Math.min.apply(null, vals) : null, hi = vals.length ? Math.max.apply(null, vals) : null;
                var dec = unit === "°C" ? 0 : 1;
                return {
                    d: sp ? sp.d : "", target: sp ? sp.target : null,
                    top: sp ? sp.hi.toFixed(dec) : "", bottom: sp ? Math.max(0, sp.lo).toFixed(dec) : "",
                    from: rng === "10m" ? "−10 min" : (rng === "1h" ? "−1 h" : "start"),
                    aria: vals.length ? label + " between " + lo.toFixed(dec) + " and " + hi.toFixed(dec) + (unit ? " " + unit : "") + " " + when : "No " + label.toLowerCase() + " readings yet"
                };
            });
        }
        // at least 10 degrees tall: a heater holding within a degree (the PID's normal wobble, the part fan switching)
        // reads as steady, and a sag or a slow heat-up still shows
        self.sparkNozzle = tile("n", "nt", 10, "°C", "Nozzle");
        self.sparkBed = tile("b", "bt", 10, "°C", "Bed");
        self.sparkLoad = tile("load", null, 0.5, "", "Host load");
        self.hostCpu = ko.pureComputed(function () { self.tempsVer(); var v = last("cpu"); return v === null ? "—" : Math.round(v); });
        self.hostLoadNow = ko.pureComputed(function () { self.tempsVer(); var v = last("load"); return v === null ? "—" : v.toFixed(1); });
        self.hostResent = ko.pureComputed(function () {
            self.tempsVer();
            var n = tdata.rtx.reduce(function (a, v) { return a + (v || 0); }, 0);
            return n ? n + " B resent" : "no resends";
        });
    }

    return { util: util, mixin: mixin };
});
