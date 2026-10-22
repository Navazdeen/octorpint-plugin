// Runs from ~/kobra-printer/tools/shot (needs its .session.json login and playwright install; libs/ for LD_LIBRARY_PATH):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node plot.js
// The repo copy (tests/live_plot.js) is a mirror of ~/kobra-printer/tools/shot/plot.js.
// Plot tab checks (Task 8: Library) against the deployed plugin. Harmless only: every non-GET under /api/ and
// /plugin/kobra_ui/ is intercepted by the safety net below and never reaches the printer or the plugin. The plot library
// itself is faked in the browser (designs, revisions, files, previews, history pictures), so nothing is stored on the Cubie.
//   node plot.js            the checks
//   node plot.js shots      Library screenshots at the four sizes next to the reference (~/kobra-printer/shots/)
// Sample boards from ~/kobra-printer/samples/ are only used for "shots", served from here; they are never uploaded.
const { chromium } = require("playwright"); const fs = require("fs"); const path = require("path");
const R = []; const MODE = process.argv[2] || "all"; const BLOCKED = []; const PLOT_CALLS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, +process.env.DET || 260) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
const SHOTS = "/home/navaz/kobra-printer/shots/";
const REPO = process.env.KUI_REPO || "/home/navaz/kobra-printer/octorpint-plugin-plot";
const REF = REPO + "/docs/superpowers/specs/assets/2026-10-21-plot-reference.html";
const FIXTURE = REPO + "/tests/plot/fixtures/Gerber_PCB_555 timer_2026-10-21.zip";
require(REPO + "/kobra_ui/static/vendor/plotlibs.js");   // JSZip, to take the fixture's top copper apart for the compare check

/* ------------------------------ the fake plot library ------------------------------ */
const DAY = 86400, NOW = Date.now() / 1000;
let FAKE = {}, FILES = {}, PREVIEWS = {}, STROKES = {}, STROKE_PNG = null, NEXT = 1, FILE_DELAY = 0, GBL = "", GTL = "";
function summary(d) {   // plot_store.list() shape
  const hist = d.history || [], revs = d.revisions || [], last = hist.slice().sort((a, b) => b.created - a.created)[0], lr = revs[revs.length - 1] || {};
  return { id: d.id, name: d.name, original: d.original, size_mm: lr.size_mm || null, layers: lr.layers || [], last_drawn: last ? last.created : null,
    drawn_count: hist.length, last_result: last ? last.result || null : null, created: d.created, revision: lr.n || null, revisions: revs.length };
}
function rev(n, files, size, layers, ago) { return { n, project: null, generated: null, size_mm: size, layers, files: Object.keys(files), created: NOW - ago * DAY }; }
function design(id, name, original, revs, history, extra) {
  const d = Object.assign({ id, name, original, notes: "", settings: {}, created: NOW - 40 * DAY, revisions: [], history: history || [] }, extra || {});
  revs.forEach(([files, size, layers, ago]) => { const n = d.revisions.length + 1; d.revisions.push(rev(n, files, size, layers, ago)); Object.keys(files).forEach(f => { FILES[id + "/" + n + "/" + f] = files[f]; }); });
  FAKE[id] = d; return d;
}
async function seedLibrary() {
  FAKE = {}; FILES = {}; PREVIEWS = {}; STROKES = {}; NEXT = 1;
  const zipBuf = fs.readFileSync(FIXTURE);
  const zip = await globalThis.KobraPlotLibs.JSZip.loadAsync(zipBuf);
  const gtl = await zip.file("Gerber_TopLayer.GTL").async("string"), drl = await zip.file("Drill_PTH_Through.DRL").async("string");
  const gko = await zip.file("Gerber_BoardOutlineLayer.GKO").async("string");
  GTL = gtl; GBL = await zip.file("Gerber_BottomLayer.GBL").async("string");
  // r2 of the motor driver: one trace removed, one added (the compare overlay shows both)
  const lines = gtl.split("\n"), m02 = lines.lastIndexOf("M02*");
  const d01 = lines.findIndex(l => /D01\*$/.test(l));
  const gtl2 = lines.filter((l, i) => i !== d01).slice(0, m02 - 1).concat(["D11*", "X300000Y1800000D02*", "X2600000Y1800000D01*", "M02*", ""]).join("\n");
  design("motor-driver-a1b2", "Motor driver", "Gerber_PCB_Motor driver_2026-10-01.zip", [
    [{ "Gerber_TopLayer.GTL": Buffer.from(gtl), "Drill_PTH_Through.DRL": Buffer.from(drl), "Gerber_BoardOutlineLayer.GKO": Buffer.from(gko) }, [30, 20], ["top", "drill", "outline"], 20],
    [{ "Gerber_TopLayer.GTL": Buffer.from(gtl2), "Drill_PTH_Through.DRL": Buffer.from(drl), "Gerber_BoardOutlineLayer.GKO": Buffer.from(gko) }, [30, 20], ["top", "drill", "outline"], 3],
  ], [
    { id: "aaaa1111", revision: 1, layer: "top", seconds: 780, passes: 1, pen_mm: 2100, result: "pinholes", note: "Pour had pinholes", created: NOW - 9 * DAY },
    { id: "bbbb2222", revision: 2, layer: "top", seconds: 840, passes: 2, pen_mm: 3100, result: "clean", note: "", created: NOW - 0.1 * DAY },
  ], { notes: "v3: widened the U1 gap.", created: NOW - 30 * DAY });
  design("usb-c-breakout-c3d4", "USB-C breakout", "Gerber_PCB_USB-C breakout.zip", [[{ "Gerber_PCB_USB-C breakout.zip": zipBuf }, [30, 20], ["top", "bottom", "drill", "outline"], 5]], [
    { id: "cccc3333", revision: 1, layer: "top", seconds: 600, passes: 2, pen_mm: 1500, result: "touched", note: "", created: NOW - 3 * DAY },
  ], { created: NOW - 10 * DAY });
  design("led-matrix-row-e5f6", "LED matrix row", "Gerber_PCB_LED matrix row.zip", [[{ "Gerber_PCB_LED matrix row.zip": zipBuf }, [90, 18], ["top", "drill"], 1]], [], { created: NOW - 1 * DAY });
  STROKES["motor-driver-a1b2/aaaa1111"] = STROKES["motor-driver-a1b2/bbbb2222"] = STROKES["usb-c-breakout-c3d4/cccc3333"] = true;
}
// multipart form fields (no file contents) and the file part names
function multipart(req) {
  const ct = req.headers()["content-type"] || "", m = /boundary=(.+)$/.exec(ct), out = { fields: {}, files: [] };
  if (!m) return out;
  const body = (req.postDataBuffer() || Buffer.alloc(0)).toString("latin1");
  body.split("--" + m[1]).forEach(part => {
    const h = /name="([^"]+)"(?:; filename="([^"]*)")?/.exec(part); if (!h) return;
    if (h[2] !== undefined) { out.files.push({ field: h[1], name: h[2] }); return; }
    const v = part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, ""); out.fields[h[1]] = v;
  });
  return out;
}
let UPLOAD_PROPOSAL = null;
function plotFake(route, req) {
  const url = new URL(req.url()), p = url.pathname.replace(/^.*\/plugin\/kobra_ui\/plot/, ""), method = req.method();
  const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  let m;
  if (p === "/settings" && method === "GET") return route.continue();   // the real settings (read only)
  if (method !== "GET") PLOT_CALLS.push(method + " " + p + " " + (/upload$/.test(p) ? JSON.stringify(multipart(req)) : (req.postData() || "").slice(0, 300)));
  if (p === "/designs" && method === "GET") return json(200, { designs: Object.values(FAKE).map(summary) });
  if ((m = /^\/designs\/([^/]+)$/.exec(p))) {
    const d = FAKE[m[1]]; if (!d) return json(404, { error: "Not found." });
    if (method === "GET") return json(200, d);
    if (method === "DELETE") { delete FAKE[m[1]]; return json(200, { deleted: m[1] }); }
    const body = JSON.parse(req.postData() || "{}");
    if (body.name !== undefined) d.name = body.name; if (body.notes !== undefined) d.notes = body.notes;
    return json(200, d);
  }
  if ((m = /^\/designs\/([^/]+)\/duplicate$/.exec(p))) {
    const s = FAKE[m[1]], id = "copy-" + (NEXT++) + "-9z9z", d = JSON.parse(JSON.stringify(s)); d.id = id; d.name = s.name + " copy"; d.history = [];
    Object.keys(FILES).filter(k => k.indexOf(m[1] + "/") === 0).forEach(k => { FILES[id + k.slice(m[1].length)] = FILES[k]; });
    FAKE[id] = d; return json(200, { design: id });
  }
  if ((m = /^\/designs\/([^/]+)\/revisions\/(\d+)\/files\/(.+)$/.exec(p))) {
    const b = FILES[m[1] + "/" + m[2] + "/" + decodeURIComponent(m[3])];
    if (FILE_DELAY) return new Promise(r => setTimeout(r, FILE_DELAY)).then(() => b ? route.fulfill({ status: 200, contentType: "application/octet-stream", body: b }) : json(404, { error: "No such file in that revision." }));
    return b ? route.fulfill({ status: 200, contentType: "application/octet-stream", body: b }) : json(404, { error: "No such file in that revision." });
  }
  if ((m = /^\/designs\/([^/]+)\/revisions\/(\d+)\/preview\.png$/.exec(p))) {
    const b = PREVIEWS[m[1] + "/" + m[2]]; return b ? route.fulfill({ status: 200, contentType: "image/png", body: b }) : json(404, { error: "No picture yet." });
  }
  if ((m = /^\/designs\/([^/]+)\/revisions\/(\d+)\/preview$/.exec(p)) && method === "POST") {
    const b64 = String(JSON.parse(req.postData() || "{}").preview_png_b64 || "").replace(/^data:image\/png;base64,/, "");
    const buf = Buffer.from(b64, "base64"); if (buf.slice(1, 4).toString() !== "PNG") return json(400, { error: "Send the picture as a base64 PNG." });
    PREVIEWS[m[1] + "/" + m[2]] = buf; return json(200, { saved: true });
  }
  if ((m = /^\/designs\/([^/]+)\/history\/([0-9a-f]+)\.png$/.exec(p))) {
    return STROKES[m[1] + "/" + m[2]] && STROKE_PNG ? route.fulfill({ status: 200, contentType: "image/png", body: STROKE_PNG }) : json(404, { error: "No picture yet." });
  }
  if (p === "/upload" && method === "POST") {
    const f = multipart(req).fields;
    if (!f.as) return json(200, { proposal: UPLOAD_PROPOSAL || { design: null, name: "Upload" }, token: "0123456789abcdef" });
    const id = f.as === "new" ? "new-design-" + (NEXT++) + "x1y2" : f.design, files = { "Gerber_PCB_Motor driver_2026-10-22.zip": fs.readFileSync(FIXTURE) };
    if (f.as === "new") design(id, f.name || "Upload", "Gerber_PCB_Motor driver_2026-10-22.zip", [[files, JSON.parse(f.meta || "{}").size_mm || null, ["top", "bottom", "drill", "outline"], 0]], [], { created: NOW });
    else { const d = FAKE[id], n = d.revisions.length + 1; d.revisions.push(rev(n, files, [30, 20], ["top"], 0)); FILES[id + "/" + n + "/" + Object.keys(files)[0]] = files[Object.keys(files)[0]]; }
    return json(200, { design: id, revision: FAKE[id].revisions.length });
  }
  return json(200, {});
}

async function open(b, w, h, route, opts) {
  const ctx = await b.newContext(Object.assign({ viewport: { width: w, height: h } }, opts || {}));
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.addInitScript(() => { try { localStorage.setItem("kobra_ui.viewMode", "webcam"); } catch (e) {} });
  const p = await ctx.newPage(); p._errs = []; p.on("pageerror", e => p._errs.push(e.message));
  // SAFETY NET: these tests must never heat, home, move or change settings on the printer. Every non-GET under /api/
  // and under /plugin/kobra_ui/ is intercepted. Only a `run` whose script starts with "RESPOND " may go through.
  // Everything else is recorded in BLOCKED and answered here with a fake success. The plot routes (GETs too) are the
  // fake library above, except GET /plot/settings.
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, route => {
    const req = route.request();
    if (/\/plugin\/kobra_ui\/plot\//.test(req.url())) {
      if (req.method() !== "GET") BLOCKED.push(req.url().replace(/^.*\/plugin\/kobra_ui\//, "/plugin/kobra_ui/") + " (plot fake)");
      return plotFake(route, req);
    }
    if (req.method() === "GET" || /\/api\/login(\?|$)/.test(req.url())) return route.continue();
    let body = {}; try { body = JSON.parse(req.postData() || "{}"); } catch (e) {}
    if (/\/api\/plugin\/kobra_ui$/.test(req.url()) && body.command === "run" && /^RESPOND /.test(body.script || "")) return route.continue();
    if (/\/plugin\/kobra_ui\/diag$/.test(req.url())) return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    BLOCKED.push(req.url().replace(/^.*\/(api|plugin\/kobra_ui)\//, "/$1/") + " " + (req.postData() || "").slice(0, 160));
    if (body.command === "run") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, id: body.id || "" }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await p.goto("http://octoprint-kobra:5000/?kui=" + route, { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
  await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
  p._startup = BLOCKED.splice(0); p.setDefaultTimeout(8000);
  return p;
}
const go = (p, r) => p.evaluate(r => { history.pushState(null, "", "?kui=" + r); dispatchEvent(new PopStateEvent("popstate")); }, r);
const calls = () => { const c = PLOT_CALLS.slice(); PLOT_CALLS.length = 0; return c; };
const cards = p => p.$$eval("#kui-plot-grid .kp-card", els => els.map(e => ({ id: e.dataset.id, name: (e.querySelector(".kp-dname") || {}).textContent,
  sub: [...e.querySelectorAll(".kp-dsub")].map(s => s.textContent.replace(/\s+/g, " ").trim()), tags: [...e.querySelectorAll(".kp-lay")].map(t => t.textContent.trim()),
  res: (e.querySelector(".kp-res") || {}).textContent || "", sel: e.classList.contains("sel") })));
const waitThumbs = (p, n) => p.waitForFunction(n => [...document.querySelectorAll("#kui-plot-grid .kp-card .kp-thumb img")].filter(i => i.complete && i.naturalWidth > 0).length >= n, n, { timeout: 60000 }).then(() => true, () => false);
// count canvas pixels close to an RGB colour
const pixels = (p, sel, rgb) => p.evaluate(([s, c]) => { const cv = document.querySelector(s); if (!cv || !cv.width) return -1;
  const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.abs(d[i] - c[0]) < 30 && Math.abs(d[i + 1] - c[1]) < 30 && Math.abs(d[i + 2] - c[2]) < 30) n++; return n; }, [sel, rgb]);

async function checks(b) {
  const p = await open(b, 1600, 900, "printer");
  // a small PNG for the history stroke pictures
  STROKE_PNG = await p.screenshot({ clip: { x: 0, y: 0, width: 64, height: 48 } });
  await seedLibrary();
  ok("safety net active", await p.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/__netcheck", { method: "POST", headers: { "Content-Type": "application/json", "X-Api-Key": UI_API_KEY }, body: "{}" }).then(r => r.status)) === 200 && BLOCKED.length === 1 && /__netcheck/.test(BLOCKED.splice(0)[0]));

  // ---------------- rail ----------------
  const rail = await p.$$eval("#kui .rail a", as => as.map(a => ({ href: a.getAttribute("href"), cls: a.className, icon: (a.querySelector("i") || {}).className || "", text: a.textContent.trim() })));
  const ti = rail.findIndex(a => a.href === "?kui=tune"), pl = rail[ti + 1] || {};
  ok("L rail (Plot after Tune, pen nib, nudge)", ti >= 0 && pl.href === "?kui=plot" && pl.text === "Plot" && /\bfa-pen-nib\b/.test(pl.icon) && /\bim-nudge\b/.test(pl.cls), pl);
  await p.click('#kui .rail a[href="?kui=plot"]'); await p.waitForTimeout(800);
  ok("L rail opens the Plot tab", await p.evaluate(() => location.search === "?kui=plot" && document.querySelector('#kui .rail a[href="?kui=plot"]').getAttribute("aria-current") === "page"
    && !!document.querySelector("#kui-plot") && document.querySelector("#kui-plot").offsetParent !== null) && (await p.title()).startsWith("Plot"), await p.title());

  // ---------------- grid ----------------
  await p.waitForSelector("#kui-plot-grid .kp-card", { timeout: 20000 }).catch(() => {});
  const first = await p.$eval("#kui-plot-grid", g => g.firstElementChild && g.firstElementChild.id).catch(() => null);
  const cs = await cards(p), md = cs.find(c => c.id === "motor-driver-a1b2") || {}, led = cs.find(c => c.id === "led-matrix-row-e5f6") || {}, usb = cs.find(c => c.id === "usb-c-breakout-c3d4") || {};
  ok("L grid (drop tile first, cards with name, size, tags, result)", first === "kui-plot-drop" && cs.length === 3 && md.name === "Motor driver" && /^30 × 20 mm · Drawn today$/.test(md.sub[0])
    && md.tags.join() === "GTL,DRL" && /Etched clean/.test(md.res) && /Touched up/.test(usb.res) && usb.tags.join() === "GTL,GBL,DRL"
    && /^90 × 18 mm · Not drawn yet$/.test(led.sub[0]) && led.res === "", cs);
  ok("L grid count", /3, kept apart from print files/.test(await p.$eval("#kui-plot .kp-libhead h2", e => e.textContent.replace(/\s+/g, " "))));
  // sort + search
  const order = () => cards(p).then(c => c.map(x => x.name).join("|"));
  const o1 = await order(); await p.click('#kui-plot-sort button[data-sort="az"]'); await p.waitForTimeout(200); const o2 = await order();
  await p.click('#kui-plot-sort button[data-sort="most"]'); await p.waitForTimeout(200); const o3 = await order();
  await p.click('#kui-plot-sort button[data-sort="recent"]'); await p.waitForTimeout(200);
  await p.fill("#kui-plot-q", "usb"); await p.waitForTimeout(200); const o4 = await order(); await p.fill("#kui-plot-q", ""); await p.waitForTimeout(200);
  ok("L search and sort (Recent / A–Z / Most drawn)", o1 === "Motor driver|LED matrix row|USB-C breakout" && o2 === "LED matrix row|Motor driver|USB-C breakout"
    && o3 === "Motor driver|USB-C breakout|LED matrix row" && o4 === "USB-C breakout", { o1, o2, o3, o4 });

  // ---------------- thumbnails: rendered in the browser from the files, saved once ----------------
  const thumbsOk = await waitThumbs(p, 3), saved = calls().filter(c => /^POST \/designs\/[^/]+\/revisions\/\d+\/preview /.test(c));
  ok("L thumbnails render in the browser (plotlibs loads) and are saved", thumbsOk && saved.length === 3 && saved.every(c => /"preview_png_b64":"(data:image\/png;base64,)?iVBOR/.test(c))
    && await p.evaluate(() => !!window.KobraPlotLibs && !!window.KobraPlotLibs.ClipperLib), saved.map(s => s.slice(0, 80)));
  ok("L plotlibs not in the page bundle (loaded on demand once, ?v=<plugin version>)", await p.evaluate(() => [...document.scripts].filter(s => /vendor\/plotlibs\.js\?v=\d+\.\d+\.\d+$/.test(s.src)).length === 1 && window.KOBRA_UI_VERSION === /\?v=([^&]+)$/.exec([...document.scripts].find(s => /plotlibs/.test(s.src)).src)[1]));
  // a second visit uses preview.png: no new rendering, no new save
  await go(p, "printer"); await p.waitForTimeout(400); await p.evaluate(`${VM}.plotThumbReset && ${VM}.plotThumbReset()`); await go(p, "plot"); await p.waitForTimeout(400);
  const again = await waitThumbs(p, 3), resaved = calls().filter(c => /\/preview /.test(c));
  ok("L later loads use preview.png", again && resaved.length === 0, resaved);

  // ---------------- details ----------------
  await p.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await p.waitForTimeout(800);
  const det = await p.evaluate(() => ({ name: document.querySelector("#kui-plot-name").textContent.trim(), was: (document.querySelector("#kui-plot-namebox .u") || {}).textContent,
    layers: [...document.querySelectorAll("#kui-plot-layers .kp-lay")].map(e => e.textContent.trim()), notes: document.querySelector("#kui-plot-notes").value,
    revs: [...document.querySelectorAll("#kui-plot-revs .kp-rev")].map(e => e.dataset.n), hist: (document.querySelector("#kui-plot-hist-h") || {}).textContent,
    big: !!document.querySelector("#kui-plot-big img") }));
  ok("L details (name, original hint, layers, notes, revisions, history)", det.name === "Motor driver" && det.was === "was Gerber_PCB_Motor driver_2026-10-01"
    && det.layers[0] === "GTL top" && det.layers.some(l => /^DRL \d+ holes$/.test(l)) && det.layers.indexOf("GKO outline") >= 0 && det.notes === "v3: widened the U1 gap."
    && det.revs.join() === "2,1" && /Drawn 2 times/.test(det.hist || "") && det.big, det);

  // ---------------- history thumbnails ----------------
  await p.waitForFunction(() => [...document.querySelectorAll("#kui-plot-hist .kp-hrow .kp-ht img")].filter(i => i.complete && i.naturalWidth > 0).length === 2, null, { timeout: 15000 }).catch(() => {});
  const hrows = await p.$$eval("#kui-plot-hist .kp-hrow", rs => rs.map(r => ({ img: !!(r.querySelector(".kp-ht img") || {}).naturalWidth, t: [...r.querySelector(".kp-hm").childNodes].map(n => n.textContent.trim()).join(" "),
    res: r.querySelector(".kp-res").textContent.trim(), cls: r.querySelector(".kp-res").className, icon: (r.querySelector(".kp-res i") || {}).className || "" })));
  ok("L history thumbnails (stroke picture, date, time, passes, pen, revision, result)", hrows.length === 2 && hrows.every(h => h.img) && /^Today \d\d:\d\d 14 min · 2 passes · pen 3\.1 m · r2$/.test(hrows[0].t)
    && hrows[0].res === "Etched clean" && /good/.test(hrows[0].cls) && /fa-circle-check/.test(hrows[0].icon) && hrows[1].res === "Pinholes" && /warn/.test(hrows[1].cls) && /13 min · 1 pass · pen 2\.1 m · r1$/.test(hrows[1].t), hrows);

  // ---------------- rename ----------------
  calls();
  await p.click("#kui-plot-rename-btn"); await p.waitForTimeout(200);
  const focused = await p.evaluate(() => document.activeElement && document.activeElement.id);
  await p.fill("#kui-plot-rename", "Motor driver v4"); await p.press("#kui-plot-rename", "Enter"); await p.waitForTimeout(600);
  const rn = calls(), nm = await p.$eval("#kui-plot-name", e => e.textContent.trim()), cardName = (await cards(p)).find(c => c.id === "motor-driver-a1b2").name;
  await p.click("#kui-plot-rename-btn"); await p.waitForTimeout(200); await p.fill("#kui-plot-rename", "Something else"); await p.press("#kui-plot-rename", "Escape"); await p.waitForTimeout(400);
  const esc = calls(), nm2 = await p.$eval("#kui-plot-name", e => e.textContent.trim()), editing = await p.evaluate(() => !!document.querySelector("#kui-plot-rename") && document.querySelector("#kui-plot-rename").offsetParent !== null);
  ok("L rename (Enter posts the name, Escape cancels)", focused === "kui-plot-rename" && rn.length === 1 && rn[0] === 'POST /designs/motor-driver-a1b2 {"name":"Motor driver v4"}'
    && nm === "Motor driver v4" && cardName === "Motor driver v4" && esc.length === 0 && nm2 === "Motor driver v4" && !editing, { focused, rn, nm, cardName, esc, nm2, editing });

  // ---------------- notes ----------------
  await p.click("#kui-plot-notes"); await p.press("#kui-plot-notes", "End"); await p.keyboard.type(" Second pass helps."); await p.click("#kui-plot-name"); await p.waitForTimeout(500);
  const n1 = calls(); await p.click("#kui-plot-notes"); await p.click("#kui-plot-name"); await p.waitForTimeout(400); const n2 = calls();
  ok("L notes (saved on blur, only when changed)", n1.length === 1 && n1[0] === 'POST /designs/motor-driver-a1b2 {"notes":"v3: widened the U1 gap. Second pass helps."}' && n2.length === 0, { n1, n2 });

  // ---------------- compare race: a slow compare must not land on the design picked meanwhile ----------------
  FILE_DELAY = 2500;
  await p.check('#kui-plot-revs .kp-rev[data-n="1"] input.kp-cmp'); await p.check('#kui-plot-revs .kp-rev[data-n="2"] input.kp-cmp'); await p.click("#kui-plot-compare");
  await p.waitForTimeout(200); await p.click('#kui-plot-grid .kp-card[data-id="led-matrix-row-e5f6"]'); await p.waitForTimeout(4000); FILE_DELAY = 0;
  const race = await p.evaluate(`(function (v) { var c = document.getElementById("kui-plot-cmp"); return { sel: v.plotSelId(), on: v.plotCmpOn(), err: v.plotCmpErr(),
    shown: !!c && getComputedStyle(c).display !== "none" && c.offsetParent !== null }; })(${VM})`);
  ok("L compare race (a compare that finishes after another design was picked is dropped)", race.sel === "led-matrix-row-e5f6" && !race.on && !race.shown && race.err === "", race);
  await p.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await p.waitForTimeout(800);

  // ---------------- compare ----------------
  await p.check('#kui-plot-revs .kp-rev[data-n="1"] input.kp-cmp'); await p.check('#kui-plot-revs .kp-rev[data-n="2"] input.kp-cmp'); await p.click("#kui-plot-compare");
  await p.waitForSelector("#kui-plot-cmp", { state: "visible", timeout: 20000 }).catch(() => {}); await p.waitForTimeout(800);
  const added = await pixels(p, "#kui-plot-cmp", [68, 162, 130]), removed = await pixels(p, "#kui-plot-cmp", [229, 86, 111]);
  const legend = await p.$eval("#kui-plot-big", e => e.textContent.replace(/\s+/g, " ")).catch(() => "");
  ok("L compare (two revisions -> overlay with added and removed copper in two colours)", added > 20 && removed > 20 && /Added in r2/.test(legend) && /Removed since r1/.test(legend), { added, removed, legend });
  await p.click("#kui-plot-cmp-close"); await p.waitForTimeout(300);
  ok("L compare closes back to the preview", await p.evaluate(() => !document.querySelector("#kui-plot-cmp") || document.querySelector("#kui-plot-cmp").offsetParent === null));
  // r1 has only top copper, r2 only bottom: nothing to line up, said plainly
  design("layer-swap-1a2b", "Layer swap", "layer-swap.zip", [[{ "Gerber_TopLayer.GTL": Buffer.from(GTL) }, [30, 20], ["top"], 4], [{ "Gerber_BottomLayer.GBL": Buffer.from(GBL) }, [30, 20], ["bottom"], 2]], [], { created: NOW - 50 * DAY });
  await p.evaluate(`${VM}.plotLoad("layer-swap-1a2b")`); await p.waitForTimeout(1200);
  await p.check('#kui-plot-revs .kp-rev[data-n="1"] input.kp-cmp'); await p.check('#kui-plot-revs .kp-rev[data-n="2"] input.kp-cmp'); await p.click("#kui-plot-compare"); await p.waitForTimeout(2500);
  const swap = await p.evaluate(`(function (v) { var c = document.getElementById("kui-plot-cmp"); return { on: v.plotCmpOn(), err: v.plotCmpErr(), shown: c.offsetParent !== null,
    msg: [...document.querySelectorAll("#kui-plot-detail .kblock")].filter(e => e.offsetParent).map(e => e.textContent).join(" | ") }; })(${VM})`);
  ok("L compare with no shared copper layer says so (no all-added / all-removed picture)", !swap.on && !swap.shown && /r1 has top copper and r2 has bottom copper, so they share no layer to compare/.test(swap.msg), swap);
  delete FAKE["layer-swap-1a2b"]; await p.evaluate(`${VM}.plotLoad("motor-driver-a1b2")`); await p.waitForTimeout(800);

  // ---------------- open on the workbench ----------------
  await p.click("#kui-plot-open"); await p.waitForTimeout(400);
  const wurl = await p.evaluate(() => location.search), sub = await p.evaluate(`${VM}.plotSub()`);
  await p.goBack(); await p.waitForTimeout(500);
  ok("L open on the workbench (?kui=plot&design=<id>&rev=<n>, Back returns)", wurl === "?kui=plot&design=motor-driver-a1b2&rev=2" && sub.design === "motor-driver-a1b2" && sub.rev === 2
    && await p.evaluate(() => location.search === "?kui=plot" && document.querySelector("#kui-plot-lib").offsetParent !== null), { wurl, sub });

  // ---------------- upload: proposal -> override to a new design ----------------
  calls(); UPLOAD_PROPOSAL = { design: "motor-driver-a1b2", name: "Motor driver" };
  await p.setInputFiles("#kui-plot-file", { name: "Gerber_PCB_Motor driver_2026-10-22.zip", mimeType: "application/zip", buffer: fs.readFileSync(FIXTURE) });
  await p.waitForSelector("#kui-plot-up", { state: "visible", timeout: 20000 }).catch(() => {});
  const up1 = calls(), dlg = await p.evaluate(() => ({ rev: (document.querySelector("#kui-plot-up-rev input") || {}).checked, revText: (document.querySelector("#kui-plot-up-rev") || {}).textContent,
    nw: (document.querySelector("#kui-plot-up-new input") || {}).checked, name: (document.querySelector("#kui-plot-up-name") || {}).value,
    others: [...document.querySelectorAll("#kui-plot-up-sel option")].map(o => o.textContent) }));
  await p.click("#kui-plot-up-new"); await p.fill("#kui-plot-up-name", "Motor driver B"); await p.click("#kui-plot-up-go"); await p.waitForTimeout(1500);
  const up2 = calls().filter(c => /upload/.test(c)), p1 = up1[0] ? JSON.parse(up1[0].slice(up1[0].indexOf("{"))) : {}, p2 = up2[0] ? JSON.parse(up2[0].slice(up2[0].indexOf("{"))) : {};
  const after = await cards(p), nd = after.find(c => c.name === "Motor driver B");
  ok("L upload proposes revision, override to new design", up1.length === 1 && p1.files.length === 1 && p1.files[0].field === "file0" && !p1.fields.as
    && dlg.rev === true && /New revision of Motor driver v4/.test(dlg.revText || "") && dlg.nw === false && dlg.name === "Motor driver" && dlg.others.length >= 2
    && p2.fields && p2.fields.as === "new" && p2.fields.token === "0123456789abcdef" && p2.fields.name === "Motor driver B" && JSON.parse(p2.fields.meta || "{}").size_mm.join() === "30,20"
    && p2.files.length === 0 && !!nd && nd.sel, { up1, dlg, p2, nd });
  // and the other way: accept the proposal -> as revision of that design
  UPLOAD_PROPOSAL = { design: "usb-c-breakout-c3d4", name: "USB-C breakout" };
  await p.setInputFiles("#kui-plot-file", { name: "Gerber_PCB_USB-C breakout_2026-10-22.zip", mimeType: "application/zip", buffer: fs.readFileSync(FIXTURE) });
  await p.waitForSelector("#kui-plot-up", { state: "visible", timeout: 20000 }).catch(() => {}); calls();
  await p.click("#kui-plot-up-go"); await p.waitForTimeout(1500);
  const up3 = calls().filter(c => /upload/.test(c)), p3 = up3[0] ? JSON.parse(up3[0].slice(up3[0].indexOf("{"))) : {};
  ok("L upload as revision of the proposed design", p3.fields && p3.fields.as === "revision" && p3.fields.design === "usb-c-breakout-c3d4" && FAKE["usb-c-breakout-c3d4"].revisions.length === 2
    && (await cards(p)).find(c => c.id === "usb-c-breakout-c3d4").sel, p3);
  // both revisions have top and bottom: compare per layer, Top / Bottom switch, identical copper shows as "same" only
  await p.check('#kui-plot-revs .kp-rev[data-n="1"] input.kp-cmp'); await p.check('#kui-plot-revs .kp-rev[data-n="2"] input.kp-cmp'); await p.click("#kui-plot-compare");
  await p.waitForSelector("#kui-plot-cmp", { state: "visible", timeout: 20000 }).catch(() => {}); await p.waitForTimeout(500);
  const both = { layers: await p.$$eval("#kui-plot-cmp-layer button", bs => bs.map(x => x.textContent + ":" + x.getAttribute("aria-pressed"))),
    same: await pixels(p, "#kui-plot-cmp", [90, 58, 30]), added: await pixels(p, "#kui-plot-cmp", [68, 162, 130]), removed: await pixels(p, "#kui-plot-cmp", [229, 86, 111]) };
  await p.click('#kui-plot-cmp-layer button[data-layer="bottom"]'); await p.waitForTimeout(300);
  both.after = await p.$$eval("#kui-plot-cmp-layer button", bs => bs.map(x => x.textContent + ":" + x.getAttribute("aria-pressed"))); both.sameBottom = await pixels(p, "#kui-plot-cmp", [90, 58, 30]);
  ok("L compare per shared layer (Top / Bottom)", both.layers.join() === "Top:true,Bottom:false" && both.after.join() === "Top:false,Bottom:true" && both.same > 200 && both.sameBottom > 200
    && both.added === 0 && both.removed === 0, both);
  await p.click("#kui-plot-cmp-close"); await p.waitForTimeout(200);
  // the proposed design is newer than the page's list (added elsewhere): the list is refreshed and "New revision of" still offered
  design("late-board-7k7k", "Late board", "Gerber_PCB_Late board.zip", [[{ "Gerber_PCB_Late board.zip": fs.readFileSync(FIXTURE) }, [30, 20], ["top", "bottom", "drill", "outline"], 0]], [], { created: NOW - 60 * DAY });
  UPLOAD_PROPOSAL = { design: "late-board-7k7k", name: "Late board" };
  await p.setInputFiles("#kui-plot-file", { name: "Gerber_PCB_Late board_2026-10-22.zip", mimeType: "application/zip", buffer: fs.readFileSync(FIXTURE) });
  await p.waitForSelector("#kui-plot-up", { state: "visible", timeout: 20000 }).catch(() => {});
  const late = await p.evaluate(() => ({ rev: (document.querySelector("#kui-plot-up-rev input") || {}).checked, text: ((document.querySelector("#kui-plot-up-rev") || {}).textContent || "").replace(/\s+/g, " ").trim() }));
  await p.click("#kui-plot-up-cancel"); await p.waitForTimeout(300); calls();
  ok("L upload proposal for a design the page didn't list yet", late.rev === true && /^New revision of Late board ?Becomes r2\./.test(late.text) && (await cards(p)).some(c => c.id === "late-board-7k7k"), late);
  // a zip without copper is refused in the browser, before anything is sent
  const junk = new (globalThis.KobraPlotLibs.JSZip)(); junk.file("readme.txt", "nothing here");
  await p.setInputFiles("#kui-plot-file", { name: "Gerber_PCB_Empty.zip", mimeType: "application/zip", buffer: await junk.generateAsync({ type: "nodebuffer" }) }); await p.waitForTimeout(1500);
  const junkCalls = calls(), junkToast = await p.evaluate(`${VM}.toasts().map(function (t) { return t.text() + " " + t.detail(); }).join(" | ")`);
  ok("L upload without copper says why and sends nothing", junkCalls.length === 0 && /No top or bottom copper/.test(junkToast), { junkCalls, junkToast });

  // ---------------- duplicate ----------------
  await p.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await p.waitForTimeout(500); calls();
  await p.click("#kui-plot-dup"); await p.waitForTimeout(1200);
  const dup = calls(), dupCard = (await cards(p)).find(c => / copy$/.test(c.name));
  ok("L duplicate", dup.some(c => c === "POST /designs/motor-driver-a1b2/duplicate {}") && !!dupCard && dupCard.sel, { dup, dupCard });

  // ---------------- delete (confirm) ----------------
  calls(); await p.click("#kui-plot-del"); await p.waitForTimeout(300);
  const conf = await p.evaluate(() => { const w = [...document.querySelectorAll("#kui .kmodalwrap")].find(e => getComputedStyle(e).display !== "none"); return w ? w.textContent.replace(/\s+/g, " ") : null; });
  await p.click('#kui .kmodalwrap:visible button:has-text("Back")'); await p.waitForTimeout(400); const c0 = calls();
  await p.click("#kui-plot-del"); await p.waitForTimeout(300); await p.click('#kui .kmodalwrap:visible button.kb.danger'); await p.waitForTimeout(1200);
  const c1 = calls(), gone = !(await cards(p)).some(c => c.id === dupCard.id);
  ok("L delete confirm (Back sends nothing, Delete removes it)", !!conf && /Delete Motor driver v4 copy\?/.test(conf) && c0.length === 0 && c1.some(c => c.indexOf("DELETE /designs/" + dupCard.id) === 0) && gone, { conf, c0, c1, gone });

  // ---------------- icons ----------------
  const icons = await p.evaluate(() => { const all = [...document.querySelectorAll("#kui-plot .kp-icon, #kui-plot-up .kp-icon")];
    return { n: all.length, bad: all.filter(e => !e.querySelector("i[class*='fa-'], svg.svg-inline--fa") || e.textContent.trim() !== "").map(e => e.outerHTML.slice(0, 120)),
      unlabeled: all.filter(e => !e.getAttribute("aria-label")).length,
      glyphs: [...document.querySelectorAll("#kui-plot *")].filter(e => e.children.length === 0 && /^[\u2190-\u21ff\u2300-\u27bf\u2b00-\u2bff\u{1F300}-\u{1FAFF}✓✔✕✖×+−]$/u.test(e.textContent.trim())).map(e => e.outerHTML.slice(0, 80)) }; });
  ok("L icons are Font Awesome (no text-only icon nodes)", icons.n >= 4 && icons.bad.length === 0 && icons.unlabeled === 0 && icons.glyphs.length === 0, icons);
  ok("L hover motion roles (rail nudge, upload lift, rename scribble, drop bounce)", await p.evaluate(() => !!document.querySelector('#kui .rail a.im-nudge[href="?kui=plot"]')
    && !!document.querySelector("#kui-plot-drop.im-drop") && !!document.querySelector("#kui-plot-drop .kp-choose.im-lift") && !!document.querySelector("#kui-plot-rename-btn.im-edit")));
  ok("no page errors", p._errs.length === 0, p._errs.join(" | "));
  ok("safety net: only faked plot calls were attempted", BLOCKED.every(x => /\(plot fake\)$/.test(x)), BLOCKED.filter(x => !/\(plot fake\)$/.test(x)));
  await p.context().close();

  // ---------------- one screen at 1366x768 ----------------
  await seedLibrary();
  const q = await open(b, 1366, 768, "plot"); await waitThumbs(q, 3); await q.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await q.waitForTimeout(800);
  const fit = await q.evaluate(() => { const m = document.getElementById("kui-main"), g = document.getElementById("kui-plot-grid"), d = document.querySelector("#kui-plot-detail .kp-pbody");
    return { doc: document.documentElement.scrollHeight, inner: innerHeight, main: m.scrollHeight, mainH: m.clientHeight, grid: getComputedStyle(g).overflowY, det: getComputedStyle(d).overflowY,
      foot: document.querySelector("#kui-plot-open").getBoundingClientRect().bottom, dock: (document.querySelector("#kui .dock") || { getBoundingClientRect: () => ({ top: innerHeight }) }).getBoundingClientRect().top }; });
  ok("L one screen (1366×768: no page scroll, grid and details scroll inside)", fit.doc === fit.inner && fit.main <= fit.mainH && fit.grid === "auto" && fit.det === "auto" && fit.foot <= fit.dock, fit);
  ok("one screen: no page errors", q._errs.length === 0, q._errs.join(" | "));
  await q.context().close();

  // ---------------- tablet: the sticky footer never covers the details header ----------------
  const tb = await open(b, 900, 1100, "plot"); await waitThumbs(tb, 3); await tb.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await tb.waitForTimeout(800);
  const overlap = [];
  for (const off of [140, 90, 60, 30]) {
    overlap.push(await tb.evaluate(off => { const m = document.getElementById("kui-main"), d = document.getElementById("kui-plot-detail");
      m.scrollTop += d.getBoundingClientRect().top - (innerHeight - off); const hd = document.querySelector("#kui-plot-detail .kp-phead").getBoundingClientRect(), ft = document.querySelector("#kui-plot-detail .kp-pfoot").getBoundingClientRect();
      return { off, head: [Math.round(hd.top), Math.round(hd.bottom)], foot: [Math.round(ft.top), Math.round(ft.bottom)], clear: ft.top >= hd.bottom - 0.5 }; }, off));
  }
  ok("L tablet (900×1100): the sticky footer stays below the details header", overlap.every(o => o.clear), overlap);
  await tb.context().close();

  // ---------------- phone ----------------
  const ph = await open(b, 390, 844, "plot"); await ph.waitForSelector("#kui-plot-grid .kp-card", { timeout: 20000 }).catch(() => {});
  const phone = await ph.evaluate(() => { const g = document.getElementById("kui-plot-grid"), m = document.getElementById("kui-main");
    const drop = document.getElementById("kui-plot-drop").getBoundingClientRect(), gr = g.getBoundingClientRect();
    return { docW: document.documentElement.scrollWidth, mainW: m.scrollWidth, mainCW: m.clientWidth, cols: getComputedStyle(g).gridTemplateColumns.split(" ").length,
      dropFull: Math.abs(drop.width - (gr.width - parseFloat(getComputedStyle(g).paddingLeft) - parseFloat(getComputedStyle(g).paddingRight))) < 2,
      cards: [...g.querySelectorAll(".kp-card")].map(c => Math.round(c.getBoundingClientRect().width)),
      wide: [...document.querySelectorAll("#kui-main *")].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && e.offsetParent).slice(0, 6).map(e => (e.id || e.className || e.tagName).toString().slice(0, 40) + " " + Math.round(e.getBoundingClientRect().right)) }; });
  ok("L phone (390×844: no horizontal scroll, 2-column grid)", phone.docW <= 390 && phone.mainW <= phone.mainCW && phone.cols === 2 && phone.dropFull && phone.cards.length === 3 && phone.cards.every(w => w > 120 && w < 190), phone);
  ok("phone: no page errors", ph._errs.length === 0, ph._errs.join(" | "));
  await ph.context().close();
}

/* ------------------------------ screenshots (Step 5) ------------------------------ */
async function shots(b) {
  const SIZES = [[1600, 900], [1366, 768], [900, 1100], [390, 844]];
  // the reference's Library state
  for (const [w, h] of SIZES) {
    const p = await b.newPage({ viewport: { width: w, height: h } });
    await p.goto("file://" + REF); await p.waitForTimeout(2500);
    await p.click('.switch button[data-s="library"]'); await p.waitForTimeout(600);
    await p.addStyleTag({ content: ".switch{display:none!important}" });   // the draft switcher is not part of the design
    await p.screenshot({ path: SHOTS + "ref-lib-" + w + ".png" }); await p.close();
  }
  // the product: six designs like the reference's, thumbnails from real boards (samples, served from here only)
  await seedLibrary();
  const S = "/home/navaz/kobra-printer/samples/boards/", sample = (dir, names) => Object.fromEntries(names.map(n => [n, fs.readFileSync(S + dir + "/" + n)]));
  const zipBuf = fs.readFileSync(FIXTURE), h = (id, rv, layer, secs, passes, pen, result, ago) => ({ id, revision: rv, layer, seconds: secs, passes, pen_mm: pen, result, note: "", created: NOW - ago * DAY });
  FAKE = {}; FILES = {};
  design("motor-driver-a1b2", "Motor driver", "motor-driver-v3.zip", [[sample("usbvil", ["pic18f14k50.gtl", "pic18f14k50.gbl", "pic18f14k50.txt", "pic18f14k50.gko"]), [52, 38], ["top", "bottom", "drill", "outline"], 30],
    [sample("usbvil", ["pic18f14k50.gtl", "pic18f14k50.gbl", "pic18f14k50.txt", "pic18f14k50.gko"]), [52, 38], ["top", "bottom", "drill", "outline"], 9]],
    [h("aaaa0001", 1, "top", 900, 2, 2900, "bridged", 10), h("aaaa0002", 2, "top", 780, 1, 2600, "pinholes", 4), h("aaaa0003", 2, "top", 840, 2, 3100, "clean", 0.05)], { notes: "v3: widened the U1 gap to 0.35 mm. Second pass helps on the ground pour.", created: NOW - 60 * DAY });
  design("usb-c-breakout-b2c3", "USB-C breakout", "Gerber_PCB_USB-C breakout.zip", [[{ "Gerber_PCB_USB-C breakout.zip": zipBuf }, [22, 30], ["top", "drill"], 20]], [h("bbbb0001", 1, "top", 500, 2, 900, "clean", 3)], { created: NOW - 50 * DAY });
  design("esp32-relay-c3d4", "ESP32 relay board", "esp32-relay.zip", [[sample("8bit-mixtape", ["mixtape.gtl", "mixtape.gbl", "mixtape.txt"]), [60, 45], ["top", "bottom", "drill"], 20]], [h("cccc0001", 1, "top", 1500, 2, 5200, "touched", 8)], { created: NOW - 45 * DAY });
  design("led-matrix-row-d4e5", "LED matrix row", "led-row.zip", [[{ "led-row.zip": zipBuf }, [90, 18], ["top", "drill"], 2]], [], { created: NOW - 2 * DAY });
  design("buck-converter-e5f6", "Buck converter", "buck.zip", [[{ "buck.zip": zipBuf }, [28, 34], ["top", "bottom", "drill"], 30]], [h("dddd0001", 1, "top", 700, 2, 1300, "clean", 15)], { created: NOW - 40 * DAY });
  design("sensor-shield-f6a7", "Sensor shield", "shield.zip", [[sample("usbvil", ["pic18f14k50.gtl", "pic18f14k50.txt", "pic18f14k50.gko"]), [50, 50], ["top", "drill", "outline"], 40]], [h("eeee0001", 1, "top", 1100, 2, 4000, "touched", 35)], { created: NOW - 70 * DAY });
  const p0 = await open(b, 1600, 900, "printer"); STROKE_PNG = null; await p0.context().close();
  for (const [w, hh] of SIZES) {
    const p = await open(b, w, hh, "plot"); await waitThumbs(p, 6);
    await p.click('#kui-plot-grid .kp-card[data-id="motor-driver-a1b2"]'); await p.waitForTimeout(1500);
    await p.mouse.move(1, hh - 1);
    await p.screenshot({ path: SHOTS + "plot-lib-" + w + ".png" });
    await p.context().close();
  }
  console.log("shots written to " + SHOTS + " (ref-lib-*.png, plot-lib-*.png)");
}

(async () => {
  const b = await chromium.launch();
  try { if (MODE === "shots") await shots(b); else await checks(b); }
  catch (e) { ok("no exception", false, String(e && e.stack || e)); }
  finally { if (R.length) console.log(R.join("\n")); await b.close(); process.exitCode = R.some(x => /^FAIL/.test(x)) ? 1 : 0; }
})();
