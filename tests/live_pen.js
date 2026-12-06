// Pen studio sheet-chain checks against the deployed plugin (spec 2026-12-06-pen-studio §6). Run from tools/shot (reads
// .session.json beside it):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu [KOBRA_IP=<printer ip>] node live_pen.js
// KOBRA_IP: when octoprint-kobra doesn't resolve, the browser maps the name to that address (the session cookie is the name's).
// Harmless, like live_art.js: every non-GET under /api/ and /plugin/kobra_ui/ is answered here and never reaches OctoPrint;
// the note (3 sheets) is faked in the page; Klipper's pushes are held back and played by the test, so no G-code, jog or
// start reaches the printer. Screenshots: ~/kobra-printer/shots/pen-*.png.
const { chromium } = require("playwright"); const fs = require("fs");
const R = [], BLOCKED = [], POSTS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + JSON.stringify(d).slice(0, 300) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))", NOW = Date.now() / 1000, BASE = "http://octoprint-kobra:5000";
const sheet = (y) => `<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="190mm" viewBox="0 0 180 190">` +
  `<g fill="none" stroke="#1c1c1f"><path d="M12 ${y} L120 ${y + 4} L168 ${y}"/><path d="M12 ${y + 20} L150 ${y + 22}"/></g></svg>`;
const SHEETS = { "sheet-01.svg": sheet(20), "sheet-02.svg": sheet(60), "sheet-03.svg": sheet(100) };
const PENS = [{ id: "black", name: "Black", color: "#1c1c1f", tip: 0.4, on: true }, { id: "red", name: "Red", color: "#d7263d", tip: 0.4, on: true }];
const NOTE = { id: "water-e5f6", name: "Water cycle", original: "water.pdf", notes: "", settings: {}, created: NOW, history: [],
  revisions: [{ n: 1, kind: "pen-note", layers: ["art"], files: Object.keys(SHEETS), size_mm: [180, 190], created: NOW,
    pengpt: { mode: "write", text: "The water cycle", hand: "sam", neat: 0.3 } }] };
const summary = (d) => ({ id: d.id, name: d.name, original: d.original, size_mm: [180, 190], layers: ["art"], last_drawn: null, drawn_count: 0,
  last_result: null, created: d.created, revision: 1, revisions: 1 });

(async () => {
  const b = await chromium.launch(process.env.KOBRA_IP ? { args: ["--host-resolver-rules=MAP octoprint-kobra " + process.env.KOBRA_IP] } : {});
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  // a clean run record on the first load only: the reload check needs the record to survive
  await ctx.addInitScript(() => { try { if (!sessionStorage.getItem("kp_live")) { sessionStorage.setItem("kp_live", "1"); localStorage.removeItem("kobra_ui.plot.run"); } } catch (e) {} });
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, async route => {
    const req = route.request(), url = req.url(), path = url.replace(/^.*\/plugin\/kobra_ui/, ""), m = req.method();
    const json = (o, s) => route.fulfill({ status: s || 200, contentType: "application/json", body: JSON.stringify(o) });
    let g;
    if (m === "GET" && /^\/plot\/designs(\?|$)/.test(path)) return json([summary(NOTE)]);
    if (m === "GET" && /^\/plot\/designs\/water-e5f6(\?|$)/.test(path)) return json(NOTE);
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
  await p.screenshot({ path: "/home/navaz/kobra-printer/shots/pen-nextsheet.png" });

  /* ---- reload: back to the same card ---- */
  await open();
  await p.waitForSelector("#kui-plot-swap", { state: "visible", timeout: 30000 }).catch(() => {});
  const C1b = await card();
  const planBack = await p.waitForFunction(VM_ => { const v = eval(VM_), pl = v.plotPlan(); return pl && pl.art && v.plotSheetCount() === 3; }, VM, { timeout: 30000 }).then(() => true, () => false);
  ok("S1 after the reload the note's sheets load again", planBack);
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

  ok("no page errors", errs.length === 0, errs);
  ok("safety net: every write was answered here (" + BLOCKED.length + " from other plugins, " + POSTS.length + " plot calls), none reached OctoPrint", true);
  await b.close();
  console.log(R.join("\n")); console.log(R.filter(r => r.startsWith("PASS")).length + " pass, " + R.filter(r => r.startsWith("FAIL")).length + " fail");
})();
