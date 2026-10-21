/* Kobra UI: calibration wizards (Tune view). Extends KobraUiViewModel via KobraWizards(self, h).
   The frame runs any registered wizard: self.wizRegister(id, {title, steps, cleanup, ...}); see the contract below.
   Heating is never blocking (M104/M140, the page waits for the temperature), so Cancel is never stuck behind an M109.
   While a wizard is open the plugin is told so every 60 s (POST /tune/wizard), which keeps the restart queue from
   restarting Klipper under it; the flag lapses on its own 10 minutes after a closed tab's last call. */
window.KobraWizards = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, STORE = "kobra_ui.wizard", BEAT_MS = 60000;
    var EASE_OUT = "cubic-bezier(.2,.8,.2,1)";
    function reduced() { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    function anim(el, frames, ms, extra) {
        if (!el || !el.animate) return null;
        if (reduced()) { frames = [{ opacity: frames[0].opacity === undefined ? .4 : frames[0].opacity }, { opacity: 1 }]; ms = Math.min(ms, 80); }
        return el.animate(frames, $.extend({ duration: ms, easing: EASE_OUT }, extra || {}));
    }
    function val(x, data) { return typeof x === "function" ? x(data) : x; }
    function deg(v) { return Math.round(Number(v) || 0) + " °C"; }

    /* ------------------------------ registry ------------------------------
       self.wizRegister(id, def), def = {
         title: string,                       // "Z offset (paper test)"
         icon?, sub?: string,                 // Calibrate list: Font Awesome class and one-line summary
         init?(): data,                       // fresh data object when Start is pressed (before the first confirm)
         steps: [{
           key: string, title: string,
           text: string | function(data),     // what happens on this step, plain sentences
           physical?: string | function(data),// the step heats / homes / moves: its button opens self.confirm(ask, physical, act)
           ask?: string,                      // confirm title (default: title + "?")
           act?: string,                      // primary button (default "Start" for physical steps, "Next", "Done" on the last)
           run?(data, done),                  // does the step's work; done(ok, message) when finished. done(true, {fallback: true})
                                              // means "sent through OctoPrint, outcome unknown" (self.gcode's fallback)
           ready?(data) -> bool,              // the step waits (phase "wait") until true, then moves on by itself
           valid?(data) -> bool,              // primary button enabled only while true (input steps)
           status?(data) -> string,           // live line under the step (temperatures, progress)
           lost?(data) -> string | null,      // checked in the "idle" and "wait" phases: the printer dropped the step's state
                                              // (probe aborted, heaters off): message shown, wizard stops
           lostTitle?: string,                // heading for that message (default: def.lostTitle, then "Stopped")
           view?: string,                     // extra markup: the template "kui-wiz-<view>" rendered with $root
           cancelLabel?: string               // the Cancel button's text on this step (default "Cancel")
         }],
         cleanup: string | function(data, ctx) // G-code Cancel / Abort sends. ctx: null; {late: true, step: key} when a
                                               // step's run finishes after the wizard was closed (only while no wizard is open);
                                               // {unconfirmed: true, step: key} when the current step's run went out through the
                                               // OctoPrint fallback (it may still be running). Never sent while a print runs.
         lostTitle?: string                    // heading shown when a step reports lost
       }
       Phases: "armed" (physical step, waiting for its button), "wait" (waiting for ready), "busy" (run in flight),
       "idle" (the user acts), "lost", "resume" (restored after a reload: Continue / Abort and cool down).
       A print starting (or running) closes the wizard without sending any cleanup: the heaters belong to the print then.
       Each wizard run has a random token; the plugin's wizard flag is held per token, so one tab finishing doesn't
       release another tab's flag. */
    var REG = {};
    var CATALOG = [
        { id: "zoffset", icon: "fa-ruler-vertical", title: "Z offset (paper test)", sub: "Heat, home, probe, then lower the nozzle onto a sheet of paper" },
        { id: "pid", icon: "fa-wave-square", title: "PID hotend and bed", sub: "Live graph while tuning, compare with the old values" },
        { id: "rotation", icon: "fa-ruler", title: "Extruder rotation distance", sub: "Mark 120 mm, extrude 100, measure what's left" }
    ];
    var regTick = ko.observable(0);
    self.wizRegister = function (id, def) { REG[id] = def; regTick(regTick() + 1); };
    self.wizList = ko.pureComputed(function () {
        regTick();
        var ids = CATALOG.map(function (c) { return c.id; });
        Object.keys(REG).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
        return ids.map(function (id) {
            var c = CATALOG.filter(function (x) { return x.id === id; })[0] || {}, d = REG[id] || {};
            return { id: id, icon: d.icon || c.icon || "fa-wand-magic-sparkles", title: d.title || c.title || id, sub: d.sub || c.sub || "", ready: !!REG[id] };
        });
    });

    /* ------------------------------ state ------------------------------ */
    self.wiz = ko.observable(null);          // {id, step, data, phase}
    self.wizError = ko.observable("");
    var gen = 0, opening = false, lostMsg = "", openedAt = 0, unconfirmed = null;
    var printing = ko.pureComputed(function () { return self.isPrinting() || self.isPaused(); });
    function newToken() { return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
    function cur() { var w = self.wiz(); return w && REG[w.id] ? { w: w, def: REG[w.id], st: REG[w.id].steps[w.step] } : null; }
    function setWiz(patch) { var w = self.wiz(); if (w) self.wiz($.extend({}, w, patch)); }
    function entryPhase(st) { return st.physical ? "armed" : (!st.run && st.ready ? "wait" : "idle"); }
    function cleanupFor(def, data, ctx) { return val(typeof def.cleanup === "function" ? def.cleanup(data, ctx) : def.cleanup, data) || ""; }

    function persist() {
        var w = self.wiz();
        try {
            if (w) sessionStorage.setItem(STORE, JSON.stringify({ id: w.id, step: w.step, data: w.data, phase: w.phase, token: w.token }));
            else sessionStorage.removeItem(STORE);
        } catch (e) { /* private mode: the wizard still works, it just can't be resumed after a reload */ }
    }
    self.wiz.subscribe(persist);

    // the plugin's wizard-active flag: on open, every 60 s while open, off on close
    var beatTimer = null;
    function beat(active, token) { return OctoPrint.postJson("plugin/" + PLUGIN + "/tune/wizard", { active: active, token: token }); }
    function startBeat() {
        clearInterval(beatTimer);
        beatTimer = setInterval(function () { var w = self.wiz(); if (w) beat(true, w.token); else clearInterval(beatTimer); }, BEAT_MS);
    }
    function close() {
        var w = self.wiz();
        gen++; clearInterval(beatTimer); beatTimer = null; unconfirmed = null;
        self.wiz(null); self.wizError(""); lostMsg = "";
        if (w) beat(false, w.token);
    }
    // a print owns the heaters: close without sending anything and say so
    function closeLeavingHeaters(why) { if (!self.wiz()) return; close(); self.toast("Calibration closed", "info", why); }
    printing.subscribe(function (p) { if (p && self.wiz()) closeLeavingHeaters("A print started, so the heaters were left alone."); });

    function blockReason() {
        if (self.canMachine()) return "";
        if (!self.isConnected()) return "The printer isn't connected. Calibrations start once it is.";
        if (!self.klipperReady()) return "Klipper is " + self.klipperState() + ". Calibrations start once it is ready.";
        if (self.isPrinting()) return "Not while a print is running. Calibrations start once the printer is idle.";
        if (self.isPaused()) return "Not while a print is paused. Calibrations start once the printer is idle.";
        return "The printer is busy.";
    }
    self.wizBlock = ko.pureComputed(function () { return self.wiz() ? "" : blockReason(); });   // Calibrate list
    self.wizHold = ko.pureComputed(function () { var w = self.wiz(); return w && w.phase !== "lost" ? blockReason() : ""; });   // step card
    self.wizCanStart = ko.pureComputed(function () { return !self.wiz() && self.canMachine(); });

    /* ------------------------------ flow ------------------------------ */
    function slideIn() {
        var el = document.querySelector("#kui-wiz .wizstep");
        anim(el, [{ opacity: 0, transform: "translateX(32px)" }, { opacity: 1, transform: "none" }], 220);
    }
    var stepKey = ko.pureComputed(function () { var w = self.wiz(); return w ? w.id + ":" + w.step + ":" + gen : ""; });
    stepKey.subscribe(function (k) { if (k) slideIn(); });

    self.wizStart = function (id) {
        var def = REG[id];
        if (!def || self.wiz() || opening || !self.canMachine()) return;
        var data = def.init ? def.init() : {}, first = def.steps[0];
        if (first.physical) self.confirm(first.ask || first.title + "?", val(first.physical, data), first.act || "Start", false, function () { open(id, data, true); });
        else open(id, data, false);
    };
    function open(id, data, runFirst) {
        if (self.wiz() || opening || !self.canMachine()) return;
        opening = true;
        var token = newToken();
        beat(true, token).done(function () {
            opening = false;
            if (self.wiz()) return;
            if (!self.canMachine()) { beat(false, token); return; }   // a print started while the request was out
            gen++; self.wizError(""); lostMsg = ""; openedAt = Date.now(); unconfirmed = null;
            var st = REG[id].steps[0];
            self.wiz({ id: id, step: 0, data: data, phase: entryPhase(st), token: token });
            startBeat();
            // the step card is the first thing on the Tune screen: bring it into view (the Start button may be far below on a phone)
            setTimeout(function () { var m = document.getElementById("kui-main"); if (m && m.scrollTo && self.route() === "tune") m.scrollTo({ top: 0, behavior: reduced() ? "auto" : "smooth" }); }, 30);
            if (runFirst) execRun();
        }).fail(function (x) {
            opening = false;
            self.toast("Couldn't start the calibration", "bad", x && x.status === 403 ? "You need the Control permission to calibrate the printer." : "No answer from OctoPrint. Try again.");
        });
    }
    function execRun() {
        var c = cur(); if (!c) return;
        var g = gen, idx = c.w.step, st = c.st, def = c.def, data = c.w.data;
        self.wizError("");
        setWiz({ phase: st.ready ? "wait" : "busy" });
        st.run(data, function (ok, info) {
            var fb = !!(info && typeof info === "object" && info.fallback), msg = typeof info === "string" ? info : "";
            if (g !== gen) {   // the wizard was closed while this ran: undo what the run left behind (never during a print)
                if (ok && !fb && !self.wiz() && !printing()) { var cmd = cleanupFor(def, data, { late: true, step: st.key }); if (cmd) self.gcode(cmd, null, null); }
                return;
            }
            var now = self.wiz(); if (!now || now.step !== idx) return;
            if (fb) unconfirmed = { gen: g, step: idx };
            if (!ok) { setWiz({ phase: st.physical ? "armed" : "idle" }); self.wizError(msg || "That didn't go through (Klipper said why in the message above). Try again or cancel."); return; }
            if (!st.ready) advance();
        });
        persist();   // the run may have noted things in data (send time)
    }
    function advance() {
        var c = cur(); if (!c) return;
        var next = c.w.step + 1;
        if (next >= c.def.steps.length) { close(); return; }
        self.wizError("");
        unconfirmed = null;
        self.wiz($.extend({}, c.w, { step: next, phase: entryPhase(c.def.steps[next]) }));
    }
    // a waiting step moves on by itself once its condition holds (temperature reached, probe open)
    var readyNow = ko.pureComputed(function () {
        var c = cur(); if (!c || c.w.phase !== "wait" || !c.st.ready) return false;
        return !!c.st.ready(c.w.data);
    });
    readyNow.subscribe(function (r) { if (r) advance(); });
    // the printer dropped what the step needs (probe aborted by the 10 minute timeout, Klipper restarted)
    var lostNow = ko.pureComputed(function () {
        var c = cur(); if (!c || !c.st.lost || ["idle", "wait"].indexOf(c.w.phase) < 0) return null;
        return c.st.lost(c.w.data) || null;
    });
    lostNow.subscribe(function (m) { if (m) { lostMsg = m; self.wizError(""); setWiz({ phase: "lost" }); } });

    self.wizNext = function () {
        var c = cur(); if (!c) return;
        var ph = c.w.phase, st = c.st, g = gen, idx = c.w.step;
        if (ph === "lost") { self.wizCancel(); return; }
        if (ph === "armed") {
            if (!self.canMachine()) return;
            self.confirm(st.ask || st.title + "?", val(st.physical, c.w.data), st.act || "Start", false, function () {
                var n = self.wiz(); if (g === gen && n && n.step === idx && n.phase === "armed") execRun();
            });
            return;
        }
        if (ph !== "idle") return;
        if (st.valid && !st.valid(c.w.data)) return;
        if (st.run && !self.canMachine()) return;
        if (st.run) execRun(); else advance();
    };
    self.wizCancel = function () {
        var c = cur(); if (!c) return;
        if (printing()) { closeLeavingHeaters("A print is running, so the heaters were left alone."); return; }
        if (c.w.phase === "busy") return;
        var u = unconfirmed && unconfirmed.gen === gen && unconfirmed.step === c.w.step;
        var cmd = cleanupFor(c.def, c.w.data, u ? { unconfirmed: true, step: c.st.key } : null);
        if (cmd) self.gcode(cmd, null, null);
        close();
    };
    self.wizContinue = function () {
        var c = cur(); if (!c || c.w.phase !== "resume" || !self.canMachine()) return;
        // a physical step is offered again (its command may not have reached the printer); if its result is already there, move on
        if (c.st.physical && c.st.ready && c.st.ready(c.w.data)) { setWiz({ phase: "wait" }); return; }
        setWiz({ phase: entryPhase(c.st) });
    };

    /* ------------------------------ card ------------------------------ */
    self.wizPhase = ko.pureComputed(function () { var w = self.wiz(); return w ? w.phase : ""; });
    self.wizTitle = ko.pureComputed(function () { var c = cur(); return c ? c.def.title : ""; });
    self.wizOf = ko.pureComputed(function () { var c = cur(); return c ? "Step " + (c.w.step + 1) + " of " + c.def.steps.length : ""; });
    self.wizBars = ko.pureComputed(function () {
        var c = cur(); if (!c) return [];
        return c.def.steps.map(function (s, i) { return i < c.w.step ? "done" : i === c.w.step ? "now" : ""; });
    });
    self.wizStepTitle = ko.pureComputed(function () {
        var c = cur(); if (!c) return "";
        if (c.w.phase === "resume") return "Continue where you left off?";
        if (c.w.phase === "lost") return c.st.lostTitle || c.def.lostTitle || "Stopped";
        return val(c.st.title, c.w.data);
    });
    self.wizText = ko.pureComputed(function () {
        var c = cur(); if (!c) return "";
        if (c.w.phase === "resume") return "The page reloaded during “" + val(c.st.title, c.w.data) + "”. Continue from that step, or abort: the printer stops what the calibration started and the heaters go off.";
        if (c.w.phase === "lost") { var m = c.st.lost ? c.st.lost(c.w.data) : null; return m || lostMsg; }
        return val(c.st.text, c.w.data) || "";
    });
    self.wizViewName = ko.pureComputed(function () {
        var c = cur(); return c && ["armed", "wait", "busy", "idle"].indexOf(c.w.phase) >= 0 && c.st.view ? c.st.view : "";
    });
    self.wizStatus = ko.pureComputed(function () {
        var c = cur(); return c && ["wait", "busy", "idle"].indexOf(c.w.phase) >= 0 && c.st.status ? c.st.status(c.w.data) || "" : "";
    });
    self.wizNextLabel = ko.pureComputed(function () {
        var c = cur(); if (!c) return "";
        var last = c.w.step === c.def.steps.length - 1;
        switch (c.w.phase) {
            case "lost": return "Close and cool down";
            case "armed": return (c.st.act || "Start") + "…";
            case "wait": return c.st.waitLabel || "Waiting…";
            default: return c.st.act || (last ? "Done" : "Next");
        }
    });
    self.wizNextIcon = ko.pureComputed(function () {
        var p = self.wizPhase();
        return p === "wait" ? "fa-hourglass-half" : p === "lost" ? "fa-snowflake" : "fa-check";
    });
    self.wizNextEnabled = ko.pureComputed(function () {
        var c = cur(); if (!c) return false;
        var p = c.w.phase;
        if (p === "lost") return true;
        if (p === "armed") return self.canMachine();
        if (p !== "idle") return false;
        if (c.st.run && !self.canMachine()) return false;
        return !c.st.valid || !!c.st.valid(c.w.data);
    });
    self.wizCancelShown = ko.pureComputed(function () {
        var c = cur(); return !!c && c.w.phase !== "lost" && c.w.step < c.def.steps.length - 1;
    });
    self.wizCancelLabel = ko.pureComputed(function () { var c = cur(); return (c && c.st.cancelLabel) || "Cancel"; });

    // heater rows for any heating step: data.nozzle / data.bed are the targets the wizard set
    function heatRow(label, actual, key) {
        return {
            label: label,
            frac: ko.pureComputed(function () { var w = self.wiz(), t = w && w.data ? Number(w.data[key]) : 0; return t > 0 ? Math.max(0, Math.min(1, actual() / t)).toFixed(4) : "0"; }),
            text: ko.pureComputed(function () { var w = self.wiz(), t = w && w.data ? w.data[key] : null; return deg(actual()).replace(" °C", "") + " / " + deg(t); })
        };
    }
    self.wizHeat = [heatRow("Nozzle", self.toolActual, "nozzle"), heatRow("Bed", self.bedActual, "bed")];

    /* ------------------------------ Z offset (paper test) ------------------------------ */
    function mp() { return self.kstat().manual_probe || null; }
    function probeActive() { var m = mp(); return !!(m && m.is_active); }
    function near(actual, target) { return Math.abs(Number(actual) - Number(target)) <= 2; }
    // a "Paper test …" error pushed by the plugin; only one that arrived during this wizard run counts
    var probeErr = ko.observable(null);
    var baseMsg = self.onDataUpdaterPluginMessage;
    self.onDataUpdaterPluginMessage = function (plugin, data) {
        if (plugin === PLUGIN && data && data.tune && /^Paper test/.test(String(data.tune.error || ""))) probeErr({ text: String(data.tune.error), at: Date.now() });
        return baseMsg.apply(self, arguments);
    };
    function heatText(d) { return "Nozzle " + deg(self.toolActual()).replace(" °C", "") + " / " + deg(d.nozzle) + " · bed " + deg(self.bedActual()).replace(" °C", "") + " / " + deg(d.bed); }

    var zLive = ko.pureComputed(function () { var m = mp(); return m && m.is_active && m.z_position !== null && m.z_position !== undefined && !isNaN(m.z_position) ? Number(m.z_position) : null; });
    self.wizZShown = ko.observable(zLive());
    var zRaf = null;
    zLive.subscribe(function (to) {   // the reading counts to its new value in 180 ms
        if (zRaf) cancelAnimationFrame(zRaf); zRaf = null;
        var from = self.wizZShown();
        if (to === null || from === null || reduced() || !window.requestAnimationFrame) { self.wizZShown(to); return; }
        var t0 = null;
        function frame(now) {
            if (t0 === null) t0 = now;
            var k = Math.min(1, (now - t0) / 180), e = 1 - Math.pow(1 - k, 3);
            self.wizZShown(k >= 1 ? to : from + (to - from) * e);
            zRaf = k < 1 ? requestAnimationFrame(frame) : null;
        }
        zRaf = requestAnimationFrame(frame);
    });
    self.wizZText = ko.pureComputed(function () { var v = self.wizZShown(); return v === null ? "—" : v.toFixed(3).replace(/^-/, "−"); });
    // the picture: the nozzle tip sits on the paper at 0.1 mm and rises 28 units per mm above that (capped)
    self.wizZNozzle = ko.pureComputed(function () {
        var z = zLive(), gap = z === null ? 40 : Math.max(0, Math.min(2, z - 0.1)) * 28;
        return "translate(180px, " + (100 - gap).toFixed(2) + "px)";
    });
    self.wizZCan = ko.pureComputed(function () { return self.wizPhase() === "idle" && probeActive() && self.klipperReady(); });
    self.wizZNudge = function (d) {
        if (!self.wizZCan()) return;
        self.gcode("TESTZ Z=" + d, null, null);
    };

    self.wizRegister("zoffset", {
        title: "Z offset (paper test)",
        lostTitle: "Paper test aborted",
        init: function () {
            var st = self.kstat(), vars = ((st.save_variables || {}).variables) || {};
            var ps = (((st.configfile || {}).settings || {})["gcode_macro _printer_settings"]) || {};
            var bed = parseFloat(vars.mesh_bed_temp), noz = parseFloat(ps.variable_probe_nozzle_temp);
            return { bed: bed > 0 ? bed : 60, nozzle: noz > 0 ? noz : 150 };
        },
        cleanup: function (d, ctx) {
            return probeActive() || (ctx && (ctx.late || ctx.unconfirmed) && ctx.step === "probe") ? "ABORT\nTURN_OFF_HEATERS" : "TURN_OFF_HEATERS";
        },
        steps: [
            {
                key: "heat", title: "Heat up", act: "Heat up", ask: "Heat up for the paper test?", view: "heat", waitLabel: "Heating…",
                text: function (d) { return "The bed heats to " + deg(d.bed) + " and the nozzle to " + deg(d.nozzle) + ": the gap is measured as it is when printing, without the nozzle oozing onto the paper."; },
                physical: function (d) { return "Heats the bed to " + deg(d.bed) + " and the nozzle to " + deg(d.nozzle) + ". Cancel turns both off again."; },
                run: function (d, done) { d.sentAt = Date.now(); self.gcode("M140 S" + d.bed + "\nM104 S" + d.nozzle, done, null); },
                ready: function (d) { return near(self.toolActual(), d.nozzle) && near(self.bedActual(), d.bed); },
                lostTitle: "Heating stopped",
                // targets cleared or changed elsewhere (FIRMWARE_RESTART, a console command); 10 s grace for OctoPrint to report them
                lost: function (d) {
                    self.toolActual(); self.bedActual(); self.now();   // re-check as temperatures arrive
                    if (!d.sentAt || Date.now() - d.sentAt < 10000) return null;
                    if (near(self.toolTarget(), d.nozzle) && near(self.bedTarget(), d.bed)) return null;
                    return "The heater targets were turned off or changed outside this calibration (a Klipper restart, or a command from somewhere else). Nothing was saved.";
                },
                status: function (d) { return "Waiting until both are within 2 °C of target. " + heatText(d) + "."; }
            },
            {
                key: "probe", title: "Home and probe", act: "Home and probe", ask: "Home and probe?", waitLabel: "Probing…",
                text: "The printer homes, probes the middle of the bed and stops with the nozzle just above it. Have a sheet of plain printer paper ready.",
                physical: "Homes all axes, then probes the middle of the bed and holds the nozzle just above it (G28, PROBE_CALIBRATE). Keep your hands and the paper clear until it stops.",
                run: function (d, done) { self.gcode("G28\nPROBE_CALIBRATE", done, null); },
                ready: function () { return probeActive(); },
                status: function () { return "Homing and probing. This takes about a minute."; }
            },
            {
                key: "paper", title: "Paper test", act: "Feels right", view: "zpaper",
                text: "Slide the paper under the nozzle and move it back and forth. Lower the nozzle until the paper just drags, then press Feels right.",
                run: function (d, done) {
                    function heatersOff() { if (!printing()) self.gcode("TURN_OFF_HEATERS", null, null); }
                    self.gcode("ACCEPT", function (ok, info) {
                        if (info && info.fallback) {   // sent through OctoPrint: nobody knows whether Klipper took it
                            d.unconfirmed = true;
                            self.toast("No reply from Klipper for ACCEPT", "bad", "It went out through OctoPrint. Check the console to see whether Klipper took it.");
                            heatersOff(); done(true); return;
                        }
                        if (!ok) { done(false, "Klipper didn't take ACCEPT. The probe is still open: try again or cancel."); return; }
                        OctoPrint.postJson("plugin/" + PLUGIN + "/tune/pending", {})
                            .fail(function () { self.toast("Couldn't note the Z offset as waiting", "bad", "Klipper has it; use Restart now when the printer is idle."); })
                            .always(function () { heatersOff(); done(true); });
                    }, null);
                },
                status: function (d) { return heatText(d) + " · probe open"; },
                lost: function () {
                    var m = mp();
                    if (!self.klipperReady() || !m || m.is_active === undefined || m.is_active) return null;
                    var pe = probeErr(), e = pe && pe.at >= openedAt ? pe.text : "";
                    return e ? e.replace(/\.?$/, ". Nothing was saved.")
                        : "The probe is no longer open on the printer: it was aborted or ended elsewhere. Nothing was saved.";
                }
            },
            {
                key: "done", act: "Done",
                title: function (d) { return d.unconfirmed ? "Check the console" : "Z offset saved"; },
                text: function (d) {
                    return d.unconfirmed ? "ACCEPT was sent without a reply from Klipper, so this page can't tell whether the new Z offset was taken. Check the console: if Klipper took it, send SAVE_CONFIG when the printer is idle to keep it. The heaters are off."
                        : "Saved after the next restart (the chip shows when). The heaters are off; let the nozzle cool before touching it.";
                }
            }
        ]
    });

    /* ------------------------------ resume after a reload ------------------------------ */
    var baseStartup = self.onStartupComplete;
    self.onStartupComplete = function () {
        var r = baseStartup ? baseStartup.apply(self, arguments) : undefined;
        var s = null;
        try { s = JSON.parse(sessionStorage.getItem(STORE) || "null"); } catch (e) { s = null; }
        if (s && REG[s.id] && REG[s.id].steps[s.step]) {
            gen++; openedAt = Date.now();
            var tok = typeof s.token === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(s.token) ? s.token : newToken();
            self.wiz({ id: s.id, step: s.step, data: s.data || {}, phase: "resume", token: tok });
            startBeat();   // the last call from before the reload is under a minute old
            if (self.route() !== "tune") self.toast("A calibration was interrupted", "info", REG[s.id].title + ": continue it or abort it on the Tune screen.",
                { label: "Open Tune", fn: function () { self.go("tune"); } });
        } else if (s) { try { sessionStorage.removeItem(STORE); } catch (e) { /* ignore */ } }
        return r;
    };
};
