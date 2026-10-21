// Tune view checks (Task 5) against the deployed plugin. Harmless only: every live command is intercepted by the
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
  // and under /plugin/kobra_ui/(config|tune)/ is intercepted. Only a `run` whose script starts with "RESPOND " may go
  // through (and not even that while FORCE_RUN_FAIL is set). Everything else is recorded in BLOCKED (tests that expect
  // a command read and clear it) and answered here with a fake success; /tune/save gets a fake "saved".
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\/(config|tune)\//, route => {
    const req = route.request(); if (req.method() === "GET" || /\/api\/login(\?|$)/.test(req.url())) return route.continue();
    let body = {}; try { body = JSON.parse(req.postData() || "{}"); } catch (e) {}
    if (/\/api\/plugin\/kobra_ui$/.test(req.url()) && body.command === "run" && /^RESPOND /.test(body.script || "") && !FORCE_RUN_FAIL) return route.continue();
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
    const z1 = runs(takeBlocked());
    await delta(p, { gcode_move: { homing_origin: [0, 0, 0.06] }, toolhead: { homed_axes: "xyz" } }); await p.waitForTimeout(200);
    await p.click('#kui-tune-knobs .knob[data-key="zoff"] .ksteps button[data-d="0.01"]'); await p.waitForTimeout(400);
    const z2 = runs(takeBlocked());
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
