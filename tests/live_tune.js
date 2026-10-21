// Tune view checks (Tasks 5 and 6) against the deployed plugin. Harmless only: every live command is intercepted by the
// safety net below and never reaches the printer; Klipper and print state are simulated in the browser.
const { chromium } = require("playwright"); const fs = require("fs");
const R = []; const ONLY = process.argv[2] || "all"; const BLOCKED = []; let FORCE_RUN_FAIL = false;
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, 220) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
const SHOTS = "/home/navaz/kobra-printer/shots/";
async function open(b, w, h, route, opts) {
  const ctx = await b.newContext(Object.assign({ viewport: { width: w, height: h } }, opts || {}));
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.addInitScript(() => { try { localStorage.setItem("kobra_ui.viewMode", "webcam"); } catch (e) {} });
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
    if (FORCE_RUN_FAIL && body.command === "run") {
      // accepted, then Klipper "rejects" it: the plugin's pushed run result with ok:false
      const pg = req.frame().page();
      setTimeout(() => pg.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui",
        { run: { id: id, ok: false, error: "!! Simulated failure (test)" } }), body.id).catch(() => {}), 150);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, id: body.id || "" }) });
    }
    if (/\/tune\/save$/.test(req.url())) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: true, diff: "" }) });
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
    await p.screenshot({ path: SHOTS + "tune-t6-revert.png" });
    await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(500);
    const rv = runs(takeBlocked());
    const wantRv = ["M220 S100", "SET_PRESSURE_ADVANCE ADVANCE=" + pacfg, "SET_VELOCITY_LIMIT ACCEL=" + acfg, "SET_GCODE_OFFSET Z_ADJUST=-0.05"];
    ok("T6 revert", rvAsk === 0 && rv.length === 1 && JSON.stringify(rv[0].split("\n")) === JSON.stringify(wantRv), { rvAsk, rv, wantRv });
    await settle(); takeBlocked();

    // ---------------- T6 diff dialog and save ----------------
    const pa1 = Math.round((pacfg + 0.01) * 1000) / 1000;
    await delta(p, { extruder: { pressure_advance: pa1 } }); await p.waitForTimeout(300);
    await p.click("#kui-tune-save"); await p.waitForSelector("#kui-tune-diff", { state: "visible" }); await p.waitForTimeout(400);
    const dlg = await p.evaluate(() => { const d = document.getElementById("kui-tune-diff"); return { text: d.innerText,
      add: [...d.querySelectorAll(".d-add")].map(e => e.textContent), del: [...d.querySelectorAll(".d-del")].map(e => e.textContent) }; });
    await p.screenshot({ path: SHOTS + "tune-t6-diff.png" });
    await p.click("#kui-diff-cancel"); await p.waitForTimeout(200);
    const cancelled = takeBlocked(), hidden = await p.evaluate(() => !document.getElementById("kui-tune-diff").offsetParent);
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
    await p.evaluate(id => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { run: { id: id, ok: true } }), zid); await p.waitForTimeout(400);
    const zp = takeBlocked();
    ok("T6 save posts zoff", /Z offset: Klipper applies it to the probe \(Z_OFFSET_APPLY_PROBE\)/.test(zline) && zs.length === 2 && /\/tune\/save /.test(zs[0]) && runs(zs).join() === "Z_OFFSET_APPLY_PROBE"
      && zp.length === 1 && /\/tune\/pending /.test(zp[0]), { zline: zline.slice(0, 200), zs, zp });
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
    await p.evaluate(`(function (v) { v.flags({ operational: true }); })(${VM})`); await p.waitForTimeout(400);
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    const chipI = await p.evaluate(() => [...document.querySelectorAll("#kui-tune-chip button")].filter(b => b.offsetParent).map(b => b.textContent.trim()));
    await p.screenshot({ path: SHOTS + "tune-t6-chip.png" });
    takeBlocked();
    await p.click("#kui-chip-now"); await p.waitForTimeout(400);
    const nowB = takeBlocked();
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

    // ---------------- screenshots ----------------
    await p.evaluate(() => document.getElementById("kui-main").scrollTo(0, 0));
    await p.screenshot({ path: SHOTS + "tune-t5-desktop.png" });
    const ph = await open(b, 390, 844, "tune", { hasTouch: true });
    ok("T5 phone: no sideways scroll", await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("kui-main").scrollWidth <= document.getElementById("kui-main").clientWidth));
    await ph.screenshot({ path: SHOTS + "tune-t5-phone.png" });
    await ph.screenshot({ path: SHOTS + "tune-t5-phone-full.png", fullPage: true });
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
