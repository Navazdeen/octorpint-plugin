/* Kobra UI: PCB pen plotter, the Plot tab (spec docs/superpowers/specs/2026-10-21-pcb-plotter-design.md §2).
   Extends KobraUiViewModel via KobraPlot(self, h). This file holds the Library (?kui=plot): designs, thumbnails,
   details, rename, notes, revisions and compare, drawing history, upload with revision matching. The workbench
   (?kui=plot&design=<id>&rev=<n>) builds on self.plotSub / self.plotSel / self.plotLibs.
   Gerber parsing and path planning are KobraPlotGerber / KobraPlotPaths (js/plot/); their libraries
   (vendor/plotlibs.js) load on demand, once, through self.plotLibs(). */
window.KobraPlot = function (self, h) {
    "use strict";
    var PLUGIN = h.PLUGIN, store = h.store;
    var BASE = "plugin/" + PLUGIN + "/plot";
    var DAY = 86400000;
    var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    // baked into the saved PNGs (the reference's tokens)
    var COL = { sunk: "#0e0d11", plate: "#1a1410", edge: "#3a2c20", copper: "#5a3a1e", pen: "#e8792f", hole: "#ffffff", added: "#44a282", removed: "#e5566f", paper: "#f3f1ea" };
    var RESULT = {
        clean: { cls: "good", icon: "fa-circle-check", text: "Etched clean" },
        touched: { cls: "warn", icon: "fa-triangle-exclamation", text: "Touched up" },
        bridged: { cls: "warn", icon: "fa-triangle-exclamation", text: "Bridged" },
        pinholes: { cls: "warn", icon: "fa-triangle-exclamation", text: "Pinholes" },
        stopped: { cls: "warn", icon: "fa-circle-stop", text: "Stopped" }
    };
    var TAG = { top: "GTL", bottom: "GBL", drill: "DRL", outline: "GKO" };
    var TAG_LONG = { top: "top", bottom: "bottom", drill: "drill", outline: "outline" };
    var THUMB_W = 640, THUMB_H = 480;

    function u(p) { return BASE + p; }
    function dpath(id) { return "/designs/" + encodeURIComponent(id); }
    function rpath(id, n) { return dpath(id) + "/revisions/" + n; }
    function errText(x, fallback) {
        var j = x && x.responseJSON;
        if (j && j.error) return j.error;
        if (x && x.message) return x.message;
        return fallback;
    }
    function toPromise(jq) { return new Promise(function (res, rej) { jq.done(res).fail(rej); }); }
    // binary GETs (files, pictures) with the page's API key; rejects with an Error carrying .status (0: no connection)
    function getBin(p, type) {
        return fetch(BASEURL + u(p), { headers: { "X-Api-Key": UI_API_KEY }, credentials: "same-origin", cache: "no-store" })
            .then(function (r) { return r.ok ? (type === "blob" ? r.blob() : r.arrayBuffer()) : Promise.reject(httpErr(r.status)); },
                  function () { return Promise.reject(httpErr(0)); });
    }
    function httpErr(status) {
        var e = new Error(status === 0 ? "Couldn't reach OctoPrint. Check the network connection, then reload the page."
            : status === 404 ? "A file of this design is missing on the OctoPrint side. Reload the page; if it stays, upload the Gerbers again."
            : status === 403 ? "OctoPrint refused it: you are logged out or lack the permission. Log in again and reload the page."
            : "OctoPrint had a problem (" + status + "). Reload the page and try again.");
        e.status = status;
        return e;
    }
    function mm(v) { return String(Math.round(Number(v) * 10) / 10); }
    function sizeText(s) { return s && s.length === 2 ? mm(s[0]) + " × " + mm(s[1]) + " mm" : "Size unknown"; }
    function dayStart(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
    function daysAgo(ts) { return Math.round((dayStart(Date.now()) - dayStart(ts * 1000)) / DAY); }
    function drawnText(ts) {
        if (!ts) return "Not drawn yet";
        var d = daysAgo(ts);
        if (d <= 0) return "Drawn today";
        if (d === 1) return "Drawn yesterday";
        if (d < 7) return "Drawn " + d + " days ago";
        if (d < 14) return "Drawn last week";
        if (d < 30) return "Drawn " + Math.floor(d / 7) + " weeks ago";
        if (d < 60) return "Drawn last month";
        return "Drawn " + Math.floor(d / 30) + " months ago";
    }
    function pad2(n) { return ("0" + n).slice(-2); }
    function whenText(ts) {
        var t = new Date(ts * 1000), d = daysAgo(ts), hm = pad2(t.getHours()) + ":" + pad2(t.getMinutes());
        if (d <= 0) return "Today " + hm;
        if (d === 1) return "Yesterday " + hm;
        return MONTHS[t.getMonth()] + " " + t.getDate() + (t.getFullYear() !== new Date().getFullYear() ? " " + t.getFullYear() : "") + ", " + hm;
    }
    function dateText(ts) { var t = new Date(ts * 1000); return t.getDate() + " " + MONTHS[t.getMonth()] + (t.getFullYear() !== new Date().getFullYear() ? " " + t.getFullYear() : ""); }
    function durText(s) {
        if (!(s > 0)) return null;
        var m = Math.round(s / 60);
        if (m < 1) return "under a minute";
        return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min";
    }

    /* ====================== libraries (on demand) ====================== */
    var libsP = null;
    self.plotLibs = function () {
        if (window.KobraPlotLibs) return Promise.resolve(window.KobraPlotLibs);
        if (libsP) return libsP;
        libsP = new Promise(function (res, rej) {
            var s = document.createElement("script");
            s.src = BASEURL + "plugin/" + PLUGIN + "/static/vendor/plotlibs.js?v=" + encodeURIComponent(window.KOBRA_UI_VERSION || "0");   // a new plugin version loads a new copy
            s.async = true;
            s.onload = function () {
                if (window.KobraPlotLibs) res(window.KobraPlotLibs);
                else { libsP = null; rej(new Error("The plot libraries loaded but didn't start. Reload the page.")); }
            };
            s.onerror = function () {
                libsP = null; s.parentNode && s.parentNode.removeChild(s);
                rej(new Error("The plot libraries didn't load. Check the connection to OctoPrint and open the Plot tab again."));
            };
            document.head.appendChild(s);
        });
        return libsP;
    };

    /* ====================== state ====================== */
    self.plotLoadImport = function (id, n) { return loadImport(id, n); };   // the workbench (kobra_plot_bench.js) shares the cached imports
    self.plotDesigns = ko.observableArray([]);          // summaries (GET /plot/designs)
    self.plotLoaded = ko.observable(false);
    self.plotError = ko.observable("");
    self.plotSelId = ko.observable(null);
    self.plotSel = ko.observable(null);                 // the selected design, in full (GET /plot/designs/<id>)
    self.plotSub = ko.observable({ design: null, rev: null });   // workbench sub-view from the URL
    self.plotWantSettings = ko.observable(false);       // Edit settings: the workbench opens its settings drawer
    self.plotSettings = ko.observable(null);            // GET /plot/settings: {settings, defaults, limits}
    self.plotQuery = ko.observable("");
    self.plotSort = ko.observable(store("plot.sort") || "recent");
    self.plotSort.subscribe(function (v) { store("plot.sort", v); });
    self.plotDragging = ko.observable(false);
    var thumbs = ko.observable({});                     // "id/n" -> image URL
    var hthumbs = ko.observable({});                    // "id/hid" -> image URL | false (none)
    self.plotSelInfo = ko.observable(null);             // {key, holes} of the selected design's latest revision

    self.plotPen = ko.pureComputed(function () { var v = ((self.kstat().save_variables || {}).variables) || {}; return Number(v.plot_pen) === 1; });
    self.plotHotCold = ko.pureComputed(function () { return self.toolActual() < 50 && !(self.toolTarget() > 0); });

    self.plotApplyUrl = function (q) {
        var d = q.get("design"), r = parseInt(q.get("rev"), 10), st = q.get("studio");
        st = st === "write" || st === "draw" ? st : null;                 // ?kui=plot&studio=write|draw[&design=<id>]: kobra_pen_studio.js
        self.plotSub(d && !st ? { design: d, rev: r > 0 ? r : null } : { design: null, rev: null });
        if (self.penApplyUrl) self.penApplyUrl(st, st ? d : null);
    };
    self.plotOpen = function (id, rev, o) {
        if (!id) return;
        rev = Number(rev) || null;
        self.plotWantSettings(!!(o && o.settings));
        history.pushState({ kui: "plot" }, "", "?kui=plot&design=" + encodeURIComponent(id) + (rev ? "&rev=" + rev : ""));
        self.plotSub({ design: id, rev: rev });
        if (self.penApplyUrl) self.penApplyUrl(null);
        if (self.route() !== "plot") self.route("plot");
    };
    self.plotToLibrary = function () { self.go("plot"); return false; };
    self.plotSubName = ko.pureComputed(function () {
        var id = self.plotSub().design, d = self.plotDesigns().filter(function (x) { return x.id === id; })[0];
        return d ? d.name : id || "";
    });

    /* ====================== loading ====================== */
    var entered = false;
    self.plotEnter = function () {
        if (!entered) {
            entered = true;
            OctoPrint.get(u("/settings")).done(function (r) { self.plotSettings(r); });
        }
        self.plotLoad();
    };
    self.plotLoad = function (selectId) {
        return OctoPrint.get(u("/designs")).done(function (r) {
            self.plotDesigns(r.designs || []);
            self.plotLoaded(true); self.plotError("");
            var want = selectId || self.plotSelId(), ids = self.plotDesigns().map(function (d) { return d.id; });
            if (ids.indexOf(want) < 0) want = (self.plotCards()[0] || {}).id || null;
            self.plotSelect(want);
            self.plotDesigns().forEach(function (d) { if (d.revision) wantThumb(d.id, d.revision); });
        }).fail(function (x) {
            self.plotError("Couldn't load the plot library: " + errText(x, "OctoPrint didn't answer") + ". Reload the page to try again.");
        });
    };
    function getDesign(id) { return toPromise(OctoPrint.get(u(dpath(id)))); }
    self.plotSelect = function (id) {
        if (id !== self.plotSelId()) { self.plotRenaming(false); self.plotCmpPick([]); self.plotCmpOn(false); self.plotCmpErr(""); }
        self.plotSelId(id);
        if (!id) { self.plotSel(null); self.plotNotes(""); return; }
        if (self.plotSel() && self.plotSel().id !== id) self.plotSel(null);
        getDesign(id).then(function (d) {
            if (self.plotSelId() !== id) return;
            self.plotSel(d); self.plotNotes(d.notes || "");
            (d.history || []).forEach(function (hh) { wantHistThumb(d.id, hh.id); });
            var last = (d.revisions || [])[d.revisions.length - 1];
            if (!last) return;
            var key = d.id + "/" + last.n;
            if ((last.layers || []).indexOf("drill") >= 0 && !(self.plotSelInfo() && self.plotSelInfo().key === key)) {
                loadImport(d.id, last.n).then(function (imp) {
                    if (self.plotSelId() === id) self.plotSelInfo({ key: key, holes: imp.drill.holes.length });
                }, function () { /* the thumbnail says why */ });
            }
        }, function (x) {
            if (self.plotSelId() === id) self.toast("Couldn't open that design", "bad", errText(x, "OctoPrint didn't answer") + ".");
        });
    };
    self.plotPickCard = function (c) { self.plotSelect(c.id); };

    /* ====================== grid ====================== */
    function recentKey(d) { return Math.max(d.last_drawn || 0, d.created || 0); }
    self.plotCards = ko.pureComputed(function () {
        var q = self.plotQuery().trim().toLowerCase(), sort = self.plotSort(), th = thumbs(), sel = self.plotSelId();
        var list = self.plotDesigns().filter(function (d) { return !q || (d.name + " " + (d.original || "")).toLowerCase().indexOf(q) >= 0; });
        list.sort(function (a, b) {
            if (sort === "az") return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
            if (sort === "most" && (b.drawn_count || 0) !== (a.drawn_count || 0)) return (b.drawn_count || 0) - (a.drawn_count || 0);
            return recentKey(b) - recentKey(a);
        });
        return list.map(function (d) {
            return {
                id: d.id, name: d.name, sel: d.id === sel,
                sub: sizeText(d.size_mm) + " · " + drawnText(d.last_drawn),
                tags: (d.layers || []).filter(function (l) { return l !== "outline"; }).map(function (l) { return TAG[l]; }).filter(Boolean),   // copper and drill; details list the outline too
                res: d.last_result ? RESULT[d.last_result] || null : null,
                thumb: d.revision ? th[d.id + "/" + d.revision] || null : null
            };
        });
    });
    self.plotCountText = ko.pureComputed(function () {
        var n = self.plotDesigns().length;
        return n ? n + ", kept apart from print files" : "kept apart from print files";
    });
    self.plotSortBy = function (v) { self.plotSort(v); };

    /* ====================== thumbnails ====================== */
    var imports = {}, queue = [], busy = false, tried = {}, thumbErr = ko.observable({});   // "id/n" -> why its preview couldn't be drawn
    function setThumb(key, url) { var t = Object.assign({}, thumbs()); t[key] = url; thumbs(t); }
    // the revision's files -> KobraPlotGerber import (cached per revision)
    function loadImport(id, n) {
        var key = id + "/" + n;
        if (imports[key]) return imports[key];
        imports[key] = Promise.all([self.plotLibs(), getDesign(id)]).then(function (got) {
            var d = got[1], r = (d.revisions || []).filter(function (x) { return x.n === n; })[0];
            if (!r) throw new Error("r" + n + " of " + d.name + " is gone. Reload the library.");
            if (/^(art|pen)-/.test(r.kind || "")) {                 // pen art: the one file, decoded for the art planner
                var pen = /^pen-/.test(r.kind);                       // a pen studio sheet: drawn as is, 1:1 (pen studio spec §6)
                var names = pen ? r.files : r.files.slice(0, 1);         // a note: every sheet, drawn one after another
                return Promise.all(names.map(function (name) {
                    return getBin(rpath(id, n) + "/files/" + encodeURIComponent(name)).then(function (buf) {
                        return artInput(name, new Uint8Array(buf), r.kind === "art-traced" ? "traced" : "lines");
                    });
                })).then(function (inps) {
                    var inp = inps[0];
                    if (pen) { inp.exact = true; inp.design = r.kind; inp.sheets = inps.map(function (x) { return Object.assign(x, { exact: true, design: r.kind }); }); }
                    return { art: inp };
                });
            }
            return Promise.all(r.files.map(function (name) {
                return getBin(rpath(id, n) + "/files/" + encodeURIComponent(name)).then(function (buf) { return { name: name, data: new Uint8Array(buf) }; });
            }));
        }).then(function (files) { return files.art ? files : window.KobraPlotGerber.unpack(files).then(window.KobraPlotGerber.importFiles); });
        imports[key].catch(function () { delete imports[key]; });
        return imports[key];
    }
    /* ====================== pen art (spec 2026-10-23-pen-art) ====================== */
    var ART_MAX_PX = 1600;
    function staticBase() { return new URL(BASEURL + "plugin/" + PLUGIN + "/static/", location.href).href; }
    // a file's bytes -> the art planner's input; pictures are decoded and scaled to ART_MAX_PX here, in the browser
    function artInput(name, bytes, svgKind) {
        if (/\.svg$/i.test(name)) return Promise.resolve({ kind: svgKind, svgText: new TextDecoder().decode(bytes), name: name });
        var type = /\.png$/i.test(name) ? "image/png" : /\.webp$/i.test(name) ? "image/webp" : "image/jpeg";
        return createImageBitmap(new Blob([bytes], { type: type })).then(function (bmp) {
            var k = Math.min(1, ART_MAX_PX / Math.max(bmp.width, bmp.height)), w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
            var cv = document.createElement("canvas"); cv.width = w; cv.height = h;
            var g = cv.getContext("2d"); g.drawImage(bmp, 0, 0, w, h);
            var id = g.getImageData(0, 0, w, h);
            return { kind: "picture", image: { width: w, height: h, data: id.data }, name: name, px: [bmp.width, bmp.height] };
        }, function () { throw new Error(name + " couldn't be read as a picture. Save it as PNG or JPG and add it again"); });
    }
    self.plotArtInput = artInput;
    var worker = null, wseq = 0, wwait = {};
    function artWorker() {
        if (worker !== null) return worker;
        try {
            worker = new Worker(staticBase() + "js/plot/art_worker.js?v=" + encodeURIComponent(window.KOBRA_UI_VERSION || "0"));
            worker.onmessage = function (e) { var w = wwait[e.data.id]; if (!w) return; delete wwait[e.data.id]; if (e.data.error) w.rej(new Error(e.data.error)); else w.res(e.data.plan); };
            worker.onerror = function () { Object.keys(wwait).forEach(function (k) { wwait[k].rej(new Error("The tracer stopped")); }); wwait = {}; worker = false; };
        } catch (e) { worker = false; }
        return worker;
    }
    // input + options -> plan, in the worker (the page keeps responding); without workers, here
    self.plotArtBuild = function (input, opts) {
        var w = artWorker();
        if (!w) return self.plotLibs().then(function () { return window.KobraPlotArtBuild.build(input, opts); });
        return new Promise(function (res, rej) {
            var id = ++wseq; wwait[id] = { res: res, rej: rej };
            w.postMessage({ id: id, base: staticBase(), v: window.KOBRA_UI_VERSION || "0", input: input, opts: opts });
        });
    };
    self.plotArtOpts = function (s, input) {
        var sheet = self.plotPlateFor ? self.plotPlateFor(s) : [186, 200];
        return { pens: s.pens || [], style: s.artStyle, minShape: s.artMinShape, dark: s.artDark, light: s.artLight, fills: s.artFills,
                 margin: s.artMargin, sheet: sheet, rotate: Number(s.rotate) || 0, penMap: s.artPenMap || {},
                 crop: s.artCrop || [0, 0, 1, 1], scale: s.artScale || 100, pos: s.artPos || null, exact: !!(input && input.exact) };
    };
    function artPreview(input, design) {
        var s = Object.assign({}, (self.plotSettings() || {}).settings || {}, (design && design.settings) || {});
        return self.plotArtBuild(input, self.plotArtOpts(s, input)).then(function (plan) {
            var cv = document.createElement("canvas"); cv.width = THUMB_W; cv.height = THUMB_H;
            var g = cv.getContext("2d"), b = plan.bounds, W = b[2] - b[0] || 1, H = b[3] - b[1] || 1;
            var sc = Math.min(THUMB_W * 0.84 / W, THUMB_H * 0.84 / H), ox = (THUMB_W - W * sc) / 2, oy = (THUMB_H - H * sc) / 2;
            g.fillStyle = COL.sunk; g.fillRect(0, 0, THUMB_W, THUMB_H);
            g.fillStyle = COL.paper; g.fillRect(ox - 4, oy - 4, W * sc + 8, H * sc + 8);
            g.lineCap = "round"; g.lineJoin = "round"; g.lineWidth = 0.8;
            plan.strokes.forEach(function (st) {
                var pen = plan.pens.filter(function (p) { return p.pen === st.pen; })[0];
                g.strokeStyle = pen ? pen.color : COL.pen; g.beginPath();
                st.pts.forEach(function (p, i) { var x = ox + (p[0] - b[0]) * sc, y = oy + (b[3] - p[1]) * sc; if (i) g.lineTo(x, y); else g.moveTo(x, y); });
                g.stroke();
            });
            return cv.toDataURL("image/png");
        });
    }
    function planOpts(design) {
        var s = Object.assign({}, (self.plotSettings() || {}).settings || {}, (design && design.settings) || {});
        return { tip: s.tip, overlap: s.overlap, passes: s.passes, fill: s.fill, holeMin: s.holeMin, plate: self.plotPlateFor ? self.plotPlateFor(s) : s.plate, mirror: s.mirror, rotate: s.rotate || 0 };
    }
    // copper + pen strokes of the layer that gets drawn (top, else the mirrored bottom), as a PNG data URL
    function renderPreview(imp, design) {
        var top = !!imp.layers.top, o = planOpts(design);
        o.mirror = top ? false : o.mirror !== false;
        var plan = window.KobraPlotPaths.plan(imp.layers[top ? "top" : "bottom"], imp.drill, o, imp.layers.outline);
        var cv = document.createElement("canvas"); cv.width = THUMB_W; cv.height = THUMB_H;
        var g = cv.getContext("2d"), W = plan.bounds[2] || 1, H = plan.bounds[3] || 1;
        var s = Math.min(THUMB_W * 0.84 / W, THUMB_H * 0.84 / H), ox = (THUMB_W - W * s) / 2, oy = (THUMB_H - H * s) / 2;
        function X(p) { return ox + p[0] * s; } function Y(p) { return oy + (H - p[1]) * s; }
        g.fillStyle = COL.sunk; g.fillRect(0, 0, THUMB_W, THUMB_H);
        var m = Math.max(4, 1.5 * s);
        g.fillStyle = COL.plate; g.fillRect(ox - m, oy - m, W * s + 2 * m, H * s + 2 * m);
        g.strokeStyle = COL.edge; g.lineWidth = 1; g.strokeRect(ox - m + 0.5, oy - m + 0.5, W * s + 2 * m - 1, H * s + 2 * m - 1);
        g.beginPath();
        plan.copper.forEach(function (poly) { poly.forEach(function (p, i) { if (i) g.lineTo(X(p), Y(p)); else g.moveTo(X(p), Y(p)); }); g.closePath(); });
        g.fillStyle = COL.copper; g.fill("evenodd");
        g.strokeStyle = COL.pen; g.fillStyle = COL.pen; g.lineCap = "round"; g.lineJoin = "round";
        g.lineWidth = Math.max(0.7, Math.min(1.6, (o.tip || 0.4) * s * 0.35));
        g.globalAlpha = 0.9;
        plan.strokes.forEach(function (st) {
            var pts = st.pts;
            if (pts.length === 2 && pts[0][0] === pts[1][0] && pts[0][1] === pts[1][1]) { g.beginPath(); g.arc(X(pts[0]), Y(pts[0]), g.lineWidth, 0, 2 * Math.PI); g.fill(); return; }
            g.beginPath(); pts.forEach(function (p, i) { if (i) g.lineTo(X(p), Y(p)); else g.moveTo(X(p), Y(p)); }); g.stroke();
        });
        g.globalAlpha = 1; g.fillStyle = COL.hole;
        plan.guides.forEach(function (gd) { g.beginPath(); g.arc(X(gd.at), Y(gd.at), Math.max(1, gd.d * s / 2), 0, 2 * Math.PI); g.fill(); });
        return cv.toDataURL("image/png");
    }
    function wantThumb(id, n) {
        var key = id + "/" + n;
        if (thumbs()[key] || tried[key]) return;
        tried[key] = true; queue.push({ id: id, n: n }); pump();
    }
    function pump() {
        if (busy || !queue.length) return;
        busy = true;
        var j = queue.shift(), key = j.id + "/" + j.n;
        getBin(rpath(j.id, j.n) + "/preview.png", "blob").then(function (blob) { setThumb(key, URL.createObjectURL(blob)); }, function (e) {
            if (e.status !== 404) throw e;
            // first time: draw it here from the revision's files and keep it on the plugin side
            return Promise.all([loadImport(j.id, j.n), getDesign(j.id)]).then(function (got) {
                return (got[0].art ? artPreview(got[0].art, got[1]) : Promise.resolve(renderPreview(got[0], got[1])));
            }).then(function (png) {
                setThumb(key, png);
                return toPromise(OctoPrint.postJson(u(rpath(j.id, j.n) + "/preview"), { preview_png_b64: png }));
            });
        }).catch(function (e) { var t = Object.assign({}, thumbErr()); t[key] = errText(e, "The preview couldn't be drawn") .replace(/\.?$/, "."); thumbErr(t); })
          .then(function () { busy = false; pump(); });
    }
    self.plotThumbReset = function () {   // drops the pictures held in the page (tests; a new visit loads preview.png again)
        Object.keys(thumbs()).forEach(function (k) { var v = thumbs()[k]; if (/^blob:/.test(v)) URL.revokeObjectURL(v); });
        thumbs({}); thumbErr({}); tried = {}; queue = [];
    };
    function wantHistThumb(id, hid) {
        var key = id + "/" + hid;
        if (hthumbs()[key] !== undefined) return;
        var t = Object.assign({}, hthumbs()); t[key] = null; hthumbs(t);
        getBin(dpath(id) + "/history/" + encodeURIComponent(hid) + ".png", "blob").then(function (b) { return URL.createObjectURL(b); }, function () { return false; })
            .then(function (url) { var t2 = Object.assign({}, hthumbs()); t2[key] = url; hthumbs(t2); });
    }

    /* ====================== details ====================== */
    self.plotSelThumb = ko.pureComputed(function () {
        var d = self.plotSel(); if (!d || !d.revisions.length) return null;
        return thumbs()[d.id + "/" + d.revisions[d.revisions.length - 1].n] || null;
    });
    self.plotSelThumbErr = ko.pureComputed(function () {
        var d = self.plotSel(), errs = thumbErr();
        return d && d.revisions.length ? errs[d.id + "/" + d.revisions[d.revisions.length - 1].n] || "" : "";
    });
    self.plotSelLatest = ko.pureComputed(function () { var d = self.plotSel(); return d && d.revisions.length ? d.revisions[d.revisions.length - 1] : null; });
    self.plotSelLayers = ko.pureComputed(function () {
        var r = self.plotSelLatest(), info = self.plotSelInfo(), d = self.plotSel();
        if (!r) return [];
        var layers = r.layers || [], drawn = layers.indexOf("top") >= 0 ? "top" : "bottom";
        return layers.filter(function (l) { return TAG[l]; }).map(function (l) {
            var text = TAG[l] + " " + TAG_LONG[l];
            if (l === "drill" && info && info.key === d.id + "/" + r.n) text = TAG[l] + " " + info.holes + (info.holes === 1 ? " hole" : " holes");
            return { text: text, on: l === drawn };
        });
    });
    self.plotSelWas = ko.pureComputed(function () {
        var d = self.plotSel(), o = d && String(d.original || "").replace(/\.zip$/i, "");
        return o && o !== d.name ? "was " + o : "";
    });
    self.plotRevs = ko.pureComputed(function () {
        var d = self.plotSel(), pick = self.plotCmpPick();
        if (!d) return [];
        var last = d.revisions.length ? d.revisions[d.revisions.length - 1].n : null;
        return d.revisions.slice().reverse().map(function (r) {
            var used = (d.history || []).filter(function (hh) { return hh.revision === r.n; }).length;
            var bits = [r.created ? "added " + dateText(r.created) : null, r.generated ? "exported " + String(r.generated).slice(0, 10) : null,
                used ? "drawn " + (used === 1 ? "once" : used + " times") : null].filter(Boolean);
            return { n: r.n, label: "r" + r.n, sub: bits.join(" · "), latest: r.n === last, picked: pick.indexOf(r.n) >= 0 };
        });
    });
    self.plotHist = ko.pureComputed(function () {
        var d = self.plotSel(), ht = hthumbs();
        if (!d) return [];
        return (d.history || []).slice().sort(function (a, b) { return (b.created || 0) - (a.created || 0); }).map(function (hh) {
            var bits = [durText(hh.seconds), hh.passes ? hh.passes + (hh.passes === 1 ? " pass" : " passes") : null,
                hh.pen_mm > 0 ? "pen " + (Math.round(hh.pen_mm / 100) / 10) + " m" : null, hh.revision ? "r" + hh.revision : null].filter(Boolean);
            var res = hh.result ? RESULT[hh.result] || null : null;
            return { id: hh.id, when: whenText(hh.created || 0), line: bits.join(" · "), res: res, note: hh.note || "", img: ht[d.id + "/" + hh.id] || null };
        });
    });
    self.plotHistTitle = ko.pureComputed(function () {
        var n = ((self.plotSel() || {}).history || []).length;
        return n === 0 ? "Not drawn yet" : n === 1 ? "Drawn once" : "Drawn " + n + " times";
    });
    function replaceSummary(d) {
        self.plotDesigns(self.plotDesigns().map(function (x) { return x.id === d.id ? Object.assign({}, x, { name: d.name }) : x; }));
    }

    /* rename */
    self.plotRenaming = ko.observable(false);
    self.plotRenameText = ko.observable("");
    self.plotRenameStart = function () {
        var d = self.plotSel(); if (!d) return;
        self.plotRenameText(d.name); self.plotRenaming(true);
        setTimeout(function () { var i = document.getElementById("kui-plot-rename"); if (i) { i.focus(); i.select(); } }, 0);
    };
    self.plotRenameSave = function () {
        var d = self.plotSel(), name = self.plotRenameText().trim();
        if (!self.plotRenaming() || !d) return;
        self.plotRenaming(false);
        if (!name || name === d.name) return;
        OctoPrint.postJson(u(dpath(d.id)), { name: name }).done(function (nd) {
            if (self.plotSelId() === nd.id) self.plotSel(nd);
            replaceSummary(nd);
        }).fail(function (x) {
            self.toast("Couldn't rename " + d.name, "bad", errText(x, "OctoPrint didn't answer") + ".");
        });
    };
    self.plotRenameKey = function (d, e) {
        if (e.key === "Enter") { self.plotRenameSave(); return false; }
        if (e.key === "Escape") { self.plotRenaming(false); e.stopPropagation(); return false; }
        return true;
    };

    /* notes (saved when the field loses focus) */
    self.plotNotes = ko.observable("");
    self.plotNotesSave = function () {
        var d = self.plotSel(), text = self.plotNotes();
        if (!d || text === (d.notes || "")) return true;
        OctoPrint.postJson(u(dpath(d.id)), { notes: text }).done(function (nd) {
            if (self.plotSelId() === nd.id) { var cur = self.plotNotes(); self.plotSel(nd); self.plotNotes(cur); }
        }).fail(function (x) {
            self.toast("Couldn't save the notes", "bad", errText(x, "OctoPrint didn't answer") + ". Your text is still in the field; click outside it to try again.");
        });
        return true;
    };

    /* duplicate, delete */
    self.plotDuplicate = function () {
        var d = self.plotSel(); if (!d) return;
        OctoPrint.postJson(u(dpath(d.id) + "/duplicate"), {}).done(function (r) {
            self.toast("Duplicated " + d.name, "good");
            self.plotLoad(r.design);
        }).fail(function (x) { self.toast("Couldn't duplicate " + d.name, "bad", errText(x, "OctoPrint didn't answer") + "."); });
    };
    self.plotDelete = function () {
        var d = self.plotSel(); if (!d) return;
        var n = (d.history || []).length;
        var what = (d.revisions.length === 1 ? "Its revision" : "Its " + d.revisions.length + " revisions") + " with their files" +
            (n ? ", its drawing history (" + n + (n === 1 ? " entry)" : " entries)") : "") + " and its plot files";
        self.confirm("Delete " + d.name + "?", what + " go too. This can't be undone.", "Delete", true, function () {
            OctoPrint.delete(u(dpath(d.id))).done(function () {
                self.toast("Deleted " + d.name, "good");
                if (self.plotSelId() === d.id) { self.plotSelId(null); self.plotSel(null); }
                self.plotLoad();
            }).fail(function (x) { self.toast("Couldn't delete " + d.name, "bad", errText(x, "OctoPrint didn't answer") + "."); });
        });
    };
    self.plotOpenSel = function () { var d = self.plotSel(), r = self.plotSelLatest(); if (d && r) self.plotOpen(d.id, r.n); };
    self.plotEditSettings = function () { var d = self.plotSel(), r = self.plotSelLatest(); if (d && r) self.plotOpen(d.id, r.n, { settings: true }); };

    /* ====================== revision compare ====================== */
    self.plotCmpPick = ko.observableArray([]);
    self.plotCmpOn = ko.observable(false);
    self.plotCmpBusy = ko.observable(false);
    self.plotCmpErr = ko.observable("");
    self.plotCmpLegend = ko.observable({ a: "", b: "" });
    self.plotCmpLayers = ko.observableArray([]);         // copper layers both revisions have
    self.plotCmpLayer = ko.observable("top");
    var cmpResult = {};                                  // layer -> {same, added, removed, all}
    self.plotCmpShow = function (layer) {
        var r = cmpResult[layer]; if (!r) return;
        self.plotCmpLayer(layer);
        drawCompare(r.same, r.added, r.removed, r.all);
    };
    self.plotCmpToggle = function (r) {
        var p = self.plotCmpPick().slice(), i = p.indexOf(r.n);
        if (i >= 0) p.splice(i, 1); else { p.push(r.n); if (p.length > 2) p.shift(); }
        self.plotCmpPick(p);
        return true;
    };
    self.plotCmpReady = ko.pureComputed(function () { return self.plotCmpPick().length === 2 && !self.plotCmpBusy(); });
    // all copper of a layer as one set of Clipper paths, in Gerber mm x 1e4
    function copperOf(layer, CL) {
        var S = 1e4, out = [];
        function toC(poly) { return poly.map(function (p) { return { X: Math.round(p[0] * S), Y: Math.round(p[1] * S) }; }); }
        ((layer && layer.features) || []).forEach(function (f) {
            if (f.kind === "trace") {
                var co = new CL.ClipperOffset(2, 0.01 * S), sol = new CL.Paths();
                co.AddPath(toC(f.path), CL.JoinType.jtRound, CL.EndType.etOpenRound);
                co.Execute(sol, f.width / 2 * S);
                out = out.concat(sol);
            } else if (f.kind === "pad") out.push(toC(f.poly));
            else { out.push(toC(f.outer)); (f.holes || []).forEach(function (hh) { out.push(toC(hh)); }); }
        });
        return op(CL, CL.ClipType.ctUnion, out, []);
    }
    function op(CL, type, a, b) {
        var c = new CL.Clipper(), res = new CL.Paths();
        c.AddPaths(a, CL.PolyType.ptSubject, true);
        if (b.length) c.AddPaths(b, CL.PolyType.ptClip, true);
        c.Execute(type, res, CL.PolyFillType.pftNonZero, CL.PolyFillType.pftNonZero);
        return res;
    }
    self.plotCompare = function () {
        var d = self.plotSel(), pick = self.plotCmpPick().slice().sort(function (a, b) { return a - b; });
        if (!d || pick.length !== 2) return;
        var a = pick[0], b = pick[1];
        self.plotCmpBusy(true); self.plotCmpErr("");
        function still() { return self.plotSelId() === d.id && self.plotCmpPick().length === 2; }   // the user may have moved on meanwhile
        Promise.all([self.plotLibs(), loadImport(d.id, a), loadImport(d.id, b)]).then(function (got) {
            if (!still()) return;
            var CL = got[0].ClipperLib, ia = got[1], ib = got[2];
            var shared = ["top", "bottom"].filter(function (k) { return ia.layers[k] && ib.layers[k]; });
            if (!shared.length) {
                var has = function (imp) { return ["top", "bottom"].filter(function (k) { return imp.layers[k]; }).join(" and ") || "no"; };
                self.plotCmpOn(false);
                self.plotCmpErr("r" + a + " has " + has(ia) + " copper and r" + b + " has " + has(ib) + " copper, so they share no layer to compare. " +
                    "Upload the missing layer with the revision to compare them.");
                return;
            }
            cmpResult = {};
            shared.forEach(function (k) {
                var A = copperOf(ia.layers[k], CL), B = copperOf(ib.layers[k], CL);
                cmpResult[k] = { same: op(CL, CL.ClipType.ctIntersection, A, B), added: op(CL, CL.ClipType.ctDifference, B, A),
                                 removed: op(CL, CL.ClipType.ctDifference, A, B), all: A.concat(B) };
            });
            self.plotCmpLegend({ a: "r" + a, b: "r" + b });
            self.plotCmpLayers(shared);
            self.plotCmpOn(true);
            self.plotCmpShow(shared[0]);
        }).catch(function (e) {
            if (still()) self.plotCmpErr("Couldn't compare r" + a + " and r" + b + ": " + errText(e, "the files didn't load").replace(/\.$/, "") + ".");
        }).then(function () { self.plotCmpBusy(false); });
    };
    self.plotCmpClose = function () { self.plotCmpOn(false); };
    function drawCompare(same, added, removed, all) {
        var cv = document.getElementById("kui-plot-cmp"); if (!cv) return;
        var box = [Infinity, Infinity, -Infinity, -Infinity];
        all.forEach(function (p) { p.forEach(function (q) { box[0] = Math.min(box[0], q.X); box[1] = Math.min(box[1], q.Y); box[2] = Math.max(box[2], q.X); box[3] = Math.max(box[3], q.Y); }); });
        cv.width = THUMB_W; cv.height = THUMB_H;
        var g = cv.getContext("2d");
        g.fillStyle = COL.sunk; g.fillRect(0, 0, THUMB_W, THUMB_H);
        if (box[0] === Infinity) return;
        var W = (box[2] - box[0]) || 1, H = (box[3] - box[1]) || 1, s = Math.min(THUMB_W * 0.88 / W, THUMB_H * 0.8 / H);
        var ox = (THUMB_W - W * s) / 2, oy = (THUMB_H - H * s) / 2 - THUMB_H * 0.04;
        function fill(paths, col) {
            g.beginPath();
            paths.forEach(function (p) { p.forEach(function (q, i) { var x = ox + (q.X - box[0]) * s, y = oy + (box[3] - q.Y) * s; if (i) g.lineTo(x, y); else g.moveTo(x, y); }); g.closePath(); });
            g.fillStyle = col; g.fill("nonzero");
        }
        fill(same, COL.copper); fill(added, COL.added); fill(removed, COL.removed);
    }

    /* ====================== upload ====================== */
    self.plotUp = ko.observable(null);
    self.plotUpMode = ko.observable("new");
    self.plotUpName = ko.observable("");
    self.plotUpOther = ko.observable(null);
    self.plotUpErr = ko.observable("");
    self.plotUpBusy = ko.observable(false);
    self.plotPick = function () { var i = document.getElementById("kui-plot-file"); if (i) i.click(); };
    self.plotFileChosen = function (d, e) {
        var files = Array.prototype.slice.call(e.target.files || []);
        e.target.value = "";
        self.plotUpload(files);
        return true;
    };
    var dragDepth = 0;
    function hasFiles(e) { var dt = e.originalEvent && e.originalEvent.dataTransfer; return !!dt && Array.prototype.indexOf.call(dt.types || [], "Files") >= 0; }
    self.plotDragEnter = function (d, e) { if (hasFiles(e)) { dragDepth++; self.plotDragging(true); } return true; };
    self.plotDragLeave = function () { if (dragDepth > 0 && --dragDepth === 0) self.plotDragging(false); return true; };
    self.plotDragOver = function (d, e) { if (hasFiles(e)) { e.preventDefault(); return false; } return true; };
    self.plotDrop = function (d, e) {
        if (!hasFiles(e)) return true;
        e.preventDefault(); dragDepth = 0; self.plotDragging(false);
        self.plotUpload(Array.prototype.slice.call(e.originalEvent.dataTransfer.files || []));
        return false;
    };
    function readFile(f) {
        return new Promise(function (res, rej) {
            var r = new FileReader();
            r.onload = function () { res({ name: f.name, data: new Uint8Array(r.result) }); };
            r.onerror = function () { rej(new Error("Couldn't read " + f.name + " from your computer")); };
            r.readAsArrayBuffer(f);
        });
    }
    // board size: the outline's points (not its line width), else the copper
    function sizeOf(imp) {
        var box = [Infinity, Infinity, -Infinity, -Infinity];
        function add(p) { box[0] = Math.min(box[0], p[0]); box[1] = Math.min(box[1], p[1]); box[2] = Math.max(box[2], p[0]); box[3] = Math.max(box[3], p[1]); }
        var o = imp.layers.outline;
        if (o && o.features.length) o.features.forEach(function (f) { (f.path || f.poly || f.outer || []).forEach(add); });
        else ["top", "bottom"].forEach(function (k) { var l = imp.layers[k]; if (l && l.features.length) { add([l.bbox[0], l.bbox[1]]); add([l.bbox[2], l.bbox[3]]); } });
        if (box[0] === Infinity) return null;
        var w = Math.round((box[2] - box[0]) * 10) / 10, hh = Math.round((box[3] - box[1]) * 10) / 10;
        return w > 0 && hh > 0 && w <= 1000 && hh <= 1000 ? [w, hh] : null;
    }
    function post(fd) { return toPromise(OctoPrint.ajax("POST", u("/upload"), { data: fd, processData: false, contentType: false })); }
    self.plotUpload = function (files) {
        files = (files || []).filter(Boolean);
        if (!files.length) return;
        if (files.length > 20) { self.toast("Too many files", "bad", "Add up to 20 files at a time, or the Gerber zip as it is."); return; }
        var t = self.toast("Reading " + (files.length === 1 ? files[0].name : files.length + " files") + "…", "busy"), imp;
        Promise.all(files.map(readFile)).then(function (bufs) {
            var kinds = bufs.map(function (b) { return window.KobraPlotArt.sniff(b.name, b.data); });
            if (kinds.some(function (k) { return k && k !== "board"; })) {                 // pen art: one picture or SVG
                if (bufs.length !== 1) throw new Error("Add one picture or SVG at a time");
                if (!kinds[0]) throw new Error(bufs[0].name + " isn't a picture or an SVG the plotter can read");
                return artInput(bufs[0].name, bufs[0].data, kinds[0]).then(function (inp) { return { art: inp, sniffed: kinds[0] }; });
            }
            return self.plotLibs().then(function () { return window.KobraPlotGerber.unpack(bufs); }).then(window.KobraPlotGerber.importFiles);
        }).then(function (got) {
            imp = got;
            var fd = new FormData();
            files.forEach(function (f, i) { fd.append("file" + i, f, f.name); });
            return post(fd);
        }).then(function (r) {
            // the proposed design may be newer than the list in this page (added from another browser): refresh first
            var pid = (r.proposal || {}).design, known = function () { return self.plotDesigns().some(function (d) { return d.id === pid; }); };
            return pid && !known() ? toPromise(self.plotLoad()).then(function () { return r; }, function () { return r; }) : r;
        }).then(function (r) {
            self.toastClose(t);
            var pid = (r.proposal || {}).design, designs = self.plotDesigns(), found = designs.filter(function (d) { return d.id === pid; })[0] || null;
            var match = found || (pid ? { id: pid, name: (r.proposal || {}).name || pid, revisions: null } : null);
            var art = imp.art ? (imp.sniffed === "lines" ? "Line drawing: drawn as is" : imp.art.kind === "picture" ? "Picture: traced into lines" : "Filled shapes: traced into lines") : null;
            var size = art ? null : sizeOf(imp), layers = art ? [art] : ["top", "bottom", "outline"].filter(function (k) { return imp.layers[k]; }).map(function (k) { return TAG[k]; });
            if (!art && imp.drill.holes.length) layers.splice(layers.length - (imp.layers.outline ? 1 : 0), 0, "DRL");
            self.plotUp({
                token: r.token, size: size, imp: imp.art ? { art: imp.art } : imp, kind: imp.art ? (imp.sniffed === "lines" ? "art-lines" : "art-traced") : "pcb",
                title: (r.proposal || {}).name || files[0].name,
                summary: [size ? sizeText(size) : null, layers.join(" "), files.length === 1 ? files[0].name : files.length + " files"].filter(Boolean).join(" · "),
                match: match ? { id: match.id, name: match.name, next: match.revisions === null ? "" : "r" + ((match.revisions || 0) + 1) } : null,
                others: designs.filter(function (d) { return !match || d.id !== match.id; }).map(function (d) { return { id: d.id, name: d.name }; })
            });
            self.plotUpMode(match ? "rev" : "new");
            self.plotUpName((r.proposal || {}).name || "");
            self.plotUpOther((self.plotUp().others[0] || {}).id || null);
            self.plotUpErr("");
        }).catch(function (e) {
            self.toastSet(t, "Can't add these files", "bad", errText(e, "Something went wrong reading them") .replace(/\.?$/, "."));
        });
    };
    self.plotUpPickOther = function () { self.plotUpMode("other"); return true; };
    self.plotUpGoText = ko.pureComputed(function () {
        var up = self.plotUp(); if (!up) return "";
        return self.plotUpMode() === "new" ? "Add design" : "Add revision";
    });
    self.plotUpCancel = function () { self.plotUp(null); };
    self.plotUpGo = function () {
        var up = self.plotUp(), mode = self.plotUpMode(); if (!up || self.plotUpBusy()) return;
        var fd = new FormData(), target = null;
        fd.append("token", up.token);
        if (mode === "new") {
            var name = self.plotUpName().trim();
            if (!name) { self.plotUpErr("Give the new design a name."); return; }
            fd.append("as", "new"); fd.append("name", name);
        } else {
            target = mode === "rev" && up.match ? up.match.id : self.plotUpOther();
            if (!target) { self.plotUpErr("Pick the design this is a revision of."); return; }
            fd.append("as", "revision"); fd.append("design", target);
        }
        var meta = up.kind && up.kind !== "pcb" ? { kind: up.kind } : {};
        if (up.size) meta.size_mm = up.size;
        if (Object.keys(meta).length) fd.append("meta", JSON.stringify(meta));
        self.plotUpBusy(true); self.plotUpErr("");
        post(fd).then(function (r) {
            self.plotUp(null);
            imports[r.design + "/" + r.revision] = Promise.resolve(up.imp);
            var d = self.plotDesigns().filter(function (x) { return x.id === r.design; })[0];
            self.toast(mode === "new" ? "Added " + self.plotUpName().trim() : "Added r" + r.revision + " to " + (d ? d.name : "the design"), "good");
            self.plotLoad(r.design);
            if (self.plotSub().design) self.plotOpen(r.design, r.revision);   // added from the workbench: open what was added
        }, function (x) {
            self.plotUpErr(errText(x, "OctoPrint didn't answer") + (/\.$/.test(errText(x, "")) ? "" : "."));
        }).then(function () { self.plotUpBusy(false); });
    };
};
