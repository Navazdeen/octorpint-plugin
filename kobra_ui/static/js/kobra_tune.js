/* Kobra UI: live tuning sliders (Tune view and the Printer screen's Tune card). Extends KobraUiViewModel via KobraTune(self, h).
   The knob table (ranges, steps, command templates) comes from the plugin's GET /tune/state. Commands are sent on slider
   release or step press only, never while dragging. */
window.KobraTune = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN;
    var PRINT_KEYS = ["speed", "flow", "zoff"];
    // the Z offset moves the nozzle under a running print: it changes by its step buttons only (0.01 / 0.05 mm), never by
    // a tap or drag on the track or Home/End, and no single change bigger than its largest step is ever sent
    var ZOFF_MAX_STEP = 0.05;
    var HOLD_TTL = 60;   // s: the save sequence's lease on the restart queue
    self.tuneSeqTimeout = 90000;   // ms the Z offset save sequence waits before giving up (checks shorten it)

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
        function clamp(v) { return Math.min(kn.max, Math.max(kn.min, v)); }
        function frac(v) { return v === null ? 0 : (clamp(v) - kn.min) / (kn.max - kn.min); }
        var r = {
            key: kn.key, label: kn.label, cmd: kn.cmd, save: kn.save, min: kn.min, max: kn.max, steps: kn.steps, unit: kn.unit,
            cmdName: name, dec: dec, unitStep: step, bigStep: Math.max.apply(Math, kn.steps),
            fixed: kn.key === "zoff",   // read-only track: the step buttons (and arrow keys, one step each) only
            dragging: ko.observable(false)
        };
        r.flash = ko.observable(false);
        // the value saved to printer.cfg that Klipper only takes on after a restart: a second, hollow tick
        r.savedLeft = ko.pureComputed(function () {
            var v = (self.tuneState().saved || {})[kn.key];
            return v === undefined || v === null || isNaN(v) ? null : (frac(Number(v)) * 100).toFixed(3) + "%";
        });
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
                if (Math.abs(d) > ZOFF_MAX_STEP + 1e-9) {   // defence in depth: nothing in this view asks for more
                    r.value(r.live());
                    self.toast("Z offset not changed", "bad", "It moves " + plain(ZOFF_MAX_STEP) + " mm at a time at most. Use the step buttons.");
                    return;
                }
                text = kn.cmd.replace("{d}", plain(d)) + (self.homedZ() ? " MOVE=1" : "");
                zTarget = round(from + d, 6); zOut++;
                r.value(v);
                self.gcode(text, function (ok) {
                    zOut = Math.max(0, zOut - 1);
                    if (!ok && zTarget !== null) zTarget = round(zTarget - d, 6);
                    if (!zOut) zTarget = null;
                    if (!ok) r.value(r.live());
                }, null);
                return;
            }
            text = kn.cmd.replace("{v}", plain(v));
            r.value(v);
            self.gcode(text, function (ok) { if (!ok && !r.dragging()) r.value(r.live()); }, null);
        };
        // the command that puts this row back to printer.cfg; for the Z offset its change (+ raises the nozzle)
        r.revertDelta = function () { var from = expected(); return round(-(from === null ? 0 : from), 3); };
        r.revertCmd = function () {
            if (kn.key === "zoff") return kn.cmd.replace("{d}", plain(r.revertDelta())) + (self.homedZ() ? " MOVE=1" : "");
            return kn.cmd.replace("{v}", plain(r.config()));
        };
        // keyboard: the value moves at once, the command goes out when the key is let go (or 400 ms after the last press)
        var kTimer = null;
        r.kbdActive = function () { return kTimer !== null; };
        r.kbdMove = function (to, d) {
            var v = to !== null ? to : (kTimer !== null || r.dragging() ? r.value() : base()) + d;
            r.dragging(true); r.value(round(clamp(v), 6));
            clearTimeout(kTimer); kTimer = setTimeout(r.kbdSend, 400);
        };
        r.kbdSend = function () {
            if (kTimer === null) return;
            clearTimeout(kTimer); kTimer = null;
            var v = r.value(); r.dragging(false); r.send(v);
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
        if (r.fixed || self.tuneBlock() || (ev.button !== undefined && ev.button > 0)) return true;
        var track = e.currentTarget || ev.currentTarget, rect = track.getBoundingClientRect();
        var onThumb = !!(ev.target && ev.target.closest && ev.target.closest(".kthumb")), moved = false;
        function at(x) { return r.valueAt((x - rect.left) / rect.width); }
        try { track.setPointerCapture(ev.pointerId); } catch (err) { /* old browsers: listeners below still work while over the track */ }
        r.kbdSend();
        r.dragging(true);
        if (!onThumb) { r.value(at(ev.clientX)); moved = true; }   // a tap on the thumb itself changes nothing
        function move(m) { moved = true; rect = track.getBoundingClientRect(); r.value(at(m.clientX)); }
        function unlisten() {
            track.removeEventListener("pointermove", move); track.removeEventListener("pointerup", end);
            track.removeEventListener("pointercancel", end); track.removeEventListener("lostpointercapture", end);
        }
        function end(u) {
            unlisten();
            var v = r.value(); r.dragging(false);
            // the browser took the gesture (scroll) or the capture went away: send nothing, follow Klipper again
            if (u.type !== "pointerup") { r.value(r.live()); return; }
            if (!moved) return;
            r.send(v);
        }
        track.addEventListener("pointermove", move); track.addEventListener("pointerup", end);
        track.addEventListener("pointercancel", end); track.addEventListener("lostpointercapture", end);
        ev.preventDefault();
        return false;
    };
    // arrows and Page keys move the value; Home and End jump to the ends. One command per gesture, sent on key up.
    // The Z offset: an arrow is one small step, a Page key one big step, each sent at once; held keys don't repeat; Home/End do nothing.
    self.tuneKey = function (r, e) {
        if (self.tuneBlock()) return true;
        var big = r.bigStep, k = e.key;
        if (r.fixed) {
            var zd = { ArrowRight: r.unitStep, ArrowUp: r.unitStep, ArrowLeft: -r.unitStep, ArrowDown: -r.unitStep, PageUp: big, PageDown: -big }[k];
            if (zd === undefined && k !== "Home" && k !== "End") return true;
            if (zd !== undefined && !(e.originalEvent || e).repeat) r.stepBy(zd);
            return false;
        }
        var d = { ArrowRight: r.unitStep, ArrowUp: r.unitStep, ArrowLeft: -r.unitStep, ArrowDown: -r.unitStep, PageUp: big, PageDown: -big }[k];
        if (d !== undefined) r.kbdMove(null, d);
        else if (k === "Home") r.kbdMove(r.min, 0);
        else if (k === "End") r.kbdMove(r.max, 0);
        else return true;
        return false;
    };
    self.tuneKeyUp = function (r, e) { if (r.kbdActive()) r.kbdSend(); return true; };
    self.tuneBlur = function (r) { r.kbdSend(); return true; };
    self.tuneStep = function (r, b) { r.stepBy(b.d); };

    /* ------------------------------ save to config, revert, restart chip ------------------------------ */
    function flashRows(rows) {
        rows.forEach(function (r) { r.flash(false); });
        setTimeout(function () { rows.forEach(function (r) { r.flash(true); }); }, 20);
        setTimeout(function () { rows.forEach(function (r) { r.flash(false); }); }, 460);
    }
    function failText(x, fallback) { return (x && x.responseJSON && x.responseJSON.error) || fallback; }
    // /tune/save and /tune/queue need the Settings permission
    function settingsFail(x, fallback) { return x && x.status === 403 ? "You need the Settings permission to do this." : failText(x, fallback); }
    self.tuneChanged = ko.pureComputed(function () { return self.tuneKnobs().filter(function (r) { return r.changed(); }); });
    self.tuneSaveable = ko.pureComputed(function () { return self.tuneChanged().filter(function (r) { return r.save === "file" || r.save === "probe"; }); });

    // a print runs (OctoPrint's or Klipper's own state): the Z offset is not reverted in one jump under it
    self.tunePrinting = ko.pureComputed(function () {
        var st = self.kstat(), ps = ((st.print_stats || {}).state) || "";
        return self.isPrinting() || self.isPaused() || ps === "printing" || ps === "paused" || !!((st.pause_resume || {}).is_paused);
    });
    var ZOFF_KEEP = "Z offset is left as is during a print — use the step buttons.";
    self.tuneRevert = function () {
        var all = self.tuneChanged();
        if (!all.length || self.tuneBlock()) return;
        var printing = self.tunePrinting(), keepZ = printing && all.some(function (r) { return r.fixed; });
        var rows = printing ? all.filter(function (r) { return !r.fixed; }) : all;
        if (!rows.length) { self.inform("Nothing to revert", ZOFF_KEEP); return; }
        // the commands are fixed when the dialog opens: Revert sends exactly the change set the dialog listed
        var cmds = rows.map(function (r) { return { fixed: r.fixed, cmd: r.revertCmd() }; });
        var names = rows.map(function (r) {
            if (!r.fixed) return r.label.toLowerCase();
            var d = r.revertDelta();
            return "Z offset: " + (d >= 0 ? "raise " : "lower ") + Math.abs(d).toFixed(2) + " mm";
        });
        self.confirm("Revert to printer.cfg?", rows.length + (rows.length === 1 ? " value goes" : " values go") + " back to what printer.cfg says: "
            + names.join(", ") + ". Nothing is written to the file." + (keepZ ? " " + ZOFF_KEEP : ""), "Revert", false, function () {
            if (self.tuneBlock()) return;
            var now = self.tunePrinting();   // a print may have started while the dialog was open
            var script = cmds.filter(function (c) { return !(now && c.fixed); }).map(function (c) { return c.cmd; }).join("\n");
            if (script) self.gcode(script, null, null);
        });
    };

    self.tuneDiffOpen = ko.observable(false);
    self.tuneDiffLines = ko.observableArray([]);
    self.tuneDiffZ = ko.observable(false);
    self.tuneDiffBusy = ko.observable(false);
    var saveJob = null;   // {file: {key: value}, rows, probe: bool} for the open dialog
    function diffLines(text) {
        return String(text || "").split("\n").filter(function (l) { return l !== ""; }).map(function (l) {
            if (/^(\+\+\+|---|@@)/.test(l)) return { t: l, c: "d-head" };
            if (l.charAt(0) === "+") return { t: l, c: "d-add" };
            if (l.charAt(0) === "-") return { t: "−" + l.slice(1), c: "d-del" };
            return { t: l, c: "d-ctx" };
        });
    }
    self.tuneSaveOpen = function () {
        var rows = self.tuneSaveable();
        if (!rows.length || self.tuneBlock()) return;
        var file = {}, fileRows = rows.filter(function (r) { return r.save === "file"; }), probe = rows.some(function (r) { return r.key === "zoff"; });
        fileRows.forEach(function (r) { file[r.key] = Number(plain(r.value())); });
        saveJob = { file: file, fileRows: fileRows, probeRows: rows.filter(function (r) { return r.key === "zoff"; }), probe: probe };
        function show(diff) { self.tuneDiffLines(diffLines(diff)); self.tuneDiffZ(probe); self.tuneDiffOpen(true); }
        if (!fileRows.length) { show(""); return; }
        OctoPrint.get("plugin/" + PLUGIN + "/tune/preview", { data: { changes: JSON.stringify(file) } }).done(function (r) { show(r && r.diff); })
            .fail(function (x) { saveJob = null; self.toast("Couldn't preview the change", "bad", failText(x, "No answer from OctoPrint. Try again.")); });
    };
    // the same diff dialog for a wizard: done(true, response) after a save, done(false, message) when declined or failed
    self.tuneSaveWizard = function (changes, wizard, done) {
        var job = { file: changes, fileRows: [], probeRows: [], probe: false, wizard: wizard, done: done };
        saveJob = job;
        OctoPrint.get("plugin/" + PLUGIN + "/tune/preview", { data: { changes: JSON.stringify(changes), wizard: wizard } })
            .done(function (r) { if (saveJob !== job) return; self.tuneDiffLines(diffLines(r && r.diff)); self.tuneDiffZ(false); self.tuneDiffOpen(true); })
            .fail(function (x) {
                if (saveJob === job) saveJob = null;
                var why = failText(x, "No answer from OctoPrint. Try again.");
                self.toast("Couldn't preview the change", "bad", why);
                done(false, "Couldn't preview the change: " + why);
            });
    };
    // the wizard that opened the dialog is gone: close it without a verdict
    self.tuneSaveWizardAbort = function () {
        if (!saveJob || !saveJob.wizard) return;
        saveJob = null; self.tuneDiffOpen(false);
    };
    self.tuneSaveCancel = function () {
        var job = saveJob; self.tuneDiffOpen(false); saveJob = null;
        if (job && job.done) job.done(false, "Not saved. Press Save to review the change again, or cancel.");
    };
    self.tuneSaveGo = function () {
        var job = saveJob; self.tuneDiffOpen(false); saveJob = null;
        if (!job) return;
        // printer.cfg; after(ok) once it is answered
        function saveFile(after) {
            if (!Object.keys(job.file).length) { after(true); return; }
            self.tuneDiffBusy(true);
            OctoPrint.postJson("plugin/" + PLUGIN + "/tune/save", job.wizard ? { changes: job.file, wizard: job.wizard } : { changes: job.file }).done(function (r) {
                self.toast(r && r.saved === false ? "printer.cfg already has these values" : "Saved to printer.cfg", r && r.saved === false ? "info" : "good", "They apply after the next Klipper restart.");
                flashRows(job.fileRows);
                if (job.done) job.done(true, r);
                after(true);
            }).fail(function (x) {
                var why = settingsFail(x, "No answer from OctoPrint. Try again.");
                self.toast("Couldn't save to printer.cfg", "bad", why);
                if (job.done) job.done(false, "Couldn't save to printer.cfg: " + why);
                after(false);
            }).always(function () { self.tuneDiffBusy(false); });
        }
        if (!job.probe) { saveFile(function () {}); return; }
        // Z offset: Klipper takes it (Z_OFFSET_APPLY_PROBE) and it is noted as ours (/tune/pending) BEFORE printer.cfg changes:
        // a file save lets the restart queue restart Klipper, and a babystep not yet applied would be lost with it. The queue is
        // held for the whole sequence by a lease that ends by itself on the server (a closed page can't leave it held); the
        // hold answers only once no restart is in flight. A user's own Hold is never touched. The page gives up after
        // tuneSeqTimeout ms (a lost run reply) and lets go of the lease.
        var over = false, timer = null;
        function queue(body) { return OctoPrint.postJson("plugin/" + PLUGIN + "/tune/queue", body); }
        function finish() {   // once only: lease released, busy off; false when it already ended
            if (over) return false;
            over = true; clearTimeout(timer); self.tuneDiffBusy(false);
            queue({ action: "release_lease" }).fail(function (x) {
                self.toast("The restart waits up to a minute more", "info", settingsFail(x, "The hold ends by itself within " + HOLD_TTL + " s."));
            });
            return true;
        }
        self.tuneDiffBusy(true);
        queue({ action: "hold", ttl: HOLD_TTL }).done(function () {
            if (over) return;
            timer = setTimeout(function () {
                if (finish()) self.toast("Couldn't confirm the Z offset save — check the console", "bad", "No reply from Klipper in time. The restart queue is released; see the console for whether Z_OFFSET_APPLY_PROBE ran.");
            }, self.tuneSeqTimeout);
            self.gcode("Z_OFFSET_APPLY_PROBE", function (ok) {
                if (over) return;
                if (!ok) {
                    finish();
                    if (Object.keys(job.file).length) self.toast("printer.cfg was not changed", "bad", "Klipper didn't take the Z offset, so nothing was saved. Try again.");
                    return;
                }
                OctoPrint.postJson("plugin/" + PLUGIN + "/tune/pending", {}).done(function () { flashRows(job.probeRows); })
                    .fail(function (x) { self.toast("Couldn't note the Z offset as waiting", "bad", failText(x, "Klipper has it; use Restart now when the printer is idle.")); })
                    .always(function () { if (!over) saveFile(finish); });
            }, null);
        }).fail(function (x) {
            over = true; self.tuneDiffBusy(false);
            self.toast("Nothing was saved", "bad", settingsFail(x, "Couldn't hold the restart queue (no answer from OctoPrint). Try again."));
        });
    };

    self.tuneChip = ko.pureComputed(function () {
        var s = self.tuneState();
        if (!s || !(s.file_changed || s.pending_ours)) return null;
        var keys = Object.keys(s.saved || {}).map(function (k) {
            var r = self.tuneKnobs().filter(function (x) { return x.key === k; })[0]; return r ? r.label : k;
        });
        return { text: "Changes waiting for a restart", keys: keys.join(", "), held: !!s.held, canHold: true, canNow: self.canMachine() };
    });
    self.tuneQueue = function (action) {
        OctoPrint.postJson("plugin/" + PLUGIN + "/tune/queue", { action: action }).fail(function (x) {
            self.toast(action === "now" ? "Couldn't restart Klipper" : "Couldn't change the restart", "bad", settingsFail(x, "No answer from OctoPrint. Try again."));
        });
    };
    self.tuneHold = function () { self.tuneQueue(self.tuneState().held ? "release" : "hold"); };
    self.tuneRestartNow = function () {
        self.confirm("Restart Klipper now?", "Klipper restarts to load the saved changes. The heaters and motors switch off.", "Restart now", true, function () { self.tuneQueue("now"); });
    };

    /* ------------------------------ wiring ------------------------------ */
    var baseMessage = self.onDataUpdaterPluginMessage;
    self.onDataUpdaterPluginMessage = function (plugin, data) {
        if (plugin === PLUGIN && data && data.tune) {
            self.tuneState(data.tune);
            if (data.tune.restarted) self.toast("Klipper restarted with the new settings", "good");
            if (data.tune.error) {
                var err = String(data.tune.error);
                self.toast(/^Paper test/.test(err) ? "Paper test aborted" : "The restart didn't go through", "bad", err.slice(0, 200));
            }
        }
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
