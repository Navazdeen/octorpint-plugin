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
           cancelLabel?: string | function(data),// the Cancel button's text on this step (default "Cancel")
           cancelDanger?(data) -> bool,       // Cancel shown in red (idle/armed phases)
           cancel?(data, finish),             // replaces the cleanup for Cancel on this step (idle/armed): finish(cmd) sends cmd
                                              // ("" sends nothing) and closes the wizard; it returns false and sends nothing when
                                              // the wizard was closed meanwhile or a print runs (then it closes leaving the heaters)
           hold?(data) -> string | null,      // checked in the "armed" and "resume" phases: the printer is busy with this step's
                                              // work already (a run from before a reload); Start and Continue wait, reason shown.
                                              // With busyCancel, the resume card offers it while the hold lasts
           busyCancel?: {label, run(data, ctl)},// Cancel stays enabled while the run is in flight, with this label;
                                              // ctl = {busy() -> bool (still that run), close()}
           busyLabel?: string,                // primary button text while the run is in flight
           resumeText?: string | function(data),// the text of the "Continue where you left off?" card for this step
           resumeReady?(data) -> bool         // after a reload, Continue moves straight to the next step when true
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
        { id: "pid", icon: "fa-wave-square", title: "PID tuning (hotend or bed)", sub: "Live graph while tuning, compare with the old values" },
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
    // Klipper's own print state counts too (a print started from another client, a pause OctoPrint hasn't reported)
    function kPrinting() {
        var st = self.kstat(), ps = ((st.print_stats || {}).state) || "";
        return ps === "printing" || ps === "paused" || !!((st.pause_resume || {}).is_paused);
    }
    var printing = ko.pureComputed(function () { return self.isPrinting() || self.isPaused() || kPrinting(); });
    // a calibration may start / take its next physical step: OctoPrint idle, Klipper ready and not printing
    function canWiz() { return self.canMachine() && self.klipperReady() && !kPrinting() && !(self.penMounted && self.penMounted()); }
    function newToken() { return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
    function cur() { var w = self.wiz(); return w && REG[w.id] ? { w: w, def: REG[w.id], st: REG[w.id].steps[w.step] } : null; }
    function setWiz(patch) { var w = self.wiz(); if (w) self.wiz($.extend({}, w, patch)); }
    function entryPhase(st) { return st.physical ? "armed" : (!st.run && st.ready ? "wait" : "idle"); }
    function cleanupFor(def, data, ctx) { return val(typeof def.cleanup === "function" ? def.cleanup(data, ctx) : def.cleanup, data) || ""; }

    function persist() {
        var w = self.wiz();
        try {
            if (w) sessionStorage.setItem(STORE, JSON.stringify({ id: w.id, step: w.step, data: w.data, phase: w.phase, token: w.token, released: !!w.released }));
            else sessionStorage.removeItem(STORE);
        } catch (e) { /* private mode: the wizard still works, it just can't be resumed after a reload */ }
    }
    self.wiz.subscribe(persist);

    // the plugin's wizard-active flag: on open, every 60 s while open, off on close
    var beatTimer = null;
    function beat(active, token) { return OctoPrint.postJson("plugin/" + PLUGIN + "/tune/wizard", { active: active, token: token }); }
    function startBeat() {
        clearInterval(beatTimer);
        beatTimer = setInterval(function () { var w = self.wiz(); if (w && !w.released) beat(true, w.token); else clearInterval(beatTimer); }, BEAT_MS);
    }
    // the last step only reports (no run): the printer is the user's again, so the flag goes now, not when the card is
    // closed; an open "done" card must not keep the restart that applies the result from happening
    function finalStep(def, i) { return i === def.steps.length - 1 && !def.steps[i].run; }
    function release() {
        var w = self.wiz(); if (!w || w.released) return;
        clearInterval(beatTimer); beatTimer = null;
        self.wiz($.extend({}, w, { released: true }));
        beat(false, w.token);
    }
    function close() {
        var w = self.wiz();
        gen++; clearInterval(beatTimer); beatTimer = null; unconfirmed = null;
        self.wiz(null); self.wizError(""); lostMsg = "";
        if (self.tuneSaveWizardAbort) self.tuneSaveWizardAbort();   // a save dialog this wizard opened must not outlive it
        if (w && !w.released) beat(false, w.token);
    }
    // a print owns the heaters: close without sending anything and say so
    function closeLeavingHeaters(why) { if (!self.wiz()) return; close(); self.toast("Calibration closed", "info", why); }
    printing.subscribe(function (p) { if (p && self.wiz()) closeLeavingHeaters("A print started, so the heaters were left alone."); });

    function blockReason() {
        if (canWiz()) return "";
        if (!self.isConnected()) return "The printer isn't connected. Calibrations start once it is.";
        if (!self.klipperReady()) return "Klipper is " + self.klipperState() + ". Calibrations start once it is ready.";
        var ps = ((self.kstat().print_stats || {}).state) || "";
        if (self.plotRunning && self.plotRunning()) return "Not while a plot is running. Calibrations start once the plot ends.";
        if (self.isPaused() || ps === "paused" || (self.kstat().pause_resume || {}).is_paused) return "Not while a print is paused. Calibrations start once the printer is idle.";
        if (self.isPrinting() || ps === "printing") return "Not while a print is running. Calibrations start once the printer is idle.";
        if (self.penMounted && self.penMounted()) return self.PEN_WHY + ". Calibrations home and heat; take the pen off in the Plot tab.";
        return "The printer is busy.";
    }
    // the plugin's flag is on while no wizard is open here: another screen has one open
    var ELSEWHERE = "A calibration is open on another screen. Finish or cancel it there; one left open on a closed screen lapses within 10 minutes.";
    function elsewhere() { return !self.wiz() && !opening && !!(self.tuneState && self.tuneState().wizard); }
    self.wizBlock = ko.pureComputed(function () { return self.wiz() ? "" : blockReason() || (elsewhere() ? ELSEWHERE : ""); });   // Calibrate list
    function stepHold(c) { return c && c.st.hold && ["armed", "resume"].indexOf(c.w.phase) >= 0 ? c.st.hold(c.w.data) || "" : ""; }
    self.wizStepHold = ko.pureComputed(function () { return stepHold(cur()); });
    self.wizHold = ko.pureComputed(function () { var w = self.wiz(); return w && w.phase !== "lost" ? blockReason() || self.wizStepHold() : ""; });   // step card
    self.wizCanStart = ko.pureComputed(function () { return !self.wiz() && canWiz() && !elsewhere(); });

    /* ------------------------------ flow ------------------------------ */
    function slideIn() {
        var el = document.querySelector("#kui-wiz .wizstep");
        anim(el, [{ opacity: 0, transform: "translateX(32px)" }, { opacity: 1, transform: "none" }], 220);
    }
    var stepKey = ko.pureComputed(function () { var w = self.wiz(); return w ? w.id + ":" + w.step + ":" + gen : ""; });
    stepKey.subscribe(function (k) { if (k) slideIn(); });

    self.wizStart = function (id) {
        var def = REG[id];
        if (!def || self.wiz() || opening || !canWiz()) return;
        if (elsewhere()) { self.toast("Calibration not started", "bad", ELSEWHERE); return; }
        var data = def.init ? def.init() : {}, first = def.steps[0];
        if (first.physical) self.confirm(first.ask || first.title + "?", val(first.physical, data), first.act || "Start", false, function () { open(id, data, true); });
        else open(id, data, false);
    };
    function open(id, data, runFirst) {
        if (self.wiz() || opening || !canWiz()) return;
        opening = true;
        var token = newToken();
        beat(true, token).done(function () {
            opening = false;
            if (self.wiz()) return;
            if (!canWiz()) { beat(false, token); return; }   // a print started while the request was out
            gen++; self.wizError(""); lostMsg = ""; openedAt = Date.now(); unconfirmed = null;
            var st = REG[id].steps[0];
            self.wiz({ id: id, step: 0, data: data, phase: entryPhase(st), token: token });
            startBeat();
            // the step card is the first thing on the Tune screen: bring it into view (the Start button may be far below on a phone)
            setTimeout(function () { var m = document.getElementById("kui-main"); if (m && m.scrollTo && self.route() === "tune") m.scrollTo({ top: 0, behavior: reduced() ? "auto" : "smooth" }); }, 30);
            if (runFirst) execRun();
        }).fail(function (x) {
            opening = false;
            self.toast("Couldn't start the calibration", "bad", x && x.status === 403 ? "You need the Control permission to calibrate the printer."
                : x && x.status === 409 ? ((x.responseJSON && x.responseJSON.error) || ELSEWHERE) : "No answer from OctoPrint. Try again.");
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
        if (finalStep(c.def, next)) release();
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
            if (!canWiz() || stepHold(c)) return;
            self.confirm(st.ask || st.title + "?", val(st.physical, c.w.data), st.act || "Start", false, function () {
                var n = self.wiz(); if (g === gen && n && n.step === idx && n.phase === "armed" && canWiz() && !stepHold(cur())) execRun();
            });
            return;
        }
        if (ph !== "idle") return;
        if (st.valid && !st.valid(c.w.data)) return;
        if (st.run && !canWiz()) return;
        if (st.run) execRun(); else advance();
    };
    self.wizCancel = function () {
        var c = cur(); if (!c) return;
        if (printing()) { closeLeavingHeaters("A print is running, so the heaters were left alone."); return; }
        var g = gen, idx = c.w.step;
        if (c.w.phase === "busy") {
            if (c.st.busyCancel) c.st.busyCancel.run(c.w.data, {
                busy: function () { var n = self.wiz(); return g === gen && !!n && n.step === idx && n.phase === "busy"; },
                close: function () { if (g === gen) close(); }
            });
            return;
        }
        if (c.st.cancel && ["idle", "armed"].indexOf(c.w.phase) >= 0) {
            c.st.cancel(c.w.data, function (cmd) {
                if (g !== gen) return false;
                if (printing()) { closeLeavingHeaters("A print is running, so the heaters were left alone."); return false; }
                if (cmd) self.gcode(cmd, null, null);
                close();
                return true;
            });
            return;
        }
        var u = unconfirmed && unconfirmed.gen === gen && unconfirmed.step === c.w.step;
        var cmd = cleanupFor(c.def, c.w.data, u ? { unconfirmed: true, step: c.st.key } : null);
        if (cmd) self.gcode(cmd, null, null);
        close();
    };
    self.wizContinue = function () {
        var c = cur(); if (!c || c.w.phase !== "resume" || !canWiz() || stepHold(c)) return;
        // a physical step is offered again (its command may not have reached the printer); if its result is already there, move on
        if (c.st.physical && c.st.ready && c.st.ready(c.w.data)) { setWiz({ phase: "wait" }); return; }
        if (c.st.resumeReady && c.st.resumeReady(c.w.data)) { setWiz({ phase: "idle" }); advance(); return; }
        setWiz({ phase: entryPhase(c.st) });
    };

    /* ------------------------------ card ------------------------------ */
    self.wizPhase = ko.pureComputed(function () { var w = self.wiz(); return w ? w.phase : ""; });
    self.wizTitle = ko.pureComputed(function () { var c = cur(); return c ? c.def.title : ""; });
    self.wizOf = ko.pureComputed(function () { var c = cur(); return c ? "Step " + (c.w.step + 1) + " of " + c.def.steps.length : ""; });
    // the step icon rings only while the step is the live one (not on the resume prompt or the final, done card)
    self.wizLive = ko.pureComputed(function () { var c = cur(); return !!c && c.w.phase !== "resume" && !finalStep(c.def, c.w.step); });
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
        if (c.w.phase === "resume" && c.st.resumeText) return val(c.st.resumeText, c.w.data);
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
            case "busy": return c.st.busyLabel || c.st.act || (last ? "Done" : "Next");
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
        if (p === "armed") return canWiz() && !stepHold(c);
        if (p !== "idle") return false;
        if (c.st.run && !canWiz()) return false;
        return !c.st.valid || !!c.st.valid(c.w.data);
    });
    self.wizCancelShown = ko.pureComputed(function () {
        var c = cur(); return !!c && c.w.phase !== "lost" && c.w.step < c.def.steps.length - 1;
    });
    self.wizCancelLabel = ko.pureComputed(function () {
        var c = cur(); if (!c) return "Cancel";
        return c.w.phase === "busy" && c.st.busyCancel ? c.st.busyCancel.label : val(c.st.cancelLabel, c.w.data) || "Cancel";
    });
    self.wizContinueOk = ko.pureComputed(function () { return canWiz() && !self.wizStepHold(); });
    // after a reload, while the printer is still busy with the step (hold), the resume card offers the step's busyCancel
    self.wizResumeStop = ko.pureComputed(function () { var c = cur(); return c && c.w.phase === "resume" && c.st.busyCancel && stepHold(c) ? c.st.busyCancel.label : ""; });
    self.wizResumeStopRun = function () {
        var c = cur(); if (!c || !self.wizResumeStop()) return;
        var g = gen;
        c.st.busyCancel.run(c.w.data, {
            busy: function () { var n = cur(); return g === gen && !!n && n.w.phase === "resume" && !!stepHold(n); },
            close: function () { if (g === gen) close(); }
        });
    };
    self.wizCancelEnabled = ko.pureComputed(function () { var c = cur(); return !!c && (c.w.phase !== "busy" || !!c.st.busyCancel); });
    self.wizCancelDanger = ko.pureComputed(function () {
        var c = cur(); if (!c) return false;
        if (c.w.phase === "busy") return !!c.st.busyCancel;
        return ["idle", "armed"].indexOf(c.w.phase) >= 0 && !!c.st.cancelDanger && !!c.st.cancelDanger(c.w.data);
    });

    /* ------------------------------ helpers shared by the wizards ------------------------------ */
    // heater rows for any heating step: data[key] is the target the wizard set; actual() the temperature, shown with dec decimals
    function heatRow(label, actual, key, dec) {
        return {
            label: label,
            frac: ko.pureComputed(function () { var w = self.wiz(), t = w && w.data ? Number(w.data[key]) : 0, a = Number(actual()); return t > 0 && isFinite(a) ? Math.max(0, Math.min(1, a / t)).toFixed(4) : "0"; }),
            text: ko.pureComputed(function () { var w = self.wiz(), a = Number(actual()); return (isFinite(a) ? a.toFixed(dec) : "—") + " / " + deg(w && w.data ? w.data[key] : 0); })
        };
    }
    self.wizHeat = [heatRow("Nozzle", self.toolActual, "nozzle", 0), heatRow("Bed", self.bedActual, "bed", 0)];
    self.wizHeatNoz = [heatRow("Nozzle", function () { return exr().temperature; }, "nozzle", 1)];
    // Klipper's G-code queue is held by a long command (PID_CALIBRATE, an extrusion with M400): "Printing" in idle_timeout
    function queueBusy() { return ((self.kstat().idle_timeout || {}).state) === "Printing"; }
    // cb(true) once queued moves have run: idle_timeout leaves "Printing" after it was seen, or never showed it within 3 s;
    // cb(false) if it is still busy after limitMs
    function whenQueueIdle(limitMs, cb) {
        var t0 = Date.now(), seen = false, iv = setInterval(check, 500);
        function check() {
            var busy = queueBusy(), dt = Date.now() - t0;
            if (busy) seen = true;
            if (!busy && (seen || dt > 3000)) { clearInterval(iv); cb(true); }
            else if (dt > limitMs) { clearInterval(iv); cb(false); }
        }
    }
    // the heater targets a step set were cleared or changed elsewhere (FIRMWARE_RESTART, a console command). targets: [[read(), want, tolerance]];
    // 10 s grace after the heating command for the first report
    function targetsLost(d, targets, msg) {
        self.kstat(); self.toolActual(); self.bedActual(); self.now();   // re-check as reports arrive
        if (!d.sentAt || Date.now() - d.sentAt < 10000) return null;
        return targets.every(function (t) { var v = Number(t[0]()); return isNaN(v) || Math.abs(v - t[1]) <= t[2]; }) ? null : msg;
    }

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
                    return targetsLost(d, [[self.toolTarget, d.nozzle, 2], [self.bedTarget, d.bed, 2]],
                        "The heater targets were turned off or changed outside this calibration (a Klipper restart, or a command from somewhere else). Nothing was saved.");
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

    /* ------------------------------ PID (hotend or bed) with a live graph ------------------------------
       PID_HOTEND / PID_BED (macros.cfg) run Klipper's PID_CALIBRATE, which no G-code can interrupt: while it runs, Cancel is
       an emergency stop. The result lands in configfile.save_config_pending_items[heater]; the old values are in
       configfile.settings[heater]. Save marks them as ours for the restart queue (POST /tune/pending); Discard restarts
       Klipper to drop them, after a confirm. */
    var PID = {
        extruder: { min: 40, max: 280, def: 220, name: "hotend", Name: "Hotend", macro: "PID_HOTEND", temp: "tool0" },
        heater_bed: { min: 40, max: 100, def: 60, name: "bed", Name: "Bed", macro: "PID_BED", temp: "bed" }
    };
    function pidOf(d) { return PID[d && d.heater] || PID.extruder; }
    function pidTemp(d) { var s = String(d && d.tempText !== undefined && d.tempText !== null ? d.tempText : "").trim(); return /^\d{1,3}$/.test(s) ? Number(s) : NaN; }
    function pidValid(d) { var r = pidOf(d), t = pidTemp(d); return !isNaN(t) && t >= r.min && t <= r.max; }
    function cfgfile() { return self.kstat().configfile || {}; }
    function pidOld(h) { var s = (cfgfile().settings || {})[h] || {}; return { kp: s.pid_kp, ki: s.pid_ki, kd: s.pid_kd }; }
    function pidNew(h) { var it = (cfgfile().save_config_pending_items || {})[h]; return it && it.pid_kp !== undefined ? { kp: it.pid_kp, ki: it.pid_ki, kd: it.pid_kd } : null; }
    // new values that weren't there (or were different) when this run started
    function pidFresh(d) { var n = pidNew(d.heater); return !!n && JSON.stringify(n) !== d.before; }
    function patchData(patch, id) { var w = self.wiz(); if (w && w.id === (id || "pid")) self.wiz($.extend({}, w, { data: $.extend({}, w.data, patch) })); }

    // Klipper may still be busy with a PID_CALIBRATE: its G-code queue is held ("Printing" in idle_timeout), or this
    // wizard run sent its PID command without seeing it end (no reply, or a reload since) and the heater still has a
    // target (PID_CALIBRATE holds it until it is done). A heater preheated by hand doesn't block a fresh start.
    function pidHeaterBusy(d) { return !!(d && d.sent) && Number((self.kstat()[d.heater] || {}).target) > 0; }
    function pidBusy(d) { return queueBusy() || pidHeaterBusy(d); }
    // sent through OctoPrint without a reply, no new values yet and Klipper still busy: only an emergency stop helps
    function pidStillRunning(d) { return !!d.unconfirmed && !pidFresh(d) && pidBusy(d); }
    function estopConfirm(stillBusy, stop, text, doneTitle) {
        self.confirm("Emergency stop?", text || "PID tuning can't be stopped with a normal command. An emergency stop halts Klipper at once and turns every heater off; the printer then needs a firmware restart, and the new values are lost.",
            "Emergency stop", true, function () {
                if (!stillBusy()) { self.toast(doneTitle || "The tuning had already finished", "info", "Nothing was stopped."); return; }
                self.emergencyStop(); stop();
            });
    }

    // temperature samples of the heater being tuned, from Klipper's own status pushes (the plugin's `klipper` messages):
    // OctoPrint may get no temperature lines while PID_CALIBRATE holds Klipper's queue. Recorded while the run is in
    // flight, with this page's clock; not kept over a reload (the graph starts empty then).
    var pidSamples = ko.observableArray([]);
    self.wizPidSamples = pidSamples;   // read-only for checks
    var baseApply = self.applyKlipper;
    self.applyKlipper = function (p) {
        var r = baseApply.apply(self, arguments);
        try {
            var w = self.wiz(), d = w && w.id === "pid" ? w.data : null;
            if (d && d.sampling && p && ((p.delta && p.delta[d.heater]) || p.status)) {
                var h = self.kstat()[d.heater] || {}, arr = pidSamples(), t = Date.now() / 1000;
                if (typeof h.temperature === "number" && (!arr.length || t > arr[arr.length - 1].t))
                    pidSamples.push({ t: t, a: h.temperature, g: Number(h.target) || 0 });
                // sent without a reply (OctoPrint fallback): keep recording until Klipper reports the values
                if (d.unconfirmed && pidFresh(d)) d.sampling = false;
            }
        } catch (e) { /* the graph is extra: never let it break Klipper's data handling */ }
        return r;
    };

    // the picker
    self.wizPidHeater = ko.pureComputed(function () { var w = self.wiz(); return w && w.id === "pid" ? w.data.heater : ""; });
    self.wizPidRange = ko.pureComputed(function () { var w = self.wiz(), r = pidOf(w && w.data); return { min: r.min, max: r.max }; });
    self.wizPidPick = function (h) {
        var w = self.wiz(); if (!w || w.id !== "pid" || w.step !== 0 || !PID[h] || w.data.heater === h) return;
        patchData({ heater: h, tempText: String(PID[h].def) });
    };
    self.wizPidTemp = ko.pureComputed({
        read: function () { var w = self.wiz(); return w && w.id === "pid" ? String(w.data.tempText) : ""; },
        write: function (v) { var w = self.wiz(); if (w && w.id === "pid" && w.step === 0) patchData({ tempText: String(v) }); }
    });
    self.wizPidErr = ko.pureComputed(function () {
        var w = self.wiz(); if (!w || w.id !== "pid" || w.step !== 0 || pidValid(w.data)) return "";
        var r = pidOf(w.data); return "The " + r.name + " takes " + r.min + "–" + r.max + " °C. Enter a whole number in that range.";
    });

    // the graph: actual (solid) and target (dashed) against seconds since the first reading. The SVG is drawn in CSS
    // pixels (its viewBox follows the element's width), so labels keep their size from a phone to a wide screen.
    var GX0 = 44, GY0 = 12, GY1 = 186, GH = 210;
    var pidGW = ko.observable(640);
    ko.bindingHandlers.kuiPidWidth = {
        init: function (el) {
            function measure() { var w = Math.round(el.clientWidth); if (w > 100) pidGW(w); }
            measure();
            if (window.ResizeObserver) {
                var ro = new ResizeObserver(measure); ro.observe(el);
                ko.utils.domNodeDisposal.addDisposeCallback(el, function () { ro.disconnect(); });
            }
        }
    };
    self.wizPidBox = ko.pureComputed(function () { return "0 0 " + pidGW() + " " + GH; });
    function niceStep(range, n, steps) { for (var i = 0; i < steps.length; i++) if (range / steps[i] <= n) return steps[i]; return steps[steps.length - 1]; }
    self.wizPidG = ko.pureComputed(function () {
        var s = pidSamples(), w = self.wiz(), d = w && w.id === "pid" ? w.data : {}, tg = pidTemp(d) || 0, GX1 = pidGW() - 16;
        var t0 = s.length ? s[0].t : 0, tl = s.length ? s[s.length - 1].t : 0, lo = 20, hi = Math.max(tg + 10, 60);
        s.forEach(function (e) { lo = Math.min(lo, e.a, e.g || lo); hi = Math.max(hi, e.a + 5, e.g + 10); });
        var span = Math.max(60, Math.ceil((tl - t0) / 60) * 60), ys = niceStep(hi - lo, 5, [10, 20, 25, 50, 100]);
        lo = Math.floor(lo / ys) * ys; hi = Math.ceil(hi / ys) * ys;
        function x(t) { return (GX0 + (t - t0) / span * (GX1 - GX0)).toFixed(1); }
        function y(v) { return (GY1 - (v - lo) / (hi - lo) * (GY1 - GY0)).toFixed(1); }
        var yt = [], xt = [], xs = niceStep(span, Math.max(2, Math.floor((GX1 - GX0) / 70)), [60, 120, 300, 600, 1200]);
        for (var v = lo; v <= hi + 1e-9; v += ys) yt.push({ y: y(v), l: Math.round(v) + "°" });
        for (var t = 0; t <= span; t += xs) xt.push({ x: x(t0 + t), l: t === 0 ? "0" : t / 60 + " min", a: t === 0 ? "start" : t + xs > span ? "end" : "middle" });
        var last = s.length ? s[s.length - 1] : null;
        return {
            line: s.map(function (e) { return x(e.t) + "," + y(e.a); }).join(" "),
            target: s.filter(function (e) { return e.g > 0; }).map(function (e) { return x(e.t) + "," + y(e.g); }).join(" "),
            yt: yt, xt: xt, has: s.length > 0, x0: GX0, x1: GX1, ex: (GX0 + GX1) / 2,
            hx: last ? x(last.t) : 0, hy: last ? y(last.a) : 0
        };
    });
    function clock(sec) { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 60) + ":" + ("0" + sec % 60).slice(-2); }
    function pidReading(d) {
        var s = pidSamples(); if (!s.length) return "";
        var a = s[s.length - 1];
        return pidOf(d).Name + " " + a.a.toFixed(1) + " / " + deg(a.g || pidTemp(d)) + " · " + clock(a.t - s[0].t) + " elapsed";
    }
    self.wizPidAria = ko.pureComputed(function () {
        var w = self.wiz(), d = w && w.id === "pid" ? w.data : {}, r = pidReading(d);
        return "Temperature of the " + pidOf(d).name + " while tuning" + (r ? ": " + r : ", no readings yet");
    });
    // old vs new
    function fmt(v) { var n = Number(v); return v === undefined || v === null || v === "" || isNaN(n) ? "—" : n.toFixed(3); }
    self.wizPidRows = ko.pureComputed(function () {
        var w = self.wiz(); if (!w || w.id !== "pid") return [];
        var d = w.data, o = d.old || pidOld(d.heater), n = (pidFresh(d) && pidNew(d.heater)) || {};
        return [["Kp", "kp"], ["Ki", "ki"], ["Kd", "kd"]].map(function (k) {
            var a = Number(o[k[1]]), b = Number(n[k[1]]), pct = a && !isNaN(a) && !isNaN(b) && n[k[1]] !== undefined ? (b - a) / Math.abs(a) * 100 : null;
            return { k: k[0], old: fmt(o[k[1]]), neu: fmt(n[k[1]]), ch: pct === null ? "—" : (pct >= 0 ? "+" : "−") + Math.abs(pct).toFixed(1) + " %" };
        });
    });

    self.wizRegister("pid", {
        title: "PID tuning",
        sub: "Live graph while tuning, compare with the old values",
        init: function () { pidSamples([]); return { heater: "extruder", tempText: String(PID.extruder.def) }; },
        // nothing to undo before the start or after the result; a run that may still be going (reload, no reply) gets
        // TURN_OFF_HEATERS, which Klipper runs once PID_CALIBRATE is done
        cleanup: function (d, ctx) {
            var w = self.wiz(), step = ctx && ctx.step || (w && REG.pid.steps[w.step] ? REG.pid.steps[w.step].key : "");
            if (ctx && ctx.late) return "";
            return step === "run" && ((ctx && ctx.unconfirmed) || (w && w.phase === "resume")) ? "TURN_OFF_HEATERS" : "";
        },
        steps: [
            {
                key: "pick", title: "Heater and target", view: "pidpick",
                text: "Pick the heater to tune and the temperature you print at. Nothing heats until you confirm the next step.",
                valid: pidValid
            },
            {
                key: "run", view: "pidgraph", act: "Start tuning", busyLabel: "Tuning…", ask: "Start PID tuning?",
                title: function (d) { return "Tune the " + pidOf(d).name + " at " + deg(pidTemp(d)); },
                text: function (d) {
                    return "Klipper heats the " + pidOf(d).name + " to " + deg(pidTemp(d)) + " and lets it cool and reheat several times while it measures. This takes a few minutes; the graph follows the temperature."
                        + " A running tuning can only be halted with an emergency stop.";
                },
                physical: function (d) {
                    return d.heater === "heater_bed" ? "Heats the bed to " + deg(pidTemp(d)) + " and cycles it for a few minutes. It can't be cancelled with a normal command, only with an emergency stop."
                        : "Heats the hotend to " + deg(pidTemp(d)) + " and cycles it for a few minutes; the part fan runs at full speed. It can't be cancelled with a normal command, only with an emergency stop.";
                },
                run: function (d, done) {
                    var r = pidOf(d), t = pidTemp(d);
                    if (!pidValid(d)) { done(false, "The target is out of range. Go back and pick another."); return; }
                    d.temp = t; d.old = pidOld(d.heater); d.before = JSON.stringify(pidNew(d.heater));
                    d.unconfirmed = false; d.sampling = true; d.sent = true; pidSamples([]);
                    self.gcode(r.macro + " TEMP=" + t, function (ok, info) {
                        if (info && info.fallback) {   // sent through OctoPrint: the result shows once Klipper reports it; d.sent stays (it may still be running)
                            d.unconfirmed = true;
                            self.toast("No reply from Klipper for " + r.macro, "bad", "It went out through OctoPrint. The new values show here once Klipper reports them.");
                            done(true, info); return;
                        }
                        d.sampling = false; d.sent = false;   // Klipper answered: the run is over
                        if (!ok) { done(false, "Klipper stopped the tuning (it said why in the message above). Nothing was changed; try again or cancel."); return; }
                        done(true);
                    }, null);
                },
                status: function (d) { return pidReading(d) || "Waiting for the first temperature reading…"; },
                busyCancel: { label: "Emergency stop…", run: function (d, ctl) { estopConfirm(ctl.busy, ctl.close); } },
                // a run from before a reload (or from the console) still holds Klipper: don't queue a second one behind it
                hold: function (d) {
                    if (pidHeaterBusy(d)) return "Klipper may still be tuning — wait for the heater to switch off, or use Emergency stop.";
                    return queueBusy() ? "Klipper is still busy with a command (perhaps tuning the " + pidOf(d).name + "). Wait until it finishes, or use Emergency stop." : null;
                },
                resumeText: function (d) {
                    return "The page reloaded while the " + pidOf(d).name + " was being tuned. If Klipper has finished, Continue shows the new values. While it is still tuning, Continue waits; an emergency stop is the only way to halt it.";
                },
                resumeReady: pidFresh
            },
            {
                key: "result", view: "pidresult", act: "Save", busyLabel: "Saving…",
                cancelLabel: function (d) { return pidStillRunning(d) ? "Emergency stop…" : "Discard…"; },
                cancelDanger: pidStillRunning,
                title: function (d) {
                    if (pidFresh(d)) return "New values for the " + pidOf(d).name;
                    return d.unconfirmed ? "Waiting for Klipper" : "No new values from Klipper";
                },
                text: function (d) {
                    if (!pidFresh(d)) return d.unconfirmed ? pidOf(d).macro + " went out without a reply from Klipper. The new values show here once Klipper reports them; while it is still tuning, Cancel is an emergency stop."
                        : "Klipper finished but didn't report new values. Check the console for what it said.";
                    return "Save keeps the new values: Klipper writes them to the config at the next restart (the restart chip shows when) and uses them from then on. Discard restarts Klipper to drop them.";
                },
                valid: pidFresh,
                run: function (d, done) {
                    OctoPrint.postJson("plugin/" + PLUGIN + "/tune/pending", {})
                        .done(function () { done(true); })
                        .fail(function (x) { done(false, x && x.status === 403 ? "You need the Control permission to save calibration results." : "Couldn't mark the new values as waiting (no answer from OctoPrint). Try again."); });
                },
                cancel: function (d, finish) {
                    if (pidStillRunning(d)) { estopConfirm(function () { return pidStillRunning(d); }, function () { finish(""); }); return; }
                    var others = Object.keys(cfgfile().save_config_pending_items || {}).filter(function (k) { return k !== d.heater; });
                    self.confirm("Restart Klipper to drop the new values?", "Klipper restarts and keeps using the saved values (Kp " + fmt((d.old || {}).kp) + ")."
                        + (others.length ? " Other changes waiting in Klipper are dropped too (" + others.join(", ") + ")." : "")
                        + " Back closes this and leaves the new values waiting in Klipper, unsaved.", "Restart Klipper", true,
                        function () { finish("RESTART"); },
                        function () {
                            if (!finish("")) return;   // closed meanwhile (a print started): nothing to report
                            self.toast("New PID values kept, not saved", "info", "They stay in Klipper until it restarts. Send SAVE_CONFIG to keep them, or restart Klipper to drop them.");
                        });
                }
            },
            {
                key: "done", act: "Done", title: "PID values saved",
                text: function (d) { return "Saved after the next restart (the chip shows when); the " + pidOf(d).name + " uses the new values from then on."; }
            }
        ]
    });

    /* ------------------------------ extruder rotation distance ------------------------------
       Heat (M104, the page waits: never M109), mark the filament 120 mm above the inlet, extrude 100 mm (M83, G1 E100 F60),
       measure what is left, then new = old x (120 - left) / 100 (the same maths as tuning.rotation_distance). Save shows the
       printer.cfg diff, posts /tune/save for wizard "rotation", then turns the heater off. Nothing is extruded unless the
       nozzle is within 5 degrees of its target, checked again right before the command; a command whose outcome is unknown
       (OctoPrint's fallback) is never saved from. */
    // No M400: it would hold Klipper's queue silently for the whole 100 s, OctoPrint's temperature polls go unanswered and
    // it drops the connection. Klipper answers once the move is queued; the step then waits for the queue to drain.
    var ROT_MARK = 120, ROT_REQ = 100, ROT_CMD = "M83\nG1 E100 F60", ROT_LIMIT = 5 * 60000;
    function exr() { return self.kstat().extruder || {}; }
    function rotOld(d) { var o = Number(d && d.old); if (o > 0) return o; o = Number(((cfgfile().settings || {}).extruder || {}).rotation_distance); return o > 0 ? o : NaN; }
    function rotHot(d) {   // the heater is set to the wizard's temperature and the nozzle is within 5 °C of it
        var e = exr(), t = Number(e.target), a = Number(e.temperature);
        return t > 0 && Math.abs(t - d.nozzle) <= 1 && isFinite(a) && Math.abs(a - t) <= 5;
    }
    function rotHotWhy(d) {
        var e = exr(), t = Number(e.target), a = Number(e.temperature);
        if (!(t > 0)) return "The nozzle heater is off. Close this and start again.";
        if (Math.abs(t - d.nozzle) > 1) return "The nozzle target is " + deg(t) + " instead of " + deg(d.nozzle) + " (changed outside this calibration). Close this and start again.";
        return "The nozzle is at " + deg(a) + ". Extruding needs it within 5 °C of " + deg(t) + ": wait until it has heated up again.";
    }
    function rotNum(n) { return String(+Number(n).toFixed(3)); }
    // the measured length: parsed and checked like tuning.rotation_distance
    function rotCalc(d) {
        var s = String(d && d.remText !== undefined && d.remText !== null ? d.remText : "").trim().replace(",", "."), old = rotOld(d);
        if (d && d.unconfirmed) return { ok: false, kind: "unknown", msg: "" };
        if (s === "") return { ok: false, kind: "empty", msg: "" };
        if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return { ok: false, kind: "parse", msg: "Enter the remaining length in mm, for example 18.7" };
        if (Number(s) > ROT_MARK) return { ok: false, kind: "range", msg: "The filament left is 0–" + ROT_MARK + " mm. Enter the length you measured." };
        if (!(old > 0)) return { ok: false, kind: "noold", msg: "Klipper hasn't reported the current rotation_distance, so a new one can't be worked out. Close this and try again once Klipper is ready." };
        var left = Number(s), actual = ROT_MARK - left;
        if (Math.abs(actual - ROT_REQ) > 20) return { ok: false, kind: "refused", actual: actual, msg: "Measured " + rotNum(actual) + " mm instead of " + ROT_REQ + "; re-mark and run again." };
        return { ok: true, actual: actual, old: old, neu: Number((old * actual / ROT_REQ).toFixed(3)) };
    }
    self.wizRotText = ko.pureComputed({
        read: function () { var w = self.wiz(); return w && w.id === "rotation" && w.data.remText !== undefined ? String(w.data.remText) : ""; },
        write: function (v) { var w = self.wiz(); if (w && w.id === "rotation" && w.step === 3) patchData({ remText: String(v) }, "rotation"); }
    });
    function rotData() { var w = self.wiz(); return w && w.id === "rotation" ? w.data : null; }
    // the extrusion is still running (Klipper's queue is busy): no measuring or saving yet
    self.wizRotWait = ko.pureComputed(function () { var d = rotData(); return d && !d.unconfirmed && queueBusy() ? "Extruding — wait for it to finish" : ""; });
    self.wizRotUnknown = ko.pureComputed(function () { var d = rotData(); return !!d && !!d.unconfirmed; });
    self.wizRotErr = ko.pureComputed(function () { var d = rotData(); return d ? self.wizRotWait() || rotCalc(d).msg || "" : ""; });
    self.wizRotRows = ko.pureComputed(function () {
        var d = rotData(), c = d ? rotCalc(d) : null; if (!c || !c.ok) return [];
        return [{ k: "Extruded", v: rotNum(c.actual) + " mm", n: false }, { k: "Old rotation_distance", v: rotNum(c.old), n: false }, { k: "New rotation_distance", v: rotNum(c.neu), n: true }];
    });
    // the heater was turned off or changed elsewhere (10 s grace for the first status after the M104)
    function rotLost(d) {
        return targetsLost(d, [[function () { return exr().target; }, d.nozzle, 1]],
            "The nozzle heater was turned off or changed outside this calibration (a Klipper restart, or a command from somewhere else). Nothing was changed.");
    }
    function rotEstop() {
        return { label: "Emergency stop…", run: function (dd, ctl) {
            estopConfirm(ctl.busy, ctl.close, "The extrusion can't be stopped with a normal command. An emergency stop halts Klipper at once and turns every heater off; the printer then needs a firmware restart.", "The extrusion had already finished");
        } };
    }

    self.wizRegister("rotation", {
        title: "Extruder rotation distance",
        sub: "Mark 120 mm, extrude 100, measure what's left",
        lostTitle: "Heating stopped",
        init: function () {
            var st = self.kstat(), ps = (((st.configfile || {}).settings || {})["gcode_macro _printer_settings"]) || {};
            var t = parseFloat(ps.variable_filament_temp), old = rotOld(null);
            return { nozzle: t > 0 ? t : 220, old: old > 0 ? old : null, remText: "" };
        },
        // the heater is only ours once the M104 went out; once the extrusion went out (its M83), M82 puts the extruder back to
        // absolute mode. Cancel while the filament is moving is the emergency stop
        cleanup: function (d) { return (d.sent ? "M82\n" : "") + (d.sentAt ? "TURN_OFF_HEATERS" : ""); },
        steps: [
            {
                key: "heat", title: "Heat the nozzle", act: "Heat up", ask: "Heat the nozzle?", view: "heatnoz", waitLabel: "Heating…",
                text: function (d) { return "The nozzle heats to " + deg(d.nozzle) + ", the filament temperature from your printer settings. The next step opens once it is within 5 °C of that."; },
                physical: function (d) { return "Heats the nozzle to " + deg(d.nozzle) + ". Cancel turns it off again."; },
                run: function (d, done) { d.sentAt = Date.now(); self.gcode("M104 S" + d.nozzle, done, null); },
                ready: rotHot,
                lost: rotLost,
                status: function (d) { return "Waiting until the nozzle is within 5 °C of " + deg(d.nozzle) + "."; }
            },
            {
                key: "mark", title: "Mark the filament 120 mm above the extruder inlet", lostTitle: "Heating stopped",
                text: "Measure 120 mm up from the top of the extruder inlet and mark the filament there with a pen or a piece of tape. The nozzle stays hot meanwhile: keep your hands clear of it.",
                lost: rotLost,
                status: function (d) { return "Nozzle " + (isFinite(Number(exr().temperature)) ? Number(exr().temperature).toFixed(1) : "—") + " / " + deg(d.nozzle); }
            },
            {
                key: "extrude", title: "Extrude 100 mm", act: "Extrude", ask: "Extrude 100 mm?", view: "rotext", busyLabel: "Extruding…",
                text: "The extruder pushes 100 mm of filament through the hot nozzle. It flows out of the nozzle: keep the way under it clear.",
                physical: "Extrudes 100 mm at 1 mm/s, about 2 minutes. Filament comes out of the hot nozzle; keep hands clear. Cancel is an emergency stop while it runs.",
                run: function (d, done) {
                    if (!rotHot(d)) { done(false, "The nozzle is no longer within 5 °C of " + deg(d.nozzle) + ". Wait until it has heated up again, then press Extrude."); return; }
                    d.sent = true;
                    self.gcode(ROT_CMD, function (ok, info) {
                        if (!ok) { d.sent = false; done(ok, info); return; }
                        if (info && info.fallback) { d.unconfirmed = true; self.toast("No reply from Klipper for the extrusion", "bad", "It went out through OctoPrint. Check the console to see whether it ran; nothing will be saved from it."); done(ok, info); return; }
                        whenQueueIdle(ROT_LIMIT, function (idle) {
                            done(idle, idle ? null : "Klipper is still busy 5 minutes after the extrusion started. Wait until it finishes, or use Emergency stop.");
                        });
                    }, null);
                },
                status: function (d) { return "Extruding 100 mm at 1 mm/s. Leave the filament alone until it stops."; },
                busyCancel: rotEstop(),
                // a run from before a reload may still be moving the filament: don't queue a second one behind it
                hold: function (d) {
                    if (d.sent) return queueBusy() ? "Klipper is still busy, perhaps extruding. Wait until it finishes, or use Emergency stop." : null;
                    if (queueBusy()) return "Klipper is busy with another command. Wait until it finishes.";
                    return rotHot(d) ? null : rotHotWhy(d);
                },
                resumeText: function (d) {
                    return d.sent ? "The page reloaded while the filament was being extruded. If Klipper has finished, Continue goes on to measuring; while it is still extruding, Continue waits and Emergency stop is the only way to halt it."
                        : "The page reloaded before the filament was extruded. Continue offers the extrusion again.";
                },
                resumeReady: function (d) { return !!d.sent && !queueBusy(); }
            },
            {
                key: "measure", view: "rotmeasure", act: "Save", busyLabel: "Saving…",
                title: function (d) { return d.unconfirmed ? "Check the console" : "Measure what is left"; },
                text: function (d) {
                    return d.unconfirmed ? "The extrusion command went out without a reply from Klipper, so this page can't tell whether it ran. Nothing is saved from an unknown result. Check the console; to measure, close this (the heater goes off) and run the calibration again."
                        : "Measure from the extruder inlet up to your mark, in millimetres. The rest of the 120 mm went in. The new value is worked out from it and shown before anything is saved.";
                },
                valid: function (d) { return rotCalc(d).ok && !queueBusy(); },
                run: function (d, done) {
                    var c = rotCalc(d);
                    if (queueBusy()) { done(false, "Extruding — wait for it to finish"); return; }
                    if (!c.ok) { done(false, c.msg || "Enter the length left first."); return; }
                    self.tuneSaveWizard({ rotation_distance: c.neu }, "rotation", function (ok, msg) {
                        if (!ok) { done(false, msg); return; }
                        if (!printing()) self.gcode("M82\nTURN_OFF_HEATERS", null, null);   // the extrusion's M83 undone, heater off
                        if (msg && msg.saved === false) d.same = true;
                        done(true);
                    });
                }
            },
            {
                key: "done", act: "Done", title: function (d) { return d.same ? "Already in printer.cfg" : "Rotation distance saved"; },
                text: function (d) { return d.same ? "Already in printer.cfg — nothing changed. The heater is off; let the nozzle cool before touching it." : "Saved after the next restart (the chip shows when); the extruder uses the new rotation_distance from then on. The heater is off; let the nozzle cool before touching it."; }
            }
        ]
    });

    /* ------------------------------ resume after a reload ------------------------------ */
    // a print running when the page loads owns the heaters: the stored wizard is closed (its token released, nothing sent)
    self.wizResume = function () {
        var s = null;
        try { s = JSON.parse(sessionStorage.getItem(STORE) || "null"); } catch (e) { s = null; }
        if (s && REG[s.id] && REG[s.id].steps[s.step] && !self.wiz()) {
            var tok = typeof s.token === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(s.token) ? s.token : newToken();
            if (printing()) {
                try { sessionStorage.removeItem(STORE); } catch (e) { /* ignore */ }
                beat(false, tok);
                self.toast("Calibration closed", "info", REG[s.id].title + " was interrupted by a reload. A print is running, so it was closed and the heaters were left alone.");
                return;
            }
            gen++; openedAt = Date.now();
            var done = !!s.released || finalStep(REG[s.id], s.step);
            self.wiz({ id: s.id, step: s.step, data: s.data || {}, phase: "resume", token: tok, released: done });
            if (done) { if (!s.released) beat(false, tok); }   // only the report is left: the flag stays off
            else startBeat();   // the last call from before the reload is under a minute old
            if (self.route() !== "tune") self.toast("A calibration was interrupted", "info", REG[s.id].title + ": continue it or abort it on the Tune screen.",
                { label: "Open Tune", fn: function () { self.go("tune"); } });
        } else if (s && !self.wiz()) { try { sessionStorage.removeItem(STORE); } catch (e) { /* ignore */ } }
    };
    var baseStartup = self.onStartupComplete;
    self.onStartupComplete = function () {
        var r = baseStartup ? baseStartup.apply(self, arguments) : undefined;
        self.wizResume();
        return r;
    };
};
