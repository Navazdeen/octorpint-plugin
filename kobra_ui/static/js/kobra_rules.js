/* Kobra UI: Insight -> Rules (rules spec §4; reference docs/superpowers/specs/assets/2026-10-22-rules-reference.html).
   Extends KobraUiViewModel via KobraRules(self, h), called after KobraPlotDraw.

   The list and the editor are rendered from plain data into #kui-rules-list / #kui-rules-editor (every value through esc())
   with delegated events, like the reference. The server owns every check (rules.py): blocked macros, heating without
   heat_ok, "Fill in ADVANCE first"; this file shows its answers. Routes: GET/POST /rules, DELETE /rules/<id>,
   POST /rules/<id>/test {run_macros}, GET/POST /rules/notify, POST /rules/notify/test, POST /rules/notify/topic.
   Fired results arrive as plugin messages {rules_last: {id, last}} (self.rulesLast). */
window.KobraRules = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, store = h.store, esc = h.esc;
    var BASE = "plugin/" + PLUGIN + "/rules";
    var TRIG = {
        print_done: { label: "a print finishes", icon: "fa-flag-checkered" },
        print_started: { label: "a print starts", icon: "fa-play" },
        paused: { label: "the printer pauses", icon: "fa-pause" },
        layer: { label: "layer N starts", icon: "fa-layer-group" },
        klipper_down: { label: "Klipper shuts down", icon: "fa-triangle-exclamation" },
        idle: { label: "it's idle for N minutes", icon: "fa-hourglass-half" },
        temp: { label: "a temperature crosses a value", icon: "fa-temperature-half" }
    };
    var PLACEHOLDERS = ["{file}", "{progress}", "{layer}", "{duration}", "{reason}", "{nozzle}", "{bed}"];
    var SAMPLE = { file: "bracket_v3.gcode", layer: "2", progress: "4 %", duration: "2 h 14 min", reason: "shut down: MCU timer too close", nozzle: "212", bed: "60", printer: "Kobra" };
    var HEATER = { extruder: "Nozzle", heater_bed: "Bed" };
    var LIVE_S = 600;

    var data = { rules: [], macros: [], blocked: [], notify: {} };
    var sel = null, draft = null, dirty = false, loaded = false;
    self.rulesOn = ko.observable(0); self.rulesLastSent = ko.observable("");

    function u(p) { return BASE + (p || ""); }
    function errText(x, fallback) {
        var j = x && x.responseJSON;
        if (j && j.error) return String(j.error);
        if (x && x.status === 403) return "You need the settings permission to change rules.";
        if (x && x.status === 0) return "OctoPrint didn't answer. Check the connection.";
        return fallback;
    }
    function req(method, path, body) {
        return new Promise(function (res, rej) {
            (method === "GET" ? OctoPrint.get(u(path)) : method === "DELETE" ? OctoPrint.ajax("DELETE", u(path)) : OctoPrint.postJson(u(path), body || {})).done(res).fail(rej);
        });
    }
    function $id(id) { return document.getElementById(id); }
    function clone(o) { return JSON.parse(JSON.stringify(o)); }
    function ago(at) {
        var s = Date.now() / 1000 - at;
        if (s < 90) return "just now";
        if (s < 3600) return Math.round(s / 60) + " min ago";
        if (s < 86400) return Math.round(s / 3600) + " h ago";
        return Math.round(s / 86400) === 1 ? "yesterday" : Math.round(s / 86400) + " days ago";
    }
    function failed(res) { return /^failed|, failed|rate limited|queue full/.test(res || ""); }
    function fill(s) { return esc(s || "").replace(/\{(\w+)\}/g, function (m, k) { return SAMPLE[k] !== undefined ? esc(SAMPLE[k]) : m; }); }
    function needs(r) {
        for (var i = 0; i < r.actions.length; i++) {
            var m = /(?:^|\s)([A-Z][A-Z0-9_]*)=(?:\s|$)/.exec(r.actions[i].params || "");
            if (r.actions[i].type === "macro" && m) return "Fill in " + m[1] + " first";
        }
        return "";
    }
    function macroInfo(name) { return data.macros.filter(function (m) { return m.name === name; })[0] || null; }

    /* ---------------- sentence ---------------- */
    function summary(r) {
        var t = r.trigger, w;
        if (t.type === "layer") w = "layer " + t.layer + " starts";
        else if (t.type === "idle") w = "it's idle for " + t.minutes + " min";
        else if (t.type === "temp") w = HEATER[t.heater].toLowerCase() + " goes " + t.dir + " " + t.value + " °C";
        else if (t.type === "print_done") w = { complete: "a print finishes", error: "a print fails", cancelled: "a print is cancelled", any: "a print ends" }[t.result || "complete"];
        else w = TRIG[t.type].label;
        var c = r.conditions.map(function (c) {
            return c.type === "file_contains" ? "the file name has “" + c.text + "”" : c.type === "pen" ? "the pen is " + (c.state === "mounted" ? "mounted" : "off")
                : HEATER[c.heater].toLowerCase() + " is " + c.dir + " " + c.value + " °C";
        });
        var a = r.actions.map(function (a) { return a.type === "notify" ? (a.snapshot ? "notify me with a snapshot" : "notify me") : a.type === "macro" ? a.name : "heaters off"; });
        return "When " + esc(w) + (c.length ? " and " + esc(c.join(" and ")) : "") + " → <em>" + esc(a.join(", ")) + "</em>";
    }

    /* ---------------- list ---------------- */
    function renderList() {
        var el = $id("kui-rules-list"); if (!el) return;
        var now = Date.now() / 1000, on = 0, lastSent = 0;
        var html = '<button type="button" class="kr-new" id="kui-rule-new"><span><i class="kr-ico fa-solid fa-plus" aria-hidden="true"></i>New rule</span>' +
            '<small>When something happens, notify me, cool down or run a macro</small></button>';
        data.rules.forEach(function (r) {
            if (r.enabled) on++;
            var last = r.last || {}, lock = needs(r);
            if (last.at && /sent/.test(last.result || "")) lastSent = Math.max(lastSent, last.at);
            var lastHtml = last.at
                ? (now - last.at < LIVE_S ? '<i class="kr-ico fa-solid fa-circle im-live kr-livedot" aria-hidden="true"></i>' : "") + "<span>" + esc(ago(last.at)) + "</span>" +
                  (failed(last.result) ? '<span class="kr-tag bad"><i class="kr-ico fa-solid fa-triangle-exclamation im-warn" aria-hidden="true"></i>' + esc(last.result) + "</span>" : "<span>· " + esc(last.result) + "</span>")
                : "<span>Never fired</span>";
            html += '<div class="kr-card' + (sel === r.id ? " sel" : "") + '" data-id="' + esc(r.id) + '" role="button" tabindex="0" aria-pressed="' + (sel === r.id) + '">' +
                '<div class="kr-r1"><span class="kr-name">' + esc(r.name) + "</span>" + (r.starter ? '<span class="kr-tag starter">Starter</span>' : "") +
                '<button type="button" class="kr-tog" role="switch" aria-checked="' + !!r.enabled + '" aria-label="Rule on" data-tog="' + esc(r.id) + '"' +
                (lock && !r.enabled ? ' disabled title="' + esc(lock) + '"' : "") + "></button></div>" +
                '<div class="kr-summary">' + summary(r) + "</div>" +
                '<div class="kr-r3">' + lastHtml + (lock ? '<span class="kr-tag warn"><i class="kr-ico fa-solid fa-pen" aria-hidden="true"></i>' + esc(lock) + "</span>" : "") + "</div></div>";
        });
        el.innerHTML = html;
        $id("kui-rules-count").textContent = data.rules.length + " rules · " + on + " on";
        self.rulesOn(on); self.rulesLastSent(lastSent ? ago(lastSent) : "");
    }

    /* ---------------- editor ---------------- */
    function trigFields(t) {
        var opt = function (v, label, cur) { return '<option value="' + v + '"' + (v === cur ? " selected" : "") + ">" + label + "</option>"; };
        if (t.type === "layer") return '<div class="kr-inline">Layer <input class="kr-in num" data-tf="layer" inputmode="numeric" value="' + esc(t.layer) + '" aria-label="Layer"></div>';
        if (t.type === "idle") return '<div class="kr-inline">For <input class="kr-in num" data-tf="minutes" inputmode="numeric" value="' + esc(t.minutes) + '" aria-label="Minutes"> minutes, not printing</div>';
        var kind = '<select class="kr-sel" data-tf="kind" aria-label="Kind">' + opt("print", "3D prints", t.kind) + opt("plot", "plots", t.kind) + opt("any", "both", t.kind) + "</select>";
        if (t.type === "print_done") return '<div class="kr-inline">Ending as <select class="kr-sel" data-tf="result" aria-label="Result">' + opt("complete", "finished", t.result) + opt("error", "failed", t.result) +
            opt("cancelled", "cancelled", t.result) + opt("any", "any", t.result) + "</select> for " + kind + "</div>";
        if (t.type === "print_started") return '<div class="kr-inline">For ' + kind + "</div>";
        if (t.type === "temp") return '<div class="kr-inline"><select class="kr-sel" data-tf="heater" aria-label="Heater">' + opt("extruder", "Nozzle", t.heater) + opt("heater_bed", "Bed", t.heater) +
            '</select><select class="kr-sel" data-tf="dir" aria-label="Direction">' + opt("above", "rises above", t.dir) + opt("below", "falls below", t.dir) +
            '</select><input class="kr-in num" data-tf="value" inputmode="decimal" value="' + esc(t.value) + '" aria-label="Temperature"> °C</div>';
        if (t.type === "klipper_down") return '<div class="kr-inline kr-quiet">Shutdown or error. {reason} carries Klipper’s message.</div>';
        return '<div class="kr-inline kr-quiet">Runout, M600 or you. {reason} says which.</div>';
    }
    function condBlock(c, i) {
        var opt = function (v, label, cur) { return '<option value="' + v + '"' + (v === cur ? " selected" : "") + ">" + label + "</option>"; };
        var type = '<select class="kr-sel" data-ct="' + i + '" aria-label="Condition">' + opt("file_contains", "The file name contains", c.type) + opt("temp", "A temperature", c.type) + opt("pen", "The plotter pen", c.type) + "</select>";
        var body = c.type === "file_contains" ? '<input class="kr-in wide" data-cf="' + i + ':text" value="' + esc(c.text) + '" aria-label="Text" maxlength="40">'
            : c.type === "pen" ? '<select class="kr-sel" data-cf="' + i + ':state" aria-label="Pen">' + opt("off", "is off", c.state) + opt("mounted", "is mounted", c.state) + "</select>"
            : '<select class="kr-sel" data-cf="' + i + ':heater" aria-label="Heater">' + opt("extruder", "Nozzle", c.heater) + opt("heater_bed", "Bed", c.heater) +
              '</select> is <select class="kr-sel" data-cf="' + i + ':dir" aria-label="Direction">' + opt("above", "above", c.dir) + opt("below", "below", c.dir) +
              '</select><input class="kr-in num" data-cf="' + i + ':value" inputmode="decimal" value="' + esc(c.value) + '" aria-label="Temperature"> °C';
        return '<div class="kr-block cond"><div class="kr-bh"><i class="kr-ico fa-solid fa-filter kr-lead" aria-hidden="true"></i>' + type +
            '<button type="button" class="kb sm kr-x" data-rmc="' + i + '" aria-label="Remove condition"><i class="kr-ico fa-solid fa-xmark" aria-hidden="true"></i></button></div>' +
            '<div class="kr-inline">' + body + "</div></div>";
    }
    function actBlock(a, i) {
        var label = a.type === "notify" ? "Notify me" : a.type === "macro" ? "Run a macro" : "Turn off heaters";
        var icon = a.type === "notify" ? "fa-bell" : a.type === "macro" ? "fa-terminal" : "fa-fire-flame-simple";
        var head = '<div class="kr-bh"><i class="kr-ico fa-solid ' + icon + ' kr-lead" aria-hidden="true"></i><span>' + label + "</span>" +
            (draft.actions.length > 1 ? '<button type="button" class="kb sm kr-x" data-rma="' + i + '" aria-label="Remove action"><i class="kr-ico fa-solid fa-xmark" aria-hidden="true"></i></button>' : "") + "</div>";
        if (a.type === "notify") {
            return '<div class="kr-block act">' + head +
                '<input class="kr-in" data-title="' + i + '" value="' + esc(a.title) + '" aria-label="Title" maxlength="80">' +
                '<textarea class="kr-in" data-msg="' + i + '" aria-label="Message" maxlength="500">' + esc(a.message) + "</textarea>" +
                '<div class="kr-ph" data-ph="' + i + '">' + PLACEHOLDERS.map(function (p) { return '<button type="button">' + p + "</button>"; }).join("") + "</div>" +
                '<div class="kr-inline"><span class="kr-seg" role="group" aria-label="Priority">' + ["low", "normal", "high"].map(function (p) {
                    return '<button type="button" data-pri="' + i + ":" + p + '" class="' + (a.priority === p ? "on" : "") + '" aria-pressed="' + (a.priority === p) + '">' + p[0].toUpperCase() + p.slice(1) + "</button>";
                }).join("") + "</span>" +
                '<label class="kr-check"><input type="checkbox" data-snap="' + i + '"' + (a.snapshot ? " checked" : "") + '><i class="kr-ico fa-solid fa-camera" aria-hidden="true"></i>Attach a snapshot</label></div></div>';
        }
        if (a.type === "macro") {
            var m = macroInfo(a.name);
            var names = data.macros.map(function (x) { return x.name; });
            if (a.name && names.indexOf(a.name) < 0) names.unshift(a.name);
            var shown = data.blocked.slice(0, 5).join(", ") + (data.blocked.length > 5 ? " and " + (data.blocked.length - 5) + " more" : "");
            return '<div class="kr-block act">' + head +
                '<div class="kr-inline"><select class="kr-sel" data-mac="' + i + '" aria-label="Macro">' + names.map(function (n) { return '<option value="' + esc(n) + '"' + (n === a.name ? " selected" : "") + ">" + esc(n) + "</option>"; }).join("") + "</select>" +
                '<input class="kr-in mono grow" data-par="' + i + '" value="' + esc(a.params || "") + '" placeholder="KEY=VALUE" aria-label="Parameters" maxlength="200" spellcheck="false"></div>' +
                (m && m.description ? '<span class="kr-hint">' + esc(m.description) + "</span>" : "") +
                (m && m.heats ? '<div class="kr-confirm"><span><i class="kr-ico fa-solid fa-fire-flame-curved" aria-hidden="true"></i> ' + esc(a.name) +
                    ' heats the printer. This rule could switch heaters on while nobody is watching.</span><label class="kr-check"><input type="checkbox" id="kui-rule-heatok"' + (draft.heat_ok ? " checked" : "") +
                    '>Allow this rule to heat</label></div>' : "") +
                (shown ? '<div class="kr-blocked"><i class="kr-ico fa-solid fa-lock" aria-hidden="true"></i><span>Macros that move, home, probe or start a print aren’t listed: ' + esc(shown) + ".</span></div>" : "") + "</div>";
        }
        return '<div class="kr-block act">' + head + '<div class="kr-inline kr-quiet">Sends TURN_OFF_HEATERS. Always allowed, even during a plot.</div></div>';
    }
    function renderEditor() {
        var el = $id("kui-rules-editor-body"); if (!el) return;
        if (!draft) { el.innerHTML = '<p class="kr-quiet">Pick a rule, or make a new one.</p>'; return; }
        $id("kui-rule-name").value = draft.name;
        var t = draft.trigger;
        var h = '<div class="kr-clause"><span class="kr-word">when</span><div class="kr-stack"><div class="kr-block"><div class="kr-bh"><i class="kr-ico fa-solid ' + TRIG[t.type].icon + ' kr-lead" aria-hidden="true"></i>' +
            '<select class="kr-sel grow" id="kui-rule-trig" aria-label="Trigger">' + Object.keys(TRIG).map(function (k) { return '<option value="' + k + '"' + (k === t.type ? " selected" : "") + ">" + TRIG[k].label + "</option>"; }).join("") +
            "</select></div>" + trigFields(t) + "</div></div></div>";
        h += '<div class="kr-clause"><span class="kr-word">and</span><div class="kr-stack">' + draft.conditions.map(condBlock).join("") +
            (draft.conditions.length < 3 ? '<button type="button" class="kr-add" id="kui-rule-addc"><i class="kr-ico fa-solid fa-plus" aria-hidden="true"></i>Add condition</button>' : "") + "</div></div>";
        h += '<div class="kr-clause"><span class="kr-word">do</span><div class="kr-stack">' + draft.actions.map(actBlock).join("") +
            (draft.actions.length < 3 ? '<div class="kr-inline"><button type="button" class="kr-add" data-adda="notify"><i class="kr-ico fa-solid fa-bell" aria-hidden="true"></i>Notify me</button>' +
                '<button type="button" class="kr-add" data-adda="macro"><i class="kr-ico fa-solid fa-terminal" aria-hidden="true"></i>Run a macro</button>' +
                '<button type="button" class="kr-add" data-adda="heaters_off"><i class="kr-ico fa-solid fa-fire-flame-simple" aria-hidden="true"></i>Heaters off</button></div>' : "") + "</div></div>";
        h += '<div class="kr-clause"><span class="kr-word">limit</span><div class="kr-stack"><div class="kr-inline">Not again within <input class="kr-in num" id="kui-rule-cool" inputmode="numeric" value="' + esc(draft.cooldown_min || 0) +
            '" aria-label="Cooldown minutes"> minutes <span class="kr-quiet">· 0 = once per print or until it clears</span></div></div></div>';
        var n = draft.actions.filter(function (a) { return a.type === "notify"; })[0];
        if (n) {
            h += '<div class="kr-preview"><h3><i class="kr-ico fa-solid fa-eye" aria-hidden="true"></i>On your phone</h3><div class="kr-phone"><span class="kr-appi"><i class="kr-ico fa-solid fa-bell" aria-hidden="true"></i></span><div><b>' + fill(n.title) +
                (n.priority === "high" ? ' <i class="kr-ico fa-solid fa-angles-up kr-high" aria-hidden="true"></i>' : "") + "</b><p>" + fill(n.message) + "</p>" +
                (n.snapshot ? '<div class="kr-snap"><i class="kr-ico fa-solid fa-camera" aria-hidden="true"></i><span>webcam snapshot</span></div>' : "") + "</div></div></div>";
        }
        el.innerHTML = h;
        var saved = data.rules.filter(function (r) { return r.id === draft.id; })[0];
        var lock = needs(draft);
        status(lock ? ["fa-pen", "warn", lock + ", then switch the rule on."]
            : saved && saved.last && saved.last.at && failed(saved.last.result) ? ["fa-triangle-exclamation im-warn", "bad", "Last run " + ago(saved.last.at) + ": " + saved.last.result + "."]
            : ["", "", "Test sends the notification now with sample values. Macros run only if you tick “also run the macro”."]);
        $id("kui-rule-dup").disabled = $id("kui-rule-del").disabled = !draft.id;
    }
    function status(s) {
        var el = $id("kui-rule-status"); if (!el) return;
        el.innerHTML = (s[0] ? '<i class="kr-ico fa-solid ' + s[0] + " kr-" + s[1] + '" aria-hidden="true"></i>' : "") + "<span>" + esc(s[2]) + "</span>";
    }
    function render() { renderList(); renderEditor(); }
    function pick(id) {
        var r = data.rules.filter(function (x) { return x.id === id; })[0];
        sel = r ? r.id : null; draft = r ? clone(r) : null; dirty = false;
        if ($id("kui-rule-runmac")) $id("kui-rule-runmac").checked = false;   // "also run the macro" is per test, never carried over
        render();
        if (window.matchMedia("(max-width: 640px)").matches && draft) $id("kui-rules-editor").classList.add("open");
    }

    /* ---------------- server ---------------- */
    self.rulesLoad = function () {
        return req("GET").then(function (r) {
            data = r; loaded = true;
            if (!sel || !data.rules.some(function (x) { return x.id === sel; })) { sel = data.rules[0] ? data.rules[0].id : null; draft = null; }
            if (!draft || !dirty) { var cur = data.rules.filter(function (x) { return x.id === sel; })[0]; draft = cur ? clone(cur) : draft; }
            render(); ntfyRender();
        }, function (x) { self.toast("Couldn't load the rules.", "bad", errText(x, "Reload the page.")); });
    };
    function save(rule, quiet) {
        return req("POST", "", rule).then(function (saved) {
            var i = data.rules.findIndex(function (r) { return r.id === saved.id; });
            if (i >= 0) data.rules[i] = saved; else data.rules.push(saved);
            if (!quiet) { sel = saved.id; draft = clone(saved); dirty = false; }
            render();
            if (!quiet) status(["fa-circle-check im-pop", "good", "Saved."]);
            return saved;
        }, function (x) { var e = errText(x, "Couldn't save the rule."); if (quiet) self.toast(e, "bad"); else status(["fa-circle-exclamation", "bad", e]); throw x; });
    }
    // test routes answer 202 {job} at once; the result arrives as a plugin message {rules_test: {job, result}}
    var tests = {};
    function startTest(path, body, done) {
        return req("POST", path, body).then(function (r) { tests[r.job] = done; }, function (x) { done(null, errText(x, "The test didn't run.")); });
    }
    self.rulesTestDone = function (d) { var f = tests[d.job]; if (f) { delete tests[d.job]; f(d.result); } };
    self.rulesLast = function (d) {
        var r = data.rules.filter(function (x) { return x.id === d.id; })[0];
        if (r) { r.last = d.last; renderList(); }
    };

    /* ---------------- ntfy ---------------- */
    function drawQR(text) {
        // vendor/qrcode.js shares this plugin's bundle scope in OctoPrint (its `var qrcode` is not on window)
        var make = typeof qrcode === "function" ? qrcode : window.qrcode;
        var c = $id("kui-ntfy-qr"); if (!c || !make) return;
        var q = make(0, "M"); q.addData(text); q.make();
        var n = q.getModuleCount(), m = 2, s = n + m * 2, x = c.getContext("2d");
        c.width = s; c.height = s;
        x.fillStyle = "#fff"; x.fillRect(0, 0, s, s); x.fillStyle = "#111";
        for (var r = 0; r < n; r++) for (var col = 0; col < n; col++) if (q.isDark(r, col)) x.fillRect(col + m, r + m, 1, 1);
    }
    function ntfyRender() {
        var nf = data.notify || {};
        var tested = store("ntfy.tested") === "1";
        var sum = $id("kui-ntfy-sum");
        if (!nf.topic && nf.configured) sum.innerHTML = "Phone notifications are set up. Ask an admin for the topic.";
        else if (!nf.topic) sum.innerHTML = "Not set up yet. Scan the code with the ntfy app, then send a test.";
        else sum.innerHTML = "Sending to <b>" + esc(nf.server.replace(/^https?:\/\//, "") + "/" + nf.topic) + "</b>" + (tested ? "" : " · send a test to check it");
        if (nf.topic) {
            $id("kui-ntfy-topic").value = nf.topic; $id("kui-ntfy-server").value = nf.server || ""; $id("kui-ntfy-click").value = nf.click_url || "";
            $id("kui-ntfy-token").placeholder = nf.has_token ? "Saved. Type to replace it" : "tk_… for a reserved topic";
            drawQR(nf.server + "/" + nf.topic);
        }
        setFold(!tested && !!nf.topic);
    }
    function setFold(open) { $id("kui-ntfy-body").hidden = !open; $id("kui-ntfy-fold").setAttribute("aria-expanded", String(open)); }
    function ntfyResult(ok, text) {
        var el = $id("kui-ntfy-result");
        el.hidden = false; el.className = "kr-result " + (ok ? "good" : "bad");
        el.innerHTML = '<i class="kr-ico fa-solid ' + (ok ? "fa-circle-check im-pop" : "fa-circle-exclamation") + '" aria-hidden="true"></i>' + esc(text);
    }

    /* ---------------- events ---------------- */
    function act(i) { return draft.actions[+i]; }
    function touch() { dirty = true; }
    $(document).on("click", "#kui-insight", function (e) {
        var t = e.target.closest("button, .kr-card"); if (!t || !this.contains(t)) return;
        if (t.dataset.tog !== undefined) {
            var r = data.rules.filter(function (x) { return x.id === t.dataset.tog; })[0];
            if (r) save(Object.assign(clone(r), { enabled: !r.enabled }), true).catch(function () {});
            e.stopPropagation(); return;
        }
        if (t.classList.contains("kr-card")) { pick(t.dataset.id); return; }
        if (t.id === "kui-rule-new" || t.id === "kui-rule-new2") {
            sel = null; dirty = true;
            draft = { name: "New rule", enabled: false, trigger: { type: "print_done", result: "complete", kind: "print" }, conditions: [],
                actions: [{ type: "notify", title: "Print finished", message: "{file} in {duration}.", priority: "normal", snapshot: false }], cooldown_min: 0, heat_ok: false };
            render(); if (window.matchMedia("(max-width: 640px)").matches) $id("kui-rules-editor").classList.add("open");
            $id("kui-rule-name").focus(); $id("kui-rule-name").select(); return;
        }
        if (!draft) return;
        if (t.id === "kui-rule-back") { $id("kui-rules-editor").classList.remove("open"); return; }
        if (t.id === "kui-rule-addc" && draft.conditions.length < 3) { draft.conditions.push({ type: "file_contains", text: "" }); touch(); renderEditor(); return; }
        if (t.dataset.rmc !== undefined) { draft.conditions.splice(+t.dataset.rmc, 1); touch(); renderEditor(); return; }
        if (t.dataset.rma !== undefined && draft.actions.length > 1) { draft.actions.splice(+t.dataset.rma, 1); touch(); renderEditor(); return; }
        if (t.dataset.adda && draft.actions.length < 3) {
            var k = t.dataset.adda, first = data.macros.filter(function (m) { return !m.heats; })[0];
            draft.actions.push(k === "notify" ? { type: "notify", title: "Printer", message: "", priority: "normal", snapshot: false }
                : k === "macro" ? { type: "macro", name: first ? first.name : "COOLDOWN", params: "" } : { type: "heaters_off" });
            touch(); renderEditor(); return;
        }
        if (t.dataset.pri) { var p = t.dataset.pri.split(":"); act(p[0]).priority = p[1]; touch(); renderEditor(); return; }
        if (t.parentElement && t.parentElement.dataset.ph !== undefined) {
            var i = t.parentElement.dataset.ph, ta = document.querySelector("#kui-rules-editor [data-msg='" + i + "']");
            var at = ta.selectionStart !== undefined && document.activeElement === ta ? ta.selectionStart : (ta._caret !== undefined ? ta._caret : ta.value.length);
            ta.value = ta.value.slice(0, at) + t.textContent + ta.value.slice(at);
            act(i).message = ta.value; touch(); renderEditor();
            var nt = document.querySelector("#kui-rules-editor [data-msg='" + i + "']"); nt.focus(); nt.setSelectionRange(at + t.textContent.length, at + t.textContent.length);
            return;
        }
        if (t.id === "kui-rule-save") {
            draft.name = $id("kui-rule-name").value.trim();
            var heats = draft.actions.some(function (a) { var m = a.type === "macro" && macroInfo(a.name); return m && m.heats; });
            if (heats && !draft.heat_ok) { status(["fa-fire-flame-curved", "warn", "Tick “Allow this rule to heat” to save it, or pick a macro that doesn’t heat."]); return; }
            save(draft).catch(function () {}); return;
        }
        if (t.id === "kui-rule-test") {
            if (!draft.id || dirty) { status(["fa-circle-info", "", "Save your changes first, then test."]); return; }
            var run = $id("kui-rule-runmac").checked;
            status(["fa-spinner fa-spin", "", "Sending a test…"]);
            startTest("/" + encodeURIComponent(draft.id) + "/test", { run_macros: run }, function (result, err) {
                if (err) { status(["fa-circle-exclamation", "bad", err]); return; }
                status([failed(result) ? "fa-circle-exclamation" : "fa-paper-plane im-pop", failed(result) ? "bad" : "good", "Test: " + result + "."]);
            });
            return;
        }
        if (t.id === "kui-rule-dup" && draft.id) {
            var c = clone(draft); delete c.id; c.name = (draft.name + " copy").slice(0, 60); c.enabled = false; c.starter = false;
            save(c).catch(function () {}); return;
        }
        if (t.id === "kui-rule-del" && draft.id) {
            var id = draft.id, name = draft.name;
            self.confirm("Delete this rule?", "“" + name + "” stops running. This can’t be undone.", "Delete", true, function () {
                req("DELETE", "/" + encodeURIComponent(id)).then(function () {
                    data.rules = data.rules.filter(function (r) { return r.id !== id; });
                    $id("kui-rules-editor").classList.remove("open");
                    pick(data.rules[0] ? data.rules[0].id : null);
                }, function (x) { self.toast(errText(x, "Couldn't delete the rule."), "bad"); });
            });
            return;
        }
    });
    $(document).on("click", "#kui-ntfy", function (e) {
        var t = e.target.closest("button"); if (!t) return;
        if (t.id === "kui-ntfy-fold") { setFold($id("kui-ntfy-body").hidden); return; }
        if (t.id === "kui-ntfy-test") {
            ntfyResult(true, "Sending…");
            startTest("/notify/test", { snapshot: $id("kui-ntfy-snap").checked }, function (result, err) {
                if (err) { ntfyResult(false, err); return; }
                var good = /^sent/.test(result);
                ntfyResult(good, good ? "Sent. Check your phone." : result);
                if (good) { store("ntfy.tested", "1"); ntfyRender(); }
            });
            return;
        }
        if (t.id === "kui-ntfy-newtopic") {
            self.confirm("Make a new topic?", "Your phone stops getting notifications until you subscribe to the new topic.", "New topic", false, function () {
                req("POST", "/notify/topic").then(function (r) { data.notify.topic = r.topic; store("ntfy.tested", "0"); ntfyRender(); }, function (x) { self.toast(errText(x, "Couldn't make a topic."), "bad"); });
            });
            return;
        }
        if (t.id === "kui-ntfy-copy") {
            var txt = $id("kui-ntfy-server").value.replace(/\/$/, "") + "/" + $id("kui-ntfy-topic").value;
            try { navigator.clipboard.writeText(txt).then(function () { self.toast("Topic address copied.", "good"); }, function () { $id("kui-ntfy-topic").select(); }); } catch (er) { $id("kui-ntfy-topic").select(); }
            return;
        }
        if (t.id === "kui-ntfy-save") {
            var tok = $id("kui-ntfy-token").value;
            req("POST", "/notify", { server: $id("kui-ntfy-server").value, topic: $id("kui-ntfy-topic").value, click_url: $id("kui-ntfy-click").value, token: tok ? tok : null })
                .then(function (r) { data.notify = Object.assign(data.notify, r); $id("kui-ntfy-token").value = ""; ntfyRender(); setFold(true); ntfyResult(true, "Saved."); },
                      function (x) { ntfyResult(false, errText(x, "Couldn't save the settings.")); });
        }
    });
    $(document).on("change", "#kui-rules-editor", function (e) {
        var t = e.target; if (!draft) return;
        if (t.id === "kui-rule-trig") {
            var k = t.value;
            draft.trigger = k === "layer" ? { type: k, layer: 2 } : k === "idle" ? { type: k, minutes: 10 } : k === "temp" ? { type: k, heater: "extruder", dir: "above", value: 60 }
                : k === "print_done" ? { type: k, result: "complete", kind: "print" } : k === "print_started" ? { type: k, kind: "print" } : { type: k };
        } else if (t.dataset.tf) {
            var v = t.value; draft.trigger[t.dataset.tf] = /^(layer|minutes|value)$/.test(t.dataset.tf) ? Number(v) : v;
        } else if (t.dataset.ct !== undefined) {
            draft.conditions[+t.dataset.ct] = t.value === "file_contains" ? { type: t.value, text: "" } : t.value === "pen" ? { type: t.value, state: "off" } : { type: t.value, heater: "extruder", dir: "above", value: 50 };
        } else if (t.dataset.cf) {
            var p = t.dataset.cf.split(":"); draft.conditions[+p[0]][p[1]] = p[1] === "value" ? Number(t.value) : t.value;
        } else if (t.dataset.mac !== undefined) {
            act(t.dataset.mac).name = t.value; act(t.dataset.mac).params = "";
        } else if (t.dataset.par !== undefined) {
            act(t.dataset.par).params = t.value.trim();
        } else if (t.dataset.snap !== undefined) {
            act(t.dataset.snap).snapshot = t.checked;
        } else if (t.id === "kui-rule-heatok") {
            draft.heat_ok = t.checked; touch(); return;
        } else if (t.id === "kui-rule-cool") {
            draft.cooldown_min = Number(t.value) || 0; touch(); return;
        } else if (t.id === "kui-rule-runmac") { return; }
        else return;
        touch(); renderEditor();
    });
    $(document).on("input", "#kui-rules-editor", function (e) {
        var t = e.target; if (!draft) return;
        if (t.dataset.title !== undefined) act(t.dataset.title).title = t.value;
        else if (t.dataset.msg !== undefined) act(t.dataset.msg).message = t.value;
        else if (t.id === "kui-rule-name") draft.name = t.value;
        else return;
        touch();
        var n = draft.actions.filter(function (a) { return a.type === "notify"; })[0], ph = document.querySelector("#kui-rules-editor .kr-phone");
        if (n && ph) { ph.querySelector("b").innerHTML = fill(n.title) + (n.priority === "high" ? ' <i class="kr-ico fa-solid fa-angles-up kr-high" aria-hidden="true"></i>' : ""); ph.querySelector("p").innerHTML = fill(n.message); }
    });
    // the caret survives the click on a placeholder button (focus moves to the button first)
    $(document).on("blur", "#kui-rules-editor textarea", function (e) { e.target._caret = e.target.selectionStart; });
    $(document).on("keydown", "#kui-rules-list", function (e) {
        if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("kr-card")) { e.preventDefault(); pick(e.target.dataset.id); }
    });

    self.insightEnter = function () { self.rulesLoad(); };
};
