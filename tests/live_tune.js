// Tune view checks (Tasks 5 to 8) against the deployed plugin. Harmless only: every live command is intercepted by the
// safety net below and never reaches the printer; Klipper and print state are simulated in the browser.
const { chromium } = require("playwright"); const fs = require("fs");
const R = []; const ONLY = process.argv[2] || "all"; const BLOCKED = []; let FORCE_RUN_FAIL = false; let FORCE_403 = false; let FORCE_RUN_500 = false; let FORCE_UNCHANGED = false;
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, +process.env.DET || 220) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
const SHOTS = require("os").homedir() + "/kobra-printer/shots/";
async function open(b, w, h, route, opts) {
  const ctx = await b.newContext(Object.assign({ viewport: { width: w, height: h } }, opts || {}));
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.addInitScript(() => { try { localStorage.setItem("kobra_ui.viewMode", "webcam"); } catch (e) {} });
  // The printer may have the PCB pen mounted (plot_pen 1), which since 3.0.18 blocks homing, heating and printing in the
  // UI. These checks aren't about the pen: the page (only the page) sees it as off. The printer's flag is never touched.
  await ctx.addInitScript(() => { const t = setInterval(() => { try { const el = document.getElementById("kui"), v = el && window.ko && ko.dataFor(el);
    if (!v || !v.applyKlipper || v._penOffW) return; v._penOffW = true; clearInterval(t);
    const off = () => { const s = v.kstat(), sv = s.save_variables; if (sv && sv.variables && Number(sv.variables.plot_pen) === 1) { sv.variables.plot_pen = 0; v.kstat.valueHasMutated(); } };
    const ak = v.applyKlipper; v.applyKlipper = function (m) { const r = ak.apply(v, arguments); off(); return r; }; off(); } catch (e) {} }, 50); });
  const p = await ctx.newPage(); p._errs = []; p.on("pageerror", e => p._errs.push(e.message));
  // SAFETY NET: these tests must never heat, home, move or change settings on the printer. Every non-GET under /api/
  // and under /plugin/kobra_ui/ is intercepted. Only a `run` whose script starts with "RESPOND " may go
  // through (and not even that while FORCE_RUN_FAIL is set). Everything else is recorded in BLOCKED (tests that expect
  // a command read and clear it) and answered here with a fake success; /tune/save gets a fake "saved".
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, route => {
    const req = route.request(); if (req.method() === "GET" || /\/api\/login(\?|$)/.test(req.url())) return route.continue();
    let body = {}; try { body = JSON.parse(req.postData() || "{}"); } catch (e) {}
    if (/\/api\/plugin\/kobra_ui$/.test(req.url()) && body.command === "run" && /^RESPOND /.test(body.script || "") && !FORCE_RUN_FAIL) return route.continue();
    if (/\/plugin\/kobra_ui\/diag$/.test(req.url())) return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });   // the page's own diagnostics beacon
    BLOCKED.push(req.url().replace(/^.*\/(api|plugin\/kobra_ui)\//, "/$1/") + " " + (req.postData() || "").slice(0, 160));
    if (FORCE_RUN_500 && body.command === "run") return route.fulfill({ status: 500, contentType: "text/html", body: "simulated: no socket" });   // makes the page use OctoPrint's fallback (also held here)
    if (FORCE_RUN_FAIL && body.command === "run") {
      // accepted, then Klipper "rejects" it: the plugin's pushed run result with ok:false
      const pg = req.frame().page();
      setTimeout(() => pg.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui",
        { run: { id: id, ok: false, error: "!! Simulated failure (test)" } }), body.id).catch(() => {}), 150);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, id: body.id || "" }) });
    }
    if (FORCE_403 && /\/tune\/(save|queue)$/.test(req.url())) return route.fulfill({ status: 403, contentType: "text/html", body: "Forbidden" });
    if (/\/tune\/save$/.test(req.url())) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: !FORCE_UNCHANGED, diff: "" }) });
    if (body.command === "run") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, id: body.id || "" }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await p.goto("http://octoprint-kobra:5000/?kui=" + route, { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
  await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
  // page-load POSTs from other plugins (klipper log tail, usage tracking) were blocked too; keep them apart from the checks
  p._startup = BLOCKED.splice(0); p.setDefaultTimeout(5000);
  return p;
}
const go = (p, r) => p.evaluate(r => { history.pushState(null, "", "?kui=" + r); dispatchEvent(new PopStateEvent("popstate")); }, r);
const delta = (p, d) => p.evaluate(d => ko.dataFor(document.getElementById("kui")).applyKlipper({ delta: d }), d);
const row = (p, key) => p.evaluate(key => { const v = ko.dataFor(document.getElementById("kui")); const r = (v.tuneKnobs ? v.tuneKnobs() : []).filter(x => x.key === key)[0];
  return r ? { value: r.value(), config: r.config(), changed: r.changed(), dragging: r.dragging() } : null; }, key);
const settings = p => p.evaluate(() => ((ko.dataFor(document.getElementById("kui")).kstat().configfile || {}).settings) || {});
const thumbX = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return Math.round(r.left + r.width / 2); }, sel);
const takeBlocked = () => { const b = BLOCKED.slice(); BLOCKED.length = 0; return b; };
const ack = (p, list) => Promise.all(list.filter(x => /"command":"run"/.test(x)).map(x => p.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { run: { id: id, ok: true } }),
  JSON.parse(x.slice(x.indexOf("{"))).id)));   // Klipper's answer for a command the net held back
const runs = list => list.filter(x => /"command":"run"/.test(x)).map(x => { try { return JSON.parse(x.slice(x.indexOf("{"))).script; } catch (e) { return x; } });

(async () => {
  const b = await chromium.launch(); const p = await open(b, 1600, 1000, "tune");
  try {
    const cfg = await settings(p);
    // Klipper's start time (GET): compared at the end to prove nothing here restarted it
    const READY0 = await p.evaluate(() => fetch(BASEURL + "api/plugin/kobra_ui", { headers: { "X-Api-Key": UI_API_KEY } }).then(r => r.json()).then(j => j.klipper && j.klipper.ready_since));
    // ---------------- view and rows ----------------
    const rows = await p.evaluate(() => [...document.querySelectorAll("#kui-tune-knobs .knob")].filter(e => e.offsetParent)
      .map(e => ({ key: e.dataset.key, name: (e.querySelector(".kname") || {}).firstChild && e.querySelector(".kname").firstChild.textContent.trim() })));
    ok("T5 rail", rows.length === 7 && rows.map(r => r.name).join("|") === "Speed|Flow|Pressure advance|Smooth time|Acceleration|Square corner velocity|Z offset (babystep)"
      && await p.evaluate(() => { const a = document.querySelector('#kui .rail a[href="?kui=tune"]'); return !!a && a.getAttribute("aria-current") === "page" && /Tune/.test(a.textContent); }), rows);
    ok("T5 title", (await p.title()).startsWith("Tune"), await p.title());

    // ---------------- release only ----------------
    takeBlocked();
    const tr = await (await p.$('#kui-tune-knobs .knob[data-key="pa"] .ktrack')).boundingBox();
    await p.mouse.move(tr.x + tr.width * 0.10, tr.y + tr.height / 2); await p.mouse.down();
    for (let i = 1; i <= 5; i++) { await p.mouse.move(tr.x + tr.width * (0.10 + i * 0.01), tr.y + tr.height / 2); await p.waitForTimeout(40); }
    const midDrag = takeBlocked().length;
    await p.mouse.up(); await p.waitForTimeout(500);
    const rel = runs(takeBlocked());
    ok("T5 release only", midDrag === 0 && rel.length === 1 && /^SET_PRESSURE_ADVANCE ADVANCE=0\.\d+$/.test(rel[0]), { midDrag, rel });

    // ---------------- step ----------------
    const acfg = Number((cfg.printer || {}).max_accel);
    await delta(p, { toolhead: { max_accel: acfg } }); await p.waitForTimeout(200);
    await p.click('#kui-tune-knobs .knob[data-key="accel"] .ksteps button[data-d="1000"]'); await p.waitForTimeout(400);
    const st = runs(takeBlocked());
    ok("T5 step", st.length === 1 && st[0] === "SET_VELOCITY_LIMIT ACCEL=" + (acfg + 1000), { acfg, st });

    // ---------------- zoff delta ----------------
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.05] }, toolhead: { homed_axes: "" } }); await p.waitForTimeout(200);
    await p.click('#kui-tune-knobs .knob[data-key="zoff"] .ksteps button[data-d="0.01"]'); await p.waitForTimeout(400);
    const zb1 = takeBlocked(), z1 = runs(zb1); await ack(p, zb1);
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.06] }, toolhead: { homed_axes: "xyz" } }); await p.waitForTimeout(200);
    await p.click('#kui-tune-knobs .knob[data-key="zoff"] .ksteps button[data-d="0.01"]'); await p.waitForTimeout(400);
    const zb2 = takeBlocked(), z2 = runs(zb2); await ack(p, zb2);
    ok("T5 zoff delta", z1.join() === "SET_GCODE_OFFSET Z_ADJUST=0.01" && z2.join() === "SET_GCODE_OFFSET Z_ADJUST=0.01 MOVE=1", { z1, z2 });
    await delta(p, { toolhead: { homed_axes: "" } });

    // ---------------- C1: the Z offset has no tappable / draggable track ----------------
    const ZK = '#kui-tune-knobs .knob[data-key="zoff"]';
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.1] }, toolhead: { homed_axes: "" } }); await p.waitForTimeout(200); takeBlocked();
    const ztr = await (await p.$(ZK + " .ktrack")).boundingBox(), zv0 = (await row(p, "zoff")).value;
    await p.mouse.click(ztr.x + ztr.width * 0.97, ztr.y + ztr.height / 2); await p.waitForTimeout(400);
    const zTap = takeBlocked(), zv1 = (await row(p, "zoff")).value;
    await p.mouse.move(ztr.x + ztr.width * 0.2, ztr.y + ztr.height / 2); await p.mouse.down();
    await p.mouse.move(ztr.x + ztr.width * 0.9, ztr.y + ztr.height / 2, { steps: 6 }); const zDragging = (await row(p, "zoff")).dragging;
    await p.mouse.up(); await p.waitForTimeout(400);
    const zDrag = takeBlocked(), zv2 = (await row(p, "zoff")).value;
    const zSteps = await p.evaluate(s => [...document.querySelectorAll(s + " .ksteps button")].map(b => Number(b.dataset.d)), ZK);
    const zSent = [];
    for (const d of ["0.05", "-0.01", "0.01", "-0.05"]) {
      await p.click(ZK + ' .ksteps button[data-d="' + d + '"]'); await p.waitForTimeout(300);
      const bb = takeBlocked(); zSent.push(...runs(bb)); await ack(p, bb); await p.waitForTimeout(100);
    }
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.1] } }); await p.waitForTimeout(200); takeBlocked();
    await p.focus(ZK + " .kthumb");
    await p.keyboard.press("Home"); await p.keyboard.press("End"); await p.waitForTimeout(600);
    const zHomeEnd = takeBlocked();
    await p.keyboard.press("ArrowUp"); await p.waitForTimeout(300);
    const zArrowB = takeBlocked(), zArrow = runs(zArrowB); await ack(p, zArrowB);
    await p.keyboard.press("PageDown"); await p.waitForTimeout(300);
    const zPageB = takeBlocked(), zPage = runs(zPageB); await ack(p, zPageB);
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.1] } }); await p.waitForTimeout(200); takeBlocked();
    // defence in depth: a change bigger than 0.05 mm asked for directly is refused
    await p.evaluate(() => { const v = ko.dataFor(document.getElementById("kui")), r = v.tuneKnobs().filter(x => x.key === "zoff")[0]; r.send(r.value() + 0.2); r.send(r.value() - 0.06); });
    await p.waitForTimeout(300);
    const zBig = takeBlocked(), zBigT = await p.evaluate(() => [...document.querySelectorAll("#kui .toast")].map(t => t.textContent.trim()).filter(t => /Z offset not changed/.test(t)));
    ok("C1 zoff track: tap and drag send nothing", zTap.length === 0 && zv1 === zv0 && !zDragging && zDrag.length === 0 && zv2 === zv0, { zTap, zv0, zv1, zDragging, zDrag, zv2 });
    ok("C1 zoff steps send only ±0.01 / ±0.05", zSteps.join() === "-0.05,-0.01,0.01,0.05"
      && zSent.join("|") === "SET_GCODE_OFFSET Z_ADJUST=0.05|SET_GCODE_OFFSET Z_ADJUST=-0.01|SET_GCODE_OFFSET Z_ADJUST=0.01|SET_GCODE_OFFSET Z_ADJUST=-0.05", { zSteps, zSent });
    ok("C1 zoff keys: Home/End nothing, an arrow one step", zHomeEnd.length === 0 && zArrow.join() === "SET_GCODE_OFFSET Z_ADJUST=0.01" && zPage.join() === "SET_GCODE_OFFSET Z_ADJUST=-0.05", { zHomeEnd, zArrow, zPage });
    ok("C1 zoff refuses a change over 0.05 mm", zBig.length === 0 && zBigT.length >= 1 && (await row(p, "zoff")).value === 0.1, { zBig, zBigT });

    // ---------------- orange ----------------
    const pacfg = Number((cfg.extruder || {}).pressure_advance);
    // a blocked release above left a local value Klipper never confirmed: move Klipper away and back so the row follows it
    await delta(p, { extruder: { pressure_advance: Math.round((pacfg + 0.02) * 1000) / 1000 } }); await p.waitForTimeout(100);
    await delta(p, { extruder: { pressure_advance: pacfg } }); await p.waitForTimeout(200);
    const same = await p.evaluate(() => document.querySelector('#kui-tune-knobs .knob[data-key="pa"]').classList.contains("is-changed"));
    await delta(p, { extruder: { pressure_advance: Math.round((pacfg + 0.01) * 1000) / 1000 } }); await p.waitForTimeout(200);
    const diff = await p.evaluate(() => document.querySelector('#kui-tune-knobs .knob[data-key="pa"]').classList.contains("is-changed"));
    ok("T5 orange", !same && diff, { pacfg, same, diff });

    // ---------------- push during drag ----------------
    await delta(p, { extruder: { pressure_advance: 0.2 } }); await p.waitForTimeout(300);
    const TH = '#kui-tune-knobs .knob[data-key="pa"] .kthumb';
    await p.mouse.move(tr.x + tr.width * 0.5, tr.y + tr.height / 2); await p.mouse.down();
    await p.mouse.move(tr.x + tr.width * 0.55, tr.y + tr.height / 2, { steps: 4 }); await p.waitForTimeout(100);
    const x0 = await thumbX(p, TH), v0 = (await row(p, "pa")).value;
    await delta(p, { extruder: { pressure_advance: 0.9 } }); await p.waitForTimeout(300);
    const x1 = await thumbX(p, TH), v1 = (await row(p, "pa")).value;
    await p.mouse.up(); await p.waitForTimeout(400);
    const sent = runs(takeBlocked());
    await delta(p, { extruder: { pressure_advance: 0.8 } }); await p.waitForTimeout(400);
    const x2 = await thumbX(p, TH), v2 = (await row(p, "pa")).value;
    ok("T5 push during drag", Math.abs(x1 - x0) <= 1 && v1 === v0 && sent.length === 1 && v2 === 0.8 && Math.abs(x2 - (tr.x + tr.width * 0.8)) <= 3,
      { x0, x1, x2, v0, v1, v2, sent });

    // ---------------- snap back ----------------
    await delta(p, { extruder: { pressure_advance: 0.04 } }); await p.waitForTimeout(200);
    FORCE_RUN_FAIL = true;
    await p.click('#kui-tune-knobs .knob[data-key="pa"] .ksteps button[data-d="0.005"]'); await p.waitForTimeout(60);
    const during = (await row(p, "pa")).value;
    await p.waitForTimeout(800); FORCE_RUN_FAIL = false;
    const sb = runs(takeBlocked()), back = (await row(p, "pa")).value;
    ok("T5 snap back", during === 0.045 && back === 0.04 && sb.join() === "SET_PRESSURE_ADVANCE ADVANCE=0.045", { during, back, sb });

    // ---------------- printer card ----------------
    await go(p, "printer"); await p.waitForTimeout(500);
    const card = () => p.evaluate(() => { const c = document.getElementById("kui-tunecard"); return { vis: !!(c && c.offsetParent), keys: c ? [...c.querySelectorAll(".knob")].map(e => e.dataset.key) : [],
      more: !!(c && c.querySelector('a[href="?kui=tune"]')) }; });
    const idle0 = await card();
    await p.evaluate(`(function (v) { v._fcd = v.fromCurrentData; v.fromCurrentData = function () {}; v.flags({ operational: true, printing: true }); })(${VM})`); await p.waitForTimeout(500);
    const printing = await card();
    await p.screenshot({ path: SHOTS + "tune-t5-printer.png" });
    takeBlocked();
    const ctr = await (await p.$('#kui-tunecard .knob[data-key="zoff"] .ktrack')).boundingBox();
    await p.mouse.click(ctr.x + ctr.width * 0.97, ctr.y + ctr.height / 2); await p.waitForTimeout(300);
    await p.mouse.move(ctr.x + ctr.width * 0.1, ctr.y + ctr.height / 2); await p.mouse.down();
    await p.mouse.move(ctr.x + ctr.width * 0.9, ctr.y + ctr.height / 2, { steps: 5 }); await p.mouse.up(); await p.waitForTimeout(400);
    const cardZ = takeBlocked();
    ok("C1 printer card zoff track sends nothing mid-print", cardZ.length === 0, cardZ);
    await p.evaluate(`(function (v) { v.flags({ operational: true, paused: true }); })(${VM})`); await p.waitForTimeout(300);
    const paused = await card();
    await p.evaluate(`(function (v) { v.fromCurrentData = v._fcd; v.flags({ operational: true }); })(${VM})`); await p.waitForTimeout(300);
    const idle1 = await card();
    ok("T5 printer card", !idle0.vis && printing.vis && printing.keys.join() === "speed,flow,zoff" && printing.more && paused.vis && !idle1.vis, { idle0, printing, paused, idle1 });

    // ---------------- not ready ----------------
    await go(p, "tune"); await p.waitForTimeout(400);
    await delta(p, { webhooks: { state: "shutdown" } }); await p.waitForTimeout(300);
    const nr = await p.evaluate(() => { const ks = [...document.querySelectorAll("#kui-tune-knobs .knob")];
      return { off: ks.every(k => k.classList.contains("is-off") && [...k.querySelectorAll("button")].every(b => b.disabled)),
               reason: (document.getElementById("kui-tune-block") || {}).offsetParent ? document.getElementById("kui-tune-block").textContent.trim() : "" }; });
    await p.click('#kui-tune-knobs .knob[data-key="speed"] .ktrack', { force: true }); await p.waitForTimeout(300);
    const nrSent = takeBlocked();
    await p.screenshot({ path: SHOTS + "tune-t5-notready.png" });
    await delta(p, { webhooks: { state: "ready" } }); await p.waitForTimeout(300);
    ok("T5 not ready", nr.off && /Klipper is shutdown/.test(nr.reason) && nrSent.length === 0, { nr, nrSent });


    // ---------------- T5 follow-ups: keyboard, tap, lost capture ----------------
    const pushTune = (p, t) => p.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }), t);
    const live0 = { gcode_move: { speed_factor: 1, extrude_factor: 1, homing_origin: [0, 0, 0] }, toolhead: { homed_axes: "" } };
    const settle = async () => {   // every row back on its config value (away first, so each row follows)
      const away = { gcode_move: { speed_factor: 1.5, extrude_factor: 1.2, homing_origin: [0, 0, 0.3] }, extruder: { pressure_advance: 0.9, smooth_time: 0.1 },
        toolhead: { max_accel: 7777, square_corner_velocity: 9, homed_axes: "" } };
      await delta(p, away); await p.waitForTimeout(100);
      await delta(p, Object.assign({ extruder: { pressure_advance: pacfg, smooth_time: Number((cfg.extruder || {}).pressure_advance_smooth_time || 0.04) },
        toolhead: { max_accel: acfg, square_corner_velocity: Number((cfg.printer || {}).square_corner_velocity || 5), homed_axes: "" } }, { gcode_move: live0.gcode_move }));
      await p.waitForTimeout(200);
    };
    await settle(); takeBlocked();
    await p.focus('#kui-tune-knobs .knob[data-key="accel"] .kthumb');
    for (let i = 0; i < 10; i++) { await p.keyboard.down("ArrowRight"); await p.waitForTimeout(30); }
    const kMid = takeBlocked().length, kVal = (await row(p, "accel")).value;
    await p.keyboard.up("ArrowRight"); await p.waitForTimeout(400);
    const kSent = runs(takeBlocked());
    ok("T5 keyboard: one command per key press", kMid === 0 && kVal === acfg + 5000 && kSent.length === 1 && kSent[0] === "SET_VELOCITY_LIMIT ACCEL=" + (acfg + 5000), { kMid, kVal, kSent });
    await p.keyboard.press("End"); await p.waitForTimeout(500);
    const kEnd = runs(takeBlocked());
    ok("T5 keyboard: End goes to max", kEnd.length === 1 && kEnd[0] === "SET_VELOCITY_LIMIT ACCEL=20000", kEnd);
    await settle(); takeBlocked();
    // a tap on the thumb without moving sends nothing and keeps the value
    const th = await (await p.$('#kui-tune-knobs .knob[data-key="pa"] .kthumb')).boundingBox();
    const before = (await row(p, "pa")).value;
    await p.mouse.move(th.x + th.width / 2, th.y + th.height / 2); await p.mouse.down(); await p.mouse.up(); await p.waitForTimeout(400);
    const tap = takeBlocked(), after = await row(p, "pa");
    ok("T5 tap on thumb sends nothing", tap.length === 0 && after.value === before && !after.dragging, { tap, before, after });
    // the capture is lost mid-drag (no pointerup): the row lets go and follows Klipper again
    const tr2 = await (await p.$('#kui-tune-knobs .knob[data-key="pa"] .ktrack')).boundingBox();
    await p.mouse.move(tr2.x + tr2.width * 0.3, tr2.y + tr2.height / 2); await p.mouse.down();
    await p.mouse.move(tr2.x + tr2.width * 0.4, tr2.y + tr2.height / 2, { steps: 3 });
    const dragOn = (await row(p, "pa")).dragging;
    await p.evaluate(() => document.querySelector('#kui-tune-knobs .knob[data-key="pa"] .ktrack').releasePointerCapture(1)); await p.waitForTimeout(200);
    const lost = await row(p, "pa");
    await delta(p, { extruder: { pressure_advance: 0.6 } }); await p.waitForTimeout(300);
    const follow = (await row(p, "pa")).value;
    await p.mouse.up(); await p.waitForTimeout(300);
    const lostSent = takeBlocked();
    ok("T5 lost pointer capture clears dragging", dragOn && !lost.dragging && follow === 0.6 && lostSent.length === 0, { dragOn, lost, follow, lostSent });
    await settle(); takeBlocked();

    // ---------------- T6 revert ----------------
    const T = '#kui-tune-knobs .knob';
    await delta(p, { gcode_move: { speed_factor: 1.2, homing_origin: [0, 0, 0.05] }, extruder: { pressure_advance: Math.round((pacfg + 0.01) * 1000) / 1000 }, toolhead: { max_accel: acfg + 1000 } });
    await p.waitForTimeout(300);
    ok("T6 buttons enabled", await p.evaluate(() => !document.getElementById("kui-tune-revert").disabled && !document.getElementById("kui-tune-save").disabled));
    await p.click("#kui-tune-revert"); await p.waitForTimeout(300);
    const rvAsk = takeBlocked().length;
    const askNow = pg => pg.evaluate(() => { const m = [...document.querySelectorAll("#kui .kmodalwrap")].filter(e => getComputedStyle(e).display !== "none" && /kui-conf-h/.test(e.getAttribute("aria-labelledby") || ""))[0]; return m ? m.innerText : null; });
    const rvText = await askNow(p);
    await p.screenshot({ path: SHOTS + "tune-t6-revert.png" });
    await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(500);
    const rv = runs(takeBlocked());
    const wantRv = ["M220 S100", "SET_PRESSURE_ADVANCE ADVANCE=" + pacfg, "SET_VELOCITY_LIMIT ACCEL=" + acfg, "SET_GCODE_OFFSET Z_ADJUST=-0.05"];
    ok("T6 revert", rvAsk === 0 && rv.length === 1 && JSON.stringify(rv[0].split("\n")) === JSON.stringify(wantRv), { rvAsk, rv, wantRv });
    ok("(b) idle revert names the Z offset change", /Z offset: lower 0\.05 mm/.test(rvText || "") && !/left as is/.test(rvText || "") && !/<span/.test(rvText || ""), rvText);
    await settle(); takeBlocked();
    // the dialog's change set is what goes out, even if Klipper's values move while it is open
    await delta(p, { gcode_move: { speed_factor: 1.2, homing_origin: [0, 0, 0.05] }, extruder: { pressure_advance: Math.round((pacfg + 0.01) * 1000) / 1000 }, toolhead: { max_accel: acfg + 1000 } });
    await p.waitForTimeout(300);
    await p.click("#kui-tune-revert"); await p.waitForTimeout(300);
    await delta(p, { gcode_move: { speed_factor: 1 } }); await p.waitForTimeout(300);
    await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(500);
    const rv2 = runs(takeBlocked());
    ok("T6 revert sends the set the dialog showed", rv2.length === 1 && JSON.stringify(rv2[0].split("\n")) === JSON.stringify(wantRv), { rv2, wantRv });
    await settle(); takeBlocked();
    // (b) mid-print (OctoPrint's flags, or Klipper's own print_stats) the Z offset is left out of Revert all
    const midRevert = async how => {
      await delta(p, { gcode_move: { speed_factor: 1.2, homing_origin: [0, 0, 0.4] } }); await p.waitForTimeout(300);
      if (how === "octoprint") await p.evaluate(`(function (v) { v._fcdR = v.fromCurrentData; v.fromCurrentData = function () {}; v.flags({ operational: true, printing: true }); })(${VM})`);
      else await delta(p, { print_stats: { state: "printing" } });
      await p.waitForTimeout(300); takeBlocked();
      await p.evaluate(`${VM}.tuneRevert()`); await p.waitForTimeout(300);
      const text = await askNow(p);
      await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(500);
      const sent = runs(takeBlocked());
      if (how === "octoprint") await p.evaluate(`(function (v) { v.fromCurrentData = v._fcdR; v.flags({ operational: true }); })(${VM})`);
      else await delta(p, { print_stats: { state: "standby" } });
      await settle(); takeBlocked();
      return { text, sent };
    };
    const mrO = await midRevert("octoprint"), mrK = await midRevert("klipper");
    const zoffOut = r => r.sent.length === 1 && !/SET_GCODE_OFFSET/.test(r.sent[0]) && /M220 S100/.test(r.sent[0]) && /Z offset is left as is during a print — use the step buttons/.test(r.text || "") && !/raise|lower/.test(r.text || "");
    ok("(b) mid-print revert sends no SET_GCODE_OFFSET", zoffOut(mrO) && zoffOut(mrK), { mrO, mrK });

    // ---------------- T6 diff dialog and save ----------------
    const pa1 = Math.round((pacfg + 0.01) * 1000) / 1000;
    await delta(p, { extruder: { pressure_advance: pa1 } }); await p.waitForTimeout(300);
    await p.click("#kui-tune-save"); await p.waitForSelector("#kui-tune-diff", { state: "visible" }); await p.waitForTimeout(400);
    const dlg = await p.evaluate(() => { const d = document.getElementById("kui-tune-diff"); return { text: d.innerText,
      add: [...d.querySelectorAll(".d-add")].map(e => e.textContent), del: [...d.querySelectorAll(".d-del")].map(e => e.textContent) }; });
    await p.screenshot({ path: SHOTS + "tune-t6-diff.png" });
    await p.click("#kui-diff-cancel"); await p.waitForTimeout(200);
    const cancelled = takeBlocked(), hidden = await p.evaluate(() => !document.getElementById("kui-tune-diff").offsetParent);
    ok("M2 save dialog idle says Klipper restarts in a few seconds", /Klipper restarts in a few seconds to load them \(heaters and motors switch off\)/.test(dlg.text) && !/after the print/.test(dlg.text), dlg.text.slice(-260));
    ok("T6 diff dialog", dlg.add.some(l => /^\+pressure_advance:/.test(l)) && dlg.del.some(l => /^−pressure_advance:/.test(l)) && !/Z offset: Klipper/.test(dlg.text) && cancelled.length === 0 && hidden, { dlg, cancelled, hidden });

    await p.click("#kui-tune-save"); await p.waitForSelector("#kui-tune-diff", { state: "visible" });
    await p.click("#kui-diff-save"); await p.waitForTimeout(600);
    const sv = takeBlocked();
    ok("T6 save posts", sv.length === 1 && sv[0] === '/plugin/kobra_ui/tune/save {"changes":{"pa":' + pa1 + '}}', sv);
    await settle(); takeBlocked();
    // zoff: saved with the probe command, then noted as pending once Klipper accepts it
    await delta(p, { extruder: { pressure_advance: pa1 }, gcode_move: { homing_origin: [0, 0, 0.05] } }); await p.waitForTimeout(300);
    await p.click("#kui-tune-save"); await p.waitForSelector("#kui-tune-diff", { state: "visible" }); await p.waitForTimeout(300);
    const zline = await p.evaluate(() => document.getElementById("kui-tune-diff").innerText);
    await p.click("#kui-diff-save"); await p.waitForTimeout(700);
    const zs = takeBlocked(), zr = zs.filter(x => /"command":"run"/.test(x));
    const zid = zr.length ? JSON.parse(zr[0].slice(zr[0].indexOf("{"))).id : "";
    await p.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { run: { id: id, ok: true } }), zid); await p.waitForTimeout(600);
    const zp = takeBlocked();
    // I1: the queue is held, Klipper applies the probe offset and it is noted as ours BEFORE printer.cfg changes; then released
    ok("T6 save posts zoff", /Z offset: Klipper applies it to the probe \(Z_OFFSET_APPLY_PROBE\)/.test(zline) && zs.length === 2
      && zs[0] === '/plugin/kobra_ui/tune/queue {"action":"hold","ttl":60}' && runs(zs).join() === "Z_OFFSET_APPLY_PROBE" && /"command":"run"/.test(zs[1])
      && zp.length === 3 && zp[0] === "/plugin/kobra_ui/tune/pending {}" && zp[1] === '/plugin/kobra_ui/tune/save {"changes":{"pa":' + pa1 + '}}'
      && zp[2] === '/plugin/kobra_ui/tune/queue {"action":"release_lease"}', { zline: zline.slice(0, 200), zs, zp });
    await settle(); takeBlocked();
    // (c) the user's own Hold is on: the sequence still takes only its lease and lets go of only that
    const zSeq = async () => {
      await delta(p, { gcode_move: { homing_origin: [0, 0, 0.05] } }); await p.waitForTimeout(300);
      await p.evaluate(`${VM}.tuneSaveOpen()`); await p.waitForSelector("#kui-tune-diff", { state: "visible" }); await p.waitForTimeout(300);
      await p.click("#kui-diff-save"); await p.waitForTimeout(500);
      return takeBlocked();
    };
    await p.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }), { file_changed: false, pending_ours: false, held: true, wizard: false, saved: {} });
    const mh1 = await zSeq(); await ack(p, mh1); await p.waitForTimeout(600);
    const mh2 = takeBlocked();
    const mhAll = mh1.concat(mh2).filter(x => /tune\/queue/.test(x));
    ok("(c) a manual Hold survives the sequence: only its own lease is taken and released", mhAll.length === 2 && mhAll[0] === '/plugin/kobra_ui/tune/queue {"action":"hold","ttl":60}'
      && mhAll[1] === '/plugin/kobra_ui/tune/queue {"action":"release_lease"}' && !mhAll.some(x => /"action":"release"\}/.test(x)), { mh1, mh2 });
    await p.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }), { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });
    await settle(); takeBlocked();
    // (c) no reply for Z_OFFSET_APPLY_PROBE: the page gives up, releases its lease and says so; a late reply does nothing more
    await p.evaluate(`${VM}.tuneSeqTimeout = 700`);
    const to1 = await zSeq(); await p.waitForTimeout(900);
    const to2 = takeBlocked(), toT = await p.evaluate(() => [...document.querySelectorAll("#kui .toast")].map(t => t.textContent.trim()).filter(t => /Couldn't confirm the Z offset save — check the console/.test(t)));
    await ack(p, to1); await p.waitForTimeout(600);
    const to3 = takeBlocked();
    await p.evaluate(`${VM}.tuneSeqTimeout = 90000`);
    ok("(c) sequence timeout releases the lease", runs(to1).join() === "Z_OFFSET_APPLY_PROBE" && to2.length === 1 && to2[0] === '/plugin/kobra_ui/tune/queue {"action":"release_lease"}'
      && toT.length >= 1 && to3.length === 0, { to1, to2, toT, to3 });
    await settle(); takeBlocked();

    // ---------------- T6 saved tick and chip ----------------
    const waiting = { file_changed: true, pending_ours: false, held: false, wizard: false, saved: { pa: pa1 } };
    await p.evaluate(`(function (v) { v._fcd = v.fromCurrentData; v.fromCurrentData = function () {}; v.flags({ operational: true, printing: true }); })(${VM})`); await p.waitForTimeout(300);
    await pushTune(p, waiting); await p.waitForTimeout(400);
    const chipP = await p.evaluate(() => { const c = document.getElementById("kui-tune-chip"); return c ? { text: c.innerText, now: [...c.querySelectorAll("button")].filter(b => b.offsetParent).map(b => b.textContent.trim()) } : null; });
    const tick = await p.evaluate(() => { const t = document.querySelector('#kui-tune-knobs .knob[data-key="pa"] .ktick2'); return !!(t && t.offsetParent); });
    const tickOther = await p.evaluate(() => { const t = document.querySelector('#kui-tune-knobs .knob[data-key="accel"] .ktick2'); return !!(t && t.offsetParent); });
    ok("T6 chip hidden mid-print", !!chipP && /Changes waiting for a restart/.test(chipP.text) && /Pressure advance/.test(chipP.text) && chipP.now.indexOf("Restart now") < 0 && chipP.now.indexOf("Hold") >= 0, chipP);
    ok("T6 saved tick", tick && !tickOther);
    const noteP = await p.evaluate(() => document.querySelector("#kui-tune-diff .kdnote").textContent);
    ok("M2 save dialog mid-print keeps 'after the print'", /Klipper restarts after the print, or when you press Restart now/.test(noteP) && !/few seconds/.test(noteP), noteP);
    await p.evaluate(`(function (v) { v.flags({ operational: true }); })(${VM})`); await p.waitForTimeout(400);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    const chipI = await p.evaluate(() => [...document.querySelectorAll("#kui-tune-chip button")].filter(b => b.offsetParent).map(b => b.textContent.trim()));
    await p.screenshot({ path: SHOTS + "tune-t6-chip.png" });
    takeBlocked();
    await p.click("#kui-chip-now"); await p.waitForTimeout(400);
    const nowAsk = await p.evaluate(() => { const m = [...document.querySelectorAll("#kui .kmodalwrap")].filter(e => getComputedStyle(e).display !== "none" && /kui-conf-h/.test(e.getAttribute("aria-labelledby") || ""))[0]; return m ? m.innerText : null; });
    const nowPre = takeBlocked();
    await p.click("#kui .kmodal .foot .kb.danger:visible"); await p.waitForTimeout(400);
    const nowB = takeBlocked();
    ok("M3 Restart now asks first", !!nowAsk && /Restart Klipper now\?/.test(nowAsk) && /heaters and motors switch off/.test(nowAsk) && nowPre.length === 0, { nowAsk, nowPre });
    await p.click("#kui-chip-hold"); await p.waitForTimeout(400);
    const holdB = takeBlocked();
    ok("T6 chip idle", chipI.indexOf("Restart now") >= 0 && nowB.length === 1 && nowB[0] === '/plugin/kobra_ui/tune/queue {"action":"now"}'
      && holdB.length === 1 && holdB[0] === '/plugin/kobra_ui/tune/queue {"action":"hold"}', { chipI, nowB, holdB });
    await pushTune(p, Object.assign({}, waiting, { held: true })); await p.waitForTimeout(300);
    const relT = await p.evaluate(() => document.getElementById("kui-chip-hold").textContent.trim());
    const toasts = async () => p.evaluate(() => [...document.querySelectorAll("#kui .toast")].map(t => t.className + "|" + t.textContent.trim()));
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {}, restarted: true }); await p.waitForTimeout(400);
    const t1 = await toasts(), gone = await p.evaluate(() => !document.getElementById("kui-tune-chip")), tickGone = await p.evaluate(() => !document.querySelector('#kui-tune-knobs .knob[data-key="pa"] .ktick2') || !document.querySelector('#kui-tune-knobs .knob[data-key="pa"] .ktick2').offsetParent);
    await pushTune(p, { file_changed: true, pending_ours: false, held: false, wizard: false, saved: {}, error: "Klipper is busy" }); await p.waitForTimeout(400);
    const t2 = await toasts();
    ok("T6 restart toasts", relT === "Release" && gone && tickGone && t1.some(t => /Klipper restarted with the new settings/.test(t) && /good/.test(t)) && t2.some(t => /bad/.test(t) && /Klipper is busy/.test(t)), { relT, gone, tickGone, t1, t2 });
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });
    // the probe timeout has its own title; the restart title stays for restart errors
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {}, error: "Paper test left open for 10 minutes: probe aborted and heaters off" }); await p.waitForTimeout(400);
    const t3 = await toasts();
    ok("T6 probe timeout toast title", t3.some(t => /bad/.test(t) && /Paper test aborted/.test(t) && /left open for 10 minutes/.test(t)) && !t3.some(t => /didn't go through/.test(t) && /Paper test/.test(t)), t3);
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });
    // no Settings permission: say so (not "no answer")
    await pushTune(p, waiting); await p.waitForTimeout(300);
    FORCE_403 = true;
    await p.click("#kui-chip-hold"); await p.waitForTimeout(500);
    await delta(p, { extruder: { pressure_advance: pa1 } }); await p.waitForTimeout(300);
    await p.click("#kui-tune-save"); await p.waitForSelector("#kui-tune-diff", { state: "visible" }); await p.waitForTimeout(300);
    await p.click("#kui-diff-save"); await p.waitForTimeout(600);
    FORCE_403 = false;
    const t4 = await toasts(), b403 = takeBlocked();
    ok("T6 403 says Settings permission", t4.filter(t => /You need the Settings permission to do this\./.test(t)).length >= 2 && !t4.some(t => /No answer from OctoPrint/.test(t)) && b403.length === 2, { t4, b403 });
    await settle(); takeBlocked();
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });

    // ---------------- T6 motion ----------------
    await pushTune(p, waiting); await p.waitForTimeout(300);
    const motion = pg => pg.evaluate(() => { const c = document.getElementById("kui-tune-chip"), k = document.querySelector('#kui-tune-knobs .knob[data-key="pa"]');
      k.classList.add("is-saved"); const f = getComputedStyle(k, "::after").animationDuration; k.classList.remove("is-saved");
      return { chip: getComputedStyle(c).animationDuration, flash: f, name: getComputedStyle(c).animationName }; });
    const m1 = await motion(p);
    const pr = await open(b, 1600, 1000, "tune", { reducedMotion: "reduce" });
    await pr.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }), waiting); await pr.waitForTimeout(400);
    const m2 = await motion(pr);
    const sec = x => parseFloat(x) * (/ms$/.test(x) ? 0.001 : 1);
    ok("T6 motion", sec(m1.chip) === 0.2 && sec(m1.flash) === 0.4 && sec(m2.chip) <= 0.08 && sec(m2.flash) <= 0.08 && sec(m2.chip) > 0, { m1, m2 });
    await pr.context().close();
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });
    await p.evaluate(`(function (v) { v.fromCurrentData = v._fcd; })(${VM})`);

    // ---------------- T7 wizards (Z offset paper test) ----------------
    // SAFETY: every M140/M104/G28/PROBE_CALIBRATE/TESTZ/ACCEPT/ABORT/TURN_OFF_HEATERS below is held back by the net.
    // Each page proves the net is on before any wizard is touched: a POST to a made-up plugin path must land in BLOCKED.
    const netOn = async pg => { takeBlocked();
      const st = await pg.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/__netcheck", { method: "POST", headers: { "Content-Type": "application/json", "X-Api-Key": UI_API_KEY }, body: "{}" }).then(r => r.status).catch(e => String(e)));
      const b = takeBlocked(); return st === 200 && b.length === 1 && /__netcheck/.test(b[0]); };
    const fakeIdle = pg => pg.evaluate(`(function (v) { if (!v._fcd7) { v._fcd7 = v.fromCurrentData; v.fromCurrentData = function () {}; }
      v.flags({ operational: true }); v.toolActual(28); v.toolTarget(0); v.bedActual(27); v.bedTarget(0);
      v.applyKlipper({ delta: { webhooks: { state: "ready" }, manual_probe: { is_active: false, z_position: null, z_position_lower: null, z_position_upper: null } } }); })(${VM})`);
    const WIZON = /^\/plugin\/kobra_ui\/tune\/wizard \{"active":true,"token":"w[a-z0-9]{6,39}"\}$/, WIZOFF = /^\/plugin\/kobra_ui\/tune\/wizard \{"active":false,"token":"w[a-z0-9]{6,39}"\}$/;
    const wizOf = pg => pg.evaluate(() => { const v = ko.dataFor(document.getElementById("kui")), w = v.wiz && v.wiz(); return w ? { id: w.id, step: w.step, phase: w.phase } : null; });
    const card7 = pg => pg.evaluate(() => { const c = document.getElementById("kui-wiz"), vis = e => !!(e && e.offsetParent);
      return { vis: vis(c), text: vis(c) ? c.innerText : "", next: vis(document.getElementById("kui-wiz-next")) ? document.getElementById("kui-wiz-next").textContent.trim() : null,
        z: vis(document.getElementById("kui-wiz-z")) ? document.getElementById("kui-wiz-z").textContent.trim() : null }; });
    const confirmBox = pg => pg.evaluate(() => { const m = [...document.querySelectorAll("#kui .kmodalwrap")].filter(e => getComputedStyle(e).display !== "none" && /kui-conf-h/.test(e.getAttribute("aria-labelledby") || ""))[0];
      return m ? m.innerText : null; });
    const yes = pg => pg.click("#kui .kmodal .foot .kb.primary:visible");
    const slideOf = pg => pg.evaluate(() => { const e = document.querySelector("#kui-wiz .wizstep"); const a = e && e.getAnimations ? e.getAnimations() : [];
      return a.length ? a[a.length - 1].effect.getTiming().duration : null; });
    // walk a fresh wizard to the paper step (every command held back by the net)
    const toPaper = async pg => {
      await pg.click("#kui-wiz-start-zoffset"); await pg.waitForTimeout(250); await yes(pg); await pg.waitForTimeout(500);
      await pg.evaluate(`(function (v) { v.toolTarget(150); v.bedTarget(60); v.toolActual(150.4); v.bedActual(59.1); })(${VM})`); await pg.waitForTimeout(300);
      await pg.click("#kui-wiz-next"); await pg.waitForTimeout(250); await yes(pg); await pg.waitForTimeout(500);
      await pg.evaluate(`${VM}.applyKlipper({ delta: { manual_probe: { is_active: true, z_position: 1.2, z_position_lower: null, z_position_upper: null } } })`); await pg.waitForTimeout(400);
    };
    await go(p, "tune"); await p.waitForTimeout(300);
    const net7 = await netOn(p);
    ok("T7 safety net active", net7);
    if (!net7) throw new Error("safety net not active: T7 stopped before touching any wizard");
    await fakeIdle(p); await p.waitForTimeout(300); takeBlocked();

    const list = await p.evaluate(() => [...document.querySelectorAll("#kui-wizlist li")].map(li => ({ id: li.dataset.wiz, text: li.innerText.replace(/\s+/g, " ").trim(),
      start: !!li.querySelector(".wstart:not([disabled])") })));
    await p.evaluate(() => document.getElementById("kui-tune-wiz").scrollIntoView());
    await (await p.$("#kui-tune-wiz")).screenshot({ path: SHOTS + "tune-t7-calibrate.png" });
    ok("T7 calibrate card", list.length === 3 && list.map(x => x.id).join() === "zoffset,pid,rotation" && list[0].start && /Z offset/.test(list[0].text)
      && list[1].start && /PID/.test(list[1].text) && list[2].start && /rotation distance/i.test(list[2].text) && !/Coming next/.test(list[2].text), list);

    // blocked mid-print
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(300);
    const bp = await p.evaluate(() => { const b = document.getElementById("kui-wiz-start-zoffset"), r = document.getElementById("kui-wiz-block");
      return { disabled: !!(b && b.disabled), reason: r && r.offsetParent ? r.textContent.trim() : "" }; });
    await p.click("#kui-wiz-start-zoffset", { force: true }); await p.waitForTimeout(300);
    const bpSent = takeBlocked(), bpWiz = await wizOf(p), bpAsk = await confirmBox(p);
    ok("T7 blocked mid-print", bp.disabled && /print/i.test(bp.reason) && bpSent.length === 0 && !bpWiz && !bpAsk, { bp, bpSent, bpWiz, bpAsk });
    await fakeIdle(p); await p.waitForTimeout(300);
    // M4: Klipper's own print state and readiness block a start too (OctoPrint idle)
    const startState = () => p.evaluate(() => { const b = document.getElementById("kui-wiz-start-zoffset"), r = document.getElementById("kui-wiz-block");
      return { disabled: !!(b && b.disabled), reason: r && r.offsetParent ? r.textContent.trim() : "" }; });
    const ks0 = await p.evaluate(`(function (v) { var k = v.kstat(); return { ps: (k.print_stats || {}).state || "standby", fn: (k.print_stats || {}).filename || "", pr: !!(k.pause_resume || {}).is_paused }; })(${VM})`);
    // a 3D print (a plot/ file would be a plot, which has its own reason: Task 10)
    await delta(p, { print_stats: { state: "printing", filename: "benchy.gcode" } }); await p.waitForTimeout(200);
    const m4p = await startState(); await p.evaluate(`${VM}.wizStart("zoffset")`); await p.waitForTimeout(200); const m4pAsk = await confirmBox(p);
    await delta(p, { print_stats: { state: ks0.ps, filename: ks0.fn }, pause_resume: { is_paused: true } }); await p.waitForTimeout(200);
    const m4z = await startState();
    await delta(p, { pause_resume: { is_paused: ks0.pr }, webhooks: { state: "shutdown" } }); await p.waitForTimeout(200);
    const m4r = await startState(); await p.evaluate(`${VM}.wizStart("zoffset")`); await p.waitForTimeout(200); const m4rAsk = await confirmBox(p);
    await delta(p, { webhooks: { state: "ready" } }); await p.waitForTimeout(200);
    const m4ok = await startState(), m4B = takeBlocked();
    ok("M4 wizard start checks Klipper's print state and readiness", m4p.disabled && /print is running/.test(m4p.reason) && !m4pAsk && m4z.disabled && /paused/.test(m4z.reason)
      && m4r.disabled && /Klipper is shutdown/.test(m4r.reason) && !m4rAsk && !m4ok.disabled && !m4ok.reason && m4B.length === 0 && !(await wizOf(p)), { ks0, m4p, m4z, m4r, m4ok, m4B });
    // M5: the plugin says a wizard is open while none is open here: another screen has one
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: true, saved: {} }); await p.waitForTimeout(300);
    const m5 = await startState(); await p.evaluate(`${VM}.wizStart("zoffset")`); await p.waitForTimeout(300);
    const m5Ask = await confirmBox(p), m5B = takeBlocked(), m5T = await toasts();
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} }); await p.waitForTimeout(300);
    const m5off = await startState();
    ok("M5 refused while a calibration is open on another screen", m5.disabled && /A calibration is open on another screen/.test(m5.reason) && !m5Ask && m5B.length === 0 && !(await wizOf(p))
      && m5T.some(t => /A calibration is open on another screen/.test(t)) && !m5off.disabled, { m5, m5Ask, m5B, m5off });

    // the confirm gates the heating; Back sends nothing
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(300);
    const ask = await confirmBox(p);
    await p.screenshot({ path: SHOTS + "tune-t7-confirm.png" });
    await p.click("#kui .kmodal .foot .kb:not(.primary):not(.danger):visible"); await p.waitForTimeout(400);
    const askSent = takeBlocked(), askWiz = await wizOf(p);
    ok("T7 confirm gates heat", !!ask && /heat/i.test(ask) && /60 °C/.test(ask) && /150 °C/.test(ask) && askSent.length === 0 && !askWiz, { ask, askSent, askWiz });

    // the four steps
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(600);
    const s1b = takeBlocked(), s1 = runs(s1b), s1card = await card7(p), s1w = await wizOf(p);
    await ack(p, s1b);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t7-z1-heat.png" });
    const notYet = await p.evaluate(`(function (v) { v.toolTarget(150); v.bedTarget(60); v.toolActual(140); v.bedActual(60); return v.wiz().step; })(${VM})`);
    const slide = await p.evaluate(`(function (v) { v.toolActual(149.2); v.bedActual(58.5); var e = document.querySelector("#kui-wiz .wizstep"), a = e.getAnimations ? e.getAnimations() : [];
      return { step: v.wiz().step, ms: a.length ? a[a.length - 1].effect.getTiming().duration : null, easing: a.length ? a[a.length - 1].effect.getTiming().easing : null }; })(${VM})`);
    await p.waitForTimeout(400);
    const s2card = await card7(p);
    await p.screenshot({ path: SHOTS + "tune-t7-z2-probe.png" });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300);
    const ask2 = await confirmBox(p), s2pre = takeBlocked();
    await yes(p); await p.waitForTimeout(600);
    const s2b = takeBlocked(), s2 = runs(s2b);
    await p.evaluate(`${VM}.applyKlipper({ delta: { manual_probe: { is_active: true, z_position: 1.2, z_position_lower: null, z_position_upper: null } } })`); await p.waitForTimeout(500);
    await ack(p, s2b); await p.waitForTimeout(200);
    const s3w = await wizOf(p), s3card = await card7(p);
    await p.click('#kui-wiz .wpad button[data-d="-0.025"]'); await p.waitForTimeout(400);
    const nb = takeBlocked(), nudge = runs(nb); await ack(p, nb);
    const zMid = await p.evaluate(`new Promise(function (res) { ${VM}.applyKlipper({ delta: { manual_probe: { z_position: 1.175 } } });
      setTimeout(function () { res(document.getElementById("kui-wiz-z").textContent.trim()); }, 70); })`); await p.waitForTimeout(400);
    const zEnd = (await card7(p)).z;
    await p.screenshot({ path: SHOTS + "tune-t7-z3-paper.png" });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const accB = takeBlocked(), acc = runs(accB);
    await p.evaluate(`${VM}.applyKlipper({ delta: { manual_probe: { is_active: false, z_position: null } } })`); await p.waitForTimeout(200);
    const busyW = await wizOf(p);
    await ack(p, accB); await p.waitForTimeout(600);
    const afterB = takeBlocked(); await ack(p, afterB); await p.waitForTimeout(300);
    const s4w = await wizOf(p), s4card = await card7(p);
    await p.screenshot({ path: SHOTS + "tune-t7-z4-done.png" });
    ok("T7 steps", s1b.some(x => WIZON.test(x)) && s1.length === 1 && s1[0] === "M140 S60\nM104 S150"
      && s1w && s1w.step === 0 && notYet === 0 && slide.step === 1 && /Home and probe/.test(s2card.next || "")
      && !!ask2 && /hom/i.test(ask2) && s2pre.length === 0 && s2.length === 1 && s2[0] === "G28\nPROBE_CALIBRATE"
      && s3w && s3w.step === 2 && s3card.z === "1.200" && nudge.join() === "TESTZ Z=-0.025" && zEnd === "1.175"
      && acc.join() === "ACCEPT" && busyW && busyW.step === 2
      && afterB.length === 3 && afterB[0] === "/plugin/kobra_ui/tune/pending {}" && runs(afterB).join() === "TURN_OFF_HEATERS" && WIZOFF.test(afterB[2])
      && s4w && s4w.step === 3 && /next restart/i.test(s4card.text),
      { s1b, s1w, notYet, slide, next2: s2card.next, ask2, s2pre, s2, s3w, z3: s3card.z, nudge, zMid, zEnd, acc, busyW, afterB, s4w, s4: s4card.text.slice(0, 200) });
    ok("I3 the done step releases the wizard flag, the card stays", WIZOFF.test(afterB[2] || "") && s4w && s4w.step === 3 && s4card.vis && /Z offset saved/.test(s4card.text), { afterB, s4w });
    ok("T7 Z reading counts (180 ms)", Number(zMid) < 1.2 && Number(zMid) > 1.175 && zEnd === "1.175", { zMid, zEnd });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const fin = takeBlocked(), finW = await wizOf(p), finStore = await p.evaluate(() => sessionStorage.getItem("kobra_ui.wizard"));
    ok("T7 done closes", fin.length === 0 && !finW && !finStore, { fin, finW, finStore });
    ok("T7 slide", slide.ms === 220 && /cubic-bezier\(0?\.2, ?0?\.8, ?0?\.2, ?1\)/.test(slide.easing || ""), slide);

    // cancel on the paper step
    await fakeIdle(p); takeBlocked();
    await toPaper(p); const cw = await wizOf(p); takeBlocked();
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(500);
    const cb = takeBlocked(), cr = runs(cb);
    ok("T7 cancel", cw && cw.step === 2 && cr.join() === "ABORT\nTURN_OFF_HEATERS" && cb.some(x => WIZOFF.test(x)) && !(await wizOf(p)), { cw, cb });

    // the probe is aborted elsewhere (the plugin's 10 minute timeout): the wizard says so; an error from before this run is ignored
    await fakeIdle(p); takeBlocked();
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {}, error: "Paper test left open for 10 minutes: probe aborted and heaters off" });
    await p.waitForTimeout(100);
    await toPaper(p); takeBlocked();
    await p.evaluate(`${VM}.applyKlipper({ delta: { manual_probe: { is_active: false, z_position: null } } })`); await p.waitForTimeout(200);
    const staleText = (await card7(p)).text;
    ok("T7 lost ignores an error from before the run", /Paper test aborted/.test(staleText) && /aborted or ended elsewhere/.test(staleText) && !/10 minutes/.test(staleText), staleText.slice(0, 260));
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: true, saved: {}, error: "Paper test left open for 10 minutes: probe aborted and heaters off" }); await p.waitForTimeout(400);
    const lostW = await wizOf(p), lostCard = await card7(p), lostSent7 = takeBlocked();
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const lostClose = takeBlocked();
    ok("T7 probe aborted elsewhere", lostW && lostW.phase === "lost" && /aborted/i.test(lostCard.text) && /10 minutes/.test(lostCard.text) && lostSent7.length === 0
      && runs(lostClose).join() === "TURN_OFF_HEATERS" && lostClose.some(x => WIZOFF.test(x)) && !(await wizOf(p)), { lostW, lost: lostCard.text.slice(0, 240), lostSent: lostSent7, lostClose });
    await pushTune(p, { file_changed: false, pending_ours: false, held: false, wizard: false, saved: {} });

    // a print starting mid-wizard closes it and sends no cleanup (the heaters belong to the print)
    await fakeIdle(p); takeBlocked();
    await toPaper(p); takeBlocked();
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(400);
    const pmB = takeBlocked(), pmW = await wizOf(p), pmT = await toasts();
    ok("T7 print starting mid-wizard closes it without cleanup", !pmW && runs(pmB).length === 0 && pmB.length === 1 && WIZOFF.test(pmB[0])
      && pmT.some(t => /Calibration closed/.test(t) && /heaters were left alone/.test(t)), { pmW, pmB, pmT });
    await fakeIdle(p); await p.waitForTimeout(200); takeBlocked();

    // Feels right (ACCEPT) waits for Klipper to be ready
    await toPaper(p); takeBlocked();
    await delta(p, { webhooks: { state: "shutdown" } }); await p.waitForTimeout(300);
    const nrA = await p.evaluate(() => ({ dis: document.getElementById("kui-wiz-next").disabled, hold: (document.getElementById("kui-wiz-hold") || {}).textContent }));
    await p.click("#kui-wiz-next", { force: true }); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const nrAB = takeBlocked();
    await delta(p, { webhooks: { state: "ready" } }); await p.waitForTimeout(300);
    ok("T7 Feels right needs Klipper ready", nrA.dis && /Klipper is shutdown/.test(nrA.hold || "") && nrAB.length === 0, { nrA, nrAB });

    // ACCEPT sent through OctoPrint's fallback (no reply from Klipper): no /tune/pending, the user is told to check the console
    FORCE_RUN_500 = true;
    await p.click("#kui-wiz-next"); await p.waitForTimeout(800);
    FORCE_RUN_500 = false;
    const fbB = takeBlocked(), fbW = await wizOf(p), fbCard = await card7(p);
    const fbCmds = fbB.filter(x => /\/api\/printer\/command /.test(x)).map(x => JSON.parse(x.slice(x.indexOf("{"))).commands.join("|"));
    ok("T7 ACCEPT without a reply", !fbB.some(x => /tune\/pending/.test(x)) && fbCmds.join() === "ACCEPT,TURN_OFF_HEATERS" && fbW && fbW.step === 3
      && /Check the console/.test(fbCard.text) && /SAVE_CONFIG/.test(fbCard.text), { fbB, fbCmds, fbW, card: fbCard.text.slice(0, 260) });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400); takeBlocked();

    // heater targets cleared elsewhere (FIRMWARE_RESTART): the heat step stops waiting and says so
    await fakeIdle(p); takeBlocked();
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    await p.evaluate(`(function (v) { v.toolTarget(150); v.bedTarget(60); v.toolActual(80); })(${VM})`); await p.waitForTimeout(200);
    const hlEarly = await wizOf(p);
    await p.evaluate(`(function (v) { v.wiz().data.sentAt = Date.now() - 20000; v.toolTarget(0); v.bedTarget(0); v.toolActual(79); })(${VM})`); await p.waitForTimeout(300);
    const hlW = await wizOf(p), hlCard = await card7(p), hlSent = takeBlocked();
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const hlClose = takeBlocked();
    ok("T7 heat targets cleared elsewhere", hlEarly.phase === "wait" && hlW && hlW.phase === "lost" && /Heating stopped/.test(hlCard.text) && hlSent.length === 0
      && runs(hlClose).join() === "TURN_OFF_HEATERS" && hlClose.some(x => WIZOFF.test(x)) && !(await wizOf(p)), { hlEarly, hlW, card: hlCard.text.slice(0, 240), hlSent, hlClose });

    // reload mid-wizard: Continue / Abort and cool down (the net is per context, so it survives the reload)
    await fakeIdle(p); takeBlocked();
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    const stored = await p.evaluate(() => sessionStorage.getItem("kobra_ui.wizard"));
    await p.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
    await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    const reloadStartup = takeBlocked();
    const net7r = await netOn(p);
    ok("T7 safety net active after reload", net7r);
    if (!net7r) throw new Error("safety net not active after reload");
    const offer = await p.evaluate(() => { const c = document.getElementById("kui-wiz"), vis = e => !!(e && e.offsetParent);
      return { card: vis(c), cont: vis(document.getElementById("kui-wiz-continue")), abort: vis(document.getElementById("kui-wiz-abort")) ? document.getElementById("kui-wiz-abort").textContent.trim() : "" }; });
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t7-reload.png" });
    await p.click("#kui-wiz-abort"); await p.waitForTimeout(500);
    const ab = takeBlocked();
    ok("T7 reload", !!stored && /"id":"zoffset"/.test(stored) && /"token":"w[a-z0-9]+"/.test(stored) && offer.card && offer.cont && offer.abort === "Abort and cool down"
      && runs(ab).join() === "TURN_OFF_HEATERS" && ab.some(x => WIZOFF.test(x)) && !(await wizOf(p))
      && !(await p.evaluate(() => sessionStorage.getItem("kobra_ui.wizard"))), { stored, offer, ab, reloadStartup: reloadStartup.filter(x => /kobra_ui/.test(x)) });

    // reload again: Continue is refused while Klipper isn't ready, and a print running closes it without sending anything
    await fakeIdle(p); takeBlocked();
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    await p.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
    await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    takeBlocked();
    const net7r2 = await netOn(p);
    ok("T7 safety net active after the second reload", net7r2);
    if (!net7r2) throw new Error("safety net not active after the second reload");
    await fakeIdle(p); await p.waitForTimeout(300);
    await delta(p, { webhooks: { state: "shutdown" } }); await p.waitForTimeout(300);
    const cont = await p.evaluate(() => ({ phase: ko.dataFor(document.getElementById("kui")).wiz().phase, dis: document.getElementById("kui-wiz-continue").disabled,
      hold: (document.getElementById("kui-wiz-hold") || {}).textContent }));
    await p.evaluate(`${VM}.wizContinue()`); await p.waitForTimeout(200);
    const contAfter = (await wizOf(p)).phase;
    await delta(p, { webhooks: { state: "ready" } }); await p.waitForTimeout(300);
    ok("T7 Continue refused while not ready", cont.phase === "resume" && cont.dis && /Klipper is shutdown/.test(cont.hold || "") && contAfter === "resume", { cont, contAfter });
    takeBlocked();
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(400);
    const prB = takeBlocked(), prW = await wizOf(p);
    ok("T7 abort while printing sends nothing", !prW && runs(prB).length === 0 && prB.every(x => WIZOFF.test(x)) && !(await p.evaluate(() => sessionStorage.getItem("kobra_ui.wizard"))), { prW, prB });
    await fakeIdle(p); await p.waitForTimeout(200); takeBlocked();

    // reduced motion: the step change is a short fade
    const pr7 = await open(b, 1600, 1000, "tune", { reducedMotion: "reduce" });
    const net7m = await netOn(pr7);
    ok("T7 safety net active (reduced motion page)", net7m);
    if (!net7m) throw new Error("safety net not active on the reduced motion page");
    await fakeIdle(pr7); await pr7.waitForTimeout(300); takeBlocked();
    await pr7.click("#kui-wiz-start-zoffset"); await pr7.waitForTimeout(250); await yes(pr7); await pr7.waitForTimeout(500); takeBlocked();
    const slideR = await pr7.evaluate(`(function (v) { v.toolTarget(150); v.bedTarget(60); v.toolActual(150); v.bedActual(60); var e = document.querySelector("#kui-wiz .wizstep"), a = e.getAnimations ? e.getAnimations() : [];
      return { step: v.wiz().step, ms: a.length ? a[a.length - 1].effect.getTiming().duration : null, frames: a.length ? a[a.length - 1].effect.getKeyframes().map(f => f.transform || "") : null }; })(${VM})`);
    await pr7.click("#kui-wiz-cancel"); await pr7.waitForTimeout(400);
    const rc = takeBlocked();
    ok("T7 slide reduced", slideR.step === 1 && slideR.ms !== null && slideR.ms <= 80 && slideR.frames.every(f => !f || f === "none") && runs(rc).join() === "TURN_OFF_HEATERS", { slideR, rc });
    ok("T7 reduced page: no page errors", pr7._errs.length === 0, pr7._errs.join(" | "));
    await pr7.context().close();

    // phone with the wizard open on the paper step
    const ph7 = await open(b, 390, 844, "tune", { hasTouch: true, isMobile: true });
    const net7p = await netOn(ph7);
    ok("T7 safety net active (phone page)", net7p);
    if (!net7p) throw new Error("safety net not active on the phone page");
    await fakeIdle(ph7); await ph7.waitForTimeout(300); takeBlocked();
    await ph7.evaluate(() => document.getElementById("kui-tune-wiz").scrollIntoView());
    await toPaper(ph7); takeBlocked();
    await ph7.waitForTimeout(600);   // the app scrolled the step card into view when the wizard opened
    const phTop = await ph7.evaluate(() => { const c = document.getElementById("kui-wiz").getBoundingClientRect(), hd = document.querySelector("#kui-tune .top").getBoundingClientRect(); return c.top >= hd.bottom - 1; });
    await ph7.screenshot({ path: SHOTS + "tune-t7-phone.png" });
    const phFit = await ph7.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("kui-main").scrollWidth <= document.getElementById("kui-main").clientWidth
      && [...document.querySelectorAll("#kui-wiz .wpad button, #kui-wiz-next, #kui-wiz-cancel")].every(e => { const r = e.getBoundingClientRect(); return r.right <= innerWidth && r.left >= 0 && r.height >= 40; }));
    await ph7.click("#kui-wiz-cancel"); await ph7.waitForTimeout(400);
    const phc = takeBlocked();
    ok("T7 phone", phFit && phTop && runs(phc).join() === "ABORT\nTURN_OFF_HEATERS", { phFit, phTop, phc });
    ok("T7 phone: no page errors", ph7._errs.length === 0, ph7._errs.join(" | "));
    await ph7.context().close();

    // ---------------- T8 PID wizard ----------------
    // SAFETY: PID_HOTEND / PID_BED / RESTART and the emergency stop (POST /api/plugin/kobra_ui {"command":"estop"} plus M112 via
    // /api/printer/command) are all held back by the net: only a `run` whose script starts with "RESPOND " goes through.
    // Run completion is simulated with a pushed {run: {id, ok}}, Klipper's new values with applyKlipper, temperatures by calling
    // the page's (wrapped) fromCurrentData directly.
    await go(p, "tune"); await p.waitForTimeout(300);
    const net8 = await netOn(p);
    ok("T8 safety net active", net8);
    if (!net8) throw new Error("safety net not active: T8 stopped before touching the PID wizard");
    await fakeIdle(p); await p.waitForTimeout(300); takeBlocked();
    const OLD_BED = (cfg.heater_bed || {});
    const yesDanger = pg => pg.click("#kui .kmodal .foot .kb.danger:visible");
    const NEW_BED = { control: "pid", pid_kp: "61.302", pid_ki: "1.205", pid_kd: "779.871" };
    const noPending = pg => pg.evaluate(`${VM}.applyKlipper({ delta: { configfile: { save_config_pending: false, save_config_pending_items: { heater_bed: null } } } })`);
    const pidCard = pg => pg.evaluate(() => { const vis = e => !!(e && e.offsetParent), q = s => document.querySelector(s);
      const line = q("#kui-pid-line"), tgt = q("#kui-pid-target"), err = q("#kui-pid-err");
      return { line: line ? (line.getAttribute("points") || "").trim().split(/\s+/).filter(Boolean).length : null,
        target: tgt ? (tgt.getAttribute("points") || "").trim().split(/\s+/).filter(Boolean).length : null, dash: tgt ? getComputedStyle(tgt).strokeDasharray : null,
        err: vis(err) ? err.textContent.trim() : "", temp: q("#kui-pid-temp") ? q("#kui-pid-temp").value : null,
        next: vis(q("#kui-wiz-next")) ? q("#kui-wiz-next").textContent.trim() : null, nextOn: !!(q("#kui-wiz-next") && !q("#kui-wiz-next").disabled),
        cancel: vis(q("#kui-wiz-cancel")) ? q("#kui-wiz-cancel").textContent.trim() : null, cancelOn: !!(q("#kui-wiz-cancel") && !q("#kui-wiz-cancel").disabled),
        rows: [...document.querySelectorAll("#kui-pid-table tbody tr")].map(r => [...r.children].map(c => c.textContent.trim())) }; });
    // Klipper's pushed heater status (the graph's source), one push every 15 ms
    const feed = (pg, n, heater, target) => pg.evaluate(`(async function (v) {
      for (var i = 0; i < ${n}; i++) { var d = {}; d["${heater}"] = { temperature: 31 + i * 1.7 + (i > 14 ? Math.sin(i) * 3 : 0), target: ${target} };
        v.applyKlipper({ delta: d }); await new Promise(function (r) { setTimeout(r, 15); }); } })(${VM})`);
    // simulated Klipper state: idle_timeout state and the bed's target
    const busyK = (pg, idle, target) => pg.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "${idle}" }, heater_bed: { target: ${target} } } })`);
    // to the armed run step with the bed and a target
    const toPidRun = async (pg, temp) => {
      await pg.click("#kui-wiz-start-pid"); await pg.waitForTimeout(500);
      await pg.click("#kui-pid-bed"); await pg.fill("#kui-pid-temp", String(temp)); await pg.waitForTimeout(150);
      await pg.click("#kui-wiz-next"); await pg.waitForTimeout(400);
    };
    await noPending(p);

    // hotend: default 220, the confirm names the part fan; Back sends nothing, Cancel before the start sends no G-code
    await p.click("#kui-wiz-start-pid"); await p.waitForTimeout(500);
    const h0 = await pidCard(p), h0b = takeBlocked();
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300);
    const askH = await confirmBox(p);
    await p.click("#kui .kmodal .foot .kb:not(.primary):not(.danger):visible"); await p.waitForTimeout(300);
    const askHb = takeBlocked(), armedH = await wizOf(p);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(400);
    const cancelH = takeBlocked();
    ok("T8 hotend defaults and confirm", h0.temp === "220" && h0b.length === 1 && WIZON.test(h0b[0]) && !!askH
      && /Heats the hotend to 220 °C and cycles it for a few minutes; the part fan runs at full speed/.test(askH) && askHb.length === 0
      && armedH && armedH.id === "pid" && armedH.step === 1 && armedH.phase === "armed" && runs(cancelH).length === 0 && cancelH.length === 1 && WIZOFF.test(cancelH[0]) && !(await wizOf(p)),
      { h0, h0b, askH, askHb, armedH, cancelH });

    // T8 command: bed 120 is refused inline, 65 goes out as PID_BED TEMP=65 after the confirm
    await p.click("#kui-wiz-start-pid"); await p.waitForTimeout(500); takeBlocked();
    await p.click("#kui-pid-bed"); await p.waitForTimeout(150);
    const bedDef = (await pidCard(p)).temp;
    await p.fill("#kui-pid-temp", "120"); await p.waitForTimeout(200);
    const c120 = await pidCard(p);
    await p.click("#kui-wiz-next", { force: true }); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const s120 = takeBlocked(), w120 = await wizOf(p);
    await p.fill("#kui-pid-temp", "65"); await p.waitForTimeout(150);
    await p.screenshot({ path: SHOTS + "tune-t8-pick.png" });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300);
    const askB = await confirmBox(p), preB = takeBlocked();
    await yes(p); await p.waitForTimeout(500);
    const cmdB = takeBlocked(), cmd8 = runs(cmdB), busy8 = await wizOf(p);
    ok("T8 command", bedDef === "60" && /40–100 °C/.test(c120.err) && !c120.nextOn && s120.length === 0 && w120.step === 0
      && !!askB && /Heats the bed to 65 °C/.test(askB) && !/part fan/.test(askB) && preB.length === 0
      && cmdB.length === 1 && cmd8.join() === "PID_BED TEMP=65" && busy8 && busy8.step === 1 && busy8.phase === "busy",
      { bedDef, c120, s120, w120, askB, preB, cmdB, busy8 });

    // T8 cancel is estop: Cancel while PID_CALIBRATE runs asks for an emergency stop; Back sends nothing and keeps running
    const ce = await pidCard(p);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    const askE = await confirmBox(p);
    await p.click("#kui .kmodal .foot .kb:not(.primary):not(.danger):visible"); await p.waitForTimeout(400);
    const eB = takeBlocked(), eW = await wizOf(p);
    ok("T8 cancel is estop", ce.cancel === "Emergency stop…" && ce.cancelOn && !!askE && /emergency stop/i.test(askE) && eB.length === 0 && eW && eW.phase === "busy",
      { ce: { cancel: ce.cancel, on: ce.cancelOn }, askE, eB, eW });

    // T8 graph: 20 samples of the bed → 20 points on the line, target dashed
    // the real printer keeps pushing its bed temperature too, so the check counts the fed readings among the samples
    const samples = pg => pg.evaluate(() => ko.dataFor(document.getElementById("kui")).wizPidSamples().map(e => Math.round(e.a * 1000) / 1000));
    const FED = Array.from({ length: 20 }, (_, i) => Math.round((31 + i * 1.7 + (i > 14 ? Math.sin(i) * 3 : 0)) * 1000) / 1000);
    await feed(p, 20, "heater_bed", 65); await p.waitForTimeout(300);
    const nS0 = (await samples(p)).length;
    await p.evaluate(`${VM}.applyKlipper({ delta: { gcode_move: { speed_factor: 1 } } })`);   // a push without the bed adds nothing
    const sm8 = await samples(p), g8 = await pidCard(p);
    const fedIn = sm8.filter(a => FED.indexOf(a) >= 0);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t8-graph.png" });
    ok("T8 graph", JSON.stringify(fedIn) === JSON.stringify(FED) && g8.line === sm8.length && sm8.length === nS0 && g8.target >= 2 && !!g8.dash && g8.dash !== "none",
      { line: g8.line, samples: sm8.length, fed: fedIn.length, target: g8.target, dash: g8.dash });

    // T8 result: Klipper reports the new values, the run finishes → old vs new
    await p.evaluate(d => ko.dataFor(document.getElementById("kui")).applyKlipper({ delta: { configfile: { save_config_pending: true, save_config_pending_items: { heater_bed: d } } } }), NEW_BED);
    await ack(p, cmdB); await p.waitForTimeout(500);
    const r8 = await pidCard(p), r8w = await wizOf(p);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t8-result.png" });
    const kp = r8.rows.filter(r => r[0] === "Kp")[0] || [];
    ok("T8 result", r8w && r8w.step === 2 && r8.rows.length === 3 && kp[1] === Number(OLD_BED.pid_kp).toFixed(3) && kp[2] === "61.302"
      && r8.next === "Save" && r8.cancel === "Discard…" && r8.line >= 20, { r8w, rows: r8.rows, next: r8.next, cancel: r8.cancel, old: OLD_BED.pid_kp });

    // T8 save: POST /tune/pending, then the done step, Done closes
    takeBlocked();
    await p.click("#kui-wiz-next"); await p.waitForTimeout(500);
    const sv8 = takeBlocked(), sw8 = await wizOf(p), sc8 = await card7(p);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const sd8 = takeBlocked();
    ok("T8 save", sv8.length === 2 && sv8[0] === "/plugin/kobra_ui/tune/pending {}" && WIZOFF.test(sv8[1]) && sw8 && sw8.step === 3 && /next restart/i.test(sc8.text)
      && sd8.length === 0 && !(await wizOf(p)), { sv8, sw8, sc8: sc8.text.slice(0, 200), sd8 });

    // T8 discard: confirm → RESTART (held back); declining keeps the values and closes the wizard without a command
    const toResult = async pg => {
      await noPending(pg); await toPidRun(pg, 65); await pg.click("#kui-wiz-next"); await pg.waitForTimeout(250); await yes(pg); await pg.waitForTimeout(500);
      const b = takeBlocked();
      await pg.evaluate(d => ko.dataFor(document.getElementById("kui")).applyKlipper({ delta: { configfile: { save_config_pending: true, save_config_pending_items: { heater_bed: d } } } }), NEW_BED);
      await ack(pg, b); await pg.waitForTimeout(500); takeBlocked(); return runs(b);
    };
    const dRun = await toResult(p), dW = await wizOf(p);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    const askD = await confirmBox(p), dPre = takeBlocked();
    await yesDanger(p); await p.waitForTimeout(500);
    const dB = takeBlocked();
    ok("T8 discard", dRun.join() === "PID_BED TEMP=65" && dW && dW.step === 2 && !!askD && /Restart Klipper to drop the new values\?/.test(askD) && dPre.length === 0
      && runs(dB).join() === "RESTART" && dB.length === 2 && dB.some(x => WIZOFF.test(x)) && !(await wizOf(p)), { dRun, dW, askD, dPre, dB });
    await toResult(p);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    await p.click("#kui .kmodal .foot .kb:not(.primary):not(.danger):visible"); await p.waitForTimeout(500);
    const kB = takeBlocked(), kT = await toasts();
    ok("T8 discard declined keeps them", runs(kB).length === 0 && kB.length === 1 && WIZOFF.test(kB[0]) && !(await wizOf(p)) && kT.some(t => /SAVE_CONFIG/.test(t)), { kB, kT: kT.slice(-2) });

    // emergency stop confirmed: the estop command and M112 are both held back by the net, the wizard closes
    await noPending(p); await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500);
    const eRun = runs(takeBlocked());
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300); await yesDanger(p); await p.waitForTimeout(600);
    const esB = takeBlocked();
    ok("T8 emergency stop held by the net", eRun.join() === "PID_BED TEMP=65" && esB.some(x => /^\/api\/plugin\/kobra_ui \{"command":"estop"/.test(x))
      && esB.some(x => /^\/api\/printer\/command .*M112/.test(x)) && esB.some(x => WIZOFF.test(x)) && runs(esB).length === 0 && !(await wizOf(p)), { eRun, esB });
    await noPending(p);

    // a page that loads with a stored wizard while a print runs: the token is released and the wizard closed, nothing sent
    await p.evaluate(`(function (v) { v.flags({ operational: true, printing: true });
      sessionStorage.setItem("kobra_ui.wizard", JSON.stringify({ id: "pid", step: 1, data: { heater: "heater_bed", tempText: "65" }, phase: "busy", token: "wprintload1" })); })(${VM})`);
    await p.waitForTimeout(200); takeBlocked();
    await p.evaluate(`${VM}.wizResume()`); await p.waitForTimeout(400);
    const plB = takeBlocked(), plW = await wizOf(p), plT = await toasts(), plS = await p.evaluate(() => sessionStorage.getItem("kobra_ui.wizard"));
    ok("T8 load while printing releases the wizard", plB.length === 1 && plB[0] === '/plugin/kobra_ui/tune/wizard {"active":false,"token":"wprintload1"}' && !plW && !plS
      && plT.some(t => /Calibration closed/.test(t) && /print is running/.test(t)), { plB, plW, plS, plT: plT.slice(-2) });
    await fakeIdle(p); await p.waitForTimeout(200); takeBlocked();

    // ---------------- T8 fix round 1: Klipper still busy with a PID run ----------------
    const BACK = "#kui .kmodal .foot .kb:not(.primary):not(.danger):visible";
    const setPending = pg => pg.evaluate(d => ko.dataFor(document.getElementById("kui")).applyKlipper({ delta: { configfile: { save_config_pending: true, save_config_pending_items: { heater_bed: d } } } }), NEW_BED);
    // (b) Klipper's queue is busy ("Printing", heater target 0): a fresh wizard can't queue a PID run behind it
    await noPending(p); await busyK(p, "Printing", 0); await p.waitForTimeout(200); takeBlocked();
    await toPidRun(p, 65); takeBlocked();
    const ar = await p.evaluate(() => ({ dis: document.getElementById("kui-wiz-next").disabled, hold: (document.getElementById("kui-wiz-hold") || {}).textContent }));
    await p.click("#kui-wiz-next", { force: true }); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const arB = takeBlocked(), arAsk = await confirmBox(p);
    ok("T8 (b) start refused while Klipper's queue is busy", ar.dis && /Klipper is still busy with a command/.test(ar.hold || "") && arB.length === 0 && !arAsk, { ar, arB, arAsk });
    // (c) a heater preheated by hand ("Ready", target 65, nothing sent by this run) doesn't block: the confirm opens, Back sends nothing
    await busyK(p, "Ready", 65); await p.waitForTimeout(200);
    const pre = await p.evaluate(() => ({ on: !document.getElementById("kui-wiz-next").disabled, hold: (document.getElementById("kui-wiz-hold") || {}).textContent.trim() }));
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300);
    const preAsk = await confirmBox(p);
    await p.click(BACK); await p.waitForTimeout(300);
    const phB = takeBlocked();
    ok("T8 (c) start allowed with a preheated heater", pre.on && !pre.hold && !!preAsk && /Heats the bed to 65 °C/.test(preAsk) && phB.length === 0, { pre, preAsk, phB });
    await busyK(p, "Ready", 0); await p.waitForTimeout(200);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    const arC = takeBlocked();
    ok("T8 cancel before the start sends nothing", runs(arC).length === 0 && arC.length === 1 && WIZOFF.test(arC[0]), { arC });

    // fallback run (no reply): on the result step Cancel is the emergency stop while Klipper is still busy
    await noPending(p); await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250);
    FORCE_RUN_500 = true; await yes(p); await p.waitForTimeout(800); FORCE_RUN_500 = false;
    const fbB8 = takeBlocked(), fbW8 = await wizOf(p);
    await busyK(p, "Ready", 65); await p.waitForTimeout(300);   // (d) PID_CALIBRATE holds the target; the queue state says "Ready"
    const fc1 = await pidCard(p), fcT = (await card7(p)).text;
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    const fcAsk = await confirmBox(p);
    await p.click(BACK); await p.waitForTimeout(300);
    const fcB = takeBlocked(), fcW = await wizOf(p);
    ok("T8 (d) fallback: Cancel is emergency stop while the heater is held", fbW8 && fbW8.step === 2 && fbB8.some(x => /^\/api\/printer\/command .*PID_BED TEMP=65/.test(x))
      && fc1.cancel === "Emergency stop…" && !fc1.nextOn && /Waiting for Klipper/.test(fcT) && !!fcAsk && /emergency stop/i.test(fcAsk) && !/Restart Klipper/.test(fcAsk)
      && fcB.length === 0 && fcW && fcW.step === 2, { fbW8, fbB8, fc1: { cancel: fc1.cancel, nextOn: fc1.nextOn }, fcAsk, fcB, fcW });
    await setPending(p); await busyK(p, "Ready", 0); await p.waitForTimeout(300);
    const fc2 = await pidCard(p);
    ok("T8 fallback: values in, Discard and Save come back", fc2.cancel === "Discard…" && fc2.nextOn && (fc2.rows[0] || [])[2] === "61.302", { cancel: fc2.cancel, nextOn: fc2.nextOn, rows: fc2.rows });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300); await p.click(BACK); await p.waitForTimeout(400); takeBlocked();

    // pending values from before the run are not new: Save stays off, the heading is neutral
    await noPending(p); await setPending(p); await p.waitForTimeout(100);
    await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500);
    const stB = takeBlocked(); await ack(p, stB); await p.waitForTimeout(500);
    const st8 = await pidCard(p), stT = (await card7(p)).text, stW = await wizOf(p);
    ok("T8 stale values don't enable Save", stW && stW.step === 2 && !st8.nextOn && /No new values from Klipper/.test(stT) && !/New values for/.test(stT)
      && st8.rows.length === 3 && st8.rows.every(r => r[2] === "—"), { stW, nextOn: st8.nextOn, stT: stT.slice(0, 200), rows: st8.rows });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300); await p.click(BACK); await p.waitForTimeout(400); takeBlocked();

    // a print starts while the Discard confirm is open: Back says nothing more (the print closed the wizard)
    await noPending(p); await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500);
    const pdB = takeBlocked(); await setPending(p); await ack(p, pdB); await p.waitForTimeout(500); takeBlocked();
    await p.waitForTimeout(5000);   // let earlier toasts expire
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300);
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(400);
    await p.click(BACK); await p.waitForTimeout(400);
    const pdSent = takeBlocked(), pdT = await toasts();
    ok("T8 declining after a print started says nothing more", runs(pdSent).length === 0 && pdSent.length === 1 && WIZOFF.test(pdSent[0]) && !(await wizOf(p))
      && !pdT.some(t => /New PID values kept/.test(t)) && pdT.some(t => /Calibration closed/.test(t)), { pdSent, pdT: pdT.slice(-3) });
    await fakeIdle(p); await noPending(p); await p.waitForTimeout(200); takeBlocked();

    // reload while Klipper is still tuning: Continue waits, the resume card offers the emergency stop (Back sends nothing)
    await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    await p.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
    await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    takeBlocked();
    const net8r = await netOn(p);
    ok("T8 safety net active after reload", net8r);
    if (!net8r) throw new Error("safety net not active after the T8 reload");
    await fakeIdle(p); await noPending(p); await busyK(p, "Ready", 65); await p.waitForTimeout(300); takeBlocked();   // (a) target held, queue "Ready"
    const rs = await p.evaluate(() => { const v = ko.dataFor(document.getElementById("kui")), e = document.getElementById("kui-wiz-estop");
      return { phase: v.wiz() && v.wiz().phase, cont: document.getElementById("kui-wiz-continue").disabled, hold: (document.getElementById("kui-wiz-hold") || {}).textContent,
        stop: e && e.offsetParent ? e.textContent.trim() : null, text: document.getElementById("kui-wiz").innerText }; });
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t8-reload-busy.png" });
    await p.evaluate(`${VM}.wizContinue()`); await p.waitForTimeout(200);
    const rsAfter = (await wizOf(p)).phase;
    await p.click("#kui-wiz-estop"); await p.waitForTimeout(300);
    const rsAsk = await confirmBox(p);
    await p.click(BACK); await p.waitForTimeout(300);
    const rsB = takeBlocked(), rsW = await wizOf(p);
    ok("T8 (a) reload while the heater is held", rs.phase === "resume" && rs.cont && /Klipper may still be tuning — wait for the heater to switch off, or use Emergency stop\./.test(rs.hold || "") && rs.stop === "Emergency stop…"
      && rsAfter === "resume" && !!rsAsk && /emergency stop/i.test(rsAsk) && rsB.length === 0 && rsW && rsW.phase === "resume", { rs: Object.assign({}, rs, { text: rs.text.slice(0, 200) }), rsAfter, rsAsk, rsB });
    // Klipper finishes: Continue is allowed again and the fresh values take it straight to the result
    await setPending(p); await busyK(p, "Ready", 0); await p.waitForTimeout(300);
    const rsOk = await p.evaluate(() => { const e = document.getElementById("kui-wiz-estop"); return !document.getElementById("kui-wiz-continue").disabled && !(e && e.offsetParent); });
    await p.click("#kui-wiz-continue"); await p.waitForTimeout(400);
    const rsRes = await wizOf(p), rsCB = takeBlocked();
    ok("T8 continue after the run finished shows the result", rsOk && rsRes && rsRes.step === 2 && rsRes.phase === "idle" && rsCB.length === 0, { rsOk, rsRes, rsCB });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(300); await p.click(BACK); await p.waitForTimeout(400); takeBlocked();
    await noPending(p);
    // (a) again on the run step: a resumed run that had sent its command can't start another while the heater is held
    await toPidRun(p, 65); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    await p.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
    await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    takeBlocked();
    const net8r2 = await netOn(p);
    ok("T8 safety net active after the second reload", net8r2);
    if (!net8r2) throw new Error("safety net not active after the second T8 reload");
    await fakeIdle(p); await noPending(p); await busyK(p, "Ready", 0); await p.waitForTimeout(300); takeBlocked();
    await p.click("#kui-wiz-continue"); await p.waitForTimeout(400);
    const a2w = await wizOf(p);
    await busyK(p, "Ready", 65); await p.waitForTimeout(300);
    const a2 = await p.evaluate(() => ({ dis: document.getElementById("kui-wiz-next").disabled, hold: (document.getElementById("kui-wiz-hold") || {}).textContent }));
    await p.click("#kui-wiz-next", { force: true }); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const a2B = takeBlocked(), a2Ask = await confirmBox(p);
    ok("T8 (a) start refused after a sent run while the heater is held", a2w && a2w.step === 1 && a2w.phase === "armed" && a2.dis && /Klipper may still be tuning/.test(a2.hold || "")
      && a2B.length === 0 && !a2Ask, { a2w, a2, a2B, a2Ask });
    await busyK(p, "Ready", 0); await p.waitForTimeout(200);
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(400); takeBlocked();

    // phone: the graph and the result table fit
    const ph8 = await open(b, 390, 844, "tune", { hasTouch: true, isMobile: true });
    const net8p = await netOn(ph8);
    ok("T8 safety net active (phone page)", net8p);
    if (!net8p) throw new Error("safety net not active on the phone page");
    await fakeIdle(ph8); await ph8.waitForTimeout(300); takeBlocked();
    await noPending(ph8);
    await ph8.evaluate(() => document.getElementById("kui-tune-wiz").scrollIntoView());
    await toPidRun(ph8, 65); await ph8.click("#kui-wiz-next"); await ph8.waitForTimeout(250); await yes(ph8); await ph8.waitForTimeout(600);
    const phRun = takeBlocked();
    await feed(ph8, 40, "heater_bed", 65); await ph8.waitForTimeout(400);
    await ph8.screenshot({ path: SHOTS + "tune-t8-phone-graph.png" });
    const fit = pg => pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("kui-main").scrollWidth <= document.getElementById("kui-main").clientWidth
      && [...document.querySelectorAll("#kui-wiz svg, #kui-wiz table, #kui-wiz-next, #kui-wiz-cancel")].every(e => { const r = e.getBoundingClientRect(); return r.right <= innerWidth + 0.5 && r.left >= -0.5; }));
    const phG = await fit(ph8);
    await ph8.evaluate(d => ko.dataFor(document.getElementById("kui")).applyKlipper({ delta: { configfile: { save_config_pending: true, save_config_pending_items: { heater_bed: d } } } }), NEW_BED);
    await ack(ph8, phRun); await ph8.waitForTimeout(500); takeBlocked();
    await ph8.screenshot({ path: SHOTS + "tune-t8-phone-result.png" });
    const phR = await fit(ph8), phRows = (await pidCard(ph8)).rows.length;
    await ph8.click("#kui-wiz-cancel"); await ph8.waitForTimeout(300);
    await ph8.click("#kui .kmodal .foot .kb:not(.primary):not(.danger):visible"); await ph8.waitForTimeout(400);
    const phC = takeBlocked();
    ok("T8 phone", runs(phRun).join() === "PID_BED TEMP=65" && phG && phR && phRows === 3 && runs(phC).length === 0, { phRun, phG, phR, phRows, phC });
    ok("T8 phone: no page errors", ph8._errs.length === 0, ph8._errs.join(" | "));
    await ph8.context().close();


    let T9, OLD9, NEW9;
    {
    // ---------------- T9 rotation distance wizard ----------------
    // SAFETY: M104, M83 + G1 E100 (a real 100 mm extrusion), /tune/save (edits the real printer.cfg) and TURN_OFF_HEATERS are all
    // held back by the net (only GET /tune/preview, read-only, goes through). The nozzle is simulated with applyKlipper's extruder
    // temperature/target; run completion with a pushed {run: {id, ok}}.
    await go(p, "tune"); await p.waitForTimeout(300);
    const net9 = await netOn(p);
    ok("T9 safety net active", net9);
    if (!net9) throw new Error("safety net not active: T9 stopped before touching the rotation wizard");
    await fakeIdle(p); await noPending(p); await p.waitForTimeout(300); takeBlocked();
    T9 = parseFloat(((cfg["gcode_macro _printer_settings"] || {}).variable_filament_temp)) || 220;
    OLD9 = Number((cfg.extruder || {}).rotation_distance);
    NEW9 = Number((OLD9 * 101.3 / 100).toFixed(3));
    // the real printer pushes its own extruder temperature every few seconds: keep those pushes out of the page, so only kx() decides the simulated nozzle
    const freezeX = pg => pg.evaluate(`(function (v) { if (v._ak9) return; v._ak9 = v.applyKlipper;
      v.applyKlipper = function (m) { if (!v._kx9 && m) { m = Object.assign({}, m);
        if (m.delta && m.delta.extruder) { m.delta = Object.assign({}, m.delta); delete m.delta.extruder; }
        if (m.status) { m.status = Object.assign({}, m.status, { extruder: (v.kstat() || {}).extruder }); } }
        return v._ak9.call(v, m); }; })(${VM})`);
    const kx = (pg, a, t) => pg.evaluate(`(function (v) { v._kx9 = true; try { v.applyKlipper({ delta: { extruder: { temperature: ${a}, target: ${t} } } }); } finally { v._kx9 = false; } })(${VM})`);
    const rotCard = pg => pg.evaluate(() => { const vis = e => !!(e && e.offsetParent), q = s => document.querySelector(s), v = ko.dataFor(document.getElementById("kui")), w = v.wiz && v.wiz();
      return { step: w ? w.step : null, phase: w ? w.phase : null, next: vis(q("#kui-wiz-next")) ? q("#kui-wiz-next").textContent.trim() : null, nextOn: !!(q("#kui-wiz-next") && !q("#kui-wiz-next").disabled),
        cancel: vis(q("#kui-wiz-cancel")) ? q("#kui-wiz-cancel").textContent.trim() : null, cancelOn: !!(q("#kui-wiz-cancel") && !q("#kui-wiz-cancel").disabled),
        hold: vis(q("#kui-wiz-hold")) ? q("#kui-wiz-hold").textContent.trim() : "", err: vis(q("#kui-rot-err")) ? q("#kui-rot-err").textContent.trim() : "",
        input: q("#kui-rot-rem") ? q("#kui-rot-rem").value : null, status: vis(q("#kui-wiz-status")) ? q("#kui-wiz-status").textContent.trim() : "",
        rows: [...document.querySelectorAll("#kui-rot-table tbody tr")].map(r => [...r.children].map(c => c.textContent.trim())), text: vis(q("#kui-wiz")) ? q("#kui-wiz").innerText : "" }; });
    const rotStart = async pg => { await pg.click("#kui-wiz-start-rotation"); await pg.waitForTimeout(300); await yes(pg); await pg.waitForTimeout(500); };
    // heat confirmed and reached → mark step → Next → armed extrude step
    const toExtrude = async (pg, temp) => {
      await rotStart(pg); await kx(pg, temp - 2, temp); await pg.waitForTimeout(400);
      await pg.click("#kui-wiz-next"); await pg.waitForTimeout(400); };
    const toMeasure = async pg => {   // armed extrude → confirm → sent → acknowledged
      await toExtrude(pg, T9); await pg.click("#kui-wiz-next"); await pg.waitForTimeout(250); await yes(pg); await pg.waitForTimeout(500);
      const sent = takeBlocked(); await ack(pg, sent); await pg.waitForTimeout(500); return sent; };
    const setRem = async (pg, v) => { await pg.fill("#kui-rot-rem", String(v)); await pg.waitForTimeout(250); };

    await freezeX(p);
    // heat: confirm, then M104 only (no M109), the page waits for the nozzle
    await p.click("#kui-wiz-start-rotation"); await p.waitForTimeout(300);
    const askR = await confirmBox(p), pre9 = takeBlocked();
    await yes(p); await p.waitForTimeout(500);
    const heat9 = takeBlocked(), c9a = await rotCard(p);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await kx(p, 120, T9); await p.waitForTimeout(500);
    await p.screenshot({ path: SHOTS + "tune-t9-1-heat.png" });
    const c9b = await rotCard(p);
    ok("T9 heat", /nozzle/i.test(askR) && new RegExp(T9 + " °C").test(askR) && WIZON.test(heat9[0] || "") && runs(heat9).join() === "M104 S" + T9 && !runs(heat9).some(s => /M109/.test(s))
      && pre9.length === 0 && c9a.step === 0 && c9a.phase === "wait" && c9b.step === 0 && c9b.phase === "wait" && !c9b.nextOn, { askR, pre9, heat9, c9a, c9b });
    await kx(p, T9 - 6, T9); await p.waitForTimeout(500);
    const c9c = await rotCard(p);
    await kx(p, T9 - 4, T9); await p.waitForTimeout(500);
    const c9d = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-2-mark.png" });
    ok("T9 heat waits for 5 °C", c9c.step === 0 && c9d.step === 1 && /120 mm/.test(c9d.text) && /extruder/i.test(c9d.text), { c9c: c9c.step, c9d });

    // T9 cold refuses: 150 °C with target T9 → Extrude disabled, nothing sent even when forced
    await kx(p, 150, T9); await p.waitForTimeout(200);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400);
    const cold = await rotCard(p);
    await p.click("#kui-wiz-next", { force: true }).catch(() => {}); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const coldB = takeBlocked(), coldAsk = await confirmBox(p);
    await p.screenshot({ path: SHOTS + "tune-t9-3-cold.png" });
    ok("T9 cold refuses", cold.step === 2 && cold.phase === "armed" && /^Extrude/.test(cold.next || "") && !cold.nextOn && /within 5 °C/.test(cold.hold) && coldB.length === 0 && !coldAsk, { cold, coldB, coldAsk });

    // T9 extrude: hot again → confirm text; the nozzle cools between the confirm and Yes → nothing is sent; then the real send
    await kx(p, T9 - 2, T9); await p.waitForTimeout(300);
    const hot = await rotCard(p);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300);
    const askX9 = await confirmBox(p);
    await kx(p, 150, T9); await p.waitForTimeout(150); await yes(p); await p.waitForTimeout(400);
    const lateB = takeBlocked(), lateC = await rotCard(p);
    await kx(p, T9 - 2, T9); await p.waitForTimeout(300);
    await p.click("#kui-wiz-next"); await p.waitForTimeout(300); await yes(p); await p.waitForTimeout(600);
    const extB = takeBlocked(), busy9 = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-4-extruding.png" });
    ok("T9 extrude", hot.nextOn && !hot.hold && /100 mm at 1 mm\/s/.test(askX9 || "") && /2 minutes/.test(askX9 || "") && lateB.length === 0 && !lateC.nextOn
      && runs(extB).join() === "M83\nG1 E100 F60" && !/M400|G4/.test(runs(extB).join()) && busy9.phase === "busy" && !extB.some(x => /M109|TURN_OFF/.test(x)), { hot, askX9, lateB, lateC, extB, busy9: busy9.phase });
    // Klipper answers once the move is queued; the step stays busy until idle_timeout leaves "Printing" (no M400 holding the queue)
    const idle9 = (pg, s) => pg.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "${s}" } } })`);
    await idle9(p, "Printing"); await ack(p, extB); await p.waitForTimeout(1200);
    const queued9 = await rotCard(p);
    await idle9(p, "Ready"); await p.waitForTimeout(1200);
    const drained9 = await rotCard(p);
    ok("T9 extrusion waits for Klipper's queue, not M400", queued9.step === 2 && queued9.phase === "busy" && drained9.step === 3, { queued9: [queued9.step, queued9.phase], drained9: [drained9.step, drained9.phase] });

    // T9 maths: r = 18.7 → actual 101.3, new = old × 101.3 / 100; Save = diff confirm, then /tune/save, heaters off, done
    const m0 = await rotCard(p);
    await setRem(p, "18.7");
    const m1 = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-5-measure.png" });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(1500);
    const diffOpen = await p.evaluate(() => { const d = document.getElementById("kui-tune-diff"); return d && getComputedStyle(d).display !== "none" ? d.innerText : null; });
    const preSave = takeBlocked();
    await p.screenshot({ path: SHOTS + "tune-t9-6-diff.png" });
    await p.click("#kui-diff-save"); await p.waitForTimeout(800);
    const saveB = takeBlocked(), done9 = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-7-done.png" });
    const flat = m1.rows.map(r => r.join("|")).join(" ; ");
    ok("T9 maths", m0.step === 3 && !m0.nextOn && m0.input === "" && m1.nextOn && new RegExp("101\\.3").test(flat) && flat.indexOf(OLD9.toFixed(3)) >= 0 && flat.indexOf(NEW9.toFixed(3)) >= 0
      && (OLD9 !== 7.084 || NEW9 === 7.176) && !m1.err, { m0: m0.rows, m1, OLD9, NEW9 });
    ok("T9 save: diff confirm, /tune/save, heaters off", !!diffOpen && /rotation_distance/.test(diffOpen) && preSave.length === 0
      && saveB[0] === '/plugin/kobra_ui/tune/save {"changes":{"rotation_distance":' + NEW9 + '},"wizard":"rotation"}' && runs(saveB).join() === "M82\nTURN_OFF_HEATERS" && saveB.some(x => WIZOFF.test(x))
      && done9.step === 4 && /next restart/i.test(done9.text), { diffOpen: (diffOpen || "").slice(0, 200), preSave, saveB, done9: done9.text.slice(0, 160) });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(500);
    ok("T9 done closes", !(await wizOf(p)) && takeBlocked().filter(x => !WIZOFF.test(x)).length === 0);

    // T9 the run's answer comes as soon as the move is queued: the extrude step stays busy (no measuring) while Klipper's queue is busy
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();
    await toExtrude(p, T9); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500);
    const bsent = takeBlocked();
    await p.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "Printing" } } })`);
    await ack(p, bsent); await p.waitForTimeout(1200);
    const bl = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-9-wait.png" });
    await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const blB = takeBlocked();
    await p.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "Ready" } } })`); await p.waitForTimeout(1200);
    const bl2 = await p.evaluate(() => document.getElementById("kui-rot-rem").disabled);
    await setRem(p, "18.7"); const bl3 = await rotCard(p);
    ok("T9 measure waits while Klipper is extruding", !/M400/.test(runs(bsent).pop() || "") && bl.step === 2 && bl.phase === "busy" && bl.input === null && blB.length === 0 && !bl2 && bl3.step === 3 && bl3.nextOn && !bl3.err, { bsent, bl, blB, bl2, bl3: bl3.nextOn });
    // a print starting while the save dialog is open closes the wizard and the dialog; Save can't post
    await p.click("#kui-wiz-next"); await p.waitForTimeout(1500); takeBlocked();
    const dlgOpen = await p.evaluate(() => getComputedStyle(document.getElementById("kui-tune-diff")).display !== "none");
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(500);
    const dlgGone = await p.evaluate(() => getComputedStyle(document.getElementById("kui-tune-diff")).display === "none");
    await p.evaluate(`${VM}.tuneSaveGo()`); await p.waitForTimeout(400);
    const dlgB = takeBlocked();
    ok("T9 print during the save dialog closes it", dlgOpen && dlgGone && !(await wizOf(p)) && !dlgB.some(x => /tune\/save/.test(x)) && runs(dlgB).length === 0, { dlgOpen, dlgGone, dlgB });
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();
    // input parsing: "abc" asks for a number, "18,7" works, saved:false says nothing changed
    await toMeasure(p);
    await setRem(p, "abc"); const pa = await rotCard(p);
    await setRem(p, "18,7"); const pc = await rotCard(p);
    FORCE_UNCHANGED = true;
    await p.click("#kui-wiz-next"); await p.waitForTimeout(1500); takeBlocked();
    await p.click("#kui-diff-save"); await p.waitForTimeout(800); FORCE_UNCHANGED = false;
    const uc = await rotCard(p); takeBlocked();
    ok("T9 input parsing", pa.err === "Enter the remaining length in mm, for example 18.7" && !pa.nextOn && pc.nextOn && !pc.err && pc.rows.map(r => r.join("|")).join(";").indexOf(NEW9.toFixed(3)) >= 0, { pa: pa.err, pc: pc.err, rows: pc.rows });
    ok("T9 saved:false says nothing changed", uc.step === 4 && /Already in printer\.cfg — nothing changed/.test(uc.text) && !/Rotation distance saved/.test(uc.text), { text: uc.text });
    await p.click("#kui-wiz-next"); await p.waitForTimeout(400); takeBlocked();
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();

    // T9 refuse: r = 45 → 75 mm extruded → refusal, Save stays disabled, nothing posted; Cancel turns the heater off
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();
    await toMeasure(p);
    await setRem(p, "45");
    const rf = await rotCard(p);
    await p.screenshot({ path: SHOTS + "tune-t9-8-refused.png" });
    await p.click("#kui-wiz-next", { force: true }).catch(() => {}); await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(500);
    const rfB = takeBlocked(), rfDlg = await p.evaluate(() => { const d = document.getElementById("kui-tune-diff"); return d && getComputedStyle(d).display !== "none"; });
    ok("T9 refuse", /Measured 75 mm instead of 100; re-mark and run again/.test(rf.err) && !rf.nextOn && rfB.length === 0 && !rfDlg, { rf, rfB, rfDlg });
    await setRem(p, "130");
    const rf2 = await rotCard(p);
    await setRem(p, "");
    const rf3 = await rotCard(p);
    ok("T9 input range", !rf2.nextOn && /0.120/.test(rf2.err.replace("–", ".")) && !rf3.nextOn, { rf2: rf2.err, rf3: rf3.err });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(400);
    const rfC = takeBlocked();
    ok("T9 cancel turns the heater off (and M82 after the extrusion)", runs(rfC).join() === "M82\nTURN_OFF_HEATERS" && rfC.some(x => WIZOFF.test(x)) && !(await wizOf(p)), { rfC });

    // T9 unknown outcome: the extrusion went out through OctoPrint's fallback → nothing is saved from it
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();
    await toExtrude(p, T9);
    FORCE_RUN_500 = true; await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(1200); FORCE_RUN_500 = false;
    const fbB = takeBlocked(), fbC = await rotCard(p);
    await p.evaluate(`${VM}.wizNext()`); await p.waitForTimeout(300);
    const fbB2 = takeBlocked(), fbAsk = await confirmBox(p);
    ok("T9 unknown outcome is not saved", fbB.some(x => /^\/api\/printer\/command .*G1 E100 F60/.test(x)) && fbC.step === 3 && !fbC.nextOn && /console/i.test(fbC.text)
      && fbB2.length === 0 && !fbAsk && !fbB.some(x => /tune\/save/.test(x)), { fbB, fbC, fbB2, fbAsk });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(400);
    const fbC2 = takeBlocked();
    ok("T9 unknown outcome: Cancel turns the heater off", fbC2.some(x => /TURN_OFF_HEATERS/.test(x)) && !(await wizOf(p)), { fbC2 });

    // T9 a print starting closes the wizard without cleanup
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();
    await toExtrude(p, T9); takeBlocked();
    await p.evaluate(`${VM}.flags({ operational: true, printing: true })`); await p.waitForTimeout(500);
    const prB = takeBlocked(), prW = await wizOf(p);
    ok("T9 print starting closes without cleanup", !prW && runs(prB).length === 0 && prB.length === 1 && WIZOFF.test(prB[0]), { prB, prW });
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(300); takeBlocked();

    // T9 reload after the extrusion was sent: Continue goes to the measure step, never a second extrusion
    await toExtrude(p, T9); await p.click("#kui-wiz-next"); await p.waitForTimeout(250); await yes(p); await p.waitForTimeout(500); takeBlocked();
    await p.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(5000);
    await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
    takeBlocked();
    const net9r = await netOn(p);
    ok("T9 safety net active after reload", net9r);
    if (!net9r) throw new Error("safety net not active after the T9 reload");
    await fakeIdle(p); await freezeX(p); await kx(p, T9 - 2, T9); await p.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "Printing" } } })`); await p.waitForTimeout(400); takeBlocked();
    const rl1 = await rotCard(p);
    await p.evaluate(`${VM}.wizContinue()`); await p.waitForTimeout(300);
    const rl1b = await wizOf(p);
    await p.evaluate(`${VM}.applyKlipper({ delta: { idle_timeout: { state: "Ready" } } })`); await p.waitForTimeout(400);
    await p.click("#kui-wiz-continue"); await p.waitForTimeout(500);
    const rl2 = await rotCard(p), rlB = takeBlocked();
    ok("T9 reload after the extrusion was sent", rl1.phase === "resume" && /busy|extruding/i.test(rl1.hold) && rl1b.phase === "resume" && rl2.step === 3 && rl2.phase === "idle" && runs(rlB).length === 0, { rl1, rl1b, rl2: rl2.step, rlB });
    await p.click("#kui-wiz-cancel"); await p.waitForTimeout(400); takeBlocked();
    await fakeIdle(p); await kx(p, 28, 0); await p.waitForTimeout(200); takeBlocked();

    // phone 390x844
    const ph9 = await open(b, 390, 844, "tune", { hasTouch: true, isMobile: true });
    const net9p = await netOn(ph9);
    ok("T9 safety net active (phone page)", net9p);
    if (!net9p) throw new Error("safety net not active on the phone page");
    await fakeIdle(ph9); await freezeX(ph9); await ph9.waitForTimeout(300); takeBlocked();
    const fit9 = pg => pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("kui-main").scrollWidth <= document.getElementById("kui-main").clientWidth
      && [...document.querySelectorAll("#kui-wiz svg, #kui-wiz table, #kui-wiz input, #kui-wiz-next, #kui-wiz-cancel")].every(e => { const r = e.getBoundingClientRect(); return r.right <= innerWidth + 0.5 && r.left >= -0.5; }));
    await ph9.evaluate(() => document.getElementById("kui-tune-wiz").scrollIntoView());
    await toMeasure(ph9); await setRem(ph9, "18.7"); await ph9.waitForTimeout(300);
    await ph9.screenshot({ path: SHOTS + "tune-t9-phone-measure.png" });
    const phM = await fit9(ph9), phRows = (await rotCard(ph9)).rows.length;
    await setRem(ph9, "45"); await ph9.waitForTimeout(300);
    await ph9.screenshot({ path: SHOTS + "tune-t9-phone-refused.png" });
    const phF = await fit9(ph9);
    await ph9.click("#kui-wiz-cancel"); await ph9.waitForTimeout(300); takeBlocked();
    ok("T9 phone", phM && phF && phRows === 3, { phM, phF, phRows });
    ok("T9 phone: no page errors", ph9._errs.length === 0, ph9._errs.join(" | "));
    await ph9.context().close();
    await fakeIdle(p); await p.waitForTimeout(200); takeBlocked();
    await p.evaluate(`(function (v) { if (v._ak9) { v.applyKlipper = v._ak9; delete v._ak9; } })(${VM})`);   // freezeX undone

    // the real printer (GET only): cold, idle, and Klipper not restarted by this run
    const real = await p.evaluate(() => Promise.all([fetch(BASEURL + "api/printer", { headers: { "X-Api-Key": UI_API_KEY } }).then(r => r.json()),
      fetch(BASEURL + "api/plugin/kobra_ui", { headers: { "X-Api-Key": UI_API_KEY } }).then(r => r.json())]).then(a => ({
        bed: a[0].temperature && a[0].temperature.bed, tool: a[0].temperature && a[0].temperature.tool0, state: a[0].state && a[0].state.text,
        ready: a[1].klipper && a[1].klipper.ready_since, kstate: a[1].klipper && a[1].klipper.status && a[1].klipper.status.webhooks && a[1].klipper.status.webhooks.state })));
    ok("T8 real printer idle, cold, not restarted", real.bed && real.bed.target === 0 && real.tool && real.tool.target === 0 && /Operational/.test(real.state || "")
      && real.ready === READY0 && real.kstate === "ready", { real, READY0 });

    }
    // printer.cfg was not touched by T9 (GET only): rotation_distance is what it was when the run began
    const cfgTxt = await p.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/config/printer.cfg", { headers: { "X-Api-Key": UI_API_KEY } }).then(r => r.json()).then(j => j.content));
    const mRot = /\[extruder\][^[]*?\n\s*rotation_distance\s*[:=]\s*([0-9.]+)/.exec(cfgTxt);
    ok("T9 printer.cfg rotation_distance unchanged", !!mRot && Number(mRot[1]) === OLD9, { found: mRot && mRot[1], OLD9 });

    // ---------------- screenshots ----------------
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t5-desktop.png" });
    const ph = await open(b, 390, 844, "tune", { hasTouch: true, isMobile: true });
    ok("T5 phone: no sideways scroll", await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("kui-main").scrollWidth <= document.getElementById("kui-main").clientWidth));
    await ph.screenshot({ path: SHOTS + "tune-t5-phone.png" });
    await ph.screenshot({ path: SHOTS + "tune-t5-phone-full.png", fullPage: true });
    // I4: a real phone (isMobile) lays the page out at device width only with the viewport meta, which is there in kui mode only
    const vp = pg => pg.evaluate(() => { const m = document.querySelectorAll('meta[name="viewport"]');
      return { n: m.length, content: m.length ? m[0].getAttribute("content") : null, w: innerWidth, sw: document.documentElement.scrollWidth }; });
    const small = pg => pg.evaluate(() => [...document.querySelectorAll("#kui-main button, #kui-main input, #kui-main select, #kui-main .ktrack")]
      .filter(e => e.offsetParent && getComputedStyle(e).visibility !== "hidden").map(e => ({ e, r: e.getBoundingClientRect() })).filter(x => x.r.width > 0 && x.r.height < 36)
      .map(x => (x.e.id || x.e.className || x.e.tagName) + ":" + (x.e.textContent || "").trim().slice(0, 16) + ":" + Math.round(x.r.height)));
    const vpTune = await vp(ph), smallTune = await small(ph);
    await go(ph, "printer"); await ph.waitForTimeout(500);
    await ph.evaluate(`(function (v) { v.fromCurrentData = function () {}; v.flags({ operational: true, printing: true }); })(${VM})`); await ph.waitForTimeout(500);
    const vpPrinter = await vp(ph), smallPrinter = await small(ph);
    await ph.evaluate(() => document.getElementById("kui-tunecard").scrollIntoView()); await ph.waitForTimeout(300);
    await ph.screenshot({ path: SHOTS + "tune-i4-phone-printer.png" });
    await ph.evaluate(`${VM}.classicUi()`); await ph.waitForTimeout(500);
    const vpClassic = await vp(ph);
    await ph.evaluate(() => document.getElementById("kui-back").click()); await ph.waitForTimeout(500);   // classic OctoPrint may cover it with its own overlays
    const vpBack = await vp(ph);
    ok("I4 phone (isMobile) at 390x844: device width, no sideways scroll", vpTune.n === 1 && vpTune.content === "width=device-width, initial-scale=1" && vpTune.w === 390 && vpTune.sw <= 390
      && vpPrinter.w === 390 && vpPrinter.sw <= 390, { vpTune, vpPrinter });
    ok("I4 phone controls at least 36 px tall", smallTune.length === 0 && smallPrinter.length === 0, { smallTune, smallPrinter });
    ok("I4 viewport meta only in kui mode", vpClassic.n === 0 && vpBack.n === 1, { vpClassic, vpBack });
    ok("phone: no page errors", ph._errs.length === 0, ph._errs.join(" | "));
    await ph.context().close();
  } catch (e) { ok("no exception", false, String(e && e.stack || e)); }
  finally {
    ok("no page errors", p._errs.length === 0, p._errs.join(" | "));
    ok("safety net: nothing physical was attempted", BLOCKED.length === 0, BLOCKED);
    console.log("info: blocked at page load (other plugins, harmless): " + JSON.stringify(p._startup.map(x => x.slice(0, 60))));
    console.log(R.join("\n")); await b.close();
  }
})();
