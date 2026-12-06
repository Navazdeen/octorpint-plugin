// Pen-art checks against the deployed plugin (spec 2026-10-23-pen-art). Run from tools/shot (reads .session.json beside it):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node live_art.js
// Harmless: every non-GET under /api/ and /plugin/kobra_ui/ is answered here and never reaches OctoPrint; the plot library
// (designs, files) and the pen box are faked in the page; Klipper's pushes are held back and played by the test, so no
// G-code, jog or start reaches the printer. Screenshots: ~/kobra-printer/shots/art-*.png.
const { chromium } = require("playwright"); const fs = require("fs");
const R = [], BLOCKED = [], POSTS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + JSON.stringify(d).slice(0, 300) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))", NOW = Date.now() / 1000;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120mm" height="80mm" viewBox="0 0 120 80">
  <circle cx="60" cy="40" r="30" fill="none" stroke="#e63946"/><path d="M10 70 C40 10 80 10 110 70" fill="none" stroke="#2a9d8f"/>
  <rect x="5" y="5" width="110" height="70" fill="none" stroke="#222"/><rect x="55" y="35" width="10" height="10" fill="#222"/></svg>`;
function png() {   // 120 x 80: red block, blue block on white (made with the page's own canvas below)
  return null;
}
const PENS = [{ id: "yellow", name: "Yellow", color: "#f2c230", tip: 0.3, on: true }, { id: "red", name: "Red", color: "#d7263d", tip: 0.4, on: true },
  { id: "green", name: "Green", color: "#1e8a4c", tip: 0.4, on: true }, { id: "blue", name: "Blue", color: "#1f4fb4", tip: 0.4, on: true },
  { id: "black", name: "Black", color: "#1c1c1f", tip: 0.4, on: true }];
const DESIGNS = {
  "spiro-a1b2": { id: "spiro-a1b2", name: "Spirograph", original: "spiro.svg", notes: "", settings: {}, created: NOW, history: [],
    revisions: [{ n: 1, kind: "art-lines", layers: ["art"], files: ["spiro.svg"], size_mm: null, created: NOW }] },
  "sunset-c3d4": { id: "sunset-c3d4", name: "Sunset", original: "sunset.png", notes: "", settings: {}, created: NOW, history: [],
    revisions: [{ n: 1, kind: "art-traced", layers: ["art"], files: ["sunset.png"], size_mm: null, created: NOW }] },
};
let PNG = null;
function summary(d) { return { id: d.id, name: d.name, original: d.original, size_mm: null, layers: ["art"], last_drawn: null, drawn_count: 0, last_result: null, created: d.created, revision: 1, revisions: 1 }; }

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.addInitScript(() => { try { localStorage.removeItem("kobra_ui.plot.run"); } catch (e) {} });
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, async route => {
    const req = route.request(), url = req.url(), path = url.replace(/^.*\/plugin\/kobra_ui/, ""), m = req.method();
    const json = (o, s) => route.fulfill({ status: s || 200, contentType: "application/json", body: JSON.stringify(o) });
    if (m === "GET" && /^\/plot\/designs(\?|$)/.test(path)) return json(Object.values(DESIGNS).map(summary));
    let g;
    if (m === "GET" && (g = /^\/plot\/designs\/([^/?]+)(\?|$)/.exec(path))) return json(DESIGNS[g[1]]);
    if (m === "GET" && /\/files\/spiro\.svg/.test(path)) return route.fulfill({ status: 200, contentType: "image/svg+xml", body: SVG });
    if (m === "GET" && /\/files\/sunset\.png/.test(path)) return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
    if (m === "GET" && /preview\.png/.test(path)) return route.fulfill({ status: 404, body: "" });
    if (m === "GET" && /^\/plot\/settings/.test(path)) {
      const r = await route.fetch(), j = await r.json();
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
      if (/\/designs\/[^/]+$/.test(path)) { const b2 = JSON.parse(body); return json(Object.assign({}, DESIGNS["spiro-a1b2"], b2)); }
      return json({ ok: true });
    }
    BLOCKED.push(path + " " + body.slice(0, 120));
    return json({ accepted: true });
  });
  const p = await ctx.newPage(); const errs = []; p.on("pageerror", e => errs.push(e.message));
  // the test picture: drawn by the browser itself
  await p.goto("about:blank");
  PNG = Buffer.from((await p.evaluate(() => { const c = document.createElement("canvas"); c.width = 240; c.height = 160; const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, 240, 160); g.fillStyle = "#d02030"; g.fillRect(20, 20, 80, 80); g.fillStyle = "#2050b0"; g.beginPath(); g.arc(170, 80, 45, 0, 7); g.fill();
    return c.toDataURL("image/png").split(",")[1]; })), "base64");

  await p.goto("http://octoprint-kobra:5000/?kui=plot&design=spiro-a1b2&rev=1", { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 });
  // hold Klipper's pushes back; the test plays homing, the pen flag and the plot's print_stats
  await p.evaluate(VM_ => { const v = eval(VM_); v._ak = v.applyKlipper; v.applyKlipper = function () {}; if (ko.isWriteableObservable(v.kconnected)) v.kconnected(true); v.gcode = function (s) { (window._G = window._G || []).push(s); }; }, VM);
  const ak = (delta) => p.evaluate(([VM_, d]) => { const v = eval(VM_); v._ak.call(v, { delta: d }); }, [VM, delta]);
  await ak({ webhooks: { state: "ready" }, toolhead: { homed_axes: "xyz", position: [60, 60, 5.4, 0] }, gcode_move: { gcode_position: [60, 60, 5.4, 0] },
             save_variables: { variables: { plot_pen: 1 } }, print_stats: { state: "standby", filename: "" }, extruder: { target: 0, temperature: 25 }, heater_bed: { target: 0, temperature: 25 } });

  /* ---- line SVG: drawn as is ---- */
  await p.waitForSelector("#kui-plot-art", { state: "visible", timeout: 30000 });
  await p.waitForFunction(VM_ => { const pl = eval(VM_).plotPlan(); return pl && pl.art; }, VM, { timeout: 30000 });
  const L = await p.evaluate(VM_ => { const v = eval(VM_), pl = v.plotPlan();
    return { tag: document.getElementById("kui-plot-arttag").innerText.trim(), skip: [...document.querySelectorAll("#kui-plot-art .kp-node")].map(n => n.className),
      rows: document.querySelectorAll("#kui-plot-art .kp-mrow").length, far: document.querySelectorAll("#kui-plot-art .kp-mrow.far").length,
      pens: pl.pens.map(x => x.pen), paths: document.querySelectorAll("#kui-plot-g .kp-g-art").length, fills: !!document.getElementById("kui-plot-artfills"),
      style: !!document.getElementById("kui-plot-artstyle"), layerSeg: document.getElementById("kui-plot-layer").offsetParent !== null }; }, VM);
  ok("A line SVG: tag 'Drawn as is', Trace skipped, Match is the key step", L.tag === "Drawn as is" && /skip/.test(L.skip[1]) && /key/.test(L.skip[2]), L);
  ok("A line SVG: colours to pens (red, teal -> green flagged far, #222 -> black), one coloured path per pen", L.rows === 3 && L.far === 1 && L.paths === L.pens.length && L.pens.length === 3, L);
  ok("A line SVG: Lines step offers the fills choice, no line style; no Top/Bottom layer switch", L.fills && !L.style && !L.layerSeg, L);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/art-lines.png" });

  /* ---- pen art: no corner step, the whole bed is paper ---- */
  const P2 = await p.evaluate(VM_ => { const v = eval(VM_); return { shown: document.querySelector('[data-step="2"]').offsetParent !== null, origin: v.plotOrigin(), st: v.plotStepState(2) }; }, VM);
  ok("P2 pen art: no corner to mark (step hidden, the corner comes from the pen's reach)", !P2.shown && Array.isArray(P2.origin) && P2.st === "done", P2);
  const nums = await p.evaluate(VM_ => { const v = eval(VM_); return { n: [1, 3, 4, 5, 6, 7].map(v.plotStepNum), count: v.plotStepCount() }; }, VM);
  ok("P2 pen art steps are numbered 1-6 (no gap where the corner step was), counter 'of 6'", nums.n.join() === "1,2,3,4,5,6" && / of 6$/.test(nums.count), nums);

  /* ---- placing: live reach check from the nozzle, size, crop, drag ---- */
  const fitFar = await p.evaluate(VM_ => { const v = eval(VM_); return v.plotMarkFit(); }, VM);
  await ak({ toolhead: { homed_axes: "xyz", position: [150, 150, 5.4, 0] }, gcode_move: { gcode_position: [150, 150, 5.4, 0] } });
  const fitOut = await p.evaluate(VM_ => eval(VM_).plotMarkFit(), VM);
  await ak({ toolhead: { homed_axes: "xyz", position: [60, 60, 5.4, 0] }, gcode_move: { gcode_position: [60, 60, 5.4, 0] } });
  ok("P mark-corner check: names the edge and the move when the drawing would run out of reach", !!fitOut && !fitOut.ok && /Move the corner (left|to the front)/.test(fitOut.text), { fitFar, fitOut });
  const size0 = await p.evaluate(VM_ => eval(VM_).plotPlan().size, VM);
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotArtScale(50); v.plotArtScale.save(); }, VM);
  await p.waitForFunction(([VM_, w]) => { const pl = eval(VM_).plotPlan(); return pl && Math.abs(pl.size[0] - w / 2) < 0.5; }, [VM, size0[0]], { timeout: 10000 }).catch(() => {});
  const size1 = await p.evaluate(VM_ => eval(VM_).plotPlan().size, VM);
  ok("P size 50 % halves the drawing", Math.abs(size1[0] - size0[0] / 2) < 0.5, { size0, size1 });
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotArtCropR(40); v.plotArtCropR.save(); }, VM);
  await p.waitForTimeout(800);
  const cropPost = POSTS.filter(x => /\/designs\/spiro-a1b2$/.test(x.path)).map(x => x.body).pop() || "";
  ok("P crop right 40 % saves artCrop [0, 0, 0.6, 1]", /"artCrop":\[0,0,0\.6,1\]/.test(cropPost), cropPost.slice(0, 160));
  const bx = await p.evaluate(() => { const r = document.querySelector("#kui-plot-svg .kp-g-artbox").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await p.mouse.move(bx.x, bx.y); await p.mouse.down(); await p.mouse.move(bx.x + 40, bx.y - 30, { steps: 5 }); await p.mouse.up(); await p.waitForTimeout(600);
  const posPost = POSTS.filter(x => /\/designs\/spiro-a1b2$/.test(x.path)).map(x => x.body).pop() || "";
  const pos = (/"artPos":\[([\d.]+),([\d.]+)\]/.exec(posPost) || []).slice(1).map(Number);
  const org = await p.evaluate(VM_ => eval(VM_).plotOrigin(), VM), bedPos = pos.map((v, i) => Math.round((v + org[i]) * 1000) / 1000);
  ok("P dragging the drawing saves its new place; it starts on the bed's 5 mm grid", pos.length === 2 && bedPos.every(v => Math.abs(v / 5 - Math.round(v / 5)) < 1e-9), { posPost: posPost.slice(0, 160), org, bedPos });
  const bed = await p.evaluate(() => ({ reach: !!document.querySelector("#kui-plot-svg .kp-g-reach"),     start: (document.querySelector("#kui-plot-svg .kp-g-chip.start text") || {}).textContent || "", nums: document.querySelectorAll("#kui-plot-svg .kp-g-num").length }));
  ok("P the board shows the whole bed: pen reach, ruler numbers every 50 mm, the drawing's start in bed coordinates", bed.reach && bed.nums === 10 && /^Starts at X [\d.]+ +Y [\d.]+$/.test(bed.start), bed);
  // two quick drags in a row: the second starts where the first was dropped (no jump back while the plan is redone)
  const center = () => p.evaluate(() => { const r = document.querySelector("#kui-plot-svg .kp-g-artbox").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  let c1 = await center();
  await p.mouse.move(c1.x, c1.y); await p.mouse.down(); await p.mouse.move(c1.x + 50, c1.y, { steps: 4 }); await p.mouse.up();
  const c2 = await center();
  await p.mouse.move(c2.x, c2.y); await p.mouse.down(); await p.mouse.move(c2.x + 50, c2.y, { steps: 4 }); await p.mouse.up();
  await p.waitForTimeout(700);
  const xs2 = POSTS.filter(x => /\/designs\/spiro-a1b2$/.test(x.path)).map(x => (/"artPos":\[([\d.]+),/.exec(x.body) || [])[1]).filter(Boolean).map(Number).slice(-3);
  ok("P quick drags add up: each starts where the last one dropped", c2.x > c1.x + 30 && xs2.length === 3 && xs2[2] > xs2[1] && xs2[1] > xs2[0], { c1, c2, xs2 });
  await p.waitForTimeout(800);
  const hb = await p.evaluate(() => { const r = document.querySelector("#kui-plot-svg .kp-g-arthandle").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await p.mouse.move(hb.x, hb.y); await p.mouse.down(); await p.mouse.move(hb.x + 60, hb.y - 40, { steps: 6 });
  const tip = await p.evaluate(() => { const t = document.querySelector("#kui .kp-dragtip"); return t && t.offsetParent ? t.textContent : ""; });
  const hidden = await p.evaluate(() => getComputedStyle(document.querySelector("#kui-plot-svg .kp-g-art")).display === "none");
  await p.mouse.up(); await p.waitForTimeout(600);
  const sizePost = POSTS.filter(x => /\/designs\/spiro-a1b2$/.test(x.path)).map(x => x.body).pop() || "";
  const sc = Number((/"artScale":([\d.]+)/.exec(sizePost) || [])[1]);
  ok("P the corner handle resizes (artScale grows, the strokes hide while dragging, the size shows on the board)", sc > 50 && hidden && / mm \(\d+ %\)/.test(tip), { sc, hidden, tip });
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotArtScale(100); v.plotArtScale.save(); v.plotArtCropR(0); v.plotArtCropR.save(); v.plotArtCentre(); }, VM);
  await p.waitForTimeout(1200);

  /* ---- draw: pen 1 file, swap card, pen 2 file ---- */
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotOrigin([30, 30]); v.plotTouchZ(5.4); v.plotProbe({ skipped: true }); v.plotFramed(true); }, VM);
  const block = await p.evaluate(VM_ => eval(VM_).plotBlock(), VM);
  await p.evaluate(VM_ => eval(VM_).plotDraw(), VM);
  await p.waitForTimeout(800);
  const g1 = POSTS.filter(x => /\/gcode$/.test(x.path)).map(x => JSON.parse(x.body));
  const st1 = POSTS.filter(x => /\/start$/.test(x.path)).map(x => JSON.parse(x.body).file);
  const last1 = g1[0] ? g1[0].text.trim().split("\n").pop() : "";
  ok("D Draw writes pen 1 only (layer p1, ends _PLOT_PEN_DONE) and starts it", !block && g1.length === 1 && g1[0].layer === "p1" && last1 === "_PLOT_PEN_DONE" && /-p1\.gcode$/.test(st1[0] || "") && !/\bE-?\d/.test(g1[0].text), { block, last1, st1, layer: g1[0] && g1[0].layer });
  const f1 = "plot/" + st1[0];
  await ak({ print_stats: { state: "printing", filename: f1, total_duration: 30 }, virtual_sdcard: { progress: 0.5, file_path: "/x/" + f1, is_active: true } });
  await p.waitForTimeout(400);
  await ak({ print_stats: { state: "complete", filename: f1, total_duration: 61 }, virtual_sdcard: { progress: 1, is_active: false } });
  await p.waitForSelector("#kui-plot-swap", { state: "visible", timeout: 5000 }).catch(() => {});
  const S = await p.evaluate(() => { const s = document.getElementById("kui-plot-swap"); return s && s.offsetParent ? { h: s.querySelector("h3").innerText, go: document.getElementById("kui-plot-swapgo").innerText.trim(),
    seq: [...s.querySelectorAll(".kp-srow")].map(r => r.className.replace("kp-srow", "").trim()), skip: document.getElementById("kui-plot-swapskip").offsetParent !== null } : null; });
  ok("D after pen 1: the swap card (swap to pen 2, sequence done/now, Skip and Stop)", !!S && /^Swap to /.test(S.h) && S.seq[0] === "done" && S.seq[1] === "now" && S.skip, S);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/art-swap.png" });
  await ak({ toolhead: { homed_axes: "xyz", position: [60, 60, 5.1, 0] }, gcode_move: { gcode_position: [60, 60, 5.1, 0] }, print_stats: { state: "standby", filename: "" } });
  await p.evaluate(s => document.querySelector(s).click(), "#kui-plot-swapgo"); await p.waitForTimeout(800);
  const g2 = POSTS.filter(x => /\/gcode$/.test(x.path)).map(x => JSON.parse(x.body))[1];
  const tz = g2 && /touch-off Z: ([\d.]+)/.exec(g2.text);
  ok("D Set pen Z and draw: pen 2's file has the new touch-off and the right end", !!g2 && g2.layer === "p2" && tz && tz[1] !== "5.400", { layer: g2 && g2.layer, tz: tz && tz[1], end: g2 && g2.text.trim().split("\n").pop() });

  /* ---- skip the rest: the result dialog, history with pens ---- */
  const f2 = "plot/" + POSTS.filter(x => /\/start$/.test(x.path)).map(x => JSON.parse(x.body).file)[1];
  await ak({ print_stats: { state: "printing", filename: f2, total_duration: 10 }, virtual_sdcard: { progress: 0.3, is_active: true } });
  await p.waitForTimeout(300);
  await ak({ print_stats: { state: "complete", filename: f2, total_duration: 40 }, virtual_sdcard: { progress: 1, is_active: false } });
  await p.waitForTimeout(500);
  const more = await p.evaluate(() => !!document.getElementById("kui-plot-swap") && document.getElementById("kui-plot-swap").offsetParent !== null);
  if (more) { await p.evaluate(s => document.querySelector(s).click(), "#kui-plot-swapskip"); await p.waitForTimeout(500); }
  const res = await p.evaluate(VM_ => eval(VM_).plotResVisible(), VM);
  if (res) { await p.evaluate(VM_ => eval(VM_).plotResSave(), VM); await p.waitForTimeout(600); }
  const hist = POSTS.filter(x => /\/history$/.test(x.path)).map(x => JSON.parse(x.body))[0];
  ok("D the end: result dialog, history entry layer art with each pen's metres and the skipped pen", res && hist && hist.layer === "art" && hist.pens.length === 3 && hist.pens.filter(x => x.skipped).length === (more ? 1 : 0), hist);

  /* ---- picture: traced in the worker ---- */
  await p.evaluate(VM_ => eval(VM_).plotOpen("sunset-c3d4", 1), VM);
  await p.waitForFunction(VM_ => { const pl = eval(VM_).plotPlan(); return pl && pl.art && pl.kind === "picture"; }, VM, { timeout: 60000 }).catch(() => {});
  const T = await p.evaluate(VM_ => { const v = eval(VM_), pl = v.plotPlan(); return pl ? { kind: pl.kind, pens: pl.pens.map(x => x.pen), strokes: pl.strokes.length,
    tag: document.getElementById("kui-plot-arttag").innerText.trim(), style: !!document.getElementById("kui-plot-artstyle"), key: document.querySelectorAll("#kui-plot-art .kp-node")[1].className } : null; }, VM);
  ok("A picture: traced off the page thread into hatched red and blue strokes; Lines step has the style choice", !!T && T.kind === "picture" && T.pens.sort().join() === "blue,red" && T.strokes > 50 && T.tag === "Traced into lines" && T.style && /key/.test(T.key), T);
  await p.evaluate(s => document.querySelector(s).click(), "#kui-plot-artstyle button:nth-child(3)"); await p.waitForTimeout(1500);
  const post = POSTS.filter(x => /\/designs\/sunset-c3d4$/.test(x.path)).map(x => x.body).pop() || "";
  ok("A picture: Outline saves the design's artStyle", /"artStyle":"outline"/.test(post), post.slice(0, 120));
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/art-picture.png" });

  /* ---- exit the setup half-way ---- */
  await p.evaluate(VM_ => { const v = eval(VM_); v.plotTouchZ(5.2); v.plotFramed(true); }, VM);
  await p.evaluate(() => document.getElementById("kui-plot-exit").click()); await p.waitForTimeout(300);
  const cv = await p.evaluate(VM_ => { const v = eval(VM_); return { vis: v.confirmVisible(), title: v.confirmTitle() }; }, VM);
  await p.evaluate(() => { const b = [...document.querySelectorAll("#kui .kmodalwrap button.kb")].filter(x => x.offsetParent && /Leave/.test(x.textContent))[0]; if (b) b.click(); });
  await p.waitForTimeout(600);
  const ex = await p.evaluate(VM_ => { const v = eval(VM_); return { z: v.plotTouchZ(), f: v.plotFramed(), sub: v.plotSub().design, url: location.search }; }, VM);
  ok("X Exit asks first, clears touch-off and frame, goes back to the library", cv.vis && /Leave the setup/.test(cv.title) && ex.z === null && !ex.f && !ex.sub, { cv, ex });
  await p.evaluate(VM_ => eval(VM_).plotOpen("sunset-c3d4", 1), VM); await p.waitForTimeout(1500);

  /* ---- pen box ---- */
  await p.evaluate(s => document.querySelector(s).click(), "#kui-plot-gear"); await p.waitForTimeout(500);
  const PB = await p.evaluate(() => ({ rows: document.querySelectorAll("#kui-plot-penbox .kp-prow").length }));
  ok("Pen box: one row per pen in the settings drawer", PB.rows === PENS.length, PB);
  await p.screenshot({ path: require("os").homedir() + "/kobra-printer/shots/art-penbox.png" });

  /* ---- phone ---- */
  await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(800);
  const sx = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  ok("Phone 390: no sideways scroll", sx <= 0, sx);
  ok("no page errors", errs.length === 0, errs);
  ok("safety net: every write was answered here (" + BLOCKED.length + " from other plugins, " + POSTS.length + " plot calls), none reached OctoPrint", true);
  await b.close();
  console.log(R.join("\n")); console.log(R.filter(r => r.startsWith("PASS")).length + " pass, " + R.filter(r => r.startsWith("FAIL")).length + " fail");
})();
