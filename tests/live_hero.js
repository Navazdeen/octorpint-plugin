// Printing hero and skeletons (spec 2026-10-23-printing-hero-design) against the deployed plugin. Read-only: the page is fed
// a synthetic print through the view model's own handlers (OctoPrint's and Klipper's real pushes are held back for the
// test page only), and every non-GET request is intercepted and recorded, so no command ever reaches the printer.
// Run from tools/shot (reads .session.json beside it). Screenshots go to ~/kobra-printer/shots/hero-*.png.
const { chromium } = require("playwright"); const fs = require("fs");
const R = [], BLOCKED = [], TEMPS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, 300) : "")); }
const SHOT = require("os").homedir() + "/kobra-printer/shots/hero-";
const DELAY = {};   // url regexp source -> ms to hold a GET (skeleton checks)

async function open(b, w, h, route, opts) {
  const ctx = await b.newContext(Object.assign({ viewport: { width: w, height: h } }, opts || {}));
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.addInitScript(() => { try { localStorage.setItem("kobra_ui.viewMode", "webcam"); localStorage.removeItem("kobra_ui.tempsRange"); } catch (e) {} });
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, async route => {
    const req = route.request(), url = req.url();
    if (req.method() === "GET" || /\/api\/login(\?|$)/.test(url)) {
      if (/\/plugin\/kobra_ui\/temps\?/.test(url)) TEMPS.push(url.replace(/^.*\?/, ""));
      for (const k of Object.keys(DELAY)) if (new RegExp(k).test(url)) { const ms = DELAY[k]; if (ms < 0) return route.abort(); await new Promise(r => setTimeout(r, ms)); }
      return route.continue();
    }
    BLOCKED.push(url.replace(/^.*\/(api|plugin\/kobra_ui)\//, "/$1/") + " " + (req.postData() || "").slice(0, 160));
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true }) });
  });
  const p = await ctx.newPage(); p._errs = []; p.on("pageerror", e => p._errs.push(e.message));
  await p.goto("http://octoprint-kobra:5000/?kui=" + route, { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 });
  return { ctx, p };
}

// hold back the real pushes for this page and play a print instead (the printer is idle and stays untouched)
async function synth(p, o) {
  return p.evaluate(o => {
    const v = ko.dataFor(document.getElementById("kui"));
    if (!v._synth) {
      v._synth = { fcd: v.fromCurrentData, ak: v.applyKlipper };
      v.fromCurrentData = v.fromHistoryData = function () {}; v.applyKlipper = function () {};
      const f = v.allFiles().filter(x => x.thumb)[0] || v.allFiles()[0];
      v._synth.path = f ? f.path : "synthetic.gcode";
    }
    const S = v._synth, path = o.path || S.path;
    S.fcd.call(v, { state: { flags: o.flags }, progress: { completion: o.pct, printTime: 3900, printTimeLeft: 4140 },
                    job: { file: { path: path, name: path, display: path, origin: "local" } } });
    S.ak.call(v, { delta: o.delta });
    if (o.layers) v.fileLayers({ path: path, total: 240, z: Array.from({ length: 240 }, (_, i) => +(0.2 * (i + 1)).toFixed(2)), tracking: true });
    return path;
  }, o);
}
const PRINTING = { flags: { operational: true, printing: true }, pct: 46.7, layers: true,
  delta: { print_stats: { state: "printing", filename: "x.gcode", info: { current_layer: 112, total_layer: 240 }, filament_used: 7912 },
           pause_resume: { is_paused: false }, "gcode_macro PAUSE": { reason: "none" }, gcode_move: { speed_factor: 1.0 } } };

const box = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); if (!e || !e.offsetParent) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; }, sel);

(async () => {
  const b = await chromium.launch();

  /* ---------------- desktop ---------------- */
  let { ctx, p } = await open(b, 1600, 1000, "printer");
  await p.waitForTimeout(6000);
  await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
  const idle = await p.evaluate(() => ({ hjob: !!document.querySelector("#kui .hjob"), pill: !!document.querySelector("#kui .hpill").offsetParent,
    recent: !!document.querySelector("#kui .kc-recent").offsetParent, trackInLive: !!document.querySelector("#kui-live #kui-layers") }));
  ok("H1 idle: no hero, Recent files shown, the track sits in the Live view", !idle.hjob && !idle.pill && idle.recent && idle.trackInLive, idle);
  await p.screenshot({ path: SHOT + "1600-idle.png" });

  const temps0 = TEMPS.length;
  await synth(p, PRINTING); await p.waitForTimeout(2500); await synth(p, PRINTING); await p.waitForTimeout(800);
  ok("H2 the hero loads the temperature history once", TEMPS.length - temps0 === 1 && /range=10m/.test(TEMPS[TEMPS.length - 1]), TEMPS.slice(temps0));
  // masonry packs the narrow cards into free columns: what matters is Live view first, Print job beside it and
  // Temperatures straight under the Live view, ahead of Filament and Motion
  const pos = await p.evaluate(() => Object.fromEntries(["kc-live", "kc-job", "kc-temp", "kc-fil", "kc-move"].map(c => { const r = document.querySelector("#kui .canvas > ." + c).getBoundingClientRect(); return [c, [Math.round(r.x), Math.round(r.y), Math.round(r.bottom)]]; })));
  ok("H3 card order: Live view, Print job beside it, Temperatures right under the Live view", pos["kc-temp"][0] === pos["kc-live"][0] && Math.abs(pos["kc-temp"][1] - pos["kc-live"][2] - 24) <= 2
    && pos["kc-job"][1] === pos["kc-live"][1] && !(pos["kc-fil"][0] === pos["kc-live"][0] && pos["kc-fil"][1] < pos["kc-temp"][1]), pos);
  const hidden = await p.evaluate(() => [".kc-recent", ".kc-mach"].map(s => getComputedStyle(document.querySelector("#kui .canvas > " + s)).display));
  ok("H4 Recent files and Machine are hidden while printing", hidden.every(d => d === "none"), hidden);
  const live = await box(p, "#kui .kc-live"), job = await box(p, "#kui .kc-job"), temp = await box(p, "#kui .kc-temp");
  ok("H5 Print job sits beside the Live view; Temperatures is wide", job && live && Math.abs(job.y - live.y) < 4 && job.x > live.x && temp.w > job.w * 1.6, { live, job, temp });
  const head = await p.evaluate(() => ({ pill: document.querySelector("#kui .hpill").textContent.trim(), cls: document.querySelector("#kui .hpill").className,
    finding: document.querySelector("#kui-h1-printer + .finding").textContent.trim() }));
  ok("H6 header: pill 'Printing layer 112 of 240' (pulsing), line says when it finishes", head.pill === "Printing layer 112 of 240" && /\brun\b/.test(head.cls) && /^Printing .+, finishes at \d\d:\d\d\.$/.test(head.finding), head);
  const ring = await p.evaluate(() => { const c = document.querySelector("#kui .hr-fill"); return { off: parseFloat(getComputedStyle(c).strokeDashoffset), dash: parseFloat(c.getAttribute("stroke-dasharray")), label: c.closest("svg").getAttribute("aria-label") }; });
  await p.waitForTimeout(600);
  const ringEnd = await p.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#kui .hr-fill")).strokeDashoffset));
  ok("H7 ring shows 46 % (dash offset = circumference x 0.533)", Math.abs(ringEnd - 439.8 * (1 - 0.467)) < 1.5 && ring.label === "46% printed", { ring, ringEnd });
  const tiles = await p.evaluate(() => [...document.querySelectorAll("#kui .hj-tiles div")].map(d => d.innerText.replace(/\s+/g, " ").trim()));
  ok("H8 tiles: Finishes clock, Filament 7.9 m, Speed 100 %", /^Finishes \d\d:\d\d$/.test(tiles[0]) && tiles[1] === "Filament 7.9 m" && tiles[2] === "Speed 100 %", tiles);
  const acts = await p.evaluate(() => [...document.querySelectorAll("#kui .hj-actions .kb")].map(b => [b.textContent.trim(), b.disabled]));
  ok("H9 actions: Pause, Change filament now (enabled), Cancel", acts.map(a => a[0]).join("|") === "Pause|Change filament now|Cancel…" && acts.every(a => !a[1]), acts);
  const track = await p.evaluate(() => ({ inJob: !!document.querySelector("#kui .kc-job #kui-layers"), inLive: !!document.querySelector("#kui-live #kui-layers"), bars: document.querySelectorAll("#kui-layers > button").length,
    later: !!document.querySelector("#kui .kc-job details.hj-later"), open: document.querySelector("#kui .kc-job details.hj-later").open }));
  ok("H10 the layer track and a closed 'Pause later' moved into Print job", track.inJob && !track.inLive && track.bars === 240 && track.later && !track.open, track);
  // the HUD on every tab
  const hud = {};
  for (const t of ["webcam", "3d", "2d"]) {
    await p.click("#kui-tab-" + t); await p.waitForTimeout(t === "3d" ? 2500 : 600);
    hud[t] = await p.evaluate(() => { const h = document.querySelector("#kui .hhud"); if (!h || !h.offsetParent) return null;
      const pane = document.querySelector("#kui-live .pane").getBoundingClientRect(), r = h.getBoundingClientRect();
      return h.innerText.replace(/\s+/g, " ").trim() + (r.top >= pane.bottom - 1 ? " [below]" : " [over]"); });
    await p.screenshot({ path: SHOT + "1600-print-" + t + ".png" });
  }
  ok("H11b the HUD floats over the webcam but sits below the 3D and 2D viewers (their controls stay usable)", /\[over\]$/.test(hud.webcam) && /\[below\]$/.test(hud["3d"]) && /\[below\]$/.test(hud["2d"]), hud);
  ok("H11 HUD with progress, layer, left, nozzle, bed on Webcam, 3D and 2D", Object.values(hud).every(x => x && /Progress 46%/.test(x) && /Layer 112 ?\/240/.test(x) && /Nozzle/.test(x) && /Bed/.test(x)), hud);
  await p.click("#kui-tab-webcam"); await p.waitForTimeout(800);
  const cam = await p.evaluate(() => ({ tools: [...document.querySelectorAll("#kui .camtools .iconbtn")].map(b => b.getAttribute("aria-label")), shown: !!document.querySelector("#kui .camtools").offsetParent }));
  ok("H12 webcam tab has Save a snapshot and Full screen", cam.tools.join("|") === "Save a snapshot|Full screen", cam);
  // the track arms a pause: the command is caught by the safety net, never sent
  BLOCKED.length = 0;
  await p.evaluate(() => document.querySelector('#kui .kc-job #kui-layers > button[data-layer="150"]').click()); await p.waitForTimeout(500);
  ok("H13 clicking layer 150 on the track asks for SET_PAUSE_AT_LAYER (intercepted)", BLOCKED.some(x => /SET_PAUSE_AT_LAYER LAYER=150/.test(x)), BLOCKED);
  // until Klipper answers (it may be busy with START_PRINT for minutes) the request shows as waiting, on the row and the track
  const pend = await p.evaluate(() => ({ armed: document.querySelector("#kui .hjob .armed").innerText.trim(), cls: document.querySelector('#kui-layers > button[data-layer="150"]').className }));
  ok("H13b the request shows at once as waiting for Klipper", /^Pause at layer 150, waiting for Klipper/.test(pend.armed) && /\bpause\b/.test(pend.cls) && /\bpending\b/.test(pend.cls), pend);
  const runId = (BLOCKED.map(x => /"id":"([^"]+)"/.exec(x)).filter(Boolean)[0] || [])[1];
  await p.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { run: { id: id, ok: true } }), runId);
  await p.waitForTimeout(300);
  const done = await p.evaluate(() => ({ armed: document.querySelector("#kui .hjob .armed").innerText.trim(), cls: document.querySelector('#kui-layers > button[data-layer="150"]').className }));
  ok("H13c once Klipper has run it the waiting state goes (the synthetic Klipper state has nothing armed)", done.armed === "No pause armed" && !/pending/.test(done.cls), done);
  await p.click("#kui .hj-later summary"); await p.waitForTimeout(300);
  const later = await p.evaluate(() => ({ open: document.querySelector("#kui details.hj-later").open, input: !!document.querySelector("#kui details.hj-later .layerbox input").offsetParent, m600: !!document.querySelector('#kui details.hj-later .seg button:nth-child(2)').offsetParent }));
  ok("H14 'Pause later' opens to the layer box, Next layer and Pause / M600", later.open && later.input && later.m600, later);
  // marks sit on their layer, and arming or a past pause never changes the card's height
  await p.click("#kui .hj-later summary"); await p.waitForTimeout(300);   // closed again
  const h0 = (await box(p, "#kui .kc-job")).h;
  await p.evaluate(() => { const v = ko.dataFor(document.getElementById("kui")); v._synth.ak.call(v, { delta: { "gcode_macro SET_PRINT_STATS_INFO": { pause_at_layer: { enable: true, layer: 150, call: "M600" } } } });
    v.pauseHistory.push({ layer: 60, kind: "pause" }); });
  await p.waitForTimeout(600);
  const h1 = (await box(p, "#kui .kc-job")).h;
  const marks = await p.evaluate(() => { const el = document.getElementById("kui-layers"), r = el.getBoundingClientRect();
    const at = n => { const b = el.querySelector('button[data-layer="' + n + '"]').getBoundingClientRect(); return +((b.left + b.width / 2 - r.left) / r.width).toFixed(3); };
    return { dense: el.classList.contains("dense"), now: at(112), m600: at(150), m600cls: el.querySelector('button[data-layer="150"]').className, armed: document.querySelector("#kui .hjob .armed").innerText.trim() }; });
  ok("H32 dense track: layer 112 and the armed layer 150 sit at 112/240 and 150/240 of the track", marks.dense && Math.abs(marks.now - 111.5 / 240) < 0.01 && Math.abs(marks.m600 - 149.5 / 240) < 0.01 && /m600/.test(marks.m600cls), marks);
  ok("H33 arming a filament change and a past pause keep the Print job card the same height", h0 === h1 && /Filament change at layer 150/.test(marks.armed), { h0, h1, armed: marks.armed });
  await p.screenshot({ path: SHOT + "1600-armed.png" });
  // a tracked file before its first layer: START_PRINT's probing moves Z, which must not read as a layer
  const early = await p.evaluate(() => { const v = ko.dataFor(document.getElementById("kui"));
    v._synth.ak.call(v, { delta: { print_stats: { info: { current_layer: null, total_layer: null } }, gcode_move: { gcode_position: [71, 137, 3.0, 100] } } });
    const n = v.layerCurrent(); v._synth.ak.call(v, { delta: { print_stats: { info: { current_layer: 112, total_layer: 240 } } } }); return n; });
  ok("H34 during START_PRINT (no layer yet) the current layer is 0, not one read from the probing height", early === 0, early);
  // temperatures: range tabs
  const t1 = TEMPS.length;
  await p.click("#kui-tr-1h"); await p.waitForTimeout(800);
  await p.focus("#kui-tr-1h"); await p.keyboard.press("ArrowRight"); await p.waitForTimeout(800);
  const tr = await p.evaluate(() => [...document.querySelectorAll('#kui .kc-temp [role="tab"]')].map(b => b.textContent + ":" + b.getAttribute("aria-selected")));
  ok("H15 temperature range tabs: 1 h then This print (arrow key), one request each", TEMPS.slice(t1).join(",") === "range=1h,range=print" && tr.join(",") === "10 min:false,1 h:false,This print:true", { req: TEMPS.slice(t1), tr });
  await p.click("#kui-tr-10m"); await p.waitForTimeout(2500);
  const spark = await p.evaluate(() => [...document.querySelectorAll("#kui .htile")].map(t => ({ big: t.querySelector(".ht-big").textContent.trim(), d: (t.querySelector(".sp-line").getAttribute("d") || "").length, aria: t.querySelector("svg").getAttribute("aria-label") })));
  ok("H16 three tiles with sparklines drawn from the plugin's history", spark.length === 3 && spark.every(s => s.d > 10 && !/^No /.test(s.aria)), spark);
  const fan = await p.evaluate(() => { const e = document.querySelector("#kui .kc-tune"); return e && e.offsetParent ? [e.querySelector("h2").firstChild.textContent.trim(), !!e.querySelector(".hfan")] : null; });
  ok("H17 Live tune card with the part fan", fan && fan[0] === "Live tune" && fan[1], fan);
  await p.screenshot({ path: SHOT + "1600-print.png" });
  await p.screenshot({ path: SHOT + "1600-print-full.png", fullPage: true });
  // paused for a filament change
  await synth(p, Object.assign({}, PRINTING, { flags: { operational: true, paused: true }, delta: Object.assign({}, PRINTING.delta, { pause_resume: { is_paused: true }, "gcode_macro PAUSE": { reason: "m600" } }) }));
  await p.waitForTimeout(800);
  const m600 = await p.evaluate(() => ({ pill: document.querySelector("#kui .hpill").textContent.trim(), cls: document.querySelector("#kui .hpill").className,
    dialog: getComputedStyle(document.querySelector('.kmodalwrap[aria-labelledby="kui-pop-h"]')).display !== "none", title: document.getElementById("kui-pop-h").textContent.trim(),
    ring: getComputedStyle(document.querySelector("#kui .hr-fill")).stroke, resume: document.querySelector("#kui .hj-actions .kb").textContent.trim() }));
  ok("H18 M600 pause: dialog opens, pill 'Filament change at layer 112' in warning colour, Resume first", m600.dialog && m600.title === "Filament change at layer 112" && m600.pill === "Filament change at layer 112" && /\bwarn\b/.test(m600.cls) && m600.resume === "Resume", m600);
  await p.screenshot({ path: SHOT + "1600-m600.png" });
  // a plot keeps its own card
  await synth(p, { flags: { operational: true, printing: true }, pct: 20, path: "plot/board.gcode", delta: { print_stats: { state: "printing", filename: "plot/board.gcode" }, pause_resume: { is_paused: false }, "gcode_macro PAUSE": { reason: "none" } } });
  await p.waitForTimeout(800);
  const plot = await p.evaluate(() => ({ hjob: !!document.querySelector("#kui .hjob"), plotjob: !!document.querySelector("#kui-plotjob"), pill: !!document.querySelector("#kui .hpill").offsetParent }));
  ok("H19 a plot keeps the plotter card, no hero", !plot.hjob && plot.plotjob && !plot.pill, plot);
  ok("H20 desktop: no page errors", p._errs.length === 0, p._errs);
  await ctx.close();

  /* ---------------- other widths ---------------- */
  for (const [w, h] of [[390, 844], [900, 1000], [1366, 768]]) {
    ({ ctx, p } = await open(b, w, h, "printer", { hasTouch: w < 760, deviceScaleFactor: 1 }));
    await p.waitForTimeout(6000); await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    await synth(p, PRINTING); await p.waitForTimeout(2500); await synth(p, PRINTING); await p.waitForTimeout(1500);
    const m = await p.evaluate(() => { const main = document.getElementById("kui-main"); return { doc: document.documentElement.scrollWidth - innerWidth, main: main.scrollWidth - main.clientWidth }; });
    ok(`H21 ${w}: no horizontal scroll while printing`, m.doc <= 0 && m.main <= 0, m);
    if (w < 760) {
      const ph = await p.evaluate(() => ({ ring: Math.round(document.querySelector("#kui .hring").getBoundingClientRect().width),
        acts: [...document.querySelectorAll("#kui .hj-actions .kb")].map(b => Math.round(b.getBoundingClientRect().height)),
        host: getComputedStyle(document.querySelector("#kui .ht-host")).display, tiles: [...document.querySelectorAll("#kui .htile")].filter(t => t.offsetParent).length,
        hud: [...document.querySelectorAll("#kui .hhud > div")].filter(d => d.offsetParent && !d.classList.contains("hh-bar")).map(d => d.querySelector("span").textContent) }));
      ok("H22 390: compact 120 px ring, 44 px actions, Nozzle and Bed tiles only, HUD Layer/Nozzle/Bed", ph.ring === 120 && ph.acts.every(x => x >= 44) && ph.host === "none" && ph.tiles === 2 && ph.hud.join(",") === "Layer,Nozzle,Bed", ph);
    }
    await p.screenshot({ path: `${SHOT}${w}-print.png` });
    await p.screenshot({ path: `${SHOT}${w}-print-full.png`, fullPage: true });
    ok(`H23 ${w}: no page errors`, p._errs.length === 0, p._errs);
    await ctx.close();
  }

  /* ---------------- skeletons ---------------- */
  DELAY["/api/files\\?"] = 3500;
  ({ ctx, p } = await open(b, 1366, 900, "printer"));
  await p.waitForFunction(() => { const v = window.ko && ko.dataFor(document.getElementById("kui")); return v && v.skel && v.skel("files"); }, null, { timeout: 60000 });
  const sk = await p.evaluate(() => ({ gallery: !!document.querySelector('#kui .kc-recent .gallery[aria-hidden="true"]').offsetParent, empty: !!document.querySelector("#kui .kc-recent .empty").offsetParent }));
  await p.screenshot({ path: SHOT + "skel-printer.png" });
  ok("H24 slow file list: Recent files shows tile skeletons and no 'No files yet'", sk.gallery && !sk.empty, sk);
  await p.waitForFunction(() => !ko.dataFor(document.getElementById("kui")).loading("files"), null, { timeout: 20000 });
  await p.waitForTimeout(300);
  const after = await p.evaluate(() => ({ skel: !!document.querySelector('#kui .kc-recent .gallery[aria-hidden="true"]').offsetParent, real: document.querySelectorAll("#kui .kc-recent .gallery:not([aria-hidden]) li").length }));
  ok("H25 the real tiles replace the skeleton", !after.skel && after.real > 0, after);
  await ctx.close();
  delete DELAY["/api/files\\?"];

  DELAY["/plugin/kobra_ui/macros"] = 12000;
  ({ ctx, p } = await open(b, 1366, 900, "macros"));
  await p.waitForTimeout(4000);
  const mk = await p.evaluate(() => ({ skel: !!document.querySelector("#kui .skel-deck").offsetParent, pills: document.querySelectorAll("#kui .skel-deck .skel-pill").length }));
  ok("H26 slow macros: the deck shows skeleton buttons", mk.skel && mk.pills === 9, mk);
  await p.screenshot({ path: SHOT + "skel-macros.png" });
  await p.waitForFunction(() => ko.dataFor(document.getElementById("kui")).loadFailed("macros"), null, { timeout: 30000 }).catch(() => {});
  const mf = await p.evaluate(() => ({ skel: !!document.querySelector("#kui .skel-deck").offsetParent, retry: [...document.querySelectorAll("#kui .deckcard .empty .kb")].filter(b => b.offsetParent).map(b => b.textContent.trim()) }));
  ok("H27 after 10 s the skeleton gives way to a Retry", !mf.skel && mf.retry.join() === "Retry", mf);
  await ctx.close();
  delete DELAY["/plugin/kobra_ui/macros"];

  for (const [route, rx, sel] of [["klipper", "/api/plugin/kobra_ui$", "#kui .skel-line"], ["insight", "/plugin/kobra_ui/rules$", "#kui .kr-skel"], ["files", "/api/files\\?", "#kui .tile.skel-host"]]) {
    DELAY[rx] = 3000;
    ({ ctx, p } = await open(b, 1366, 900, route));
    await p.waitForFunction(s => [...document.querySelectorAll(s)].some(e => e.offsetParent), sel, { timeout: 60000 }).then(() => true, () => false).then(async shown => {
      await p.screenshot({ path: `${SHOT}skel-${route}.png` });
      ok(`H28 ${route}: skeleton while its data loads`, shown, sel);
    });
    await p.waitForTimeout(3500);
    const gone = await p.evaluate(s => ![...document.querySelectorAll(s)].some(e => e.offsetParent), sel);
    ok(`H29 ${route}: skeleton gone once data arrived`, gone, sel);
    ok(`H30 ${route}: no page errors`, p._errs.length === 0, p._errs);
    await ctx.close(); delete DELAY[rx];
  }

  ok("H31 nothing reached the printer (only intercepted requests)", BLOCKED.filter(x => /^\/(api\/(printer|job|plugin\/kobra_ui)|plugin\/kobra_ui\/(?!diag))/.test(x) && !/SET_PAUSE_AT_LAYER/.test(x)).length === 0, BLOCKED.filter(x => /^\/(api\/(printer|job|plugin\/kobra_ui)|plugin\/kobra_ui\/(?!diag))/.test(x) && !/SET_PAUSE_AT_LAYER/.test(x)));
  console.log(R.join("\n")); console.log(R.filter(r => r.startsWith("PASS")).length + " pass, " + R.filter(r => r.startsWith("FAIL")).length + " fail");
  await b.close();
})().catch(e => { console.error(e); process.exit(1); });
