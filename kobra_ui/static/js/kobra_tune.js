/* Kobra UI: live tuning sliders (Tune view and the Printer screen's Tune card). Extends KobraUiViewModel via KobraTune(self, h).
   The knob table (ranges, steps, command templates) comes from the plugin's GET /tune/state. Commands are sent on slider
   release or step press only, never while dragging. */
window.KobraTune = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN;
    var PRINT_KEYS = ["speed", "flow", "zoff"];

    function decimals(x) { var s = String(x), i = s.indexOf("."); return i < 0 ? 0 : s.length - i - 1; }
    function round(v, d) { var f = Math.pow(10, d); return Math.round(v * f) / f; }
    // plain number for a command: no float noise, no trailing zeros, no exponent
    function plain(v) { var s = round(v, 6).toFixed(6).replace(/0+$/, "").replace(/\.$/, ""); return s === "-0" || s === "" ? "0" : s; }
    // shown number: at least the step's decimals, more when Klipper holds a finer value; real minus sign
    function shown(v, dec) {
        if (v === null || v === undefined || isNaN(v)) return "—";
        var s = plain(v), have = decimals(s);
        if (have < dec) s = Number(s).toFixed(dec);
        return s.replace(/^-/, "−");
    }
    function stepLabel(d) {
        var s = plain(Math.abs(d)).replace(/^0\./, ".");
        return (d < 0 ? "−" : "+") + s;
    }
    // the command a row sends, short: its first word, or the parameter name when an earlier row already shows that word
    function cmdNames(knobs) {
        var seen = {};
        return knobs.map(function (kn) {
            var words = kn.cmd.split(/\s+/), first = words[0], param = (words[1] || "").replace(/=.*$/, "");
            var name = seen[first] && param && param.indexOf("{") < 0 ? param : first;
            seen[first] = true; return name;
        });
    }

    self.tuneKnobs = ko.observableArray([]);
    self.tuneState = ko.observable({ file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });
    self.tuneLoaded = ko.observable(false);
    self.tuneError = ko.observable("");
    self.tuneBlock = ko.pureComputed(function () { return self.klipperReady() ? "" : "Klipper is " + self.klipperState(); });

    function settingsOf(section) { return (((self.kstat().configfile || {}).settings || {})[section]) || null; }

    function makeRow(kn, name) {
        var step = Math.min.apply(Math, kn.steps), dec = decimals(step);
        var r = {
            key: kn.key, label: kn.label, cmd: kn.cmd, min: kn.min, max: kn.max, steps: kn.steps, unit: kn.unit,
            cmdName: name, dec: dec, unitStep: step,
            dragging: ko.observable(false)
        };
        // Klipper's live value, in the row's units
        r.live = ko.pureComputed(function () {
            var o = self.kstat()[kn.live[0]], v = o ? o[kn.live[1]] : undefined;
            if (v !== undefined && v !== null && kn.index !== null && kn.index !== undefined) v = v[kn.index];
            if (v === undefined || v === null || isNaN(v)) return null;
            return round(Number(v) * (kn.scale || 1), 6);
        });
        r.config = ko.pureComputed(function () {
            if (kn.section) {
                var s = settingsOf(kn.section), v = s ? s[kn.option] : undefined;
                if (v !== undefined && v !== null && !isNaN(v)) return Number(v);
            }
            return kn.default === null || kn.default === undefined ? null : Number(kn.default);
        });
        r.value = ko.observable(r.live());
        r.live.subscribe(function (v) {
            if (!r.dragging()) r.value(v);
            if (zTarget !== null && v !== null && Math.abs(v - zTarget) < 1e-6) { zTarget = null; zOut = 0; }   // Klipper caught up
        });
        r.changed = ko.pureComputed(function () {
            var v = r.value(), c = r.config();
            return v !== null && c !== null && Math.abs(v - c) > step / 2;
        });
        function clamp(v) { return Math.min(kn.max, Math.max(kn.min, v)); }
        function frac(v) { return v === null ? 0 : (clamp(v) - kn.min) / (kn.max - kn.min); }
        r.frac = ko.pureComputed(function () { return frac(r.value()); });
        r.thumbStyle = ko.pureComputed(function () { return "translateX(" + (r.frac() * 100).toFixed(3) + "%)"; });
        r.fillStyle = ko.pureComputed(function () { return "scaleX(" + r.frac().toFixed(5) + ")"; });
        r.tickLeft = ko.pureComputed(function () { var c = r.config(); return c === null ? null : (frac(c) * 100).toFixed(3) + "%"; });
        r.tickLabel = ko.pureComputed(function () {
            var c = r.config(); if (c === null) return "";
            return shown(c, dec) + (kn.unit === "%" ? "%" : "") + (kn.section ? " cfg" : "");
        });
        r.valueText = ko.pureComputed(function () { var v = r.value(); return shown(v, dec) + (kn.unit === "%" && v !== null ? "%" : ""); });
        r.valueAria = ko.pureComputed(function () { return shown(r.value(), dec) + (kn.unit ? " " + kn.unit : ""); });
        r.title = kn.cmd.replace("{v}", "<value>").replace("{d}", "<change>");
        r.stepButtons = kn.steps.slice().sort(function (a, b) { return b - a; }).map(function (d) { return -d; })
            .concat(kn.steps.slice().sort(function (a, b) { return a - b; }))
            .map(function (d) { return { d: d, label: stepLabel(d), aria: (d < 0 ? "Lower " : "Raise ") + kn.label.toLowerCase() + " by " + plain(Math.abs(d)) + (kn.unit ? " " + kn.unit : "") }; });

        // z offset babysteps are relative: the change is measured from what Klipper will hold once the sent ones land
        var zTarget = null, zOut = 0;
        function expected() { return zTarget !== null ? zTarget : r.live(); }
        function base() {
            var v = kn.key === "zoff" ? expected() : r.value();
            if (v === null) v = r.config();
            return v === null ? kn.min : v;
        }
        r.send = function (v) {
            if (self.tuneBlock()) { r.value(r.live()); return; }
            v = round(clamp(v), 6);
            var text;
            if (kn.key === "zoff") {
                var from = expected(); if (from === null) from = 0;
                var d = round(v - from, 3);
                if (Math.abs(d) < 1e-9) { r.value(v); return; }
                text = kn.cmd.replace("{d}", plain(d)) + (self.homedZ() ? " MOVE=1" : "");
                zTarget = round(from + d, 6); zOut++;
                r.value(v);
                self.gcode(text, function (ok) {
                    zOut = Math.max(0, zOut - 1);
                    if (!ok && zTarget !== null) zTarget = round(zTarget - d, 6);
                    if (!zOut) zTarget = null;
                    if (!ok) r.value(r.live());
                });
                return;
            }
            text = kn.cmd.replace("{v}", plain(v));
            r.value(v);
            self.gcode(text, function (ok) { if (!ok && !r.dragging()) r.value(r.live()); });
        };
        r.stepBy = function (d) { r.send(base() + d); };
        r.step = r.stepBy;
        r.valueAt = function (fr) {
            var v = kn.min + Math.min(1, Math.max(0, fr)) * (kn.max - kn.min);
            return round(clamp(Math.round(v / step) * step), dec);
        };
        return r;
    }

    self.tunePrintRows = ko.pureComputed(function () {
        return self.tuneKnobs().filter(function (r) { return PRINT_KEYS.indexOf(r.key) >= 0; })
            .sort(function (a, b) { return PRINT_KEYS.indexOf(a.key) - PRINT_KEYS.indexOf(b.key); });
    });
    self.tuneCardVisible = ko.pureComputed(function () { return (self.isPrinting() || self.isPaused()) && self.tunePrintRows().length > 0; });
    self.tuneChangedCount = ko.pureComputed(function () { return self.tuneKnobs().filter(function (r) { return r.changed(); }).length; });
    self.tuneFinding = ko.pureComputed(function () {
        if (self.tuneError()) return h.esc(self.tuneError());
        if (!self.tuneLoaded()) return "Reading the tuning values…";
        if (self.tuneBlock()) return h.esc(self.tuneBlock()) + ". Sliders work again once it is ready.";
        var n = self.tuneChangedCount();
        if (!n) return "Every value matches printer.cfg.";
        return h.num(n) + (n === 1 ? " value differs" : " values differ") + " from printer.cfg. Live changes reset when Klipper restarts.";
    });
    self.tuneAside = ko.pureComputed(function () {
        if (self.isPaused()) return "Paused";
        if (self.isPrinting()) return self.layerTotal && self.layerTotal() > 0 ? "Printing · layer " + self.layerCurrent() + " of " + self.layerTotal() : "Printing";
        return "Applies right away";
    });

    self.loadTune = function () {
        return OctoPrint.get("plugin/" + PLUGIN + "/tune/state").done(function (r) {
            self.tuneError("");
            if (!self.tuneKnobs().length) { var names = cmdNames(r.knobs || []); self.tuneKnobs((r.knobs || []).map(function (kn, i) { return makeRow(kn, names[i]); })); }
            if (r.state) self.tuneState(r.state);
            self.tuneLoaded(true);
        }).fail(function (x) {
            self.tuneError(x.status === 403 ? "You need the Control permission to tune the printer." : "Couldn't read the tuning values. Reload the page to try again.");
        });
    };

    /* ------------------------------ slider input ------------------------------ */
    // pointer: the thumb follows 1:1 while dragging; the command goes out on release
    self.tuneDown = function (r, e) {
        var ev = e.originalEvent || e;
        if (self.tuneBlock() || (ev.button !== undefined && ev.button > 0)) return true;
        var track = e.currentTarget || ev.currentTarget, rect = track.getBoundingClientRect();
        function at(x) { return r.valueAt((x - rect.left) / rect.width); }
        try { track.setPointerCapture(ev.pointerId); } catch (err) { /* old browsers: listeners below still work while over the track */ }
        r.dragging(true); r.value(at(ev.clientX));
        function move(m) { rect = track.getBoundingClientRect(); r.value(at(m.clientX)); }
        function end(u) {
            track.removeEventListener("pointermove", move); track.removeEventListener("pointerup", end); track.removeEventListener("pointercancel", end);
            var v = r.value(); r.dragging(false);
            if (u.type === "pointercancel") { r.value(r.live()); return; }   // the browser took the gesture (scroll): send nothing
            r.send(v);
        }
        track.addEventListener("pointermove", move); track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end);
        ev.preventDefault();
        return false;
    };
    self.tuneKey = function (r, e) {
        if (self.tuneBlock()) return true;
        var big = Math.max.apply(Math, r.steps), d = { ArrowRight: r.unitStep, ArrowUp: r.unitStep, ArrowLeft: -r.unitStep, ArrowDown: -r.unitStep, PageUp: big, PageDown: -big }[e.key];
        if (d === undefined) return true;
        r.stepBy(d);
        return false;
    };
    self.tuneStep = function (r, b) { r.stepBy(b.d); };

    /* ------------------------------ wiring ------------------------------ */
    var baseMessage = self.onDataUpdaterPluginMessage;
    self.onDataUpdaterPluginMessage = function (plugin, data) {
        if (plugin === PLUGIN && data && data.tune) self.tuneState(data.tune);
        return baseMessage.apply(self, arguments);
    };
    var baseStartup = self.onStartupComplete;
    self.onStartupComplete = function () {
        var r = baseStartup ? baseStartup.apply(self, arguments) : undefined;
        self.loadTune();
        return r;
    };
    self.route.subscribe(function (rt) { if (rt === "tune" && (self.tuneError() || !self.tuneLoaded())) self.loadTune(); });
    self.tuneCardVisible.subscribe(h.schedulePack);
};
