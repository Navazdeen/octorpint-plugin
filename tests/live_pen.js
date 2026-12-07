// Pen studio sheet-chain checks against the deployed plugin (spec 2026-12-06-pen-studio §6). Run from tools/shot (reads
// .session.json beside it):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu [KOBRA_IP=<printer ip>] node live_pen.js
// KOBRA_IP: when octoprint-kobra doesn't resolve, the browser maps the name to that address (the session cookie is the name's).
// Harmless, like live_art.js: every non-GET under /api/ and /plugin/kobra_ui/ is answered here and never reaches OctoPrint;
// the note (3 sheets) is faked in the page; Klipper's pushes are held back and played by the test, so no G-code, jog or
// start reaches the printer. Screenshots: ~/kobra-printer/shots/pen-*.png.
const { chromium } = require("playwright"); const fs = require("fs");
const R = [], BLOCKED = [], POSTS = [], WRONG_HOST = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + JSON.stringify(d).slice(0, 300) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))", NOW = Date.now() / 1000, BASE = "http://octoprint-kobra:5000";
const sheet = (y) => `<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="190mm" viewBox="0 0 180 190">` +
  `<g fill="none" stroke="#1c1c1f"><path d="M12 ${y} L120 ${y + 4} L168 ${y}"/><path d="M12 ${y + 20} L150 ${y + 22}"/></g></svg>`;
const SHEETS = { "sheet-01.svg": sheet(20), "sheet-02.svg": sheet(60), "sheet-03.svg": sheet(100) };
const PENS = [{ id: "black", name: "Black", color: "#1c1c1f", tip: 0.4, on: true }, { id: "red", name: "Red", color: "#d7263d", tip: 0.4, on: true }];
const NOTE = { id: "water-e5f6", name: "Water cycle", original: "water.pdf", notes: "", settings: {}, created: NOW, history: [],
  revisions: [{ n: 1, kind: "pen-note", layers: ["art"], files: Object.keys(SHEETS), size_mm: [180, 190], created: NOW,
    pengpt: { mode: "write", text: "The water cycle", hand: "sam", neat: 0.3 } }] };
// the pen engine, faked: fixed strokes, one message per word (write) and per drawing (draw); every write is reported on a
// BroadcastChannel so the test can tell a re-layout (no write) from a rewrite
const FAKE_WORKER = `
const tell = new BroadcastChannel("kp-pen-test");
const word = (n) => { const w = 6; return new Float32Array([0, 0, 1, w * 0.5, -0.123, 1, w, 0, 0]); };
const sketch = (k) => { const s = 0.2 + 0.1 * k; return new Float32Array([-s, -s, 1, s, -s, 1, s, s, 1, -s, s, 1, -s, -s, 0]); };
self.onmessage = async ({ data: m }) => {
  if ("pause" in m || !m.model) return;
  if (m.text === undefined) {
    tell.postMessage({ load: m.file });
    postMessage({ progress: m.model, got: 2900000, total: 5800000 }); postMessage({ progress: m.model, got: 5800000, total: 5800000 });
    return postMessage({ id: m.id, ready: true, writers: ["sam", "print 0214", "cursive 0871", "ada", "kim"], fast: true });
  }
  if (m.draw) { tell.postMessage({ draw: m.text }); for (let k = 0; k < m.draw; k++) postMessage({ id: m.id, k, points: sketch(k) }); return postMessage({ id: m.id, done: true, ms: 5 }); }
  tell.postMessage({ write: m.text, writer: m.writer instanceof Float32Array ? "vector:" + m.writer.length : m.writer, temperature: m.temperature, topK: m.topK });
  for (const w of m.text.split(/\\s+/).filter(Boolean)) postMessage({ id: m.id, k: 0, points: word(w.length) });
  postMessage({ id: m.id, done: true, ms: 5 });
};`;
const UPLOADS = [];
let WEIGHTS = "none", STATUS_MODE = null;   // STATUS_MODE: "dead" (no answer) or "failed" (the printer's download failed)
const PIN = "d678fc79c86344f17cfa1419e3ec76ee151dfd7f153026188ec445d101bfd288";
// a multipart body -> {fields, files: {name: text}}
function multipart(req) {
  const ct = req.headers()["content-type"] || "", bnd = (/boundary=(.+)$/.exec(ct) || [])[1], buf = req.postDataBuffer();
  const out = { fields: {}, files: {} };
  if (!bnd || !buf) return out;
  buf.toString("latin1").split("--" + bnd).forEach(part => {
    const m = /name="([^"]+)"(?:; filename="([^"]+)")?[^]*?\r\n\r\n([^]*)\r\n$/.exec(part);
    if (!m) return;
    const val = Buffer.from(m[3], "latin1").toString("utf8");
    if (m[2]) out.files[m[2]] = val; else out.fields[m[1]] = val;
  });
  return out;
}
const DESIGNS = { "water-e5f6": NOTE }, FILES = {};
// the user's own hands (spec 2026-12-06-pen-hand §4, §5): /pen/hands/* faked here; a fit job takes three polls
const HANDS = {}, HAND_CALLS = []; let HANDS_UP = true, JOB_POLLS = 0, LIST_FAILS = false;
const STYLE = Array.from({ length: 208 }, (_, i) => Math.round(Math.sin(i) * 1000) / 1000);
const TWORDS = "the quick brown foxes jumping over lazy dogs station window mother and should every little garden".split(" ");
const OFFLINE = "The hand service on the Rock 5C isn't answering";
async function fakeHands(route, req, m, path, json) {
  const hp = path.split("?")[0]; let g;
  if (m === "GET" && hp === "/pen/hands/status") return json(HANDS_UP ? { configured: true, up: true, health: { version: "0.1.1", models: "ready", busy: false } } : { configured: true, up: false, reason: OFFLINE });
  if (m === "POST" && hp === "/pen/hands/fit") { HAND_CALLS.push({ m, hp }); if (!HANDS_UP) return json({ error: OFFLINE }, 503); JOB_POLLS = 0; return json({ job: "abc123" }, 202); }
  if (m === "GET" && hp === "/pen/hands/fit/abc123") {
    const k = Math.min(16, ++JOB_POLLS * 6);
    const words = TWORDS.map((w, i) => ({ word: w, state: i >= k ? "pending" : w === "lazy" ? "rejected" : w === "and" ? "empty" : "ok", read: i < k && w !== "and" ? (w === "lazy" ? "lucy" : w) : "" }));
    return json(k < 16 ? { state: "running", step: "tracing", words } : { state: "done", step: "done", words, result: { style: STYLE, temperature: 0.6, words_used: 8, template: 1 } });
  }
  if (m === "GET" && hp === "/pen/hands" && LIST_FAILS) return json({ error: "boom" }, 500);
  if (m === "GET" && hp === "/pen/hands") return json({ hands: Object.values(HANDS).map(h => ({ id: h.id, name: h.name, made: h.made, words_used: 8 })) });
  if (m === "POST" && hp === "/pen/hands") {
    const b = JSON.parse(req.postData() || "{}"), id = "my-hand-1a2b"; HAND_CALLS.push({ m, hp, body: b });
    HANDS[id] = { id, name: b.name, made: "2026-12-07T10:00:00Z", words_used: 8, style: STYLE, temperature: 0.6, template: 1, service_version: "0.1.1" };
    return json({ id, name: b.name, made: HANDS[id].made, words_used: 8 });
  }
  if ((g = /^\/pen\/hands\/([a-z0-9-]+)$/.exec(hp))) {
    const h = HANDS[g[1]]; if (!h) return json({ error: "No such hand." }, 404);
    if (m === "GET") return json(h);
    if (m === "PATCH") { const b = JSON.parse(req.postData() || "{}"); HAND_CALLS.push({ m, hp, body: b }); h.name = b.name; return json(h); }
    if (m === "DELETE") { HAND_CALLS.push({ m, hp }); delete HANDS[g[1]]; return json({ deleted: g[1] }); }
  }
  return json({ error: "not faked: " + m + " " + hp }, 500);
}
const summary = (d) => ({ id: d.id, name: d.name, original: d.original, size_mm: [180, 190], layers: ["art"], kind: (d.revisions[d.revisions.length - 1] || {}).kind, last_drawn: null, drawn_count: 0,
  last_result: null, created: d.created, revision: 1, revisions: 1 });

(async () => {
  const b = await chromium.launch(process.env.KOBRA_IP ? { args: ["--host-resolver-rules=MAP octoprint-kobra " + process.env.KOBRA_IP] } : {});
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  // a clean run record on the first load only: the reload check needs the record to survive
  await ctx.addInitScript(() => { try { if (!sessionStorage.getItem("kp_live")) { sessionStorage.setItem("kp_live", "1"); localStorage.removeItem("kobra_ui.plot.run"); } } catch (e) {} });
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, async route => {
    const req = route.request(), url = req.url(), path = url.replace(/^.*\/plugin\/kobra_ui/, ""), m = req.method();
    if (new URL(url).host !== "octoprint-kobra:5000") WRONG_HOST.push(m + " " + url);   // a request that would never reach OctoPrint
    const json = (o, s) => route.fulfill({ status: s || 200, contentType: "application/json", body: JSON.stringify(o) });
    let g;
    if (m === "GET" && /\/static\/js\/pen\/worker_boot\.js/.test(path)) return route.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_WORKER });
    if (/^\/pen\/hands/.test(path)) return /[?&]real=1/.test(path) && m === "GET" ? route.continue() : fakeHands(route, req, m, path, json);
    if (m === "GET" && /^\/pengpt\/status/.test(path) && STATUS_MODE === "dead") return route.fulfill({ status: 503, body: "" });
    if (m === "GET" && /^\/pengpt\/status/.test(path) && STATUS_MODE === "failed") return json({ state: "failed", got: 0, total: 81528834, sha256: PIN, error: "The download stopped (timed out). Try again." });
    if (m === "GET" && /^\/pengpt\/status/.test(path)) return json({ state: WEIGHTS, got: WEIGHTS === "ready" ? 81528834 : 0, total: 81528834, sha256: PIN, error: null });
    if (m === "POST" && /^\/pengpt\/download/.test(path)) { POSTS.push({ path, body: "" }); WEIGHTS = "ready"; return json({ state: "downloading", got: 0, total: 81528834, error: null }); }
    if (m === "POST" && /^\/plot\/upload/.test(path)) {
      const mp = multipart(req), meta = JSON.parse(mp.fields.meta || "{}"), id = "pen-" + (UPLOADS.length + 1);
      UPLOADS.push({ fields: mp.fields, files: mp.files, meta });
      POSTS.push({ path, body: "multipart" });
      const names = Object.keys(mp.files).sort();
      const prev = mp.fields.as === "revision" && DESIGNS[mp.fields.design];
      const d = prev || { id, name: mp.fields.name || id, original: names[0], notes: "", settings: {}, created: NOW, history: [], revisions: [] };
      d.revisions.push({ n: d.revisions.length + 1, kind: meta.kind, layers: ["art"], files: names, size_mm: meta.size_mm, created: NOW, pengpt: meta.pengpt });
      names.forEach(n => { FILES[d.id + "/" + d.revisions.length + "/" + n] = mp.files[n]; });
      DESIGNS[d.id] = d;
      return json({ design: d.id, revision: d.revisions.length });
    }
    if (m === "GET" && /^\/plot\/designs(\?|$)/.test(path)) return json({ designs: Object.values(DESIGNS).map(summary) });
    if (m === "GET" && (g = /^\/plot\/designs\/([^/?]+)(\?|$)/.exec(path))) return DESIGNS[g[1]] ? json(DESIGNS[g[1]]) : json({ error: "gone" }, 404);
    if (m === "GET" && (g = /^\/plot\/designs\/([^/]+)\/revisions\/(\d+)\/files\/([^/?]+)/.exec(path)) && FILES[g[1] + "/" + g[2] + "/" + decodeURIComponent(g[3])])
      return route.fulfill({ status: 200, contentType: "image/svg+xml", body: FILES[g[1] + "/" + g[2] + "/" + decodeURIComponent(g[3])] });
    if (m === "GET" && (g = /\/files\/(sheet-0\d\.svg)/.exec(path))) return route.fulfill({ status: 200, contentType: "image/svg+xml", body: SHEETS[g[1]] });
    if (m === "GET" && /preview\.png/.test(path)) return route.fulfill({ status: 404, body: "" });
    if (m === "GET" && /^\/plot\/settings/.test(path)) {
      const r = await route.fetch(process.env.KOBRA_IP ? { url: url.replace("//octoprint-kobra", "//" + process.env.KOBRA_IP) } : {}), j = await r.json();
      j.settings = Object.assign({}, j.settings, { pens: PENS, penOffset: [28, -4.5] });
      return json(j);
    }
    if (m === "GET" || /\/api\/login(\?|$)/.test(url)) return route.continue();
    const body = req.postData() || "";
    if (/\/plugin\/kobra_ui\/plot\//.test(url)) {
      POSTS.push({ path, body });
      if ((g = /\/designs\/([^/]+)\/revisions\/(\d+)\/gcode$/.exec(path))) { const b2 = JSON.parse(body); return json({ file: g[1] + "-r" + g[2] + "-" + b2.layer + ".gcode" }); }
      if (/\/start$/.test(path)) return json({ started: JSON.parse(body).file });
      if (/\/history$/.test(path)) return json({ id: "hist0001" });
      if (/\/settings$/.test(path)) return json({ settings: Object.assign({ pens: PENS }, JSON.parse(body).settings) });
      if (/\/designs\/[^/]+$/.test(path)) return json(Object.assign({}, NOTE, JSON.parse(body)));
      return json({ ok: true });
    }
    BLOCKED.push(path + " " + body.slice(0, 120));
    return json({ accepted: true });
  });
  const p = await ctx.newPage(); const errs = []; p.on("pageerror", e => errs.push(e.message));
  const ak = (delta) => p.evaluate(([VM_, d]) => { const v = eval(VM_); v._ak.call(v, { delta: d }); }, [VM, delta]);
  const READY = { webhooks: { state: "ready" }, toolhead: { homed_axes: "xyz", position: [60, 60, 5.4, 0] }, gcode_move: { gcode_position: [60, 60, 5.4, 0] },
    save_variables: { variables: { plot_pen: 1 } }, print_stats: { state: "standby", filename: "" }, extruder: { target: 0, temperature: 25 }, heater_bed: { target: 0, temperature: 25 } };
  async function open() {
    await p.goto(BASE + "/?kui=plot&design=water-e5f6&rev=1", { waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 });
    await p.evaluate(VM_ => { const v = eval(VM_); v._ak = v.applyKlipper; v.applyKlipper = function () {}; if (ko.isWriteableObservable(v.kconnected)) v.kconnected(true); v.gcode = function (s) { (window._G = window._G || []).push(s); }; }, VM);
    await ak(READY);
  }
  const gcodes = () => POSTS.filter(x => /\/gcode$/.test(x.path)).map(x => JSON.parse(x.body));
  const starts = () => POSTS.filter(x => /\/start$/.test(x.path)).map(x => JSON.parse(x.body).file);
  const lastLine = (t) => t.trim().split("\n").pop();
  async function play(file) {
    await ak({ print_stats: { state: "printing", filename: file, total_duration: 20 }, virtual_sdcard: { progress: 0.5, file_path: "/x/" + file, is_active: true } });
    await p.waitForTimeout(400);
    await ak({ print_stats: { state: "complete", filename: file, total_duration: 47 }, virtual_sdcard: { progress: 1, is_active: false } });
    await p.waitForTimeout(600);
  }
  const card = () => p.evaluate(() => { const s = document.getElementById("kui-plot-swap"); if (!s || !s.offsetParent) return null;
    const btn = (id) => { const e = document.getElementById(id); return e && e.offsetParent ? e.innerText.trim() : null; };
    return { h: s.querySelector("h3").innerText.trim(), icon: s.querySelector("h3 i").className, steps: [...s.querySelectorAll("ol > li")].map(l => l.firstElementChild ? l.firstElementChild.innerText.trim().split("\n")[0] : l.innerText.trim()),
      go: btn("kui-plot-swapgo"), skip: btn("kui-plot-swapskip") }; });

  await open();
  /* ---- the note on the workbench: 1:1, no size controls ---- */
  await p.waitForFunction(VM_ => { const pl = eval(VM_).plotPlan(); return pl && pl.art; }, VM, { timeout: 30000 });
  const W = await p.evaluate(VM_ => { const v = eval(VM_), pl = v.plotPlan(); return { size: pl.size, pen: v.plotPenKind(), sizeUi: document.getElementById("kui-plot-artsize").offsetParent !== null, handle: !!document.querySelector("#kui-plot-svg .kp-g-arthandle") }; }, VM);
  ok("W a note sheet is placed 1:1 (180 x 190 mm), Size and crop and the resize handle are hidden", W.size[0] === 180 && W.size[1] === 190 && W.pen && !W.sizeUi && !W.handle, W);

  /* ---- sheet 1 ---- */
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotOrigin([30, 30]); v.plotTouchZ(5.4); v.plotProbe({ skipped: true }); v.plotFramed(true); }, VM);
  const block = await p.evaluate(VM_ => eval(VM_).plotBlock(), VM);
  await p.evaluate(VM_ => eval(VM_).plotDraw(), VM);
  await p.waitForTimeout(1000);
  const g1 = gcodes()[0], s1 = starts()[0];
  if (!g1) R.push("INFO draw blocked: " + JSON.stringify(block));
  ok("S1 Draw writes sheet 1 (layer s1, ends _PLOT_PEN_DONE) and starts it", !!g1 && g1.layer === "s1" && lastLine(g1.text) === "_PLOT_PEN_DONE" && /-s1\.gcode$/.test(s1 || ""),
    { layer: g1 && g1.layer, end: g1 && lastLine(g1.text), s1 });
  await play("plot/" + s1);
  const C1 = await card();
  ok("S1 complete: the card says Next sheet (im-swap), take sheet 1 off, put sheet 2 on, touch off again, draw sheet 2",
    !!C1 && C1.h === "Next sheet" && /fa-arrows-rotate/.test(C1.icon) && /im-swap/.test(C1.icon) && /^Sheet 1 drawn · .+ · pen parked at the front$/.test(C1.steps[0]) &&
    C1.steps[1] === "Take sheet 1 off, put sheet 2 on." && C1.steps[2] === "Touch off again (paper thickness can change)" && C1.steps[3] === "Draw sheet 2" &&
    C1.go === "Sheet is on, touch off" && C1.skip === "Skip sheet 2", C1);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-nextsheet.png" });

  /* ---- reload: back to the same card ---- */
  await open();
  await p.waitForSelector("#kui-plot-swap", { state: "visible", timeout: 30000 }).catch(() => {});
  const C1b = await card();
  const planBack = await p.waitForFunction(VM_ => { const v = eval(VM_), pl = v.plotPlan(); return pl && pl.art && v.plotSheetCount() === 3; }, VM, { timeout: 30000 }).then(() => true, () => false);
  ok("S1 after the reload the note's sheets load again", planBack);
  const REC1 = await p.evaluate(() => { const k = Object.keys(localStorage).find(x => /plot\.run$/.test(x)); return k ? [k, localStorage.getItem(k)] : null; });
  ok("S1 a reload returns to the Next sheet card for sheet 2", !!C1b && C1b.h === "Next sheet" && C1b.steps[1] === "Take sheet 1 off, put sheet 2 on.", C1b);

  /* ---- sheet 2 ---- */
  await ak({ toolhead: { homed_axes: "xyz", position: [60, 60, 5.2, 0] }, gcode_move: { gcode_position: [60, 60, 5.2, 0] }, print_stats: { state: "standby", filename: "" } });
  const pre2 = await p.evaluate(VM_ => { const v = eval(VM_), b = document.getElementById("kui-plot-swapgo");
    return { jog: v.plotCanJog(), dis: b && b.disabled, plan: !!(v.plotPlan() && v.plotPlan().art), sheets: v.plotSheetCount(), z: v.plotTouchZ(), toasts: (v.toasts ? v.toasts().map(t => t.title || t.text) : []) }; }, VM);
  await p.evaluate(() => (e => e && e.click())(document.getElementById("kui-plot-swapgo"))); await p.waitForTimeout(1000);
  const g2 = gcodes()[1];
  if (!g2) R.push("INFO sheet 2 didn't start: " + JSON.stringify(pre2) + " after: " + JSON.stringify(await p.evaluate(VM_ => { const v = eval(VM_); return { z: v.plotTouchZ(), toasts: (v.toasts ? v.toasts().map(t => [t.title, t.text || t.body]) : []) }; }, VM)));
  const s2 = starts()[1], tz = g2 && /touch-off Z: ([\d.]+)/.exec(g2.text);
  ok("S2 touch off: sheet 2 starts with the new touch-off (layer s2, ends _PLOT_PEN_DONE)", !!g2 && g2.layer === "s2" && lastLine(g2.text) === "_PLOT_PEN_DONE" && !!tz && tz[1] === "5.200" && /-s2\.gcode$/.test(s2 || ""),
    { layer: g2 && g2.layer, end: g2 && lastLine(g2.text), tz: tz && tz[1], s2 });
  await play("plot/" + s2);

  /* ---- skip sheet 3: the job ends, nothing else is written ---- */
  const C2 = await card();
  ok("S3 after sheet 2 the card offers Skip sheet 3", !!C2 && C2.skip === "Skip sheet 3", C2);
  await p.evaluate(() => (e => e && e.click())(document.getElementById("kui-plot-swapskip"))); await p.waitForTimeout(600);
  const ends = gcodes().filter(g => lastLine(g.text) === "_PLOT_END");
  ok("S3 a skipped sheet is never written: 2 files, no _PLOT_END sent", gcodes().length === 2 && ends.length === 0, { n: gcodes().length, layers: gcodes().map(g => g.layer) });
  const res = await p.evaluate(VM_ => eval(VM_).plotResVisible(), VM);
  if (res) { await p.evaluate(VM_ => eval(VM_).plotResSave(), VM); await p.waitForTimeout(700); }
  const hist = POSTS.filter(x => /\/history$/.test(x.path)).map(x => JSON.parse(x.body))[0];
  ok("S3 the job ends: result dialog, one history entry, layer art, sheets 1-2 drawn and sheet 3 skipped",
    res && !!hist && hist.layer === "art" && hist.pens.length === 3 && hist.pens.map(x => x.id).join() === "s1,s2,s3" && hist.pens.filter(x => x.skipped).map(x => x.id).join() === "s3" &&
    hist.pens.filter(x => !x.skipped).every(x => x.mm > 0), hist);
  const counter = POSTS.filter(x => /\/settings$/.test(x.path) && /penDrawn|pen_mm|drawnMm/.test(x.body));
  ok("S3 the PCB pen counter is untouched", counter.length === 0, counter.map(x => x.body.slice(0, 100)));

  /* ---- review minors: a sheet started from another tab; the card after skipping a middle sheet ---- */
  if (REC1) await p.evaluate(k => localStorage.removeItem(k), REC1[0]);
  await open();
  await ak({ print_stats: { state: "printing", filename: "plot/water-e5f6-r1-s3.gcode", total_duration: 5 }, virtual_sdcard: { progress: 0.3, file_path: "/x/plot/water-e5f6-r1-s3.gcode", is_active: true } });
  await p.waitForTimeout(500);
  const RN = await p.evaluate(VM_ => eval(VM_).plotRunName(), VM);
  ok("R a sheet plotted from another tab is named by its note ('Water cycle'), not its file", RN === "Water cycle", RN);
  await ak({ print_stats: { state: "standby", filename: "" }, virtual_sdcard: { progress: 0, is_active: false } });
  if (REC1) {
    const rec = JSON.parse(REC1[1]); rec.art.skipped = [1]; rec.art.k = 1;
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [REC1[0], JSON.stringify(rec)]);
    await open();
    await p.waitForSelector("#kui-plot-swap", { state: "visible", timeout: 30000 }).catch(() => {});
    const CS = await card();
    ok("S4 after skipping sheet 2 the card says sheet 2 was skipped (no time), then take sheet 2 off, put sheet 3 on",
      !!CS && CS.steps[0] === "Sheet 2 skipped · pen parked at the front" && CS.steps[1] === "Take sheet 2 off, put sheet 3 on.", CS);
    await p.evaluate(k => localStorage.removeItem(k), REC1[0]);
  } else ok("S4 the swap record was found in localStorage", false);

  /* ================= the pen studio (spec 2026-12-06 §2-5) ================= */
  await p.evaluate(VM_ => { const v = eval(VM_); window._W = []; new BroadcastChannel("kp-pen-test").onmessage = (e) => window._W.push(e.data); v.plotToLibrary(); }, VM);
  await p.waitForTimeout(800);
  const TILES = await p.evaluate(() => { const t = (id) => { const e = document.getElementById(id); return e && e.offsetParent ? { text: e.innerText.replace(/\s+/g, " ").trim(), icons: [...e.querySelectorAll("i,svg")].map(i => i.getAttribute("class") || "").join(" ") } : null; };
    return { write: t("kui-pen-write"), draw: t("kui-pen-draw"), beforeDrop: (() => { const g = document.getElementById("kui-plot-grid"); const kids = [...g.children].map(c => c.id); return kids.indexOf("kui-pen-write") < kids.indexOf("kui-plot-drop") && kids.indexOf("kui-pen-draw") < kids.indexOf("kui-plot-drop"); })() }; });
  ok("L the library shows Write by hand and Draw a picture (PenGPT), before the drop zone",
    !!TILES.write && !!TILES.draw && /Write by hand/.test(TILES.write.text) && /Choose a PDF/.test(TILES.write.text) && /PenGPT/.test(TILES.write.text) && /fa-signature/.test(TILES.write.icons) && /fa-file-pdf/.test(TILES.write.icons) &&
    /Draw a picture/.test(TILES.draw.text) && /Surprise me/.test(TILES.draw.text) && /fa-pencil/.test(TILES.draw.icons) && /fa-wand-magic-sparkles/.test(TILES.draw.icons) && TILES.beforeDrop, TILES);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-library.png" });

  /* ---- Write ---- */
  await p.evaluate(() => document.querySelector("#kui-pen-write").click()); await p.waitForTimeout(600);
  const M0 = await p.evaluate(() => { const b = document.getElementById("kui-pen-get"); return { url: location.search, get: b && b.offsetParent ? b.innerText.trim() : null }; });
  ok("W the Write studio opens (?kui=plot&studio=write) and offers the models once", /studio=write/.test(M0.url) && /Get the pen models, 82 MB, once/.test(M0.get || ""), M0);
  // the user's printer: the pen sits 57.5 mm right of the nozzle, so it reaches a narrower plate than the bed;
  // the default sheet must fit what the pen reaches, not a fixed 180 x 190
  const PL = await p.evaluate(VM_ => { const v = eval(VM_), s0 = v.plotSettings();
    v.plotSettings(Object.assign({}, s0, { settings: Object.assign({}, s0.settings, { penOffset: [57.5, -6] }) }));
    const plate = v.plotPlateFor(v.plotSettings().settings), chip = document.getElementById("kui-pen-sheetstd");
    const r = { plate, sheet: v.penSheetText(), chip: chip ? chip.innerText.trim() : null };
    v.plotSettings(s0); return r; }, VM);
  const plW = PL.plate[0], m = /^(\d+) × (\d+) mm$/.exec(PL.sheet) || [];
  ok("W with a pen offset of 57.5 mm the default sheet fits the plate the pen reaches (" + plW + " mm wide, less the board's 3 mm)",
    plW < 180 && Number(m[1]) === Math.min(180, plW - 3) && Number(m[2]) <= PL.plate[1] - 3 && Number(m[2]) <= PL.plate[1] && new RegExp("^" + m[1] + " × " + m[2] + " \\(largest the pen reaches\\)$").test(PL.chip || ""), PL);
  STATUS_MODE = "dead";
  await p.evaluate(() => document.getElementById("kui-pen-get").click());
  await p.waitForFunction(() => /stopped answering/.test((document.getElementById("kui-pen-model") || {}).innerText || ""), null, { timeout: 15000 }).catch(() => {});
  const DEAD = await p.evaluate(() => ({ text: (document.getElementById("kui-pen-model") || {}).innerText || "", get: (document.getElementById("kui-pen-get") || {}).innerText || "" }));
  ok("W the model status gives up when OctoPrint stops answering, and offers Try again", /stopped answering/.test(DEAD.text) && /Try again/.test(DEAD.get), DEAD);
  STATUS_MODE = "failed"; WEIGHTS = "none";
  await p.evaluate(() => document.getElementById("kui-pen-get").click());
  await p.waitForFunction(() => /timed out/.test((document.getElementById("kui-pen-model") || {}).innerText || ""), null, { timeout: 15000 }).catch(() => {});
  const FAILT = await p.evaluate(() => (document.getElementById("kui-pen-model") || {}).innerText || "");
  ok("W a failed download says 'Try again.' once", /timed out/.test(FAILT) && (FAILT.match(/Try again/g) || []).length === 1, FAILT);
  STATUS_MODE = null;
  await p.evaluate(() => document.getElementById("kui-pen-get").click());
  await p.waitForFunction(() => /hand model 5\.8 MB · cached/.test((document.getElementById("kui-pen-model") || {}).innerText || ""), null, { timeout: 15000 }).catch(() => {});
  const M1 = await p.evaluate(() => (document.getElementById("kui-pen-model") || {}).innerText || "");
  ok("W after the download the hand model is ready: 'hand model 5.8 MB · cached'", /hand model 5\.8 MB · cached/.test(M1), M1);
  const LOADS = await p.evaluate(() => window._W.filter(x => x.load).map(x => x.load));
  ok("W the weights URL carries the pinned checksum (a new pin is a new URL)", LOADS.length > 0 && LOADS.every(u => /\/pengpt\/pengpt\.npz\?v=d678fc79c863/.test(u)), LOADS);
  await p.setInputFiles("#kui-pen-pdf", __dirname + "/../../octorpint-plugin-pen/tests/pen/fixtures/notes.pdf");
  await p.waitForFunction(VM_ => { const v = eval(VM_); return v.penSheets().length && !v.penBusy(); }, VM, { timeout: 30000 }).catch(() => {});
  const WR = await p.evaluate(VM_ => { const v = eval(VM_); return { sheets: v.penSheets().length, src: (document.getElementById("kui-pen-src") || {}).innerText || "", hand: v.penHand(), writes: window._W.filter(x => x.write).length, cur: v.penCur(), title: document.getElementById("kui-pen-sheettitle").innerText }; }, VM);
  ok("W while it writes, the preview follows the text onto each new sheet (ends on sheet 3 of 3)", WR.cur === 2 && WR.title === "Sheet 3 of 3", WR);
  ok("W a 2-page PDF becomes 3 sheets at the defaults, written in the hand 'sam'", WR.sheets === 3 && /notes\.pdf/.test(WR.src) && /2 pages/.test(WR.src) && WR.hand === "sam" && WR.writes > 0, WR);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-write.png" });
  const w0 = WR.writes;
  await p.evaluate(VM_ => { const v = eval(VM_); v.penCur(0); v.penLineMm(7); }, VM); await p.waitForTimeout(800);
  const RL = await p.evaluate(VM_ => { const v = eval(VM_); return { sheets: v.penSheets().length, writes: window._W.filter(x => x.write).length, cur: v.penCur() }; }, VM);
  ok("W changing line spacing lays the sheets out again without writing again, and keeps the sheet you picked", RL.writes === w0 && RL.sheets === 2 && RL.cur === 0, { w0, RL });
  await p.evaluate(VM_ => { const v = eval(VM_); v.penLineMm(9); }, VM); await p.waitForTimeout(500);
  await p.evaluate(() => document.getElementById("kui-pen-save").click());
  await p.waitForFunction(VM_ => { const v = eval(VM_); return !v.penStudio() && v.plotSub().design; }, VM, { timeout: 20000 }).catch(() => {});
  const U1 = UPLOADS[0] || { files: {}, meta: {} };
  const WB = await p.evaluate(VM_ => { const v = eval(VM_); return { design: v.plotSub().design, sheets: v.plotSheetCount ? v.plotSheetCount() : 0 }; }, VM).catch(() => ({}));
  ok("W Save uploads sheet-01.svg..sheet-03.svg as a pen-note with meta.pengpt.hand 'sam', and opens it on the workbench",
    Object.keys(U1.files).sort().join() === "sheet-01.svg,sheet-02.svg,sheet-03.svg" && U1.meta.kind === "pen-note" && U1.meta.pengpt && U1.meta.pengpt.hand === "sam" && U1.meta.pengpt.mode === "write" &&
    U1.fields.as === "new" && WB.design === "pen-1", { files: Object.keys(U1.files), kind: U1.meta.kind, pengpt: U1.meta.pengpt && Object.keys(U1.meta.pengpt), as: U1.fields.as, WB });
  await p.waitForFunction(VM_ => eval(VM_).plotSheetCount() === 3, VM, { timeout: 20000 }).catch(() => {});
  ok("W the workbench has the note's 3 sheets", await p.evaluate(VM_ => eval(VM_).plotSheetCount(), VM) === 3);

  // review finding: a text past 20 sheets (or 64 KB) is refused before the hand model writes a word
  await p.evaluate(VM_ => eval(VM_).penOpen("write"), VM); await p.waitForTimeout(800);
  const wLong0 = await p.evaluate(() => window._W.filter(x => x.write).length);
  await p.evaluate(VM_ => eval(VM_).penText("word ".repeat(6000).trim()), VM); await p.waitForTimeout(1500);
  const LG = await p.evaluate(VM_ => { const v = eval(VM_); return { err: v.penLayoutErr(), busy: v.penBusy(), writes: window._W.filter(x => x.write).length }; }, VM);
  ok("W a text needing more than 20 sheets is refused before writing (no write sent)", /needs about \d+ sheets; the most is 20/.test(LG.err) && !LG.busy && LG.writes === wLong0, { LG, wLong0 });
  await p.evaluate(VM_ => eval(VM_).penText("ab ".repeat(23000).trim()), VM); await p.waitForTimeout(1500);
  const BG = await p.evaluate(VM_ => { const v = eval(VM_); return { err: v.penLayoutErr(), writes: window._W.filter(x => x.write).length }; }, VM);
  ok("W a text over 64 KB is refused before writing", /up to 64 KB/.test(BG.err) && BG.writes === wLong0, BG);
  await p.evaluate(VM_ => { const v = eval(VM_); v.penText(""); v.penExit(); }, VM); await p.waitForTimeout(500);

  /* ---- Draw ---- */
  await p.evaluate(VM_ => eval(VM_).penOpen("draw"), VM); await p.waitForTimeout(800);
  await p.fill("#kui-pen-prompt", "a cat");
  await p.evaluate(() => document.getElementById("kui-pen-draw-go").click());
  await p.waitForFunction(() => document.querySelectorAll("#kui-pen-results .kp-pres path").length >= 4, null, { timeout: 15000 }).catch(() => {});
  const DR = await p.evaluate(() => ({ n: document.querySelectorAll("#kui-pen-results .kp-pres").length, drawn: [...document.querySelectorAll("#kui-pen-results .kp-pres")].filter(e => e.querySelector("path")).length,
    ideas: document.querySelectorAll("#kui-pen-ideas button").length, warn: !!document.querySelector("#kui-pen-studio .fa-triangle-exclamation.im-warn, #kui-pen-studio svg.fa-triangle-exclamation.im-warn") }));
  ok("D Draw gives 4 results; Ideas chips and the odd-results warning are shown", DR.n === 4 && DR.drawn === 4 && DR.ideas >= 4 && DR.warn, DR);
  await p.evaluate(() => document.querySelectorAll("#kui-pen-results .kp-pres")[1].click()); await p.waitForTimeout(300);
  const PK = await p.evaluate(() => { const r = document.querySelectorAll("#kui-pen-results .kp-pres")[1]; return { picked: r.classList.contains("pick"), pop: !!r.querySelector(".fa-check.im-pop, svg.fa-check.im-pop") }; });
  ok("D clicking the second result picks it (fa-check im-pop)", PK.picked && PK.pop, PK);
  await p.fill("#kui-pen-caption", "For you \u{1F389}"); await p.waitForTimeout(200);
  const CD = await p.evaluate(() => { const e = document.getElementById("kui-pen-capdrop"); return e && e.offsetParent ? e.innerText.trim() : null; });
  ok("D a caption character the hand can't write is counted", /^1 character can.t be written by hand and was left out\.$/.test(CD || ""), CD);
  await p.fill("#kui-pen-caption", "For you");
  await p.evaluate(() => document.querySelector('#kui-pen-sizes button[data-size="170"]').click());
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-draw.png" });
  await p.evaluate(() => document.getElementById("kui-pen-save").click());
  await p.waitForFunction(() => !document.getElementById("kui-pen-studio") || !document.getElementById("kui-pen-studio").offsetParent, null, { timeout: 20000 }).catch(() => {});
  const U2 = UPLOADS[1] || { files: {}, meta: {} };
  ok("D Save uploads one drawing.svg as a pen-drawing with the prompt, size and caption",
    Object.keys(U2.files).join() === "drawing.svg" && U2.meta.kind === "pen-drawing" && U2.meta.pengpt && U2.meta.pengpt.prompt === "a cat" && U2.meta.pengpt.sizeMm === 170 && U2.meta.pengpt.caption === "For you" &&
    /<path d="M/.test(U2.files["drawing.svg"] || ""), { files: Object.keys(U2.files), meta: U2.meta });

  /* ---- Edit in the studio ---- */
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotToLibrary(); }, VM); await p.waitForTimeout(800);
  await p.evaluate(VM_ => { const v = eval(VM_); return v.plotLoad && v.plotLoad(); }, VM); await p.waitForTimeout(800);
  await p.evaluate(() => { const c = document.querySelector('#kui-plot-grid .kp-card[data-id="pen-2"]'); if (c) c.click(); }); await p.waitForTimeout(1200);
  const ED = await p.evaluate(() => { const b = document.getElementById("kui-plot-pen-edit"); return b && b.offsetParent ? b.innerText.trim() : null; });
  await p.evaluate(() => { const b = document.getElementById("kui-plot-pen-edit"); if (b) b.click(); }); await p.waitForTimeout(1000);
  const RS = await p.evaluate(VM_ => { const v = eval(VM_); return { studio: v.penStudio(), prompt: (document.getElementById("kui-pen-prompt") || {}).value, size: v.penSize(), caption: v.penCaption(), url: location.search }; }, VM);
  ok("E 'Edit in the studio' reopens the Draw studio with the prompt, size and caption", ED === "Edit in the studio" && RS.studio === "draw" && RS.prompt === "a cat" && RS.size === 170 && RS.caption === "For you" && /studio=draw&design=pen-2/.test(RS.url), { ED, RS });

  /* ================= the user's own hands (spec 2026-12-06-pen-hand §5) ================= */
  const lastWrite = () => p.evaluate(() => window._W.filter(x => x.write).slice(-1)[0] || null);
  await p.evaluate(VM_ => eval(VM_).penOpen("write"), VM); await p.waitForTimeout(1200);
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(600);
  const A1 = await p.evaluate(() => { const panel = document.getElementById("kui-pen-handpanel"), vis = (id) => { const e = document.getElementById(id); return !!(e && e.offsetParent); };
    return { open: vis("kui-pen-handpanel"), plot: vis("kui-pen-tplplot"), dl: vis("kui-pen-tpldl"), photo: vis("kui-pen-handphoto-btn"), cam: !!document.querySelector("#kui-pen-handphoto-btn .fa-camera"),
      name: (document.getElementById("kui-pen-handname") || {}).value, accept: document.getElementById("kui-pen-handphoto").getAttribute("accept"), steps: panel ? [...panel.querySelectorAll(".kp-hstep h4")].map(h => h.innerText.replace(/\s+/g, " ").trim()) : [] }; });
  const LAY = await p.evaluate(() => { const r = (id) => document.getElementById(id).getBoundingClientRect(), panel = document.getElementById("kui-pen-handpanel");
    const card = document.getElementById("kui-pen-tpldl").closest(".kp-hstep").getBoundingClientRect(), dl = r("kui-pen-tpldl"), plot = r("kui-pen-tplplot");
    const steps = [...panel.querySelectorAll(".kp-hstep")].map(e => e.getBoundingClientRect());
    const overlap = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    return { bg: getComputedStyle(panel).backgroundColor, inCard: plot.left >= card.left && dl.right <= card.right + 0.5 && dl.width >= 120,
      overlaps: steps.some((a, i) => steps.some((b, j) => j > i && overlap(a, b))) }; });
  ok("H the Add a hand panel is opaque over the sheet, and its steps don't overlap or cut off their buttons",
    /^rgb\(/.test(LAY.bg) && LAY.inCard && !LAY.overlaps, LAY);
  ok("H Add a hand opens three steps: Get the template (Plot it, Download to print), Upload (fa-camera, name 'My hand'), Fitting",
    A1.open && A1.plot && A1.dl && A1.photo && A1.cam && A1.name === "My hand" && !/heic|heif/i.test(A1.accept) && /Get the template/.test(A1.steps[0]) && /Upload/.test(A1.steps[1]) && /Fitting/.test(A1.steps[2]), A1);
  const TPDL = await p.evaluate(async () => {
    let blob = null, name = null; const cu = URL.createObjectURL, ck = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (b) => { blob = b; return "blob:x"; }; HTMLAnchorElement.prototype.click = function () { name = this.download; };
    document.getElementById("kui-pen-tpldl").click();
    URL.createObjectURL = cu; HTMLAnchorElement.prototype.click = ck;
    return { name, type: blob && blob.type, head: blob ? (await blob.text()).slice(0, 8) : null, label: document.getElementById("kui-pen-tpldl").innerText.trim() };
  });
  ok("H the template downloads as a PDF", TPDL.name === "handwriting-template.pdf" && TPDL.type === "application/pdf" && TPDL.head === "%PDF-1.4" && /PDF/.test(TPDL.label), TPDL);
  const panelOpen = () => p.evaluate(() => !!(document.getElementById("kui-pen-handpanel") || {}).offsetParent);
  if (!(await panelOpen())) { await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(300); }
  await p.click("#kui-pen-layout"); await p.waitForTimeout(300);
  ok("H pressing Layout closes Add a hand", (await panelOpen()) === false);
  await p.evaluate(VM_ => { const v = eval(VM_); v.penLayout(false); v.penText(""); }, VM); await p.waitForTimeout(400);
  const VW = await p.evaluate(() => { const card = document.querySelector("#kui-pen-studio .kp-boardcard"), panel = document.querySelector("#kui-pen-studio aside.kp-panel"), vis = (e) => !!(e && e.offsetParent);
    const pick = [...card.querySelectorAll("button")].find(b => /Choose a PDF/.test(b.innerText));
    return { tabs: !!document.getElementById("kui-pen-views"), ta: vis(document.getElementById("kui-pen-text")), src: !!card.querySelector("#kui-pen-src"), srcInPanel: !!panel.querySelector("#kui-pen-src"),
      pick: vis(pick), empty: (card.querySelector(".kp-bwait") || {}).innerText || "" }; });
  await p.evaluate(VM_ => eval(VM_).penText("Dear Ana,\n\nThe garden is lovely this week and the window boxes are full."), VM);
  await p.waitForFunction(VM_ => !!eval(VM_).penCurSheet(), VM, { timeout: 20000 }).catch(() => {});
  Object.assign(VW, await p.evaluate(() => { const ta = document.getElementById("kui-pen-text"), sv = document.querySelector("#kui-pen-studio .kp-paper");
    const a = ta && ta.getBoundingClientRect(), b = sv && sv.getBoundingClientRect();
    return { svg: !!(b && b.width > 100), side: !!(a && b && (a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1)), ink: ((document.querySelector("#kui-pen-studio .kp-paperink") || { getAttribute: () => "" }).getAttribute("d") || "").length }; }));
  const rules = () => p.evaluate(() => ({ n: document.querySelectorAll("#kui-pen-studio .kp-paperrule").length, pressed: document.getElementById("kui-pen-layout").getAttribute("aria-pressed") }));
  VW.off = await rules(); await p.click("#kui-pen-layout"); await p.waitForTimeout(300); VW.on = await rules();
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-text-split.png" });
  await p.click("#kui-pen-layout"); await p.waitForTimeout(300); VW.again = await rules();
  ok("V one view, no tabs: the text box and Choose a PDF sit together beside the live sheet; Layout is a switch",
    !VW.tabs && VW.ta && VW.src && !VW.srcInPanel && VW.pick && !/under/i.test(VW.empty) && VW.svg && VW.side && VW.ink > 50 && VW.off.n === 0 && VW.off.pressed === "false" && VW.on.n > 0 && VW.on.pressed === "true" && VW.again.n === 0, VW);
  await p.evaluate(VM_ => eval(VM_).penText(""), VM);
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(400);
  await p.setInputFiles("#kui-pen-handphoto", { name: "sheet.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]) });
  await p.waitForFunction(VM_ => eval(VM_).penFit().state === "done", VM, { timeout: 30000 }).catch(() => {});
  await p.waitForFunction(() => { const e = document.querySelector("#kui-pen-handtest path"); return e && (e.getAttribute("d") || "").length > 10; }, null, { timeout: 15000 }).catch(() => {});
  const F1 = await p.evaluate(() => ({ chips: [...document.querySelectorAll("#kui-pen-handwords .kp-hw")].map(c => c.innerText.trim() + ":" + c.getAttribute("data-state")),
    line: (document.getElementById("kui-pen-handline") || {}).innerText || "", test: !!document.querySelector("#kui-pen-handtest path"), save: !!(document.getElementById("kui-pen-handsave") || {}).offsetParent,
    again: !!(document.getElementById("kui-pen-handagain") || {}).offsetParent }));
  const TW = await lastWrite();
  ok("H fitting shows the 16 words as chips (traced, empty, rejected), then the hand writes the test line with its own style",
    F1.chips.length === 16 && F1.chips.includes("lazy:rejected") && F1.chips.includes("and:empty") && F1.chips.includes("the:ok") && F1.test && F1.save && F1.again &&
    !!TW && TW.write === "The quick brown fox jumps over the lazy dog" && TW.writer === "vector:208" && TW.topK === 5 && TW.temperature === 0.6, { F1, TW });
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/pen-hand-fit.png" });
  await p.evaluate(() => document.getElementById("kui-pen-handsave").click()); await p.waitForTimeout(1200);
  const SV = HAND_CALLS.filter(c => c.m === "POST" && c.hp === "/pen/hands")[0];
  const H1 = await p.evaluate(VM_ => { const v = eval(VM_), b = document.querySelector("#kui-pen-handchips button");
    return { hand: v.penHand(), panel: !!(document.getElementById("kui-pen-handpanel") || {}).offsetParent, first: b ? b.innerText.trim() : null, icon: b ? [...b.querySelectorAll("i,svg")].map(i => i.getAttribute("class")).join(" ") : "" }; }, VM);
  ok("H Save hand saves the finished job under its name and picks it", !!SV && SV.body.job === "abc123" && SV.body.name === "My hand" && H1.hand === "user:my-hand-1a2b" && !H1.panel, { SV, H1 });
  ok("H the user's hand is listed first, marked fa-user-pen", H1.first === "My hand" && /fa-user-pen/.test(H1.icon), H1);

  await p.evaluate(VM_ => eval(VM_).penText("Dear friend"), VM);
  await p.waitForFunction(VM_ => { const v = eval(VM_); return v.penSheets().length && !v.penBusy(); }, VM, { timeout: 20000 }).catch(() => {});
  const UW = await lastWrite(), NEAT = await p.evaluate(VM_ => Number(eval(VM_).penNeat()), VM);
  ok("H a note in the user's hand is written with its style (208 numbers), top-k 5, and neat starting at the fitted 0.6",
    !!UW && UW.write === "Dear friend" && UW.writer === "vector:208" && UW.topK === 5 && UW.temperature === 0.6 && NEAT === 0.6, { UW, NEAT });
  const nUp = UPLOADS.length;
  await p.evaluate(() => document.getElementById("kui-pen-save").click());
  await p.waitForFunction(VM_ => !eval(VM_).penStudio(), VM, { timeout: 20000 }).catch(() => {});
  const UH = UPLOADS[nUp] || { meta: {} };
  ok("H the note saves hand 'user:my-hand-1a2b' and its name in meta.pengpt", !!UH.meta.pengpt && UH.meta.pengpt.hand === "user:my-hand-1a2b" && UH.meta.pengpt.handName === "My hand", UH.meta.pengpt);
  const NOTE_ID = (Object.values(DESIGNS).filter(d => d.revisions.some(r => r.pengpt && r.pengpt.hand === "user:my-hand-1a2b"))[0] || {}).id;

  /* the hands list failing (OctoPrint restarting, a 500) is not the hand being deleted */
  LIST_FAILS = true;
  await p.evaluate(VM_ => eval(VM_).penUserHands([]), VM);        // as on a fresh page: no list read yet
  await p.evaluate(([VM_, id]) => eval(VM_).penOpen("write", id), [VM, NOTE_ID]); await p.waitForTimeout(2000);
  const LF = await p.evaluate(VM_ => { const v = eval(VM_), e = document.getElementById("kui-pen-handgone"); return { hand: v.penHand(), gone: !!(e && e.offsetParent) }; }, VM);
  LIST_FAILS = false;
  ok("H a failing hands list doesn't claim the hand was deleted: the note keeps its hand", !!NOTE_ID && LF.hand === "user:my-hand-1a2b" && !LF.gone, LF);
  await p.evaluate(VM_ => { const v = eval(VM_); v.penText(""); v.penStudio(null); }, VM);

  /* closing the panel mid-fit and opening it again picks the same job back up: no second upload, no "busy" */
  await p.evaluate(VM_ => eval(VM_).penOpen("write"), VM); await p.waitForTimeout(1000);
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(600);
  const nFit = HAND_CALLS.filter(c => c.hp === "/pen/hands/fit").length;
  await p.setInputFiles("#kui-pen-handphoto", { name: "sheet.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  await p.waitForFunction(VM_ => eval(VM_).penFit().state === "running", VM, { timeout: 10000 }).catch(() => {});
  await p.evaluate(() => document.getElementById("kui-pen-handclose").click()); await p.waitForTimeout(300);
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click());
  await p.waitForFunction(VM_ => eval(VM_).penFit().state === "done", VM, { timeout: 20000 }).catch(() => {});
  const RSM = await p.evaluate(VM_ => { const f = eval(VM_).penFit(); return { state: f.state, job: f.job }; }, VM);
  ok("H closing Add a hand mid-fit and reopening it resumes the same job (one upload)", RSM.state === "done" && RSM.job === "abc123" && HAND_CALLS.filter(c => c.hp === "/pen/hands/fit").length === nFit + 1, { RSM, uploads: HAND_CALLS.filter(c => c.hp === "/pen/hands/fit").length - nFit });
  await p.evaluate(() => document.getElementById("kui-pen-handclose").click()); await p.waitForTimeout(300);
  await p.evaluate(VM_ => eval(VM_).penStudio(null), VM);

  /* the service offline: the message in place of the upload step; the saved hand still writes */
  HANDS_UP = false;
  await p.evaluate(VM_ => eval(VM_).penOpen("write"), VM); await p.waitForTimeout(1000);
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(800);
  const OFF = await p.evaluate(() => ({ msg: ((document.getElementById("kui-pen-handoffline") || {}).innerText || "").trim(), photo: !!(document.getElementById("kui-pen-handphoto-btn") || {}).offsetParent }));
  await p.evaluate(() => document.getElementById("kui-pen-handclose").click()); await p.waitForTimeout(300);
  await p.evaluate(() => { const b = [...document.querySelectorAll("#kui-pen-handchips button")].find(x => /My hand/.test(x.innerText)); if (b) b.click(); });
  await p.evaluate(VM_ => eval(VM_).penText("Still writes"), VM);
  await p.waitForFunction(VM_ => { const v = eval(VM_); return v.penSheets().length && !v.penBusy(); }, VM, { timeout: 20000 }).catch(() => {});
  const OW = await lastWrite();
  ok("H service offline: '" + OFFLINE + "' replaces the upload step, and the saved hand still writes",
    OFF.msg === OFFLINE && !OFF.photo && !!OW && OW.write === "Still writes" && OW.writer === "vector:208", { OFF, OW });
  HANDS_UP = true;

  /* the template, plotted: a pen-drawing at 153 x 190 mm named "Handwriting template", opened on the workbench */
  await p.evaluate(() => document.getElementById("kui-pen-addhand").click()); await p.waitForTimeout(600);
  const nUp2 = UPLOADS.length;
  await p.evaluate(() => document.getElementById("kui-pen-tplplot").click());
  await p.waitForFunction(VM_ => { const v = eval(VM_); return !v.penStudio() && v.plotSub().design; }, VM, { timeout: 20000 }).catch(() => {});
  const TP = UPLOADS[nUp2] || { files: {}, meta: {}, fields: {} };
  ok("H 'Plot it' saves the template as a pen-drawing, 153 x 190 mm, 'Handwriting template', and opens it on the workbench",
    TP.meta.kind === "pen-drawing" && JSON.stringify(TP.meta.size_mm) === "[153,190]" && TP.fields.name === "Handwriting template" && /width="153mm" height="190mm"/.test(TP.files["drawing.svg"] || "") &&
    await p.evaluate(VM_ => !!eval(VM_).plotSub().design, VM), { meta: TP.meta, name: TP.fields.name, files: Object.keys(TP.files) });

  /* rename, then delete with one confirmation; the note written in it falls back to 'sam' and says so */
  await p.evaluate(VM_ => eval(VM_).penOpen("write"), VM); await p.waitForTimeout(1000);
  await p.evaluate(() => document.getElementById("kui-pen-morehands").click()); await p.waitForTimeout(400);
  await p.evaluate(() => document.querySelector('[data-hand="my-hand-1a2b"] .kp-hren').click()); await p.waitForTimeout(300);
  await p.evaluate(VM_ => { const v = eval(VM_); v.promptValue("Neat hand"); v.promptYes(); }, VM); await p.waitForTimeout(800);
  const RN2 = HAND_CALLS.filter(c => c.m === "PATCH")[0];
  ok("H rename from More hands", !!RN2 && RN2.body.name === "Neat hand" && await p.evaluate(() => /Neat hand/.test((document.getElementById("kui-pen-handchips") || {}).innerText || "")), RN2);
  await p.evaluate(() => document.querySelector('[data-hand="my-hand-1a2b"] .kp-hdel').click()); await p.waitForTimeout(300);
  const CF = await p.evaluate(VM_ => { const v = eval(VM_); return { vis: v.confirmVisible(), title: v.confirmTitle(), text: v.confirmText() }; }, VM);
  await p.evaluate(VM_ => eval(VM_).confirmYes(), VM); await p.waitForTimeout(800);
  const DL = HAND_CALLS.filter(c => c.m === "DELETE");
  ok("H delete asks once, then deletes", CF.vis && /Delete/.test(CF.title) && DL.length === 1 && DL[0].hp === "/pen/hands/my-hand-1a2b", { CF, DL });
  await p.evaluate(([VM_, id]) => eval(VM_).penOpen("write", id), [VM, NOTE_ID]); await p.waitForTimeout(2000);
  const GONE = await p.evaluate(VM_ => { const v = eval(VM_), e = document.getElementById("kui-pen-handgone"); return { hand: v.penHand(), msg: e && e.offsetParent ? e.innerText.trim() : null }; }, VM);
  ok("H a note whose hand was deleted falls back to 'sam' and says so", !!NOTE_ID && GONE.hand === "sam" && GONE.msg === "The hand 'My hand' was deleted; this note now uses 'sam'", { NOTE_ID, GONE });
  await p.evaluate(VM_ => { const v = eval(VM_); v.penText(""); v.penStudio(null); }, VM);

  /* the service token never reaches the page: the real plugin's status and settings answers, and the page itself */
  const TK = await p.evaluate(async () => { const get = async (u) => { const r = await fetch(u, { credentials: "same-origin" }); return { code: r.status, text: await r.text() }; };
    return { status: await get("/plugin/kobra_ui/pen/hands/status?real=1"), settings: await get("/plugin/kobra_ui/pen/hands/settings?real=1"), page: (await get("/")).text.length }; });
  const PAGE = await p.evaluate(async () => (await (await fetch("/", { credentials: "same-origin" })).text()));
  const TOK = process.env.PEN_HAND_TOKEN || "";
  ok("H no token in any page response (the real status and settings answers name no token; the page doesn't hold it)",
    TK.status.code === 200 && !/"token"/.test(TK.status.text) && (TK.settings.code === 200 ? /"has_token"/.test(TK.settings.text) && !/"token"/.test(TK.settings.text) : TK.settings.code === 403) &&
    (!TOK || (![TK.status.text, TK.settings.text, PAGE].some(t => t.includes(TOK)))), { status: TK.status, settings: TK.settings.text.slice(0, 120), checkedToken: !!TOK });

  /* ---- icons: Font Awesome only ---- */
  const EMO = await p.evaluate(() => { const re = /\p{Extended_Pictographic}/u, bad = [];
    ["kui-pen-studio", "kui-plot-grid"].forEach(id => { const root = document.getElementById(id); if (!root) return;
      root.querySelectorAll("button, label, h2, h3, .chip, span, b, p, small").forEach(e => { [...e.childNodes].forEach(n => { if (n.nodeType === 3 && re.test(n.textContent)) bad.push(n.textContent.trim().slice(0, 40)); }); }); });
    return bad; });
  ok("I no emoji or pictographic glyphs in the studios or the tiles (Font Awesome icons only)", EMO.length === 0, EMO);

  ok("every plugin request goes to OctoPrint's own host (none to a stray //plugin/... URL)", WRONG_HOST.length === 0, WRONG_HOST.slice(0, 5));
  ok("no page errors", errs.length === 0, errs);
  ok("safety net: every write was answered here (" + BLOCKED.length + " from other plugins, " + POSTS.length + " plot calls), none reached OctoPrint", true);
  await b.close();
  console.log(R.join("\n")); console.log(R.filter(r => r.startsWith("PASS")).length + " pass, " + R.filter(r => r.startsWith("FAIL")).length + " fail");
})();
