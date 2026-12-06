// Runs from ~/kobra-printer/tools/shot (needs its .session.json login and playwright install; libs/ for LD_LIBRARY_PATH):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node plot.js
// The repo copy (tests/live_plot.js) is a mirror of ~/kobra-printer/tools/shot/plot.js.
// Plot tab checks (Task 8: Library "L", Task 9: workbench "W", Task 10: drawing "D") against the deployed plugin. Harmless only: every non-GET
// under /api/ and /plugin/kobra_ui/ is intercepted by the safety net below and never reaches the printer or the plugin. The
// plot library itself is faked in the browser (designs, revisions, files, previews, history pictures, settings), so nothing
// is stored on the Cubie. The workbench checks also replace vm.gcode with a recorder and keep Klipper's pushes out of the
// page (sim() decides homing, position, pen flag and heaters), so no G28, probe, jog, frame or cross reaches the printer.
//   node plot.js            the checks
//   node plot.js bench      only the workbench checks (Task 9)
//   node plot.js draw       only the drawing checks (Task 10: Draw, progress, pause/stop, result history, busy guards)
//   node plot.js drawshots  the Drawing state at the four sizes next to the reference (~/kobra-printer/shots/)
//   node plot.js shots      Library screenshots at the four sizes next to the reference (~/kobra-printer/shots/)
// Sample boards from ~/kobra-printer/samples/ are only used for "shots", served from here; they are never uploaded.
const { chromium } = require("playwright"); const fs = require("fs"); const path = require("path");
const R = []; const MODE = process.argv[2] || "all"; const BLOCKED = []; const PLOT_CALLS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, +process.env.DET || 260) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
const SHOTS = require("os").homedir() + "/kobra-printer/shots/";
const REPO = process.env.KUI_REPO || require("os").homedir() + "/kobra-printer/octorpint-plugin-plot";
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
let UPLOAD_PROPOSAL = null, SETTINGS = null;
// Task 10: what the drawing flow posted (parsed), and switches for refusals and failures
let GCODE_POSTS = [], HIST_POSTS = [], START_REFUSE = null, HIST_FAIL = 0;
const pngOk = b64 => { try { return Buffer.from(String(b64 || "").replace(/^data:image\/png;base64,/, ""), "base64").slice(1, 4).toString() === "PNG"; } catch (e) { return false; } };
// /plot/settings: the real GET once (defaults and ranges), then a copy held here; posts are checked against its ranges
function settingsFake(route, req, json) {
  const method = req.method();
  if (method === "GET") {
    if (SETTINGS) return json(200, SETTINGS);
    return route.fetch().then(r => r.json()).then(j => {
      SETTINGS = j; SETTINGS.settings = Object.assign({}, j.defaults, { penOffset: null, penUsedM: 41, penLifeM: 100 });   // known state: defaults, not calibrated
      return json(200, SETTINGS);
    });
  }
  const ch = (JSON.parse(req.postData() || "{}").settings) || {};
  for (const k of Object.keys(ch)) {
    const lim = SETTINGS.limits[k], v = ch[k];
    if (!lim) return json(400, { error: k + " is not a plot setting." });
    const nums = lim.pair ? (v === null && lim.nullable ? [] : v) : [v];
    if (lim.min !== undefined && !nums.every(x => typeof x === "number" && x >= lim.min && x <= lim.max)) return json(400, { error: k + " must be between " + lim.min + " and " + lim.max + "." });
  }
  delete ch.penUsedM; Object.assign(SETTINGS.settings, ch);
  return json(200, { settings: SETTINGS.settings });
}
function plotFake(route, req) {
  const url = new URL(req.url()), p = url.pathname.replace(/^.*\/plugin\/kobra_ui\/plot/, ""), method = req.method();
  const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  let m;
  if (method !== "GET") PLOT_CALLS.push(method + " " + p + " " + (/upload$/.test(p) ? JSON.stringify(multipart(req)) : (req.postData() || "").slice(0, 300)));
  if (p === "/settings") return settingsFake(route, req, json);
  if (p === "/pen/new" && method === "POST") { if (SETTINGS) SETTINGS.settings.penUsedM = 0; return json(200, { penUsedM: 0 }); }
  if (p === "/pen" && method === "POST") return json(200, { mounted: JSON.parse(req.postData() || "{}").mounted });
  if (p === "/designs" && method === "GET") return json(200, { designs: Object.values(FAKE).map(summary) });
  if ((m = /^\/designs\/([^/]+)$/.exec(p))) {
    const d = FAKE[m[1]]; if (!d) return json(404, { error: "Not found." });
    if (method === "GET") return json(200, d);
    if (method === "DELETE") { delete FAKE[m[1]]; return json(200, { deleted: m[1] }); }
    const body = JSON.parse(req.postData() || "{}");
    if (body.name !== undefined) d.name = body.name; if (body.notes !== undefined) d.notes = body.notes; if (body.settings !== undefined) d.settings = body.settings;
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
  // Task 10: store the plot file, start, pause/resume/stop, record the drawing. Always faked: nothing reaches Klipper.
  if ((m = /^\/designs\/([^/]+)\/revisions\/(\d+)\/gcode$/.exec(p)) && method === "POST") {
    const body = JSON.parse(req.postData() || "{}");
    GCODE_POSTS.push({ id: m[1], n: +m[2], layer: body.layer, text: body.text, png: pngOk(body.preview_png_b64), keys: Object.keys(body) });
    if (typeof body.text !== "string" || body.text.indexOf("; KOBRA_PLOT v1") !== 0) return json(400, { error: "This isn't plot G-code: it must start with '; KOBRA_PLOT v1'. Generate it again." });
    return json(200, { file: m[1] + "-r" + m[2] + "-" + body.layer + ".gcode" });
  }
  if (p === "/start" && method === "POST") return START_REFUSE ? json(409, { error: START_REFUSE }) : json(200, { started: JSON.parse(req.postData() || "{}").file });
  if (/^\/(pause|resume|stop)$/.test(p) && method === "POST") return json(200, { sent: p.slice(1) });
  if ((m = /^\/designs\/([^/]+)\/history$/.exec(p)) && method === "POST") {
    const body = JSON.parse(req.postData() || "{}");
    HIST_POSTS.push(Object.assign({}, body, { stroke_png_b64: pngOk(body.stroke_png_b64), design: m[1] }));
    if (HIST_FAIL > 0) { HIST_FAIL--; return json(500, { error: "The disk is full." }); }
    const d = FAKE[m[1]], hid = (Date.now().toString(16) + "0000").slice(0, 12);
    if (d) d.history.push({ id: hid, revision: body.revision, layer: body.layer, seconds: body.seconds, passes: body.passes, pen_mm: body.pen_mm, result: body.result, note: body.note, created: Date.now() / 1000 });
    if (SETTINGS) SETTINGS.settings.penUsedM = Math.round((SETTINGS.settings.penUsedM + body.pen_mm / 1000) * 1000) / 1000;   // the server adds pen_mm (Task 7)
    return json(200, { id: hid });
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
  // the pen studio's two tiles come first, then the drop tile (pen studio spec 2026-12-06 §2)
  const first = await p.$eval("#kui-plot-grid", g => [...g.children].slice(0, 3).map(c => c.id).join()).catch(() => null);
  const cs = await cards(p), md = cs.find(c => c.id === "motor-driver-a1b2") || {}, led = cs.find(c => c.id === "led-matrix-row-e5f6") || {}, usb = cs.find(c => c.id === "usb-c-breakout-c3d4") || {};
  ok("L grid (Write by hand, Draw a picture, then the drop tile; cards with name, size, tags, result)", first === "kui-pen-write,kui-pen-draw,kui-plot-drop" && cs.length === 3 && md.name === "Motor driver" && /^30 × 20 mm · Drawn today$/.test(md.sub[0])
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

/* ------------------------------ workbench (Task 9) ------------------------------ */
// The workbench sends real G-code (G28, BED_MESH_CALIBRATE, jogs, frame, the calibration cross). Here none of it leaves the
// page: vm.gcode is replaced by a recorder that answers "ok", Klipper's pushes are kept out (sim() alone decides what the page
// sees: homing, position, pen flag, heaters), and the safety net above still fakes every non-GET.
const BASE = { webhooks: { state: "ready", state_message: "Printer is ready" }, toolhead: { homed_axes: "" },
  gcode_move: { gcode_position: [100, 100, 10, 0], homing_origin: [0, 0, 0, 0] }, save_variables: { variables: { plot_pen: 0 } },
  print_stats: { state: "standby", filename: "" }, extruder: { target: 0, temperature: 24 }, heater_bed: { target: 0, temperature: 24 },
  virtual_sdcard: { progress: 0, is_active: false, file_path: null }, bed_mesh: { probed_matrix: [[0, 0], [0, 0]] } };
const sim = (p, d) => p.evaluate(`(function (v, d) { v._simW = true; try { v.applyKlipper({ connected: true, delta: d }); } finally { v._simW = false; } })(${VM}, ${JSON.stringify(d)})`);
const GC = p => p.evaluate(`(function (v) { var c = (v._gc || []).slice(); v._gc = []; return c; })(${VM})`);
async function benchPage(b, w, h, opts) {
  SETTINGS = null;
  const p = await open(b, w, h, "printer", opts);
  await instrument(p);
  await sim(p, BASE);
  return p;
}
// keep Klipper's pushes and G-code inside the page (also after a reload)
async function instrument(p) {
  await p.evaluate(`(function (v) {
    v._akW = v.applyKlipper; v.applyKlipper = function (m) { if (v._simW) return v._akW.call(v, m); };
    var cd = v.fromCurrentData; v._simFlags = { operational: true, ready: true };
    v.fromCurrentData = function (d) { if (d && d.state) d = Object.assign({}, d, { state: Object.assign({}, d.state, { flags: v._simFlags }) }); return cd.call(v, d); };
    v.flags(v._simFlags);
    v._gc = []; v.gcode = function (cmd, after) { v._gc.push(cmd); if (after) setTimeout(function () { after(true); }, 30); };
  })(${VM})`);
}
async function openBench(p, id, rev) {
  await p.evaluate(`${VM}.plotOpen(${JSON.stringify(id)}, ${rev})`);
  await p.waitForFunction(`(function (v) { return !!(v.plotPlan && v.plotPlan()); })(${VM})`, null, { timeout: 30000 }).catch(() => {});
  await p.waitForTimeout(500);
}
const bstate = p => p.evaluate(`(function (v) { var q = function (s) { return document.querySelector(s); };
  return { step: v.plotStep && v.plotStep(), block: v.plotBlock && v.plotBlock(), job: v.plotJob && v.plotJob(),
    steps: [...document.querySelectorAll("#kui-plot-steps .kp-step")].map(function (s) { return s.dataset.step + ":" + (s.classList.contains("done") ? "done" : s.classList.contains("now") ? "now" : "later") + ":" + ((s.querySelector(".kp-r") || {}).textContent || "").trim(); }),
    why: (q("#kui-plot-why") || {}).textContent, drawOff: !!(q("#kui-plot-draw") || {}).disabled, frameOff: !!(q("#kui-plot-frame") || {}).disabled,
    readout: ((q("#kui-plot-steps .kp-step.now .kp-readout") || {}).textContent || "").replace(/\\s+/g, " ").trim() }; })(${VM})`);
const setField = async (p, id, v) => { await p.fill(id, String(v)); await p.press(id, "Enter"); await p.waitForTimeout(400); };
const zOf = l => { const m = /\bZ(-?[\d.]+)/.exec(l); return m ? parseFloat(m[1]) : null; };

async function bench(b) {
  await seedLibrary();
  const p = await benchPage(b, 1600, 900);
  ok("W safety net active", await p.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/__netcheck", { method: "POST", headers: { "Content-Type": "application/json", "X-Api-Key": UI_API_KEY }, body: "{}" }).then(r => r.status)) === 200 && /__netcheck/.test(BLOCKED.splice(0).join()));
  await openBench(p, "motor-driver-a1b2", 1); calls();
  const s0 = await bstate(p);
  ok("W opens on the workbench (plan, steps 1-7, step 1 current)", !!s0.job && s0.step === 1 && s0.steps.length === 7 && /^1:now/.test(s0.steps[0]) && /^7:later/.test(s0.steps[6])
    && await p.evaluate(() => !!document.querySelector("#kui-plot-work .kp-board svg") && document.querySelector("#kui-plot-lib").offsetParent === null), s0);

  // ---------------- W steps: 1 -> 6 (since 2026-10-23: the corner is marked with the nozzle before probing) ----------------
  const steps = {};
  await p.click("#kui-plot-home"); await p.waitForTimeout(300); steps.home = await GC(p);
  await sim(p, { toolhead: { homed_axes: "xyz" } }); await p.waitForTimeout(300); steps.s1 = await bstate(p);
  const plan = await p.evaluate(`${VM}.plotPlan().bounds`);
  steps.probeWhy = await p.evaluate(`${VM}.plotProbeWhy()`);                    // no corner yet: probing waits for it
  // step 2: jog the nozzle onto the plate corner, set it
  await p.click('#kui-plot-steps .kp-stepsz button[data-size="10"]'); await p.click('#kui-plot-steps .kp-pad button[data-jog="x+"]'); await p.waitForTimeout(200);
  await p.click('#kui-plot-steps .kp-stepsz button[data-size="0.1"]'); await p.click('#kui-plot-steps .kp-pad button[data-jog="y-"]'); await p.waitForTimeout(200); steps.jog = await GC(p);
  await sim(p, { gcode_move: { gcode_position: [42, 31.5, 10, 0] } }); await p.waitForTimeout(300); steps.s2a = await bstate(p);
  await p.click("#kui-plot-setorigin"); await p.waitForTimeout(400); steps.s2 = await bstate(p); calls();
  // step 3: probe the board's area from that corner
  await p.click("#kui-plot-probe"); await p.waitForTimeout(300); steps.probe = await GC(p);
  await sim(p, { bed_mesh: { probed_matrix: [[0.10, 0.20, 0.15], [0.31, 0.05, 0.12]] } }); await p.waitForTimeout(400); steps.s3 = await bstate(p);
  // step 4: mount; the pen offset (drawer)
  await p.click("#kui-plot-mount"); await p.waitForTimeout(400); steps.mount = calls();
  await sim(p, { save_variables: { variables: { plot_pen: 1 } } }); await p.waitForTimeout(300); steps.s4 = await bstate(p);
  await p.click("#kui-plot-gear"); await p.waitForTimeout(400);
  await setField(p, "#kui-plot-set-offx", "28"); await setField(p, "#kui-plot-set-offy", "-4.5"); steps.offset = calls();
  await p.click("#kui-plot-drawer-close"); await p.waitForTimeout(400);
  // step 5: the pen over the board, lower, set Z
  await p.click("#kui-plot-goboard"); await p.waitForTimeout(300); steps.goboard = await GC(p);
  await p.click('#kui-plot-steps .kp-pad button[data-jog="z-"]'); await p.waitForTimeout(200); steps.zjog = await GC(p);
  await sim(p, { gcode_move: { gcode_position: [14, 36, 1.2, 0] } }); await p.waitForTimeout(300);
  await p.click("#kui-plot-setz"); await p.waitForTimeout(400); steps.s5 = await bstate(p);
  await p.click("#kui-plot-frame"); await p.waitForTimeout(500); steps.frame = await GC(p); steps.s6 = await bstate(p);
  const fr = (steps.frame[0] || "").split("\n"), fz = fr.map(zOf).filter(z => z !== null), touch = 1.2, lift = 2;
  // the probe box: the board's area from the marked corner (+3 mm margin), within the mesh's reach
  const pbox = [Math.max(14, 42 + 3), Math.max(11, 31.5 + 3), Math.min(210, 42 + 3 + plan[2]), Math.min(215, 31.5 + 3 + plan[3])].map(v => v.toFixed(1));
  // the pen goes over the middle of the board: nozzle = corner + margin + half the board - pen offset
  const gb = [42 + 3 + plan[2] / 2 - 28, 31.5 + 3 + plan[3] / 2 + 4.5].map(v => v.toFixed(3));
  ok("W steps (each step's button sends or posts the right thing, results shown)", steps.home.join() === "G28" && /^1:done/.test(steps.s1.steps[0]) && steps.s1.step === 2
    && /Mark the plate corner first/.test(steps.probeWhy)
    && steps.jog.length === 2 && /^G91\nG0 X10 F\d+\nG90$/.test(steps.jog[0]) && /^G91\nG0 Y-0\.1 F\d+\nG90$/.test(steps.jog[1])
    && /nozzle X 42\.0 Y 31\.5/.test(steps.s2a.readout) && JSON.stringify(steps.s2.job.origin) === "[42,31.5]" && /^2:done:X 42 Y 31\.5$/.test(steps.s2.steps[1]) && steps.s2.step === 3
    && steps.probe.length === 1 && steps.probe[0] === "BED_MESH_CALIBRATE MESH_MIN=" + pbox[0] + "," + pbox[1] + " MESH_MAX=" + pbox[2] + "," + pbox[3] + " PROBE_COUNT=5,5 PROFILE=plot\nG90\nG0 Z15 F480\nG0 X42.0 Y31.5 F3000"   // then up to mounting height, back over the corner
    && /^3:done:0\.26 mm$/.test(steps.s3.steps[2]) && steps.s3.step === 4
    && steps.mount.length === 1 && steps.mount[0] === 'POST /pen {"mounted":true}' && /^4:done/.test(steps.s4.steps[3]) && steps.s4.step === 5
    && steps.offset.length === 1 && steps.offset[0] === 'POST /settings {"settings":{"penOffset":[28,-4.5]}}'
    && steps.goboard.length === 1 && steps.goboard[0].indexOf("G0 X" + gb[0] + " Y" + gb[1]) >= 0
    && steps.zjog.length === 1 && /^G91\nG0 Z-0\.1 F480\nG90$/.test(steps.zjog[0])
    && steps.s5.job.touchZ === 1.2 && /^5:done:Z 1\.20$/.test(steps.s5.steps[4]) && steps.s5.step === 6
    && steps.frame.length === 1 && fr[0] === "; KOBRA_PLOT v1 frame" && fz.length >= 1 && fz.every(z => z >= touch + lift - 0.001) && fr.filter(l => /^G[01] X/.test(l)).length === 5
    && steps.s6.step === 7 && /^6:done/.test(steps.s6.steps[5]) && steps.s6.block === "" && !steps.s6.drawOff && !steps.s6.frameOff, Object.assign({ pbox, gb }, steps));
  // the generator Task 10 uses: the same job, a full file, Z never below touch - press, no E words
  const gen = await p.evaluate(`(function (v) { try { var g = v.plotGenerate(); return { head: g.text.split("\\n").slice(0, 2), zmin: Math.min.apply(null, g.text.split("\\n").filter(function (l) { return /^G1 Z/.test(l); }).map(function (l) { return parseFloat(/Z(-?[\\d.]+)/.exec(l)[1]); })), e: /\\sE-?\\d/.test(g.text), est: g.estSeconds > 0 }; } catch (e) { return { err: String(e && (e.message || e.code) || e) }; } })(${VM})`);
  ok("W plotGenerate (header, Z floor, no E)", gen.head && gen.head[0] === "; KOBRA_PLOT v1" && Math.abs(gen.zmin - 0.7) < 1e-6 && !gen.e && gen.est, gen);

  // ---------------- W mark and match (pen offset by eye) ----------------
  {
    const keep = await p.evaluate(`JSON.stringify(${VM}.plotSettings())`); calls(); await GC(p);
    await p.click("#kui-plot-gear"); await p.waitForTimeout(400);
    await p.click("#kui-plot-match-start"); await p.waitForTimeout(200);
    await sim(p, { gcode_move: { gcode_position: [100, 100, 1, 0] } }); await p.waitForTimeout(300);
    await p.click("#kui-plot-match-nozzle"); await p.waitForTimeout(300); const lift = await GC(p);
    const mid = await p.evaluate(() => ({ pen: !!document.querySelector("#kui-plot-match-pen").offsetParent, text: document.querySelector("#kui-plot-match .kp-calin p").textContent }));
    await sim(p, { gcode_move: { gcode_position: [72, 104.5, 11, 0] } }); await p.waitForTimeout(300);
    await p.click("#kui-plot-match-pen"); await p.waitForTimeout(500); const saved = calls();
    ok("W mark and match (nozzle on the mark lifts 10 mm, pen on it saves offset = mark - nozzle)", lift.length === 1 && /^G91\nG1 Z10 F\d+\nG90$/.test(lift[0])
      && mid.pen && /^2\. /.test(mid.text) && saved.length === 1 && saved[0] === 'POST /settings {"settings":{"penOffset":[28,-4.5]}}', { lift, mid, saved });
    await p.evaluate(`${VM}.plotSettings(JSON.parse(${JSON.stringify(keep)}))`);
    await p.click("#kui-plot-drawer-close"); await p.waitForTimeout(300);
    await sim(p, { gcode_move: { gcode_position: [14, 36, 1.2, 0] } });
  }

  // ---------------- W pen guard ----------------
  await sim(p, { toolhead: { homed_axes: "" } }); await p.waitForTimeout(300);
  const g1 = await p.evaluate(() => ({ off: document.querySelector("#kui-plot-home").disabled, why: (document.querySelector("#kui-plot-home-why") || {}).textContent || "" }));
  await p.click("#kui-plot-home", { force: true }).catch(() => {}); await p.evaluate(`${VM}.plotHome()`); await p.waitForTimeout(200); const g2 = await GC(p);
  ok("W pen guard (pen mounted: Home disabled, says take the pen off, sends no G28)", g1.off && /Take the pen off first/.test(g1.why) && g2.length === 0, { g1, g2 });
  await sim(p, { toolhead: { homed_axes: "xyz" } }); await p.waitForTimeout(200);
  await p.evaluate(`${VM}.plotTouchZ(1.2)`);   // losing the homing dropped the touch-off (checked in D stale touch-off)

  // ---------------- W Draw disabled with the reason ----------------
  const reasons = [];
  // re-homing, remounting or a new pen offset drop the touch-off or the origin (Task 10 fix wave): put them back after each
  const why = async (label, apply, undo) => { await apply(); await p.waitForTimeout(300); const s = await bstate(p); reasons.push({ label, why: (s.why || "").trim(), block: s.block, off: s.drawOff }); await undo(); await p.waitForTimeout(200);
    await p.evaluate(`(function (v) { if (v.plotTouchZ() === null) v.plotTouchZ(1.2); if (!v.plotOrigin()) v.plotOrigin([42, 31.5]); })(${VM})`); await p.waitForTimeout(100); };
  const vmSet = code => () => p.evaluate(`(function (v) { ${code} })(${VM})`);
  await why("Klipper is shutdown", () => sim(p, { webhooks: { state: "shutdown" } }), () => sim(p, { webhooks: { state: "ready" } }));
  await why("A print or plot is running", () => sim(p, { print_stats: { state: "printing", filename: "plot/x-r1-top.gcode" } }), () => sim(p, { print_stats: { state: "standby", filename: "" } }));
  await why("Home first (with the pen off)", () => sim(p, { toolhead: { homed_axes: "xy" } }), () => sim(p, { toolhead: { homed_axes: "xyz" } }));
  await why("Mount the pen and confirm it", () => sim(p, { save_variables: { variables: { plot_pen: 0 } } }), () => sim(p, { save_variables: { variables: { plot_pen: 1 } } }));
  await why("Calibrate the pen offset", vmSet("v._po = v.plotSettings(); var s = JSON.parse(JSON.stringify(v._po)); s.settings.penOffset = null; v.plotSettings(s);"), vmSet("v.plotSettings(v._po);"));
  await why("Mark the plate corner", vmSet("v._or = v.plotOrigin(); v.plotOrigin(null);"), vmSet("v.plotOrigin(v._or);"));
  await why("Set the pen Z", vmSet("v._tz = v.plotTouchZ(); v.plotTouchZ(null);"), vmSet("v.plotTouchZ(v._tz);"));
  await why("Turn the hotend and bed off", () => sim(p, { extruder: { target: 200 } }), () => sim(p, { extruder: { target: 0 } }));
  await why("Turn the hotend and bed off", () => sim(p, { heater_bed: { target: 60 } }), () => sim(p, { heater_bed: { target: 0 } }));
  await why("Board is off the plate", vmSet("v._pl = v.plotSettings(); var s = JSON.parse(JSON.stringify(v._pl)); s.settings.plate = [20, 20]; v.plotSettings(s);"), vmSet("v.plotSettings(v._pl);"));
  await why("Out of reach at X max: move the origin", vmSet("v._or = v.plotOrigin(); v.plotOrigin([240, 50]);"), vmSet("v.plotOrigin(v._or);"));
  await why("Out of reach at Y min: move the origin", vmSet("v._or = v.plotOrigin(); v.plotOrigin([42, -12]);"), vmSet("v.plotOrigin(v._or);"));
  const back = await bstate(p);
  ok("W Draw disabled with the reason (each reason by simulation)", reasons.every(r => r.off && r.why === r.label && r.block === r.label) && back.block === "" && !back.drawOff, reasons);

  // ---------------- W settings drawer ----------------
  calls(); await p.click("#kui-plot-gear"); await p.waitForTimeout(500);
  const dr = await p.evaluate(() => { const d = document.getElementById("kui-plot-drawer"), r = d.getBoundingClientRect(), pn = document.getElementById("kui-plot-bench").getBoundingClientRect();
    const val = id => (document.getElementById(id) || {}).value;
    return { open: d.classList.contains("open"), over: Math.abs(r.left - pn.left) < 2 && Math.abs(r.width - pn.width) < 2, vis: getComputedStyle(d).visibility,
      vals: ["tip", "overlap", "offx", "offy", "drawSpeed", "travelSpeed", "press", "lift", "dwellMs", "zSpeed", "passes", "holeMin", "plateW", "plateH"].map(k => k + "=" + val("kui-plot-set-" + k)),
      fill: [...document.querySelectorAll("#kui-plot-set-fill button")].map(b => b.dataset.fill + ":" + b.getAttribute("aria-pressed")), mirror: (document.getElementById("kui-plot-set-mirror") || {}).checked,
      life: (document.getElementById("kui-plot-life") || {}).textContent, meter: (document.querySelector("#kui-plot-meter i") || { style: {} }).style.transform,
      groups: [...d.querySelectorAll(".kp-grp h3")].map(h => h.textContent.trim()) }; });
  await setField(p, "#kui-plot-set-tip", "5"); const bad = await p.evaluate(() => ({ err: ((document.querySelector("#kui-plot-set-tip").closest(".kp-f") || document).querySelector(".kp-ferr") || {}).textContent || "" })); bad.calls = calls();
  await setField(p, "#kui-plot-set-tip", "0.5"); const good = calls(), chg = await p.evaluate(() => document.querySelector("#kui-plot-set-tip").closest(".kp-inp").classList.contains("chg"));
  await setField(p, "#kui-plot-set-passes", "1"); const pass = calls();
  await p.click("#kui-plot-defaults"); await p.waitForTimeout(300);
  const cv = await p.evaluate(`(function (v) { return { vis: v.confirmVisible(), title: v.confirmTitle(), errs: document.querySelectorAll("#kui .kmodalwrap").length }; })(${VM})`);
  await p.click('#kui .kmodalwrap:visible button.kb.primary', { timeout: 3000 }).catch(e => ok("W defaults confirm shows", false, cv)); await p.waitForTimeout(800);
  const defs = calls(), tipAfter = await p.inputValue("#kui-plot-set-tip");
  await p.click("#kui-plot-drawer-close"); await p.waitForTimeout(500);
  const closed = await p.evaluate(() => { const d = document.getElementById("kui-plot-drawer"); return !d.classList.contains("open") && getComputedStyle(d).visibility === "hidden"; });
  await p.click("#kui-plot-gear"); await p.waitForTimeout(400); await p.keyboard.press("Escape"); await p.waitForTimeout(500);
  const escClosed = await p.evaluate(() => !document.getElementById("kui-plot-drawer").classList.contains("open"));
  ok("W settings drawer (opens over the panel, all fields, out-of-range refused inline, Defaults, closes)", dr.open && dr.over && dr.vis === "visible"
    && dr.vals.join() === "tip=0.40,overlap=25,offx=+28.0,offy=\u22124.5,drawSpeed=20,travelSpeed=120,press=0.5,lift=2.0,dwellMs=80,zSpeed=8,passes=2,holeMin=0.6,plateW=186,plateH=200"
    && dr.fill.join() === "hatch:true,rings:false" && dr.mirror === true && /41 m drawn of about 100 m/.test(dr.life || "") && dr.meter === "scaleX(0.41)" && dr.groups.join() === "Pen,Motion,Fill,Hand service,This pen"
    && /0\.1.*2/.test(bad.err) && bad.calls.length === 0 && good.length === 1 && good[0] === 'POST /settings {"settings":{"tip":0.5}}' && chg
    && pass.length === 1 && /^POST \/designs\/motor-driver-a1b2 \{"settings":\{.*"passes":1/.test(pass[0])
    && defs.some(c => /^POST \/settings \{"settings":\{.*"tip":0.4/.test(c) && !/penOffset/.test(c)) && defs.some(c => /^POST \/designs\/motor-driver-a1b2 \{"settings":\{/.test(c) && !/passes/.test(c)) && tipAfter === "0.40"
    && closed && escClosed, { dr, bad, good, chg, pass, defs, tipAfter, closed, escClosed });

  // ---------------- W calibrate ----------------
  await p.click("#kui-plot-gear"); await p.waitForTimeout(400); await GC(p); calls();
  await p.click("#kui-plot-calib"); await p.waitForTimeout(400);
  const before = await GC(p), conf = await p.evaluate(() => { const w = [...document.querySelectorAll("#kui .kmodalwrap")].find(e => getComputedStyle(e).display !== "none"); return w ? w.textContent.replace(/\s+/g, " ") : null; });
  await p.click('#kui .kmodalwrap:visible button.kb.primary'); await p.waitForTimeout(500);
  const cross = await GC(p), cl = (cross[0] || "").split("\n"), cz = cl.map(zOf).filter(z => z !== null);
  // the plate defaults to the largest safe area, so the centre comes from the plate the page uses
  const pl = await p.evaluate(`${VM}.plotPlateFor(${VM}.plotSettings().settings)`);
  const cx = 42 + pl[0] / 2 - 28, cy = 31.5 + pl[1] / 2 + 4.5, xs = cl.filter(l => /^G[01] X/.test(l)).map(l => [parseFloat(/X(-?[\d.]+)/.exec(l)[1]), parseFloat(/Y(-?[\d.]+)/.exec(l)[1])]);
  const inputs = await p.evaluate(() => !!document.getElementById("kui-plot-cal-dx") && document.getElementById("kui-plot-cal-dx").offsetParent !== null);
  const originBefore = await p.evaluate(`JSON.stringify(${VM}.plotOrigin())`);
  await p.fill("#kui-plot-cal-dx", "1.5"); await p.fill("#kui-plot-cal-dy", "-0.5"); await p.click("#kui-plot-cal-save"); await p.waitForTimeout(500); const saved = calls();
  const originKept = originBefore !== 'null' && await p.evaluate(`JSON.stringify(${VM}.plotOrigin())`) === originBefore;   // the corner is marked with the nozzle: a new offset keeps it
  await p.evaluate(`${VM}.plotOrigin([42, 31.5])`); await p.waitForTimeout(200);
  // a press deeper than the 1 mm floor: the cross is refused, nothing is sent
  await p.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.press = 1.2; v.plotSettings(s); })(${VM})`); await p.waitForTimeout(300);
  const floor = await p.evaluate(() => ({ off: document.getElementById("kui-plot-calib").disabled, why: (document.getElementById("kui-plot-calib-why") || {}).textContent || "" }));
  await p.evaluate(`${VM}.plotCalibrate()`); await p.waitForTimeout(300); const none = await GC(p);
  await p.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.press = 0.5; v.plotSettings(s); })(${VM})`);
  await p.click("#kui-plot-drawer-close"); await p.waitForTimeout(300);
  ok("W calibrate (confirm first, 10 mm cross at the plate centre, Z floor, offset saved)", before.length === 0 && /cross/i.test(conf || "") && cross.length === 1
    && cz.every(z => z >= touch - 1 - 1e-9) && Math.min(...cz) === 0.7 && Math.max(...cz) === 3.2
    && xs.some(q => Math.abs(q[0] - (cx - 5)) < 1e-6 && Math.abs(q[1] - cy) < 1e-6) && xs.some(q => Math.abs(q[0] - (cx + 5)) < 1e-6) && xs.some(q => Math.abs(q[1] - (cy + 5)) < 1e-6 && Math.abs(q[0] - cx) < 1e-6)
    && inputs && saved.length === 1 && saved[0] === 'POST /settings {"settings":{"penOffset":[29.5,-5]}}' && originKept && floor.off && /1 mm/.test(floor.why) && none.length === 0,
    { before, conf, cross: cl, saved, floor, none });

  // ---------------- W motion ----------------
  await p.evaluate(`${VM}.plotOrigin(null)`); await p.waitForTimeout(300);   // back on step 2: Set corner beats
  const anim = sel => p.evaluate(s => { const e = document.querySelector(s); return e ? getComputedStyle(e).animationName : "missing"; }, sel);
  const mo = { beat: await anim("#kui-plot-setorigin i"), ring: await anim("#kui-plot-work circle.kp-penring") };
  const icons = await p.evaluate(() => { const all = [...document.querySelectorAll("#kui-plot-work .kp-icon, #kui-plot-work .kp-pad button")];
    return { n: all.length, bad: all.filter(e => !e.querySelector("i[class*='fa-']") || e.textContent.trim() !== "" || !e.getAttribute("aria-label")).map(e => e.outerHTML.slice(0, 120)),
      glyphs: [...document.querySelectorAll("#kui-plot-work *")].filter(e => e.children.length === 0 && /^[←-⇿⌀-➿⬀-⯿\u{1F300}-\u{1FAFF}✓✔✕✖×+−]$/u.test(e.textContent.trim())).map(e => e.outerHTML.slice(0, 80)) }; });
  ok("W icons are Font Awesome, icon buttons labelled", icons.n >= 8 && !icons.bad.length && !icons.glyphs.length, icons);

  await p.hover("#kui-plot-gear"); await p.waitForTimeout(150); mo.gear = await anim("#kui-plot-gear i");
  await p.evaluate(`${VM}.plotOrigin([42, 31.5])`); await p.waitForTimeout(300);
  await p.hover("#kui-plot-draw"); await p.waitForTimeout(150); mo.draw = await anim("#kui-plot-draw i");
  await sim(p, { extruder: { target: 200 } }); await p.waitForTimeout(300); await p.mouse.move(1, 1); await p.hover("#kui-plot-draw", { force: true }); await p.waitForTimeout(150); mo.drawOff = await anim("#kui-plot-draw i");
  await sim(p, { extruder: { target: 0 } });
  mo.roles = await p.evaluate(() => ({ gear: document.getElementById("kui-plot-gear").classList.contains("im-gear"), draw: document.getElementById("kui-plot-draw").classList.contains("im-draw"),
    rot: document.getElementById("kui-plot-rotate").classList.contains("im-spin"), load: document.getElementById("kui-plot-load").classList.contains("im-lift"),
    jog: [...document.querySelectorAll("#kui-plot-work .kp-pad button[data-jog]")].every(b => /\bim-jog-(up|down|left|right)\b/.test(b.className)),
    pop: [...document.querySelectorAll("#kui-plot-steps .kp-step.done .kp-dot i")].every(i => i.classList.contains("im-pop")) && document.querySelectorAll("#kui-plot-steps .kp-step.done").length > 0 }));
  ok("W motion (Set origin beat, pen ring, gear quarter-turn, Draw wiggle on hover, not when disabled)", /fa-beat|kui-beat/.test(mo.beat) && mo.ring === "kui-ring" && mo.gear === "kui-gear" && mo.draw === "kui-write" && mo.drawOff === "none"
    && Object.values(mo.roles).every(Boolean), mo);
  ok("W no page errors", p._errs.length === 0, p._errs.join(" | "));
  await p.context().close();

  // ---------------- W warnings: a 0.30 mm gap ----------------
  const gl = GTL.split("\n"), gm = gl.lastIndexOf("M02*");
  design("gap-board-9g9g", "Gap board", "gap-board.zip", [[{ "Gerber_TopLayer.GTL": Buffer.from(gl.slice(0, gm).concat(["G54D12*", "X1090000Y1700000D03*", "M02*", ""]).join("\n")) }, [30, 20], ["top"], 1]], [], { created: NOW - 5 * DAY });
  const w = await benchPage(b, 1600, 900); await openBench(w, "gap-board-9g9g", 1);
  const warn = await w.evaluate(() => ({ badges: [...document.querySelectorAll("#kui-plot-work .kp-badge")].filter(e => e.offsetParent).map(e => ({ t: e.textContent.trim(), fade: (e.querySelector("i") || {}).className || "" })),
    circles: document.querySelectorAll("#kui-plot-work svg circle.kp-warncircle").length,
    gap: [...document.querySelectorAll("#kui-plot-strip > div")].map(d => ({ t: d.textContent.replace(/\s+/g, " ").trim(), warn: d.classList.contains("warn") })) }));
  ok("W warnings (0.30 mm gap: badge that fades, circle on the preview, numbers row)", warn.badges.some(x => /gap.*narrower than the pen/i.test(x.t) && /im-warn/.test(x.fade)) && warn.circles >= 1
    && warn.gap.some(g => /^0\.30 narrowest gap, mm$/.test(g.t) && g.warn), warn);
  ok("W warnings: no page errors", w._errs.length === 0, w._errs.join(" | "));
  await w.context().close();

  // ---------------- layouts ----------------
  const ready = async q => { await sim(q, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } }, bed_mesh: { probed_matrix: [[0.1, 0.3]] } }); await q.evaluate(`${VM}.plotProbeSkip && ${VM}.plotProbeSkip()`); await q.waitForTimeout(300); };
  const one = await benchPage(b, 1366, 768); await openBench(one, "motor-driver-a1b2", 2); await ready(one);
  const fit = await one.evaluate(() => { const m = document.getElementById("kui-main"), pb = document.querySelector("#kui-plot-bench .kp-pbody"), bd = document.querySelector("#kui-plot-work .kp-board").getBoundingClientRect();
    return { doc: document.documentElement.scrollHeight, inner: innerHeight, main: m.scrollHeight, mainH: m.clientHeight, pbody: getComputedStyle(pb).overflowY, boardH: Math.round(bd.height),
      foot: document.getElementById("kui-plot-draw").getBoundingClientRect().bottom, strip: document.getElementById("kui-plot-strip").getBoundingClientRect().bottom,
      dock: (document.querySelector("#kui .dock") || { getBoundingClientRect: () => ({ top: innerHeight }) }).getBoundingClientRect().top }; });
  ok("W one screen 1366×768 (no page scroll, board and panel fit above the dock)", fit.doc === fit.inner && fit.main <= fit.mainH && fit.pbody === "auto" && fit.boardH > 300 && fit.foot <= fit.dock && fit.strip <= fit.dock, fit);
  ok("W one screen: no page errors", one._errs.length === 0, one._errs.join(" | "));
  await one.context().close();

  const tb = await benchPage(b, 900, 1100); await openBench(tb, "motor-driver-a1b2", 2); await ready(tb);
  const tab = await tb.evaluate(() => { const m = document.getElementById("kui-main"), card = document.querySelector("#kui-plot-work .kp-boardcard").getBoundingClientRect(), pn = document.getElementById("kui-plot-bench");
    m.scrollTop += pn.getBoundingClientRect().top - (innerHeight - 260);
    const ft = document.querySelector("#kui-plot-bench .kp-pfoot").getBoundingClientRect(), hd = document.querySelector("#kui-plot-bench .kp-phead").getBoundingClientRect();
    const dock = (document.querySelector("#kui .dock") || { getBoundingClientRect: () => ({ top: innerHeight }) }).getBoundingClientRect().top;
    return { stacked: card.bottom <= pn.getBoundingClientRect().top + m.scrollTop + 1 || card.bottom <= 1100, cardBottom: Math.round(card.bottom), sticky: getComputedStyle(document.querySelector("#kui-plot-bench .kp-pfoot")).position,
      footIn: ft.bottom <= dock + 1 && ft.top >= hd.bottom - 0.5, foot: [Math.round(ft.top), Math.round(ft.bottom)], dock: Math.round(dock), docW: document.documentElement.scrollWidth }; });
  await tb.evaluate(() => { document.getElementById("kui-main").scrollTop = 0; }); await tb.click("#kui-plot-gear"); await tb.waitForTimeout(500);
  tab.sheet = await tb.evaluate(() => { const d = document.getElementById("kui-plot-drawer"), r = d.getBoundingClientRect(); return { pos: getComputedStyle(d).position, bottom: Math.round(r.bottom), left: Math.round(r.left), w: Math.round(r.width) }; });
  ok("W tablet 900×1100 (board above the panel, sticky actions, settings as a bottom sheet)", tab.stacked && tab.sticky === "sticky" && tab.footIn && tab.docW <= 900 && tab.sheet.pos === "fixed" && Math.abs(tab.sheet.bottom - 1100) <= 1 && tab.sheet.w >= 880, tab);
  await tb.context().close();

  const ph = await benchPage(b, 390, 844); await openBench(ph, "motor-driver-a1b2", 2); await ready(ph);
  const phone = await ph.evaluate(() => { const m = document.getElementById("kui-main"), bd = document.querySelector("#kui-plot-work .kp-board").getBoundingClientRect(), st = document.getElementById("kui-plot-strip");
    m.scrollTop += document.getElementById("kui-plot-bench").getBoundingClientRect().top - 300;
    const ft = document.querySelector("#kui-plot-bench .kp-pfoot").getBoundingClientRect();
    return { docW: document.documentElement.scrollWidth, mainW: m.scrollWidth, mainCW: m.clientWidth, ratio: Math.round(bd.width / bd.height * 100) / 100, cols: getComputedStyle(st).gridTemplateColumns.split(" ").length,
      sticky: getComputedStyle(document.querySelector("#kui-plot-bench .kp-pfoot")).position, footBottom: Math.round(ft.bottom), inner: innerHeight,
      wide: [...document.querySelectorAll("#kui-plot-work *")].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && e.offsetParent).slice(0, 6).map(e => (e.id || e.className.baseVal || e.className || e.tagName).toString().slice(0, 40)) }; });
  ok("W phone 390×844 (no sideways scroll, board 4:3, numbers in 2 columns, sticky actions)", phone.docW <= 390 && phone.mainW <= phone.mainCW && Math.abs(phone.ratio - 1.33) < 0.03 && phone.cols === 2
    && phone.sticky === "sticky" && phone.footBottom <= phone.inner && !phone.wide.length, phone);
  ok("W phone: no page errors", ph._errs.length === 0, ph._errs.join(" | "));
  await ph.context().close();

  // reduced motion: every status motion is a fade of 80 ms or less
  const rm = await benchPage(b, 1600, 900, { reducedMotion: "reduce" }); await openBench(rm, "motor-driver-a1b2", 1);
  await sim(rm, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } } }); await rm.evaluate(`${VM}.plotProbeSkip && ${VM}.plotProbeSkip()`); await rm.waitForTimeout(400);
  const red = await rm.evaluate(() => ["#kui-plot-setorigin i", "#kui-plot-work circle.kp-penring", "#kui-plot-steps .kp-step.done .kp-dot i"].map(s => { const e = document.querySelector(s); if (!e) return s + " missing";
    const cs = getComputedStyle(e), d = parseFloat(cs.animationDuration) * (/ms$/.test(cs.animationDuration) ? 0.001 : 1); return { s, name: cs.animationName, d, it: cs.animationIterationCount }; }));
  ok("W reduced motion (≤ 80 ms, once)", red.every(r => typeof r === "object" && (r.name === "none" || (r.d <= 0.08 && r.it === "1"))), red);
  await rm.context().close();
  ok("W safety net: no command reached the printer (G-code captured in the page, plot routes faked)", BLOCKED.every(x => /\(plot fake\)$/.test(x)), BLOCKED.filter(x => !/\(plot fake\)$/.test(x)));
}

/* ------------------------------ drawing (Task 10) ------------------------------ */
// Draw stores the plot file and starts it: both routes are faked above (GCODE_POSTS, /start), so nothing is stored on the
// Cubie and Klipper never sees SDCARD_PRINT_FILE. The plot "runs" only in sim(): print_stats, virtual_sdcard and webhooks
// are set in the page, exactly like Klipper's pushes. Pause, Resume, Stop and the history are faked too.
async function readyBench(p, id, rev) {
  await openBench(p, id || "motor-driver-a1b2", rev || 1);
  if (SETTINGS) SETTINGS.settings.penOffset = [28, -4.5];   // a re-read of the settings keeps the calibrated offset
  await sim(p, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } }, gcode_move: { gcode_position: [14, 36, 1.2, 0] },
    print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } });
  await p.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.penOffset = [28, -4.5]; v.plotSettings(s);
    v.plotOrigin([42, 31.5]); v.plotTouchZ(1.2); v.plotProbeSkip(); v.plotFramed(true); })(${VM})`);
  await p.waitForTimeout(400);
}
// the byte offset of each stroke's first line (its pen-up travel, "G0 ") in the plot file, as Klipper counts the file
function strokeOffsets(text) {
  const out = []; let pos = 0;
  for (const l of text.split("\n")) { if (/^G0 /.test(l)) out.push(pos); pos += Buffer.byteLength(l, "utf8") + 1; }
  return { offsets: out, size: Buffer.byteLength(text, "utf8") };
}
// as Klipper reports a plot: print_duration counts from the first extrusion, so it stays 0; total_duration is the time
const running = (file, st, prog, dur) => ({ print_stats: { state: st, filename: "plot/" + file, print_duration: 0, total_duration: dur }, virtual_sdcard: { progress: prog, is_active: st === "printing", file_path: "/home/klipper/printer_data/gcodes/plot/" + file } });
const dstate = p => p.evaluate(() => { const q = s => document.querySelector(s), t = s => ((q(s) || {}).textContent || "").replace(/\s+/g, " ").trim();
  const dr = q("#kui-plot-drawn"), d = dr ? dr.getAttribute("d") || "" : "";
  return { shown: !!q("#kui-plot-drawing") && q("#kui-plot-drawing").offsetParent !== null, steps: !!q("#kui-plot-steps") && q("#kui-plot-steps").offsetParent !== null,
    title: t("#kui-plot-ptitle"), count: t("#kui-plot-pcount"), bar: (q("#kui-plot-dbar i") || { style: {} }).style.transform, kv: [...document.querySelectorAll("#kui-plot-dkv > div")].map(e => e.textContent.replace(/\s+/g, " ").trim()),
    read: t("#kui-plot-dread"), drawnM: (d.match(/M/g) || []).length, drawing: !!(q("#kui-plot-work .kp-board") || { classList: { contains: () => false } }).classList.contains("kp-drawing"),
    dimmed: q("#kui-plot-g .kp-g-pen") ? getComputedStyle(q("#kui-plot-g .kp-g-pen")).opacity : null, bright: dr ? getComputedStyle(dr).opacity : null,
    pause: t("#kui-plot-pause"), pauseIcon: ((q("#kui-plot-pause i") || {}).className || ""), stop: t("#kui-plot-stop"), runIcon: ((q("#kui-plot-ptitle i") || {}).className || ""),
    result: !!q("#kui-plot-result") && getComputedStyle(q("#kui-plot-result")).display !== "none", drawBtn: !!q("#kui-plot-draw") && q("#kui-plot-draw").offsetParent !== null }; });
async function startDraw(p) {
  await p.evaluate(`(function (v) { if (v.plotTouchZ() === null) { v.plotTouchZ(1.2); v.plotFramed(true); } })(${VM})`); await p.waitForTimeout(200);
  GCODE_POSTS = []; calls();
  await p.click("#kui-plot-draw"); await p.waitForFunction(() => true, null, { timeout: 100 }).catch(() => {});
  for (let i = 0; i < 60 && !PLOT_CALLS.some(c => /^POST \/start /.test(c)); i++) await p.waitForTimeout(250);
  await p.waitForTimeout(300);
  const g = GCODE_POSTS[GCODE_POSTS.length - 1] || {};
  return { file: g.id + "-r" + g.n + "-" + g.layer + ".gcode", g, calls: calls() };
}
const visibleModal = p => p.evaluate(() => { const w = [...document.querySelectorAll("#kui .kmodalwrap")].find(e => getComputedStyle(e).display !== "none"); return w ? w.textContent.replace(/\s+/g, " ").trim() : null; });

async function draw(b) {
  await seedLibrary();
  const p = await benchPage(b, 1600, 900);
  await readyBench(p);
  const s0 = await bstate(p);
  ok("D ready (step 7, Draw enabled)", s0.block === "" && !s0.drawOff, s0);

  // ---------------- D start: refused by the plugin (409), then a real start ----------------
  START_REFUSE = "Pen not mounted: confirm it in the Plot tab first.";
  const r0 = await startDraw(p); START_REFUSE = null;
  const toasts = await p.evaluate(`(function (v) { return (v.toasts ? v.toasts() : []).map(function (t) { return (t.text && (typeof t.text === "function" ? t.text() : t.text)) + " " + (t.detail && (typeof t.detail === "function" ? t.detail() : t.detail) || ""); }); })(${VM})`).catch(() => []);
  const d0 = await dstate(p);
  ok("D start refused (409 shown, back to set up)", r0.calls.length === 2 && /^POST \/designs\/motor-driver-a1b2\/revisions\/1\/gcode /.test(r0.calls[0]) && /^POST \/start /.test(r0.calls[1])
    && toasts.some(t => /Pen not mounted: confirm it in the Plot tab first/.test(t)) && !d0.shown && d0.drawBtn && await GC(p).then(g => g.length === 0), { calls: r0.calls, toasts, d0 });
  // double click: one file, one start
  GCODE_POSTS = []; calls();
  await p.dblclick("#kui-plot-draw"); for (let i = 0; i < 60 && !PLOT_CALLS.some(c => /^POST \/start /.test(c)); i++) await p.waitForTimeout(250); await p.waitForTimeout(400);
  const c1 = calls(), g1 = GCODE_POSTS[0] || {}, file = g1.id + "-r" + g1.n + "-" + g1.layer + ".gcode";
  const sent = await GC(p);
  ok("D start (Draw: one /gcode with '; KOBRA_PLOT v1' text and a preview PNG, then one /start with that file, no G-code typed)", GCODE_POSTS.length === 1 && c1.length === 2
    && /^POST \/designs\/motor-driver-a1b2\/revisions\/1\/gcode /.test(c1[0]) && g1.layer === "top" && /^; KOBRA_PLOT v1\n/.test(g1.text || "") && g1.png && !/\sE-?\d/.test(g1.text || "")
    && c1[1] === 'POST /start {"file":"' + file + '"}' && sent.length === 0, { c1, keys: g1.keys, head: (g1.text || "").slice(0, 40), file, sent });

  // ---------------- D progress ----------------
  const plan = await p.evaluate(`(function (v) { var s = v.plotPlan().strokes.filter(function (x) { return x.pts && x.pts.length; }); return { pen: v.plotPlan().stats.penDownMm, passes: s.map(function (x) { return x.pass; }), n: s.length }; })(${VM})`);
  const so = strokeOffsets(g1.text), pos = 0.62 * so.size, nDrawn = so.offsets.filter(o => o < pos).length;
  await sim(p, Object.assign(running(file, "printing", 0.62, 300), { gcode_move: { gcode_position: [50, 60, 0.7, 0] } })); await p.waitForTimeout(600);
  const d1 = await dstate(p);
  const metres = (Math.round(0.62 * plan.pen / 100) / 10).toFixed(1), total = (Math.round(plan.pen / 100) / 10).toFixed(1), pass = plan.passes[nDrawn - 1], maxPass = Math.max(...plan.passes);
  ok("D progress (62 %: bar, done, time left, metres, pen X/Y/Z, pass, drawn strokes bright, the rest dimmed)", d1.shown && !d1.steps && d1.title === "Drawing" && /im-running/.test(d1.runIcon) && /im-draw/.test(d1.runIcon)
    && d1.bar === "scaleX(0.62)" && d1.kv[0] === "62% done" && d1.kv[1] === "3:04 left" && d1.kv[2] === metres + " m of " + total + " m"
    && /pen X 78\.0/.test(d1.read) && /Y 55\.5/.test(d1.read) && /Z −0\.50/.test(d1.read) && d1.read.indexOf("pass " + pass + " / " + maxPass) >= 0 && d1.count === "pass " + pass + " of " + maxPass
    && d1.drawnM === nDrawn && nDrawn > 0 && nDrawn < plan.n && so.offsets.length === plan.n && d1.drawing && Math.abs(parseFloat(d1.dimmed) - 0.28) < 0.01 && d1.bright === "1"
    && /Pause, pen up/.test(d1.pause) && /Stop/.test(d1.stop) && !d1.drawBtn, { d1, nDrawn, n: plan.n, metres, total, pass });

  // ---------------- D pause / resume / stop ----------------
  calls();
  await p.click("#kui-plot-pause"); await p.waitForTimeout(400); const pz = calls();
  await sim(p, running(file, "paused", 0.62, 300)); await p.waitForTimeout(300); const d2 = await dstate(p);
  await p.click("#kui-plot-pause"); await p.waitForTimeout(400); const rs = calls();
  await sim(p, running(file, "printing", 0.62, 300)); await p.waitForTimeout(300); const d3 = await dstate(p);
  await p.click("#kui-plot-stop"); await p.waitForTimeout(400); const stBefore = calls(), conf = await visibleModal(p);
  await p.click("#kui .kmodalwrap:visible button.kb.danger"); await p.waitForTimeout(400); const st = calls();
  HIST_POSTS = [];
  await sim(p, running(file, "cancelled", 0.62, 310)); await p.waitForTimeout(800);
  const d4 = await dstate(p), hs = HIST_POSTS.slice(), stc = calls(), b4 = await p.evaluate(`${VM}.plotBlock()`);
  ok("D pause/resume/stop (posts, Resume while paused, Stop asks first, stopped plot recorded once, touch off again after it)", pz.length === 1 && pz[0] === "POST /pause {}" && /Resume/.test(d2.pause) && /fa-play/.test(d2.pauseIcon)
    && rs.length === 1 && rs[0] === "POST /resume {}" && /Pause, pen up/.test(d3.pause)
    && stBefore.length === 0 && /stop/i.test(conf || "") && st.length === 1 && st[0] === "POST /stop {}"
    && hs.length === 1 && hs[0].result === "stopped" && hs[0].note === "Stopped at 62 %" && hs[0].revision === 1 && hs[0].layer === "top" && hs[0].stroke_png_b64 === true
    && Math.abs(hs[0].pen_mm - 0.62 * plan.pen) < 1 && hs[0].seconds === 310 && hs[0].passes === maxPass && stc.filter(c => /history/.test(c)).length === 1 && !d4.shown && d4.drawBtn && b4 === "Set the pen Z",
    { pz, d2: d2.pause, rs, d3: d3.pause, stBefore, conf, st, hs: hs.map(h => Object.assign({}, h)), d4, b4 });

  // ---------------- D finish -> result -> history (and a failed save: no automatic retry) ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  const used0 = await p.evaluate(`${VM}.plotSettings().settings.penUsedM`);
  const r2 = await startDraw(p);
  await sim(p, running(r2.file, "printing", 0.5, 400)); await p.waitForTimeout(300);
  HIST_POSTS = []; HIST_FAIL = 1;
  await sim(p, running(r2.file, "complete", 1, 812)); await p.waitForTimeout(600);
  const dlg = await p.evaluate(() => { const w = document.getElementById("kui-plot-result"); return w ? { vis: getComputedStyle(w).display !== "none", text: w.textContent.replace(/\s+/g, " ").trim(),
    choices: [...w.querySelectorAll("[data-result]")].map(e => e.dataset.result + ":" + e.textContent.trim()), icons: [...w.querySelectorAll("[data-result] i")].length } : null; });
  const autoPosted = HIST_POSTS.length;
  await p.click('#kui-plot-result [data-result="touched"]'); await p.fill("#kui-plot-result-note", "U1 pads touched up"); await p.click("#kui-plot-result-save"); await p.waitForTimeout(3500);
  const fail = await p.evaluate(() => ({ err: ((document.getElementById("kui-plot-result-err") || {}).textContent || "").trim(), btn: ((document.getElementById("kui-plot-result-save") || {}).textContent || "").trim(),
    vis: getComputedStyle(document.getElementById("kui-plot-result")).display !== "none" }));
  const afterFail = HIST_POSTS.length;
  await p.click("#kui-plot-result-save"); await p.waitForTimeout(800);
  const done = await p.evaluate(() => getComputedStyle(document.getElementById("kui-plot-result")).display === "none");
  const hp = HIST_POSTS.slice(), used1 = await p.evaluate(`${VM}.plotSettings().settings.penUsedM`);
  ok("D finish -> result -> history (dialog with four results and a note, POST history with result, note and stroke PNG)", dlg && dlg.vis && autoPosted === 0
    && dlg.choices.join() === "clean:Etched clean,touched:Touched up,bridged:Bridged,pinholes:Pinholes" && dlg.icons === 4
    && hp.length === 2 && hp.every(h => h.result === "touched" && h.note === "U1 pads touched up" && h.revision === 1 && h.layer === "top" && h.stroke_png_b64 === true && h.seconds === 812 && h.passes === maxPass && Math.abs(h.pen_mm - plan.pen) < 1)
    && done, { dlg, autoPosted, hp: hp.map(h => Object.assign({}, h)) });
  ok("D history save fails: plain error, no automatic retry, Save again works; pen metres counted by the server only", afterFail === 1 && /Couldn.t save/.test(fail.err) && /disk is full/i.test(fail.err) && /Save again/.test(fail.btn) && fail.vis
    && Math.abs(used1 - (used0 + plan.pen / 1000)) < 0.002, { fail, afterFail, used0, used1, pen: plan.pen });

  // ---------------- D Klipper restart mid-plot ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  const r3 = await startDraw(p);
  await sim(p, running(r3.file, "printing", 0.62, 200)); await p.waitForTimeout(400);
  HIST_POSTS = [];
  await sim(p, { webhooks: { state: "shutdown", state_message: "MCU 'mcu' shutdown: Timer too close" } }); await p.waitForTimeout(400);
  await sim(p, { webhooks: { state: "startup", state_message: "Printer is restarting" } }); await p.waitForTimeout(300);
  await sim(p, { webhooks: { state: "ready", state_message: "Printer is ready" }, print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(800);
  const rh = HIST_POSTS.slice(), d5 = await dstate(p);
  ok("D Klipper restart mid-plot (history posted once: stopped, 'Stopped at 62 %')", rh.length === 1 && rh[0].result === "stopped" && rh[0].note === "Stopped at 62 %" && Math.abs(rh[0].pen_mm - 0.62 * plan.pen) < 1
    && !d5.shown && !d5.result, { rh: rh.map(h => Object.assign({}, h)), d5 });

  // ---------------- D one recorder: a tab loaded later took the plot over, so this one doesn't record it ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  const r4 = await startDraw(p);
  await sim(p, running(r4.file, "printing", 0.3, 60)); await p.waitForTimeout(400);
  await p.evaluate(() => { const r = JSON.parse(localStorage.getItem("kobra_ui.plot.run")); r.owner = "tOtherTab"; localStorage.setItem("kobra_ui.plot.run", JSON.stringify(r)); });
  HIST_POSTS = [];
  await sim(p, running(r4.file, "cancelled", 0.3, 61)); await p.waitForTimeout(900);
  const d6 = await dstate(p), own = await p.evaluate(() => JSON.parse(localStorage.getItem("kobra_ui.plot.run") || "null"));
  ok("D one recorder (the tab that owns the plot records it; this one posts nothing)", HIST_POSTS.length === 0 && !d6.result && !d6.shown && own && own.owner === "tOtherTab", { hist: HIST_POSTS.length, d6, owner: own && own.owner });
  await p.evaluate(() => localStorage.removeItem("kobra_ui.plot.run"));

  // ---------------- D reload mid-plot: the reloaded tab takes the plot over and records it exactly once ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  const r5 = await startDraw(p);
  await sim(p, running(r5.file, "printing", 0.4, 90)); await p.waitForTimeout(400);
  // until the page is instrumented again after the reload it sees the real Klipper (another file): the stored record is
  // marked "not seen yet" so that real state can't end it; the simulated run below then shows it running again
  const ownerBefore = await p.evaluate(() => { const r = JSON.parse(localStorage.getItem("kobra_ui.plot.run")); const o = r.owner; r.seen = false; r.started = Date.now(); localStorage.setItem("kobra_ui.plot.run", JSON.stringify(r)); return o; });
  HIST_POSTS = []; GCODE_POSTS = [];
  await p.reload({ waitUntil: "domcontentloaded" }); await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
  await instrument(p);
  const ownerAfter = await p.evaluate(() => (JSON.parse(localStorage.getItem("kobra_ui.plot.run") || "{}") || {}).owner);
  await sim(p, Object.assign({}, BASE, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } } }, running(r5.file, "printing", 0.8, 200))); await p.waitForTimeout(600);
  const d7 = await dstate(p);
  await sim(p, running(r5.file, "complete", 1, 260)); await p.waitForTimeout(800);
  const dlg7 = await p.evaluate(() => getComputedStyle(document.getElementById("kui-plot-result")).display !== "none");
  await p.click("#kui-plot-result-save").catch(() => {}); await p.waitForTimeout(1200);
  const h7 = HIST_POSTS.slice();
  // a reloaded page starts a new session: origin and touch-off are set again, as after any reload
  await p.evaluate(`(function (v) { v.plotOrigin([42, 31.5]); v.plotTouchZ(1.2); v.plotProbeSkip(); v.plotFramed(true); })(${VM})`); await p.waitForTimeout(300);
  ok("D reload mid-plot (the reloaded tab owns the record, shows the plot, completes it: exactly one history POST)", ownerAfter && ownerAfter !== ownerBefore && d7.shown && d7.bar === "scaleX(0.8)" && dlg7
    && h7.length === 1 && h7[0].seconds === 260 && GCODE_POSTS.length === 0, { ownerBefore, ownerAfter, d7, dlg7, h7: h7.map(x => Object.assign({}, x)) });

  // ---------------- D refused at _PLOT_START: Klipper's message, at once ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0, message: "" }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  HIST_POSTS = [];
  const r6 = await startDraw(p);
  await sim(p, { print_stats: { state: "error", filename: "plot/" + r6.file, message: "Hotend or bed is heating: turn them off first" } }); await p.waitForTimeout(600);
  const t6 = await p.evaluate(`(function (v) { return v.toasts().map(function (t) { return t.text() + " " + t.detail(); }); })(${VM})`), d8 = await dstate(p), busy8 = await p.evaluate(`${VM}.plotDrawBusy()`);
  ok("D refused at _PLOT_START (Klipper's message in a toast right away, no run, nothing recorded)", t6.some(t => /The plot didn't start/.test(t) && /Hotend or bed is heating: turn them off first/.test(t)) && !d8.shown && !busy8 && HIST_POSTS.length === 0, { t6, d8, busy8 });

  // ---------------- D discard after a failing save ----------------
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0, message: "" } }); await p.waitForTimeout(300);
  const r7 = await startDraw(p);
  await sim(p, running(r7.file, "printing", 0.5, 100)); await p.waitForTimeout(300);
  HIST_POSTS = []; HIST_FAIL = 5;
  await sim(p, running(r7.file, "complete", 1, 150)); await p.waitForTimeout(600);
  const discBefore = await p.evaluate(() => { const b = document.getElementById("kui-plot-result-discard"); return !!b && b.offsetParent !== null; });
  await p.click("#kui-plot-result-save"); await p.waitForTimeout(800);
  const discShown = await p.evaluate(() => { const b = document.getElementById("kui-plot-result-discard"); return !!b && b.offsetParent !== null; });
  await p.click("#kui-plot-result-discard"); await p.waitForTimeout(300); const discConf = await p.evaluate(`${VM}.confirmVisible() ? ${VM}.confirmTitle() : null`);
  await p.click("#kui .kmodalwrap:visible button.kb.danger >> nth=-1"); await p.waitForTimeout(600);
  const disc = await p.evaluate(`(function (v) { return { dlg: getComputedStyle(document.getElementById("kui-plot-result")).display !== "none", busy: v.plotDrawBusy(), stored: localStorage.getItem("kobra_ui.plot.run") }; })(${VM})`);
  HIST_FAIL = 0;
  ok("D discard (only after a failed save, asks first, closes the dialog, frees Draw, nothing more posted)", !discBefore && discShown && /Discard this drawing/.test(discConf || "") && !disc.dlg && !disc.busy && !disc.stored && HIST_POSTS.length === 1,
    { discBefore, discShown, discConf, disc, posts: HIST_POSTS.length });

  // ---------------- D stale touch-off and origin ----------------
  const stale = {};
  const fresh = () => p.evaluate(`(function (v) { v.plotTouchZ(1.2); v.plotOrigin([42, 31.5]); v.plotFramed(true); })(${VM})`);
  const st8 = () => p.evaluate(`(function (v) { return { z: v.plotTouchZ(), o: v.plotOrigin(), f: v.plotFramed() }; })(${VM})`);
  await sim(p, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } } }); await fresh();
  await sim(p, { save_variables: { variables: { plot_pen: 0 } } }); await p.waitForTimeout(150); await sim(p, { save_variables: { variables: { plot_pen: 1 } } }); await p.waitForTimeout(200); stale.remount = await st8();
  await fresh(); await sim(p, { toolhead: { homed_axes: "" } }); await p.waitForTimeout(150); await sim(p, { toolhead: { homed_axes: "xyz" } }); await p.waitForTimeout(200); stale.rehome = await st8();
  await fresh(); await sim(p, { bed_mesh: { profile_name: "", probed_matrix: [] } }); await p.waitForTimeout(200); stale.meshClear = await st8();
  await fresh(); await sim(p, { bed_mesh: { profile_name: "plot", probed_matrix: [[0.1, 0.2], [0.15, 0.05]] } }); await p.waitForTimeout(200); stale.meshNew = await st8();
  await fresh(); await p.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.penOffset = [27, -4]; v.plotSettings(s); })(${VM})`); await p.waitForTimeout(200); stale.offset = await st8();
  await fresh(); await sim(p, { gcode_move: { gcode_position: [60, 60, 5, 0] } }); await p.waitForTimeout(200); stale.moved = await st8();
  ok("D stale touch-off and origin (remount, re-home, mesh cleared or new: touch-off dropped; new pen offset: origin kept, frame cleared; a move keeps both)",
    stale.remount.z === null && !stale.remount.f && stale.remount.o && stale.rehome.z === null && !stale.rehome.f && stale.meshClear.z === null && stale.meshNew.z === null
    && stale.offset.o && stale.offset.z === 1.2 && !stale.offset.f && stale.moved.z === 1.2 && stale.moved.o && stale.moved.f, stale);
  await p.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.penOffset = [28, -4.5]; v.plotSettings(s); })(${VM})`);

  // ---------------- D Go to the origin without a pen Z lifts first ----------------
  await fresh(); await p.evaluate(`${VM}.plotTouchZ(null)`); await sim(p, { gcode_move: { gcode_position: [60, 60, 5, 0] } }); await p.waitForTimeout(200); await GC(p);
  await p.evaluate(`${VM}.plotGoOrigin()`); await p.waitForTimeout(200); const go1 = await GC(p);
  await sim(p, { gcode_move: { gcode_position: [60, 60, 249, 0] } }); await p.waitForTimeout(200);
  await p.evaluate(`${VM}.plotGoOrigin()`); await p.waitForTimeout(200); const go2 = await GC(p);
  ok("D Go to the origin without a pen Z (relative lift by the pen lift first, never past Z max)", go1.length === 1 && /^G90\nG91\nG1 Z2 F480\nG90\nG0 X14\.000 Y36\.000 F7200$/.test(go1[0])
    && go2.length === 1 && /^G90\nG91\nG1 Z1 F480\nG90\nG0 X/.test(go2[0]), { go1, go2 });

  // ---------------- D pen mounted (no plot): nothing homes, heats or prints; jogging stays ----------------
  await sim(p, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } }, print_stats: { state: "standby", filename: "" } });
  await go(p, "printer"); await p.waitForTimeout(600);
  const pen = await p.evaluate(`(function (v) {
    var btn = function (sel, t) { return [...document.querySelectorAll(sel)].filter(function (b) { return b.offsetParent && (!t || b.textContent.trim() === t); }); };
    var tile = function (hints) { return { macro: "T", label: "T", key: "T", hints: hints }; };
    var lab = function (l) { return btn('#kui-canvas button[aria-label="' + l + '"]').map(function (b) { return b.disabled; }); };
    var before = v.confirmVisible(); v.printFile({ short: "benchy", origin: "local", path: "benchy.gcode" });
    return { home: btn("#kui-canvas button", "Home").map(function (b) { return b.disabled; }), homeXY: lab("Home X and Y"), homeZ: lab("Home Z"), xMinus: lab("X minus"),
      pla: btn("#kui-canvas button", "PLA").map(function (b) { return b.disabled; }), start: btn("#kui-canvas button", "Start print").map(function (b) { return b.disabled; }),
      canStartAny: v.canStartAny(), canJog: v.canJog(), canHeat: v.canHeat(), confirm: v.confirmVisible() && !before,
      tiles: { homes: v.quickBlocked(tile(["homes"])), heats: v.quickBlocked(tile(["heats"])), plain: v.quickBlocked(tile(["moves"])) }, wiz: v.wizBlock(), wizCan: v.wizCanStart(),
      finding: (document.querySelector("#kui-h1-printer + .finding") || {}).textContent || "", why: (document.getElementById("kui-pen-why") || {}).offsetParent ? document.getElementById("kui-pen-why").textContent : "",
      toasts: v.toasts().map(function (t) { return t.text() + " " + t.detail(); }) }; })(${VM})`);
  await p.evaluate(`${VM}.onDataUpdaterPluginMessage("kobra_ui", { notice: { title: "Print cancelled: the pen is mounted", kind: "bad", text: "Take it off first: confirm that in the Plot tab (step 3), then start the print again." } })`);
  const noticeT = await p.evaluate(`${VM}.toasts().map(function (t) { return t.text() + " " + t.detail(); })`);
  await sim(p, { save_variables: { variables: { plot_pen: 0 } } }); await p.waitForTimeout(300);
  const off = await p.evaluate(`(function (v) { return { canStartAny: v.canStartAny(), canHeat: v.canHeat(), home: [...document.querySelectorAll("#kui-canvas button")].filter(function (b) { return b.offsetParent && b.textContent.trim() === "Home"; }).every(function (b) { return !b.disabled; }) }; })(${VM})`);
  ok("D pen mounted (Home, Home X/Y/Z, Preheat, Start print and printing off with the reason; tiles that home or heat blocked; wizards refuse; jog allowed; cancelled-print notice shown)",
    pen.home.length && pen.home.every(Boolean) && pen.homeXY.every(Boolean) && pen.homeZ.every(Boolean) && pen.xMinus.length && pen.xMinus.every(d => !d) && pen.pla.every(Boolean) && pen.start.every(Boolean)
    && !pen.canStartAny && pen.canJog && !pen.canHeat && !pen.confirm && pen.toasts.some(t => /Pen mounted: take it off first/.test(t))
    && pen.tiles.homes && pen.tiles.heats && !pen.tiles.plain && /Pen mounted: take it off first/.test(pen.wiz) && !pen.wizCan
    && /Pen mounted: take it off first/.test(pen.finding) && /Pen mounted: take it off first/.test(pen.why) && noticeT.some(t => /Print cancelled: the pen is mounted/.test(t))
    && off.canStartAny && off.canHeat && off.home, { pen, off, noticeT: noticeT.slice(-2) });
  await sim(p, { save_variables: { variables: { plot_pen: 1 } } }); await go(p, "plot"); await p.waitForTimeout(300);

  // ---------------- D busy elsewhere ----------------
  await sim(p, running("motor-driver-a1b2-r1-top.gcode", "printing", 0.62, 200)); await p.waitForTimeout(300);
  await go(p, "printer"); await p.waitForTimeout(600);
  const busy = await p.evaluate(`(function (v) {
    var btn = function (t) { return [...document.querySelectorAll("#kui-canvas button")].filter(function (b) { return b.offsetParent && b.textContent.trim() === t; }); };
    var tile = function (hints) { return { macro: "T", label: "T", key: "T", hints: hints }; };
    return { running: v.plotRunning(), canMachine: v.canMachine(), canJog: v.canJog(), canHeat: v.canHeat(),
      home: btn("Home").map(function (b) { return b.disabled; }), pla: btn("PLA").map(function (b) { return b.disabled; }), park: btn("Park").map(function (b) { return b.disabled; }),
      tiles: { homes: v.quickBlocked(tile(["homes"])), heats: v.quickBlocked(tile(["heats"])), moves: v.quickBlocked(tile(["moves"])), plain: v.quickBlocked(tile([])) },
      finding: (document.querySelector("#kui-h1-printer + .finding") || {}).textContent || "", icon: !!document.querySelector("#kui-plotjob i.im-running.im-draw"), live: !!document.querySelector("#kui-plotjob i.im-live") }; })(${VM})`);
  await go(p, "tune"); await p.waitForTimeout(500);
  const before = BLOCKED.length;
  const tune = await p.evaluate(`(function (v) { v.wizStart("pid"); v.wizStart("zoffset"); return { block: v.wizBlock(), can: v.wizCanStart(), wiz: v.wiz(),
    shown: ((document.getElementById("kui-wiz-block") || {}).offsetParent !== null), starts: [...document.querySelectorAll("#kui-wizlist button.wstart")].map(function (b) { return b.disabled; }) }; })(${VM})`);
  await p.waitForTimeout(300); tune.posted = BLOCKED.slice(before);
  await sim(p, { print_stats: { state: "standby", filename: "", print_duration: 0 }, virtual_sdcard: { progress: 0, is_active: false, file_path: null } }); await p.waitForTimeout(300);
  const free = await p.evaluate(`(function (v) { return { running: v.plotRunning(), canMachine: v.canMachine(), canJog: v.canJog() }; })(${VM})`);
  ok("D busy elsewhere (plot running: Home/Preheat/Park off, homing/heating tiles blocked, wizards refuse, 'Plotting' status)", busy.running && !busy.canMachine && !busy.canJog && !busy.canHeat
    && busy.home.length >= 1 && busy.home.every(Boolean) && busy.pla.length && busy.pla.every(Boolean) && busy.park.every(Boolean)
    && busy.tiles.homes && busy.tiles.heats && busy.tiles.moves && !busy.tiles.plain
    && busy.finding.indexOf("Plotting Motor driver, 62 %") === 0 && busy.icon && busy.live
    && /plot/i.test(tune.block) && !tune.can && tune.wiz === null && tune.shown && tune.starts.length && tune.starts.every(Boolean) && tune.posted.length === 0
    && !free.running && free.canMachine && free.canJog, { busy, tune, free });
  // OctoPrint's printer state asks GET /api/files/sdcard/<plot file> for the selected file; a 404 made it ask every second
  const meta = [], onReq = r => { if (/\/api\/files\/sdcard\//.test(r.url())) meta.push(r.url()); };
  p.on("request", onReq);
  const md = await p.evaluate(() => { const ps = (OctoPrint.coreui && OctoPrint.coreui.viewmodels || {}).printerStateViewModel; if (!ps) return { none: true };
    const job = { file: { origin: "sdcard", path: "plot/motor-driver-a1b2-r1-top.gcode", name: "plot/motor-driver-a1b2-r1-top.gcode" } };
    ps._cachedFileKey = undefined; ps._syncMetadata(job);
    return new Promise(res => setTimeout(() => { for (let i = 0; i < 3; i++) ps._syncMetadata(job); res({ patched: !!ps._kuiPatched, key: ps._cachedFileKey || "" }); }, 200)); });
  await p.waitForTimeout(1500); p.off("request", onReq);
  ok("D no metadata requests for Klipper's SD plot files (the once-a-second 404)", md.patched && /plot\/motor-driver-a1b2-r1-top\.gcode/.test(md.key) && meta.length === 0, { md, meta });
  ok("D no page errors", p._errs.length === 0, p._errs.join(" | "));
  await p.context().close();

  // ---------------- D layouts while drawing ----------------
  const one = await benchPage(b, 1366, 768); await readyBench(one, "motor-driver-a1b2", 2);
  const ro = await startDraw(one); await sim(one, running(ro.file, "printing", 0.62, 300)); await one.waitForTimeout(600);
  const fit = await one.evaluate(() => { const m = document.getElementById("kui-main"), bd = document.querySelector("#kui-plot-work .kp-board").getBoundingClientRect(), st = document.getElementById("kui-plot-stop").getBoundingClientRect();
    const dock = (document.querySelector("#kui .dock") || { getBoundingClientRect: () => ({ top: innerHeight }) }).getBoundingClientRect().top, rd = document.getElementById("kui-plot-dread").getBoundingClientRect();
    return { doc: document.documentElement.scrollHeight, inner: innerHeight, main: m.scrollHeight, mainH: m.clientHeight, boardH: Math.round(bd.height), stop: Math.round(st.bottom), dock: Math.round(dock), read: Math.round(rd.bottom), drawing: !!document.getElementById("kui-plot-drawing").offsetParent }; });
  ok("D drawing one screen 1366×768 (no page scroll, progress and Pause/Stop above the dock)", fit.drawing && fit.doc === fit.inner && fit.main <= fit.mainH && fit.boardH > 300 && fit.stop <= fit.dock && fit.read <= fit.dock, fit);
  ok("D one screen: no page errors", one._errs.length === 0, one._errs.join(" | "));
  await one.context().close();

  const ph = await benchPage(b, 390, 844); await readyBench(ph, "motor-driver-a1b2", 2);
  const rp = await startDraw(ph); await sim(ph, running(rp.file, "printing", 0.62, 300)); await ph.waitForTimeout(600);
  const phone = await ph.evaluate(() => { const m = document.getElementById("kui-main");
    m.scrollTop += document.getElementById("kui-plot-bench").getBoundingClientRect().top - 300;
    const ft = document.getElementById("kui-plot-stop").getBoundingClientRect(), kv = [...document.querySelectorAll("#kui-plot-dkv > div")].map(e => Math.round(e.getBoundingClientRect().width));
    return { docW: document.documentElement.scrollWidth, mainW: m.scrollWidth, mainCW: m.clientWidth, sticky: getComputedStyle(document.querySelector("#kui-plot-bench .kp-pfoot")).position, stopBottom: Math.round(ft.bottom), inner: innerHeight, kv,
      wide: [...document.querySelectorAll("#kui-plot-work *")].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && e.offsetParent).slice(0, 6).map(e => (e.id || e.className.baseVal || e.className || e.tagName).toString().slice(0, 40)),
      drawing: !!document.getElementById("kui-plot-drawing").offsetParent }; });
  ok("D phone 390×844 (drawing panel, no sideways scroll, sticky Pause/Stop)", phone.drawing && phone.docW <= 390 && phone.mainW <= phone.mainCW && phone.sticky === "sticky" && phone.stopBottom <= phone.inner && !phone.wide.length && phone.kv.length === 3 && phone.kv.every(w => w > 60), phone);
  ok("D phone: no page errors", ph._errs.length === 0, ph._errs.join(" | "));
  await ph.context().close();
  ok("D safety net: no command reached the printer (plot routes faked, G-code captured in the page)", BLOCKED.every(x => /\(plot fake\)$/.test(x)), BLOCKED.filter(x => !/\(plot fake\)$/.test(x)));
}

/* ------------------------------ screenshots (Step 5) ------------------------------ */
async function shots(b) {
  const SIZES = [[1600, 900], [1366, 768], [900, 1100], [390, 844]];
  // the reference's Library state
  for (const [w, h] of SIZES) {
    const p = await b.newPage({ viewport: { width: w, height: h } });
    await p.goto("file://" + REF); await p.waitForTimeout(2500);
    await p.click('.switch button[data-s="library"]'); await p.waitForTimeout(600);
    await p.addStyleTag({ content: ".switch{visibility:hidden!important;height:0!important;padding:0!important;overflow:hidden!important}" });   // the draft switcher is not part of the design (kept in the grid, so the rows stay as designed)
    await p.screenshot({ path: SHOTS + "ref-lib-" + w + ".png" }); await p.close();
  }
  // the product: six designs like the reference's, thumbnails from real boards (samples, served from here only)
  await seedLibrary();
  const S = require("os").homedir() + "/kobra-printer/samples/boards/", sample = (dir, names) => Object.fromEntries(names.map(n => [n, fs.readFileSync(S + dir + "/" + n)]));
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
  // the workbench: the reference's Setting up and Settings open states, and the product in the same state (homed, plate
  // probed, pen mounted, step 4 current) with the motor driver (usbvil sample)
  for (const [w, hh] of SIZES) {
    for (const st of ["setup", "settings"]) {
      const r = await b.newPage({ viewport: { width: w, height: hh } });
      await r.goto("file://" + REF); await r.waitForTimeout(2500);
      await r.click('.switch button[data-s="' + st + '"]'); await r.waitForTimeout(700);
      await r.addStyleTag({ content: ".switch{visibility:hidden!important;height:0!important;padding:0!important;overflow:hidden!important}" });
      await r.screenshot({ path: SHOTS + "ref-" + st + "-" + w + ".png" }); await r.close();
      const q = await benchPage(b, w, hh);
      await sim(q, { toolhead: { homed_axes: "xyz" }, save_variables: { variables: { plot_pen: 1 } }, gcode_move: { gcode_position: [14, 36, 10, 0] }, bed_mesh: { probed_matrix: [[0.02, 0.11], [0.23, 0.08]] } });
      await openBench(q, "motor-driver-a1b2", 2);
      await q.evaluate(`(function (v) { var s = JSON.parse(JSON.stringify(v.plotSettings())); s.settings.penOffset = [28, -4.5]; v.plotSettings(s); })(${VM})`);
      await q.evaluate(`${VM}.plotProbe({ probed: true })`); await q.waitForTimeout(800);
      if (st === "settings") { await q.click("#kui-plot-gear"); await q.waitForTimeout(600); }
      await q.mouse.move(1, hh - 1); await q.waitForTimeout(300);
      await q.screenshot({ path: SHOTS + "plot-" + st + "-" + w + ".png" });
      await q.context().close();
    }
  }
  console.log("shots written to " + SHOTS + " (ref-lib-*.png, plot-lib-*.png, ref-setup-*, plot-setup-*, ref-settings-*, plot-settings-*)");
}

/* the Drawing state at the four sizes, beside the reference's (Task 10): node plot.js drawshots */
async function drawShots(b) {
  const SIZES = [[1600, 900], [1366, 768], [900, 1100], [390, 844]];
  await seedLibrary();
  const S = require("os").homedir() + "/kobra-printer/samples/boards/", sample = (dir, names) => Object.fromEntries(names.map(n => [n, fs.readFileSync(S + dir + "/" + n)]));
  const files = sample("usbvil", ["pic18f14k50.gtl", "pic18f14k50.gbl", "pic18f14k50.txt", "pic18f14k50.gko"]);
  design("motor-driver-a1b2", "Motor driver", "motor-driver-v3.zip", [[files, [52, 38], ["top", "bottom", "drill", "outline"], 30], [files, [52, 38], ["top", "bottom", "drill", "outline"], 9]], [], { created: NOW - 60 * DAY });
  for (const [w, hh] of SIZES) {
    const r = await b.newPage({ viewport: { width: w, height: hh } });
    await r.goto("file://" + REF); await r.waitForTimeout(2500);
    await r.click('.switch button[data-s="drawing"]'); await r.waitForTimeout(700);
    await r.addStyleTag({ content: ".switch{visibility:hidden!important;height:0!important;padding:0!important;overflow:hidden!important}" });
    await r.screenshot({ path: SHOTS + "ref-drawing-" + w + ".png" }); await r.close();
    const q = await benchPage(b, w, hh); await readyBench(q, "motor-driver-a1b2", 2);
    const st = await startDraw(q);
    await sim(q, Object.assign(running(st.file, "printing", 0.62, 300), { gcode_move: { gcode_position: [41, 51, 0.7, 0] } })); await q.waitForTimeout(900);
    if (process.env.PROBE) console.log(w, JSON.stringify(await q.evaluate(() => { const b = document.querySelector("#kui-plot-work .kp-board"), sv = document.getElementById("kui-plot-svg"); return { bw: b.clientWidth, bh: b.clientHeight, vb: sv.getAttribute("viewBox"), t: [...sv.querySelectorAll("text")].map(t => [t.getAttribute("font-size"), Math.round(t.getBoundingClientRect().height)]) }; })));
    await q.mouse.move(1, hh - 1); await q.waitForTimeout(300);
    await q.screenshot({ path: SHOTS + "plot-drawing-" + w + ".png" });
    if (w === 1600) { await go(q, "printer"); await q.waitForTimeout(800); await q.screenshot({ path: SHOTS + "plot-printer-busy-" + w + ".png" }); }
    await q.context().close();
  }
  console.log("shots written to " + SHOTS + " (ref-drawing-*.png, plot-drawing-*.png, plot-printer-busy-1600.png)");
}

(async () => {
  const b = await chromium.launch();
  try { if (MODE === "shots") await shots(b); else if (MODE === "bench") await bench(b); else if (MODE === "draw") await draw(b); else if (MODE === "drawshots") await drawShots(b); else { await checks(b); await bench(b); await draw(b); } }
  catch (e) { ok("no exception", false, String(e && e.stack || e)); }
  finally { if (R.length) console.log(R.join("\n")); await b.close(); process.exitCode = R.some(x => /^FAIL/.test(x)) ? 1 : 0; }
})();
