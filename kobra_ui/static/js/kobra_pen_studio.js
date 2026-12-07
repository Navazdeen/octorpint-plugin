/* Kobra UI pen studio (spec 2026-12-06-pen-studio): the Library's "Write by hand" and "Draw a picture" tiles and their
 * two studios. Everything runs in this browser: PenGPT's engine in a module worker (js/pen/engine.js), the PDF's text
 * (js/pen/pdftext.js), the sheets (js/pen/layout.js) and the SVGs (js/pen/svg.js). Save uploads an ordinary pen design
 * (pen-note: sheet-NN.svg; pen-drawing: drawing.svg) and opens it on the workbench.
 *
 * self.penStudio()            null | "write" | "draw"
 * self.penOpen(mode, id?)     opens a studio (?kui=plot&studio=<mode>[&design=<id>]); with id, its latest settings
 * self.penSave()              uploads (a new design, or a revision of the one being edited), then self.plotOpen(id, rev)
 *
 * The user's own hands (spec 2026-12-06-pen-hand §5): fitted on the Rock 5C from a photo of the template sheet, kept by the
 * plugin (/pen/hands). A hand is "user:<id>" in penHand and in a note's meta; its style (Float32Array) goes to the engine.
 */
window.KobraPenStudio = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, E = window.KobraPenEngine, T = window.KobraPenPdf, L = window.KobraPenLayout, S = window.KobraPenSvg;
    if (!E || !T || !L || !S) return;
    var SHEET = [180, 190], MAX_SHEETS = 20, TEXT_MAX = 65536, CAPTION_XH = 4, TPL = window.KobraPenTemplate;
    // PenGPT's own ideas (web/index.html, IDEAS), for "Surprise me" and the Ideas chips
    var IDEAS = ("a cat|a rabbit|a castle|a bicycle|a sunflower|a tennis racket|a teapot with a face|a snail on wheels|an elephant with wings|" +
        "a mushroom house|a pumpkin with cat ears|an owl wearing glasses|a whale on wheels|a lighthouse|a sailboat|a pickup truck|a cactus with legs|" +
        "a snowman with antlers|a turtle with a castle on its back|a duck wearing a top hat|a rocket|a giraffe|a windmill|a robot|a dragon").split("|");

    function url(p) { return "plugin/" + PLUGIN + p; }      // OctoPrint's client adds its own base URL
    function staticUrl(p) { return new URL(BASEURL + "plugin/" + PLUGIN + "/static/" + p, location.href).href; }
    function jq(d) { return new Promise(function (res, rej) { d.done(res).fail(rej); }); }
    function errText(x, dflt) {
        if (x && x.responseJSON && x.responseJSON.error) return String(x.responseJSON.error);
        if (x && x.message) return String(x.message);
        return dflt;
    }
    function dot(s) { return String(s).replace(/\.?$/, "."); }
    function mb(bytes) { var m = bytes / 1e6; return (m < 10 ? m.toFixed(1) : String(Math.round(m))) + " MB"; }
    function n1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
    function pathD(strokes, f) {
        f = f || function (p) { return p; };
        return strokes.filter(function (s) { return s.length; }).map(function (s) {
            return "M" + s.map(function (p) { var q = f(p); return q[0].toFixed(2) + " " + q[1].toFixed(2); }).join(" L");
        }).join(" ");
    }
    function bbox(strokes) {
        var b = [Infinity, Infinity, -Infinity, -Infinity];
        strokes.forEach(function (s) { s.forEach(function (p) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }); });
        return b;
    }

    /* ====================== state ====================== */
    self.penStudio = ko.observable(null);
    var editing = ko.observable(null);                   // {id, name}: Save adds a revision to it
    var dirty = ko.observable(false);                    // something made that isn't saved
    self.penErr = ko.observable("");
    self.penSaving = ko.observable(false);

    /* ---- the models: downloaded once by the plugin, loaded into this page's worker ---- */
    var engine = null, loaded = {}, loading = {};
    self.penModel = ko.observable({ state: "idle" });     // idle | need | getting | loading | ready | failed
    self.penModelText = ko.pureComputed(function () {
        var m = self.penModel();
        if (m.state === "ready") return m.text;
        if (m.state === "getting") return "Getting the pen models · " + Math.round(100 * (m.got || 0) / (m.total || 1)) + " %";
        if (m.state === "loading") return "Loading the " + (self.penStudio() === "draw" ? "drawing" : "hand") + " model" + (m.total ? " · " + Math.round(100 * m.got / m.total) + " %" : "…");
        if (m.state === "failed") return m.error || "The pen models didn't download";
        if (m.state === "need") return "The pen models aren't on the printer yet";
        return "Checking the pen models…";
    });
    self.penModelReady = ko.pureComputed(function () { return self.penModel().state === "ready"; });
    var pin = "";                                         // the weights' pinned SHA-256: a new pin is a new URL (cached a year)
    function eng() {
        if (!engine) engine = E.create({ url: new URL(BASEURL + url("/pengpt/pengpt.npz") + (pin ? "?v=" + pin.slice(0, 16) : ""), location.href).href, workerUrl: staticUrl("js/pen/worker_boot.js") });
        return engine;
    }
    function loadModel(mode) {
        if (loaded[mode]) return Promise.resolve(loaded[mode]);
        if (loading[mode]) return loading[mode];
        var parts = {};
        if (self.penStudio() === mode) self.penModel({ state: "loading", got: 0, total: 0 });
        loading[mode] = eng().load(mode, function (got, total, name) {
            parts[name || "?"] = [got, total];
            var g = 0, t = 0; Object.keys(parts).forEach(function (k) { g += parts[k][0]; t += parts[k][1]; });
            if (self.penStudio() === mode) self.penModel({ state: "loading", got: g, total: t });
        }).then(function (r) {
            var t = 0; Object.keys(parts).forEach(function (k) { t += parts[k][1]; });
            r.text = (mode === "draw" ? "drawing" : "hand") + " model " + mb(t) + " · cached";
            loaded[mode] = r; delete loading[mode];
            return r;
        }, function (x) { delete loading[mode]; throw x; });
        return loading[mode];
    }
    function modelUp(mode) {                              // the plugin's copy, then this page's
        return jq(OctoPrint.get(url("/pengpt/status"))).then(function (st) {
            pin = st.sha256 || pin;
            if (self.penStudio() !== mode) return null;
            if (st.state === "downloading") { self.penModel({ state: "getting", got: st.got, total: st.total }); return poll(mode); }
            if (st.state !== "ready") { self.penModel({ state: st.state === "failed" ? "failed" : "need", error: st.error || "" }); return null; }
            return ready(mode);
        }, function (x) { self.penModel({ state: "failed", error: "Couldn't ask the printer about the pen models: " + dot(errText(x, "OctoPrint didn't answer")) }); });
    }
    function ready(mode) {
        return loadModel(mode).then(function (r) {
            if (self.penStudio() === mode) self.penModel({ state: "ready", text: r.text });
            if (mode === "write") gotHands(r.writers);
            afterReady(mode);
            return r;
        }, function (x) {
            if (self.penStudio() === mode) self.penModel({ state: "failed", error: "The " + (mode === "draw" ? "drawing" : "hand") + " model didn't load: " + dot(errText(x, "the engine stopped")) });
        });
    }
    var pollTimer = null, misses = 0, POLL_MISSES = 5;
    function poll(mode) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(function () {
            if (self.penStudio() !== mode) return;
            jq(OctoPrint.get(url("/pengpt/status"))).then(function (st) {
                misses = 0; pin = st.sha256 || pin;
                if (st.state === "ready") return ready(mode);
                if (st.state === "downloading") { self.penModel({ state: "getting", got: st.got, total: st.total }); return poll(mode); }
                self.penModel({ state: "failed", error: st.error || "The download stopped. Try again." });
            }, function () {
                if (++misses < POLL_MISSES) return poll(mode);
                misses = 0;
                self.penModel({ state: "failed", error: "OctoPrint stopped answering while the models downloaded. Try again." });
            });
        }, 1000);
    }
    self.penGet = function () {
        var mode = self.penStudio(); if (!mode) return;
        self.penModel({ state: "getting", got: 0, total: 81528834 });
        jq(OctoPrint.postJson(url("/pengpt/download"), {})).then(function () { poll(mode); }, function (x) {
            self.penModel({ state: "failed", error: "The download didn't start: " + dot(errText(x, "OctoPrint didn't answer")) });
        });
    };
    self.penGetText = ko.pureComputed(function () { return self.penModel().state === "failed" ? "Try again" : "Get the pen models, 82 MB, once"; });

    /* ---- pens (the pen box) ---- */
    self.penPens = ko.pureComputed(function () {
        var s = (self.plotSettings && self.plotSettings()) || {}, pens = ((s.settings || {}).pens) || [];
        return pens.filter(function (p) { return p.on !== false && /^#[0-9a-fA-F]{6}$/.test(String(p.color)); });
    });
    self.penPen = ko.observable(null);
    self.penPenObj = ko.pureComputed(function () {
        var all = self.penPens(), id = self.penPen();
        return all.filter(function (p) { return p.id === id; })[0] || all[0] || { id: "", name: "Black", color: "#1c1c1f", tip: 0.4 };
    });
    self.penPenPick = function (p) { self.penPen(p.id); };

    /* ====================== open, close, the URL ====================== */
    function applyRev(mode, rev) {
        var g = (rev && rev.pengpt) || {};
        if (mode === "write") {
            if (typeof g.text === "string") self.penText(g.text);
            if (g.hand && userId(g.hand) && handsListed && !userHand(userId(g.hand))) {
                self.penHand("sam");
                self.penHandGone("The hand '" + (g.handName || "your hand") + "' was deleted; this note now uses 'sam'");
            } else if (g.hand) { self.penHand(g.hand); extraHand(g.hand); }
            if (isFinite(g.neat)) self.penNeat(g.neat);
            if (isFinite(g.xHeightMm)) self.penXh(g.xHeightMm);
            if (isFinite(g.lineMm)) self.penLineMm(g.lineMm);
            if (isFinite(g.marginMm)) self.penMarginMm(g.marginMm);
            if (Array.isArray(g.sheetMm)) { var std = g.sheetMm[0] === stdSheet()[0] && g.sheetMm[1] === stdSheet()[1]; self.penSheetKind(std ? "std" : "custom"); if (!std) { self.penCustomW(g.sheetMm[0]); self.penCustomH(g.sheetMm[1]); } }
            self.penSource(g.source ? { name: g.source, pages: null, words: null } : null);
        } else {
            if (typeof g.prompt === "string") self.penPrompt(g.prompt);
            if (isFinite(g.literal)) self.penLiteral(g.literal);
            if (isFinite(g.dense)) self.penDense(g.dense);
            if (isFinite(g.sizeMm)) self.penSize(g.sizeMm);
            self.penCaption(typeof g.caption === "string" ? g.caption : "");
            if (isFinite(g.seed)) seed = g.seed;
        }
        if (g.pen) self.penPen(g.pen);
    }
    function reset(mode) {
        self.penErr(""); dirty(false); editing(null); self.penHandGone(""); self.penAddClose();
        if (engine) engine.cancel();
        if (mode === "write") {
            self.penText(""); self.penSource(null); words([]); self.penCur(0); writtenKey = null; self.penDropped(0);
        } else {
            self.penPrompt(""); self.penResults([]); self.penPick(-1); self.penCaption("");
        }
    }
    // mode, design: from penOpen or the URL. Opening with a design reads its latest revision's settings.
    function open(mode, id) {
        var was = self.penStudio();
        reset(mode);
        self.penStudio(mode);
        if (self.route && self.route() !== "plot") self.route("plot");
        self.penModel({ state: "idle" });
        var hands = mode === "write" ? loadUserHands() : Promise.resolve();
        if (id) {
            Promise.all([jq(OctoPrint.get(url("/plot/designs/" + encodeURIComponent(id)))), hands]).then(function (got) {
                var d = got[0];
                if (self.penStudio() !== mode) return;
                var r = (d.revisions || [])[d.revisions.length - 1];
                editing({ id: d.id, name: d.name });
                applyRev(mode, r);
                if (mode === "write") rewriteSoon(0);
            }, function (x) { self.penErr("Couldn't read the design: " + dot(errText(x, "OctoPrint didn't answer"))); });
        }
        if (was !== mode || !loaded[mode]) modelUp(mode); else { self.penModel({ state: "ready", text: loaded[mode].text }); afterReady(mode); }
    }
    self.penOpen = function (mode, id) {
        if (mode !== "write" && mode !== "draw") return;
        history.pushState({ kui: "plot" }, "", "?kui=plot&studio=" + mode + (id ? "&design=" + encodeURIComponent(id) : ""));
        if (self.plotSub) self.plotSub({ design: null, rev: null });
        open(mode, id || null);
    };
    // the URL (a reload, Back): kobra_plot.js plotApplyUrl hands the studio over here
    self.penApplyUrl = function (mode, id) {
        if (mode === "write" || mode === "draw") { if (self.penStudio() !== mode || (editing() || {}).id !== (id || undefined)) open(mode, id || null); }
        else if (self.penStudio()) { if (engine) engine.cancel(); self.penStudio(null); }
    };
    self.penExit = function () {
        function go() { if (engine) engine.cancel(); self.penStudio(null); if (self.plotToLibrary) self.plotToLibrary(); }
        if (!dirty()) { go(); return; }
        self.confirm("Leave the studio?", "What you made here isn't saved. It goes when you leave.", "Leave", true, go);
    };
    self.penCrumb = ko.pureComputed(function () {
        var m = self.penStudio(); if (!m) return "";
        return m === "write" ? "Write by hand" : "Draw a picture";
    });
    self.penCrumbInfo = ko.pureComputed(function () {
        if (self.penStudio() !== "write") return "";
        var src = self.penSource(), n = self.penSheets().length, sz = sheetMm();
        var parts = [];
        if (src) parts.push(src.name);
        if (n) parts.push(n + (n === 1 ? " sheet" : " sheets") + " of " + sz[0] + " × " + sz[1] + " mm");
        return parts.length ? "· " + parts.join(" · ") : "";
    });

    /* ====================== Write ====================== */
    self.penText = ko.observable("");
    self.penSource = ko.observable(null);                 // {name, pages, words}
    self.penDropped = ko.observable(0);
    self.penLayout = ko.observable(false);                // the ruled lines over the sheet, a switch
    // the sheet's own control closes Add a hand (its fit keeps going: Add a hand picks it up again)
    self.penLayoutToggle = function () { self.penAddClose(); self.penLayout(!self.penLayout()); };
    self.penHands = ko.observableArray([]);
    self.penHand = ko.observable("sam");
    var handChips = ko.observableArray([]);
    function gotHands(list) {
        self.penHands(list || []);
        var first = (list || []).slice(0, 3), cur = self.penHand();
        if (list && list.length && !userId(cur) && list.indexOf(cur) < 0) { cur = list.indexOf("sam") >= 0 ? "sam" : list[0]; self.penHand(cur); }
        if (cur && !userId(cur) && first.indexOf(cur) < 0) first.push(cur);
        handChips(first);
    }
    function extraHand(name) { if (!userId(name) && handChips().indexOf(name) < 0) handChips.push(name); }
    // chips: the user's hands first (marked fa-user-pen), then the stock hands
    self.penHandChips = ko.pureComputed(function () {
        return self.penUserHands().map(function (h) { return { key: "user:" + h.id, label: h.name, user: true }; })
            .concat(handChips().map(function (n) { return { key: n, label: n, user: false }; }));
    });
    self.penHandPick = function (row) {
        var key = typeof row === "string" ? row : row.key, id = userId(key);
        self.penHandGone(""); self.penHand(key);
        if (id) styleOf(id).then(function (st) { if (self.penHand() === key) self.penNeat(Math.max(0, Math.min(1, st.temperature))); }, function () {});
    };
    self.penAnotherHand = function () {
        var list = self.penHands(); if (!list.length) return;
        var pick = list[Math.floor(Math.random() * list.length)];
        extraHand(pick); self.penHand(pick);
    };
    self.penNeat = ko.observable(0.3);
    self.penXh = ko.observable(3);
    self.penLineMm = ko.observable(9);
    self.penMarginMm = ko.observable(12);
    self.penSheetKind = ko.observable("std");             // std | custom
    self.penCustomW = ko.observable(SHEET[0]);
    self.penCustomH = ko.observable(SHEET[1]);
    function clampNum(v, lo, hi, d) { v = Number(v); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; }
    // the room a sheet has on the plate the pen reaches (the bed moved by the pen offset, less the safe margin, less the
    // workbench's 3 mm from the plate corner), as the workbench measures it
    function plateNow() {
        var s = (self.plotSettings && self.plotSettings()) || {};
        return self.plotArtRoom ? self.plotArtRoom(s.settings || {}) : [183, 197];
    }
    function stdSheet() { var p = plateNow(); return [Math.min(SHEET[0], p[0]), Math.min(SHEET[1], p[1])]; }   // the largest sheet that fits, up to 180 x 190
    self.penStdText = ko.pureComputed(function () { var s = stdSheet(); return s[0] + " × " + s[1] + " (largest the pen reaches)"; });
    self.penA5Text = ko.pureComputed(function () { var p = plateNow(); return "A5 148 × 210 too " + (148 > p[0] ? "wide" : "tall"); });
    function sheetMm() {
        var p = plateNow(), d = stdSheet();
        return self.penSheetKind() === "custom" ? [clampNum(self.penCustomW(), 60, p[0], d[0]), clampNum(self.penCustomH(), 60, p[1], d[1])] : d;
    }
    self.penSheetText = ko.pureComputed(function () { var s = sheetMm(); return s[0] + " × " + s[1] + " mm"; });
    self.penNeatText = ko.pureComputed(function () { return Number(self.penNeat()).toFixed(2); });
    self.penXhText = ko.pureComputed(function () { return n1(Number(self.penXh())) + " mm"; });
    self.penLineText = ko.pureComputed(function () { return Math.round(Number(self.penLineMm())) + " mm"; });
    self.penMarginText = ko.pureComputed(function () { return Math.round(Number(self.penMarginMm())) + " mm"; });

    // the written words: [{text, strokes, width, block, type}] (layout.toWord), in model units; rewritten only when the
    // text, the hand or neat-to-loose change: letter size, spacing, margins and the sheet only lay them out again
    var words = ko.observableArray([]);
    var writtenKey = null, writing = ko.observable(null), rewriteTimer = null;   // writing: {done, total}
    self.penBusy = ko.pureComputed(function () { return !!writing(); });
    function blocksNow() {
        var dropped = 0;
        var blocks = T.textToBlocks(self.penText()).map(function (b) { var c = E.cleanText(b.text); dropped += c.dropped; return { type: b.type, text: c.text.replace(/\s+/g, " ").trim() }; })
            .filter(function (b) { return b.text; });
        self.penDropped(dropped);
        return blocks;
    }
    // refused before writing (too long for the sheets or over 64 KB), or writing stopped because the sheets ran out
    var blocked = ko.observable(""), stopped = false;
    function layoutOpts() {
        return { sheetMm: sheetMm(), marginMm: clampNum(self.penMarginMm(), 5, 30, 12), lineMm: clampNum(self.penLineMm(), 5, 20, 9),
                 xHeightMm: clampNum(self.penXh(), 1.5, 8, 3), maxSheets: MAX_SHEETS };
    }
    function tooMany(n, about) { return "This needs " + (about ? "about " : "") + n + " sheets; the most is " + MAX_SHEETS + ". Make the letters smaller, the lines closer, or the text shorter."; }
    function preCheck(blocks) {
        if (new TextEncoder().encode(self.penText()).length > TEXT_MAX) return "The text can be up to 64 KB. Make it shorter.";
        try { var n = L.estimateSheets(blocks, layoutOpts()); return n > MAX_SHEETS ? tooMany(n, true) : ""; }
        catch (x) { return x && x.code === "no-room" ? "There's no room for a line: make the margins smaller or the sheet bigger." : ""; }
    }
    function rewriteSoon(ms) { clearTimeout(rewriteTimer); rewriteTimer = setTimeout(rewrite, ms === undefined ? 400 : ms); }
    function rewrite() {
        if (self.penStudio() !== "write" || !loaded.write) return;
        var blocks = blocksNow(), key = JSON.stringify([self.penHand(), Number(self.penNeat()), blocks]);
        var pre = preCheck(blocks);
        if (pre) { blocked(pre); writtenKey = null; eng().cancel(); writing(null); words([]); return; }
        blocked("");
        if (key === writtenKey && !stopped) return;
        stopped = false;
        writtenKey = key;
        eng().cancel();
        var out = [], total = blocks.reduce(function (n, b) { return n + b.text.split(" ").length; }, 0), my = {};
        words([]);
        if (!blocks.length) { writing(null); return; }
        writing({ done: 0, total: total, my: my });
        dirty(true);
        var wr = null, chain = writerFor(self.penHand()).then(function (w) { wr = w; });
        blocks.forEach(function (b, bi) {
            chain = chain.then(function () {
                if (!writing() || writing().my !== my) throw { cancelled: true };
                var ws = b.text.split(" "), j = 0;
                return eng().write(b.text, { writer: wr.writer, topK: wr.topK, neat: Number(self.penNeat()), seed: 0 }, function (points) {
                    out.push(L.toWord(ws[j] || "", points, bi, b.type)); j++;
                    if (writing() && writing().my === my) { writing({ done: out.length, total: total, my: my }); words(out.slice()); }
                });
            });
        });
        chain.then(function () { if (writing() && writing().my === my) { words(out.slice()); writing(null); } }, function (x) {
            if (x && x.cancelled) return;
            if (writing() && writing().my === my) writing(null);
            self.penErr("The hand model stopped: " + dot(errText(x, "no reason given")));
        });
    }
    [self.penText, self.penHand, self.penNeat].forEach(function (o) { o.subscribe(function () { if (self.penStudio() === "write") rewriteSoon(); }); });
    // a layout change can make a refused (or stopped) text fit: try again
    [self.penMarginMm, self.penLineMm, self.penXh, self.penSheetKind, self.penCustomW, self.penCustomH, self.plotSettings].forEach(function (o) { o.subscribe(function () { if (self.penStudio() === "write" && (blocked() || stopped)) rewriteSoon(); }); });
    function afterReady(mode) { if (mode === "write") rewriteSoon(0); else if (pendingDraw) { pendingDraw = false; self.penDraw(); } }

    // the sheets: laid out again on every change, never rewritten
    var paged = ko.pureComputed(function () {
        var ws = words();
        if (!ws.length) return { sheets: [], lines: 0 };
        try {
            return L.paginate(ws, layoutOpts());
        } catch (x) {
            if (x && x.code === "too-many-sheets") return { sheets: [], lines: 0, error: tooMany(x.sheets, !!writing()), over: true };
            if (x && x.code === "no-room") return { sheets: [], lines: 0, error: "There's no room for a line: make the margins smaller or the sheet bigger." };
            return { sheets: [], lines: 0, error: errText(x, "The sheets couldn't be laid out") };
        }
    });
    self.penSheets = ko.pureComputed(function () { return paged().sheets; });
    self.penLayoutErr = ko.pureComputed(function () { return blocked() || paged().error || ""; });
    // the estimate is a lower bound: if the written words still run past the sheets, stop writing there
    paged.subscribe(function (pg) { if (pg.over && writing()) { stopped = true; eng().cancel(); writing(null); } });
    self.penCur = ko.observable(0);
    // while it writes, the preview follows the text onto each new sheet, unless you picked an earlier one to look at;
    // a layout change (no writing) keeps the sheet you're on
    var sheetsBefore = 0;
    self.penSheets.subscribe(function (s) {
        var was = sheetsBefore; sheetsBefore = s.length;
        if (self.penBusy() && s.length > was && self.penCur() >= was - 1) self.penCur(s.length - 1);
        else if (self.penCur() >= s.length) self.penCur(Math.max(0, s.length - 1));
    });
    self.penCurSheet = ko.pureComputed(function () { return self.penSheets()[self.penCur()] || null; });
    self.penVB = ko.pureComputed(function () { var s = sheetMm(); return "0 0 " + s[0] + " " + s[1]; });
    self.penPaper = ko.pureComputed(function () { var s = sheetMm(), m = clampNum(self.penMarginMm(), 5, 30, 12); return { w: s[0], h: s[1], m: m, iw: s[0] - 2 * m, ih: s[1] - 2 * m }; });
    self.penInkD = ko.pureComputed(function () { var s = self.penCurSheet(); return s ? pathD(s.strokes) : ""; });
    self.penRules = ko.pureComputed(function () {
        var s = self.penCurSheet(), p = self.penPaper(); if (!s) return [];
        return s.lines.map(function (l) { return { x1: p.m, x2: p.w - p.m, y: l.y, type: l.type }; });
    });
    self.penStrip = ko.pureComputed(function () {
        var cur = self.penCur(), busy = self.penBusy(), n = self.penSheets().length;
        return self.penSheets().map(function (s, i) { return { i: i, n: i + 1, d: pathD(s.strokes), on: i === cur, done: !busy || i < n - 1 }; });
    });
    self.penShow = function (row) { self.penCur(row.i); };
    self.penStatus = ko.pureComputed(function () {
        var w = writing();
        if (w) return "writing word " + Math.min(w.done + 1, w.total) + " of " + w.total + " · in this browser";
        var n = self.penSheets().length;
        return n ? n + (n === 1 ? " sheet" : " sheets") + " · " + words().length + " words" : "";
    });
    self.penSheetTitle = ko.pureComputed(function () { var n = self.penSheets().length; return n ? "Sheet " + (self.penCur() + 1) + " of " + n : "Sheets"; });
    self.penLayoutChip = ko.pureComputed(function () {
        var p = self.penPaper(), lm = clampNum(self.penLineMm(), 5, 20, 9);
        return "margin " + Math.round(p.m) + " mm · lines " + Math.round(lm) + " mm · " + Math.floor(p.ih / lm) + " lines a sheet";
    });

    /* ---- the source: a PDF, or typed text ---- */
    self.penChoosePdf = function () {
        if (self.penStudio() !== "write") self.penOpen("write");
        var i = document.getElementById("kui-pen-pdf"); if (i) { i.value = ""; i.click(); }
        return false;
    };
    self.penPdfChosen = function (d, e) {
        var f = e.target.files && e.target.files[0]; if (!f) return;
        var t = self.toast("Reading " + f.name + "…", "busy");
        f.arrayBuffer().then(function (buf) {
            return T.load(staticUrl("vendor/pdfjs/pdf.min.mjs"), staticUrl("vendor/pdfjs/pdf.worker.min.mjs")).then(function () { return T.extract(buf); });
        }).then(function (r) {
            self.toastClose(t);
            self.penSource({ name: f.name, pages: r.pages, words: r.words });
            self.penText(T.blocksToText(r.blocks));
        }, function (x) {
            var msg = errText(x, "It couldn't be read");
            self.toastSet(t, "Can't use " + f.name, "bad", dot(msg));
            if (msg === T.NO_TEXT) { var ta = document.getElementById("kui-pen-text"); if (ta) ta.focus(); }
        });
    };
    self.penSourceText = ko.pureComputed(function () {
        var s = self.penSource(); if (!s) return "";
        var bits = [];
        if (s.pages) bits.push(s.pages + (s.pages === 1 ? " page" : " pages"));
        if (s.words) bits.push(s.words.toLocaleString("en-GB") + " words");
        return bits.length ? "· " + bits.join(" · ") : "";
    });

    /* ====================== Draw ====================== */
    self.penPrompt = ko.observable("");
    self.penResults = ko.observableArray([]);             // [{k, strokes: observable}]
    self.penPick = ko.observable(-1);
    self.penLiteral = ko.observable(2);
    self.penDense = ko.observable(1);
    self.penSize = ko.observable(120);
    self.penCaption = ko.observable("");
    self.penCapDropped = ko.pureComputed(function () { return E.cleanText(self.penCaption()).dropped; });
    self.penSizes = [{ mm: 80, text: "small 80 mm" }, { mm: 120, text: "medium 120 mm" }, { mm: 170, text: "big 170 mm" }];
    self.penSizePick = function (s) { self.penSize(s.mm); };
    self.penIdeas = ko.observableArray([]);
    function newIdeas() { var pool = IDEAS.slice(), out = []; while (out.length < 4 && pool.length) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]); self.penIdeas(out); }
    newIdeas();
    self.penIdea = function (s) { self.penPrompt(s); self.penDraw(); };
    self.penLiteralText = ko.pureComputed(function () { return n1(Number(self.penLiteral())); });
    self.penDenseText = ko.pureComputed(function () { return n1(Number(self.penDense())); });
    var seed = Math.floor(Math.random() * 1e6), drawSeed = 0, pendingDraw = false, drawingNow = ko.observable(false);
    self.penDrawing = drawingNow;
    self.penDraw = function () {
        if (self.penStudio() !== "draw") return;
        var prompt = String(self.penPrompt() || "").trim();
        if (!prompt) { prompt = IDEAS[Math.floor(Math.random() * IDEAS.length)]; self.penPrompt(prompt); }
        if (!loaded.draw) { pendingDraw = true; return; }
        var slots = [0, 1, 2, 3].map(function (k) { return { k: k, strokes: ko.observable(null), t0: Date.now() }; });
        self.penResults(slots); self.penPick(-1); self.penErr("");
        drawSeed = seed++;
        drawingNow(true); dirty(true);
        eng().cancel();
        eng().draw(prompt, { n: 4, seed: drawSeed, literal: Number(self.penLiteral()), dense: Number(self.penDense()) }, function (k, points) {
            if (slots[k] && self.penResults() === slots) slots[k].strokes(L.toWord("", points, 0, "p").strokes);   // a snapshot: replace
        }).then(function () { if (self.penResults() === slots) drawingNow(false); newIdeas(); }, function (x) {
            if (x && x.cancelled) return;
            drawingNow(false); self.penErr("The drawing model stopped: " + dot(errText(x, "no reason given")));
        });
    };
    self.penSurprise = function () {
        if (self.penStudio() !== "draw") self.penOpen("draw");
        self.penPrompt(IDEAS[Math.floor(Math.random() * IDEAS.length)]);
        self.penDraw();
        return false;
    };
    self.penPromptKey = function (d, e) { if (e.key === "Enter") { self.penDraw(); return false; } return true; };
    self.penResultRows = ko.pureComputed(function () {
        var pick = self.penPick();
        return self.penResults().map(function (r) {
            var st = r.strokes();
            if (!st || !st.length) return { k: r.k, d: "", vb: "0 0 1 1", pick: false, empty: true, secs: Math.max(0, Math.round((Date.now() - r.t0) / 1000)) };
            var b = bbox(st), w = Math.max(b[2] - b[0], 1e-3), hh = Math.max(b[3] - b[1], 1e-3), pad = Math.max(w, hh) * 0.08;
            return { k: r.k, d: pathD(st), vb: [b[0] - pad, b[1] - pad, w + 2 * pad, hh + 2 * pad].map(function (v) { return v.toFixed(3); }).join(" "),
                     sw: (Math.max(w, hh) / 90).toFixed(4), pick: pick === r.k, empty: false };
        });
    });
    self.penPickRow = function (row) { if (!row.empty) self.penPick(row.k); };
    self.penCanSave = ko.pureComputed(function () {
        if (self.penSaving() || !self.penModelReady()) return false;
        if (self.penStudio() === "write") return self.penSheets().length > 0 && !self.penBusy() && !self.penLayoutErr();
        if (self.penStudio() === "draw") { var r = self.penResults()[self.penPick()]; return !!(r && r.strokes() && r.strokes().length) && !drawingNow(); }
        return false;
    });
    self.penSaveText = ko.pureComputed(function () {
        if (self.penSaving()) return "Saving…";
        if (self.penStudio() === "draw") return "Save the picked one";
        var n = self.penSheets().length; return n === 1 ? "Save 1 sheet" : "Save " + (n || "the") + " sheets";
    });

    /* ====================== Save ====================== */
    function captionStrokes(text) {                        // the caption, handwritten in mm (one line, any origin)
        var c = E.cleanText(text).text.replace(/\s+/g, " ").trim();
        if (!c) return Promise.resolve(null);
        return loadModel("write").then(function (r) {
            var hand = r.writers.indexOf(self.penHand()) >= 0 ? self.penHand() : (r.writers.indexOf("sam") >= 0 ? "sam" : r.writers[0]);
            var ws = [], parts = c.split(" ");
            return eng().write(c, { writer: hand, neat: 0.3, seed: 0 }, function (points) { ws.push(L.toWord(parts[ws.length] || "", points, 0, "p")); }).then(function () {
                var k = CAPTION_XH / L.X_HEIGHT, x = 0, out = [];
                ws.forEach(function (w) { w.strokes.forEach(function (s) { out.push(s.map(function (p) { return [x + p[0] * k, p[1] * k]; })); }); x += (w.width + 0.16) * k; });
                return out;
            });
        });
    }
    function upload(files, meta, name) {
        var fd = new FormData(), ed = editing();
        files.forEach(function (f, i) { fd.append("file" + i, new File([f.text], f.name, { type: "image/svg+xml" }), f.name); });
        if (ed) { fd.append("as", "revision"); fd.append("design", ed.id); }
        else { fd.append("as", "new"); fd.append("name", name); }
        fd.append("meta", JSON.stringify(meta));
        return jq(OctoPrint.ajax("POST", url("/plot/upload"), { data: fd, processData: false, contentType: false }));
    }
    function nameFrom(s, dflt) { s = String(s || "").replace(/\s+/g, " ").trim(); return (s.length > 60 ? s.slice(0, 57).replace(/\s+\S*$/, "") + "…" : s) || dflt; }
    self.penSave = function () {
        if (!self.penCanSave()) return;
        var mode = self.penStudio(), pen = self.penPenObj(), job;
        self.penErr("");
        if (mode === "write") {
            var text = self.penText();
            if (new TextEncoder().encode(text).length > TEXT_MAX) { self.penErr("The text can be up to 64 KB. Make it shorter."); return; }
            var sz = sheetMm(), sheets = self.penSheets();
            var files = sheets.map(function (s, i) { return { name: "sheet-" + (i < 9 ? "0" : "") + (i + 1) + ".svg", text: S.sheetSvg(s.strokes, { sheetMm: sz, color: pen.color }) }; });
            var meta = { kind: "pen-note", size_mm: sz, pengpt: { mode: "write", text: text, hand: self.penHand(), neat: Number(self.penNeat()), xHeightMm: Number(self.penXh()),
                lineMm: Number(self.penLineMm()), marginMm: Number(self.penMarginMm()), sheetMm: sz, pen: pen.id } };
            var uh = userHand(userId(self.penHand()));
            if (uh) meta.pengpt.handName = uh.name;
            if (self.penSource()) meta.pengpt.source = String(self.penSource().name).slice(0, 200);
            var src = self.penSource() ? self.penSource().name.replace(/\.pdf$/i, "") : (T.textToBlocks(text)[0] || {}).text;
            job = Promise.resolve().then(function () { return upload(files, meta, nameFrom(src, "Handwritten note")); });
        } else {
            var row = self.penResults()[self.penPick()], prompt = String(self.penPrompt() || "").trim(), caption = String(self.penCaption() || "").trim().slice(0, 200);
            job = captionStrokes(caption).then(function (cap) {
                var sheet = stdSheet(), strokes = S.drawingSheet(row.strokes(), { sheetMm: sheet, marginMm: 12, longestMm: Number(self.penSize()), caption: cap });
                var meta = { kind: "pen-drawing", size_mm: sheet.slice(), pengpt: { mode: "draw", prompt: prompt.slice(0, 200), seed: drawSeed, literal: Number(self.penLiteral()),
                    dense: Number(self.penDense()), sizeMm: Number(self.penSize()), caption: caption, pen: pen.id } };
                return upload([{ name: "drawing.svg", text: S.sheetSvg(strokes, { sheetMm: sheet, color: pen.color }) }], meta, nameFrom(prompt, "Drawing"));
            });
        }
        self.penSaving(true);
        job.then(function (r) {
            self.penSaving(false); dirty(false);
            if (engine) engine.cancel();
            self.penStudio(null);
            var opened = function () { self.plotOpen(r.design, r.revision); };
            if (self.plotLoad) { var l = self.plotLoad(); if (l && l.always) l.always(opened); else opened(); } else opened();
            self.toast("Saved to the library", "good", (mode === "write" ? "The note" : "The drawing") + " is on the workbench: touch off, frame and draw as usual.");
        }, function (x) {
            self.penSaving(false);
            self.penErr("Couldn't save: " + dot(errText(x, "OctoPrint didn't answer")));
        });
    };

    /* ====================== the user's own hands (spec 2026-12-06-pen-hand §5) ====================== */
    var TEST_LINE = "The quick brown fox jumps over the lazy dog", OFFLINE = "The hand service on the Rock 5C isn't answering";
    var TEMPLATE_SOURCE = "pen-hand template v1", FIT_EVERY = 2000, FIT_MISSES = 5, USER_TOPK = 5;
    self.penUserHands = ko.observableArray([]);           // [{id, name, made, words_used}]
    self.penHandGone = ko.observable("");                 // "The hand 'X' was deleted; this note now uses 'sam'"
    var styles = {};                                      // id -> Promise<{style: Float32Array, temperature}>, loaded once
    function userId(h) { var m = /^user:(.+)$/.exec(h || ""); return m ? m[1] : null; }
    function userHand(id) { return id ? self.penUserHands().filter(function (x) { return x.id === id; })[0] || null : null; }
    var handsListed = false;                              // the last read of the list worked: only then is a missing hand "deleted"
    function loadUserHands() {
        return jq(OctoPrint.get(url("/pen/hands"))).then(function (r) { self.penUserHands((r && r.hands) || []); handsListed = true; },
            function () { handsListed = false; });
    }
    function styleOf(id) {
        if (!styles[id]) styles[id] = jq(OctoPrint.get(url("/pen/hands/" + encodeURIComponent(id)))).then(function (h) {
            return { style: Float32Array.from(h.style), temperature: Number(h.temperature) };
        }, function (x) { delete styles[id]; throw x; });
        return styles[id];
    }
    // what the engine is given for a hand: a stock hand's name, or the user's style with top-k sampling
    function writerFor(hand) {
        var id = userId(hand);
        if (!id) return Promise.resolve({ writer: hand, topK: null });
        return styleOf(id).then(function (st) { return { writer: st.style, topK: USER_TOPK }; },
            function (x) { throw new Error("the hand '" + ((userHand(id) || {}).name || id) + "' couldn't be read: " + errText(x, "OctoPrint didn't answer")); });
    }
    function oneLine(words) {                             // written words laid on one line, in model units
        var x = 0, out = [];
        words.forEach(function (w) { w.strokes.forEach(function (st) { out.push(st.map(function (q) { return [x + q[0], q[1]]; })); }); x += w.width + 0.16; });
        return out;
    }

    /* ---- Add a hand: 1 the template, 2 a photo and a name, 3 the fit ---- */
    self.penAdd = ko.observable(false);
    self.penSvc = ko.observable({ state: "checking" });   // checking | up | down (reason)
    self.penFit = ko.observable({ state: "idle" });       // idle | uploading | running | done | failed; {job, step, words, result, error}
    self.penHandName = ko.observable("My hand");
    self.penTest = ko.observable(null);                   // {d, vb}: the test line in the new hand
    var fitTimer = null, fitMisses = 0, fitRun = 0;
    function stopFit() { clearTimeout(fitTimer); fitTimer = null; fitRun++; }
    function checkSvc() {
        self.penSvc({ state: "checking" });
        jq(OctoPrint.get(url("/pen/hands/status"))).then(function (st) {
            self.penSvc(st && st.up ? { state: "up" } : { state: "down", reason: (st && st.reason) || OFFLINE });
        }, function () { self.penSvc({ state: "down", reason: OFFLINE }); });
    }
    // Closing the panel (or leaving the studio) only stops watching: a fit runs on for minutes on the board, and a new
    // upload meanwhile would be refused as busy. Opening the panel again picks the same job back up.
    self.penAddHand = function () {
        var f = self.penFit();
        stopFit(); self.penAdd(true); checkSvc();
        if ((f.state === "running" || f.state === "uploading") && f.job) { fitMisses = 0; pollFit(fitRun, f.job); return; }
        if (f.state === "done" && f.result) { if (!self.penTest()) writeTest(fitRun, f.result); return; }
        if (f.state === "uploading") return;                  // its answer still arrives and records the job
        self.penFit({ state: "idle" }); self.penTest(null); self.penHandName("My hand");
    };
    self.penAddClose = function () { stopFit(); self.penAdd(false); };
    self.penFitAgain = function () { stopFit(); self.penFit({ state: "idle" }); self.penTest(null); checkSvc(); };
    self.penHandPhotoPick = function () { var i = document.getElementById("kui-pen-handphoto"); if (i) { i.value = ""; i.click(); } };
    self.penHandPhoto = function (d, e) {
        var f = e.target.files && e.target.files[0]; if (!f) return;
        if (f.size > 15 * 1024 * 1024) { self.penFit({ state: "failed", error: "The photo is too big (15 MB at most)." }); return; }
        stopFit();
        var run = fitRun, fd = new FormData();
        fd.append("photo", f, f.name || "photo.jpg");
        self.penTest(null);
        self.penFit({ state: "uploading" });
        jq(OctoPrint.ajax("POST", url("/pen/hands/fit"), { data: fd, processData: false, contentType: false })).then(function (r) {
            self.penFit({ state: "running", job: r.job, step: "queued", words: [] });   // kept even if the panel was closed
            if (!self.penAdd()) return;                                  // closed: opening it again resumes this job
            fitMisses = 0;
            pollFit(fitRun, r.job);                                      // the panel's current run (it may have been reopened)
        }, function (x) {
            if (run !== fitRun) return;
            var off = !x || !x.status || x.status === 503;           // no answer, or the service didn't answer the plugin
            if (off) self.penSvc({ state: "down", reason: OFFLINE });
            self.penFit({ state: "failed", error: errText(x, off ? OFFLINE : "OctoPrint refused the photo (HTTP " + x.status + "). Try a smaller photo.") });
        });
    };
    function pollFit(run, job) {
        fitTimer = setTimeout(function () {
            if (run !== fitRun || !self.penAdd()) return;
            jq(OctoPrint.get(url("/pen/hands/fit/" + encodeURIComponent(job)))).then(function (j) {
                if (run !== fitRun) return;
                fitMisses = 0;
                var st = { state: j.state === "done" ? "done" : j.state === "failed" ? "failed" : "running", job: job, step: j.step || "", words: j.words || [] };
                if (j.state === "failed") st.error = j.reason || "The fit didn't work. Try another photo.";
                if (j.state === "done") st.result = j.result;
                self.penFit(st);
                if (j.state === "done") writeTest(run, j.result);
                else if (j.state !== "failed") pollFit(run, job);
            }, function (x) {
                if (run !== fitRun) return;
                if (x && x.status === 404) { self.penFit({ state: "failed", error: "That fit expired. Try the photo again." }); return; }
                if (++fitMisses < FIT_MISSES) return pollFit(run, job);
                self.penSvc({ state: "down", reason: OFFLINE });
                self.penFit({ state: "failed", error: OFFLINE });
            });
        }, FIT_EVERY);
    }
    function writeTest(run, result) {                     // the new hand writes the test line, live
        var style = Float32Array.from(result.style), words = [], parts = TEST_LINE.split(" ");
        var draw = function () {
            var st = oneLine(words); if (!st.length) return;
            var b = bbox(st), w = Math.max(b[2] - b[0], 1e-3), hh = Math.max(b[3] - b[1], 1e-3), pad = hh * 0.25;
            self.penTest({ d: pathD(st), vb: [b[0] - pad, b[1] - pad, w + 2 * pad, hh + 2 * pad].map(function (v) { return v.toFixed(3); }).join(" "), sw: (hh / 40).toFixed(4) });
        };
        loadModel("write").then(function () {
            if (run !== fitRun) return null;
            return eng().write(TEST_LINE, { writer: style, neat: Number(result.temperature), topK: USER_TOPK, seed: 0 }, function (points) {
                if (run !== fitRun) return;
                words.push(L.toWord(parts[words.length] || "", points, 0, "p")); draw();
            });
        }).then(null, function (x) { if (!(x && x.cancelled) && run === fitRun) self.penErr("The new hand couldn't write: " + dot(errText(x, "the engine stopped"))); });
    }
    self.penFitWords = ko.pureComputed(function () {
        var f = self.penFit(), words = f.words && f.words.length ? f.words : (TPL ? TPL.V1.boxes : []).map(function (b) { return { word: b.word, state: "pending" }; });
        return words.map(function (w) {
            var st = w.state === "ok" ? "ok" : w.state || "pending";
            return { word: w.word, state: st, read: w.read || "", icon: { ok: "fa-circle-check", empty: "fa-circle-minus", rejected: "fa-circle-xmark", pending: "fa-circle" }[st] || "fa-circle",
                     title: st === "rejected" ? "Read as “" + (w.read || "?") + "”, so it was left out" : st === "empty" ? "Left empty" : st === "ok" ? "Traced" : "Waiting" };
        });
    });
    self.penFitLine = ko.pureComputed(function () {
        var f = self.penFit(), ws = f.words || [];
        var done = ws.filter(function (w) { return w.state !== "pending"; }).length, ok = ws.filter(function (w) { return w.state === "ok"; }).length;
        if (f.state === "uploading") return "Sending the photo to the Rock 5C…";
        if (f.state === "running") return f.step === "fitting" ? "Fitting your style from " + Math.min(ok, 8) + " words…" : f.step === "tracing" ? "Tracing word " + Math.min(done + 1, ws.length) + " of " + ws.length + " · on the Rock 5C" : "Finding the sheet…";
        if (f.state === "done") return "Fitted from " + ((f.result || {}).words_used || ok) + " words. This is how it writes:";
        if (f.state === "failed") return f.error || "The fit didn't work.";
        return "";
    });
    self.penHandSave = function () {
        var f = self.penFit(); if (f.state !== "done") return;
        var name = String(self.penHandName() || "").replace(/\s+/g, " ").trim() || "My hand";
        jq(OctoPrint.postJson(url("/pen/hands"), { job: f.job, name: name })).then(function (h) {
            styles[h.id] = Promise.resolve({ style: Float32Array.from(f.result.style), temperature: Number(f.result.temperature) });
            return loadUserHands().then(function () {
                self.penFit({ state: "idle" }); self.penTest(null);
                self.penAddClose();
                self.penHandPick({ key: "user:" + h.id });
                self.toast("Saved your hand", "good", "“" + h.name + "” is first in the hand chips.");
            });
        }, function (x) { self.penFit(Object.assign({}, f, { saveError: "Couldn't save the hand: " + dot(errText(x, "OctoPrint didn't answer")) })); });
    };

    /* ---- the template: plot it on the workbench, or download it to print ---- */
    self.penTplPlot = function () {
        if (!TPL) return;
        var t = TPL.V1, fd = new FormData(), svg = TPL.sheet(t);
        fd.append("file0", new File([svg], "drawing.svg", { type: "image/svg+xml" }), "drawing.svg");
        fd.append("as", "new"); fd.append("name", "Handwriting template");
        fd.append("meta", JSON.stringify({ kind: "pen-drawing", size_mm: t.sheetMm.slice(), pengpt: { mode: "draw", source: TEMPLATE_SOURCE } }));
        jq(OctoPrint.ajax("POST", url("/plot/upload"), { data: fd, processData: false, contentType: false })).then(function (r) {
            self.penAddClose(); dirty(false);
            if (engine) engine.cancel();
            self.penStudio(null);
            var opened = function () { self.plotOpen(r.design, r.revision); };
            if (self.plotLoad) { var l = self.plotLoad(); if (l && l.always) l.always(opened); else opened(); } else opened();
            self.toast("The template is on the workbench", "good", "Put a " + t.sheetMm[0] + " × " + t.sheetMm[1] + " mm sheet on, touch off, frame and draw as usual.");
        }, function (x) { self.penErr("Couldn't save the template: " + dot(errText(x, "OctoPrint didn't answer"))); });
    };
    self.penTplDownload = function () {
        if (!TPL) return;
        var a = document.createElement("a"), u = URL.createObjectURL(new Blob([TPL.pdf(TPL.V1)], { type: "application/pdf" }));
        a.href = u; a.download = "handwriting-template.pdf"; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(u); }, 5000);
    };

    /* ---- More hands: the user's hands (rename, delete) first, then the stock hands ---- */
    self.penMore = ko.observable(false);
    self.penMoreToggle = function () { self.penMore(!self.penMore()); if (self.penMore()) loadUserHands(); };
    self.penHandRename = function (h) {
        self.prompt({ title: "Rename the hand", label: "Name", button: "Rename", icon: "fa-pen", value: h.name, action: function (v) {
            if (!v) return;
            jq(OctoPrint.ajax("PATCH", url("/pen/hands/" + encodeURIComponent(h.id)), { data: JSON.stringify({ name: v }), contentType: "application/json; charset=UTF-8", dataType: "json" }))
                .then(loadUserHands, function (x) { self.penErr("Couldn't rename the hand: " + dot(errText(x, "OctoPrint didn't answer"))); });
        } });
    };
    self.penHandDelete = function (h) {
        self.confirm("Delete the hand “" + h.name + "”?", "Notes written in it keep their sheets. Editing one later uses 'sam'.", "Delete", true, function () {
            jq(OctoPrint.ajax("DELETE", url("/pen/hands/" + encodeURIComponent(h.id)))).then(function () {
                delete styles[h.id];
                if (self.penHand() === "user:" + h.id) self.penHand("sam");
                return loadUserHands();
            }, function (x) { self.penErr("Couldn't delete the hand: " + dot(errText(x, "OctoPrint didn't answer"))); });
        });
    };
    self.penStockMore = ko.pureComputed(function () { return self.penHands().slice(0, 12); });

    /* ---- Plot settings (admins): where the hand service is, and its token (never shown back) ---- */
    self.penSvcSettings = ko.observable(null);             // {url, has_token} for an admin, else null
    self.penSvcUrl = ko.observable(""); self.penSvcToken = ko.observable(""); self.penSvcMsg = ko.observable("");
    self.penSvcLoad = function () {
        jq(OctoPrint.get(url("/pen/hands/settings"))).then(function (r) { self.penSvcSettings(r); self.penSvcUrl(r.url || ""); self.penSvcToken(""); }, function () { self.penSvcSettings(null); });
    };
    self.penSvcSave = function () {
        var body = { url: String(self.penSvcUrl() || "").trim() };
        if (String(self.penSvcToken() || "").trim()) body.token = String(self.penSvcToken()).trim();
        jq(OctoPrint.postJson(url("/pen/hands/settings"), body)).then(function (r) {
            self.penSvcSettings(r); self.penSvcToken(""); self.penSvcMsg("Saved.");
        }, function (x) { self.penSvcMsg(dot(errText(x, "OctoPrint didn't answer"))); });
    };
    if (self.route) { self.route.subscribe(function (r) { if (r === "plot" && !self.penSvcSettings()) self.penSvcLoad(); }); if (self.route() === "plot") self.penSvcLoad(); }

    /* ---- the Library's "Edit in the studio" ---- */
    self.penEditable = ko.pureComputed(function () { var r = self.plotSelLatest && self.plotSelLatest(); return !!(r && /^pen-/.test(r.kind || "") && r.pengpt && r.pengpt.source !== TEMPLATE_SOURCE); });
    self.penEditSel = function () {
        var d = self.plotSel(), r = self.plotSelLatest && self.plotSelLatest(); if (!d || !r) return;
        self.penOpen(r.kind === "pen-drawing" ? "draw" : "write", d.id);
    };
};
