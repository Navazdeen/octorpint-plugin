// Runs from ~/kobra-printer/tools/shot (needs its .session.json login and playwright install; libs/ for LD_LIBRARY_PATH):
//   cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node rules.js [shots]
// The repo copy (tests/live_rules.js) is a mirror of ~/kobra-printer/tools/shot/rules.js.
// Insight -> Rules checks (rules plan Task 5) against the deployed plugin. Harmless only: every non-GET under /api/ and
// /plugin/kobra_ui/ is intercepted by the safety net and never reaches the printer or the plugin; the rules routes (GETs
// too) are faked here, so no rule is saved, enabled or tested on the Cubie and nothing is sent to ntfy.
const { chromium } = require("playwright"); const fs = require("fs");
let TESTED = false;   // shots: the ntfy card folded, as after a successful test (the reference's "Set up" state)
const R = []; const MODE = process.argv[2] || "all"; const BLOCKED = []; const CALLS = [];
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, 260) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
const SHOTS = require("os").homedir() + "/kobra-printer/shots/";
const REPO = process.env.KUI_REPO || require("os").homedir() + "/kobra-printer/octorpint-plugin-rules";
const REF = REPO + "/docs/superpowers/specs/assets/2026-10-22-rules-reference.html";

/* ------------------------------ the fake rules API ------------------------------ */
const NOW = Date.now() / 1000;
let STATE, JOB = 0;
function seed() {
  const n = (t, m, pri, snap) => ({ type: "notify", title: t, message: m, priority: pri || "normal", snapshot: !!snap });
  STATE = {
    rules: [
      { id: "r-00000001", name: "Print finished", enabled: true, starter: true, trigger: { type: "print_done", result: "complete", kind: "print" }, conditions: [],
        actions: [{ type: "macro", name: "COOLDOWN", params: "" }, n("Print finished", "{file} in {duration}.", "normal", true)], cooldown_min: 0, heat_ok: false, last: { at: NOW - 7200, result: "ran COOLDOWN, sent" } },
      { id: "r-00000002", name: "Cool down when idle", enabled: true, starter: true, trigger: { type: "idle", minutes: 10 }, conditions: [{ type: "temp", heater: "extruder", dir: "above", value: 50 }],
        actions: [{ type: "macro", name: "COOLDOWN", params: "" }], cooldown_min: 0, heat_ok: false, last: { at: NOW - 86400, result: "ran COOLDOWN" } },
      { id: "r-00000003", name: "Layer 2 snapshot", enabled: true, starter: true, trigger: { type: "layer", layer: 2 }, conditions: [],
        actions: [n("First layer done", "{file}: layer {layer}, {progress} done.", "normal", true)], cooldown_min: 0, heat_ok: false, last: { at: NOW - 240, result: "failed: couldn't reach ntfy.sh: timed out" } },
      { id: "r-00000004", name: "Klipper shut down", enabled: false, starter: true, trigger: { type: "klipper_down" }, conditions: [],
        actions: [n("Klipper {reason}", "Nozzle {nozzle} °C, bed {bed} °C.", "high")], cooldown_min: 0, heat_ok: false, last: { at: 0, result: "" } },
      { id: "r-00000005", name: "PETG pressure advance", enabled: false, starter: true, trigger: { type: "print_started", kind: "print" }, conditions: [{ type: "file_contains", text: "petg" }],
        actions: [{ type: "macro", name: "SET_PRESSURE_ADVANCE", params: "ADVANCE=" }], cooldown_min: 0, heat_ok: false, last: { at: 0, result: "" } },
    ],
    macros: [{ name: "COOLDOWN", heats: false, description: "Heaters and part fan off" }, { name: "DRY_FILAMENT", heats: true, description: "Hold the bed hot" },
      { name: "M106", heats: false, description: "Klipper command" }, { name: "PREHEAT", heats: true, description: "Heat without waiting" },
      { name: "SET_PRESSURE_ADVANCE", heats: false, description: "Klipper command" }],
    blocked: ["CLEAN_NOZZLE", "LOAD_FILAMENT", "MESH_CALIBRATE", "PARK", "PID_BED", "PID_HOTEND", "UNLOAD_FILAMENT"],
    notify: { configured: true, has_token: false, click_url: "http://octoprint-kobra:5000/", server: "https://ntfy.sh", topic: "kobra-q7m2xk9f4tz8w1hc0pvd" },
  };
}
const HEATS = new Set(["PREHEAT", "DRY_FILAMENT"]);
function rulesFake(route, req) {
  const url = req.url().replace(/^.*\/plugin\/kobra_ui/, ""), m = req.method();
  let body = {}; try { body = JSON.parse(req.postData() || "{}"); } catch (e) {}
  CALLS.push({ m, url, body });
  const json = (code, b) => route.fulfill({ status: code, contentType: "application/json", body: JSON.stringify(b) });
  if (m === "GET" && url === "/rules") return json(200, JSON.parse(JSON.stringify(STATE)));
  if (m === "POST" && url === "/rules") {
    if (!body.name) return json(400, { error: "The name must be 1 to 60 characters." });
    for (const a of body.actions || []) {
      if (a.type === "macro" && HEATS.has(a.name) && !body.heat_ok) return json(400, { error: a.name + " heats the printer. Tick \"Allow this rule to heat\" to save it." });
      if (body.enabled && a.type === "macro" && / ?[A-Z_]+=(\s|$)/.test(a.params || "")) return json(400, { error: "Fill in " + /([A-Z_]+)=(\s|$)/.exec(a.params)[1] + " first" });
    }
    const saved = Object.assign({}, body);
    if (!saved.id) saved.id = "r-" + (10000000 + STATE.rules.length + 1);
    const i = STATE.rules.findIndex(r => r.id === saved.id);
    saved.last = i >= 0 ? STATE.rules[i].last : { at: 0, result: "" };
    if (i >= 0) STATE.rules[i] = saved; else STATE.rules.push(saved);
    return json(200, saved);
  }
  let mm;
  if (m === "DELETE" && (mm = /^\/rules\/(r-[0-9a-f]+)$/.exec(url))) { STATE.rules = STATE.rules.filter(r => r.id !== mm[1]); return json(200, { deleted: mm[1] }); }
  // test routes answer 202 {job}; the result comes later as the plugin message {rules_test: {job, result}}
  const later = (result) => { const job = "j" + (++JOB); const pg = req.frame().page();
    setTimeout(() => pg.evaluate(([j, r]) => ko.dataFor(document.getElementById("kui")).rulesTestDone({ job: j, result: r }), [job, result]).catch(() => {}), 150);
    return json(202, { job }); };
  if (m === "POST" && /^\/rules\/r-[0-9a-f]+\/test$/.test(url)) return later(body.run_macros ? "ran COOLDOWN, sent" : "skipped: not run in a test, sent");
  if (m === "POST" && url === "/rules/notify/test") return later("sent");
  if (m === "POST" && url === "/rules/notify/topic") { STATE.notify.topic = "kobra-newtopic0000000000001"; return json(200, { topic: STATE.notify.topic }); }
  if (m === "POST" && url === "/rules/notify") { Object.assign(STATE.notify, body, { has_token: STATE.notify.has_token || !!body.token }); delete STATE.notify.token; return json(200, STATE.notify); }
  if (m === "GET" && url === "/rules/notify") return json(200, STATE.notify);
  return json(404, { error: "not faked: " + m + " " + url });
}

async function open(b, w, h, opts) {
  const ctx = await b.newContext(Object.assign({ viewport: { width: w, height: h } }, opts || {}));
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  if (TESTED) await ctx.addInitScript(() => { try { localStorage.setItem("kobra_ui.ntfy.tested", "1"); } catch (e) {} });
  const p = await ctx.newPage(); p._errs = []; p.on("pageerror", e => p._errs.push(e.message));
  // SAFETY NET: these tests must never heat, home, move or change settings on the printer. Every non-GET under /api/
  // and under /plugin/kobra_ui/ is intercepted. Only a `run` whose script starts with "RESPOND " may go through.
  // The rules routes (GETs too) are the fake above.
  await ctx.route(/\/api\/|\/plugin\/kobra_ui\//, route => {
    const req = route.request();
    if (/\/plugin\/kobra_ui\/rules(\/|$|\?)/.test(req.url())) return rulesFake(route, req);
    if (req.method() === "GET" || /\/api\/login(\?|$)/.test(req.url())) return route.continue();
    let body = {}; try { body = JSON.parse(req.postData() || "{}"); } catch (e) {}
    if (/\/api\/plugin\/kobra_ui$/.test(req.url()) && body.command === "run" && /^RESPOND /.test(body.script || "")) return route.continue();
    if (/\/plugin\/kobra_ui\/diag$/.test(req.url())) return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    BLOCKED.push(req.url().replace(/^.*\/(api|plugin\/kobra_ui)\//, "/$1/") + " " + (req.postData() || "").slice(0, 160));
    if (body.command === "run") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, id: body.id || "" }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await p.goto("http://octoprint-kobra:5000/?kui=insight", { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(4000);
  await p.addStyleTag({ content: ".ui-pnotify{display:none!important}" });
  p._startup = BLOCKED.splice(0); p.setDefaultTimeout(8000);
  return p;
}
const calls = () => CALLS.splice(0);
const cardNames = p => p.$$eval("#kui-rules-list .kr-card .kr-name", els => els.map(e => e.textContent.trim()));
const select = (p, name) => p.click("#kui-rules-list .kr-card:has(.kr-name:text-is('" + name + "'))");

async function checks(b) {
  seed();
  const p = await open(b, 1366, 768);
  // R rail
  const rail = await p.$$eval("#kui .rail a", as => as.map(a => a.textContent.trim()));
  ok("R rail: Insight right after Plot", rail.indexOf("Insight") === rail.indexOf("Plot") + 1, rail);
  ok("R rail: Insight link uses fa-chart-line and im-nudge", await p.$eval("#kui .rail a[href='?kui=insight']", a => a.classList.contains("im-nudge") && !!a.querySelector(".fa-chart-line, svg[data-icon='chart-line']")).catch(() => false));
  ok("R title", (await p.title()).startsWith("Insight"), await p.title());
  // R list
  const names = await cardNames(p);
  ok("R list: five starters", JSON.stringify(names) === JSON.stringify(["Print finished", "Cool down when idle", "Layer 2 snapshot", "Klipper shut down", "PETG pressure advance"]), names);
  const sum = await p.$eval("#kui-rules-list .kr-card:nth-of-type(1) .kr-summary", e => e.textContent.trim()).catch(e => e.message);
  ok("R list: summary sentence", sum === "When a print finishes → COOLDOWN, notify me with a snapshot", sum);
  ok("R list: New rule button in the header too", !!(await p.$("#kui-rules-listcard .kr-lhead #kui-rule-new2")));
  ok("R list: new rule tile first", await p.$eval("#kui-rules-list > :first-child", e => e.classList.contains("kr-new")).catch(() => false));
  ok("R list: starter tag", (await p.$$("#kui-rules-list .kr-card .kr-tag.starter")).length === 5);
  ok("R list: failed rule shows a warning chip with im-warn", await p.$eval("#kui-rules-list .kr-card:has(.kr-name:text-is('Layer 2 snapshot')) .kr-tag.bad", e => /couldn't reach/.test(e.textContent) && !!e.querySelector(".im-warn")).catch(() => false));
  ok("R list: recently fired rule has the im-live dot", await p.$eval("#kui-rules-list .kr-card:has(.kr-name:text-is('Layer 2 snapshot')) .im-live", () => true).catch(() => false));
  calls();
  // R toggle posts enabled
  await p.click("#kui-rules-list .kr-card:has(.kr-name:text-is('Klipper shut down')) .kr-tog");
  await p.waitForTimeout(400);
  const tog = calls().filter(c => c.m === "POST" && c.url === "/rules");
  ok("R toggle posts enabled", tog.length === 1 && tog[0].body.enabled === true && tog[0].body.id === "r-00000004", tog.map(c => c.body.enabled));
  // R petg locked until ADVANCE filled
  ok("R petg switch disabled with the reason", await p.$eval("#kui-rules-list .kr-card:has(.kr-name:text-is('PETG pressure advance')) .kr-tog", e => e.disabled).catch(() => false));
  ok("R petg shows 'Fill in ADVANCE first'", /Fill in ADVANCE first/.test(await p.$eval("#kui-rules-list .kr-card:has(.kr-name:text-is('PETG pressure advance'))", e => e.textContent)));
  await select(p, "PETG pressure advance");
  await p.fill("#kui-rules-editor [data-par='0']", "ADVANCE=0.05"); await p.dispatchEvent("#kui-rules-editor [data-par='0']", "change");
  await p.click("#kui-rule-save"); await p.waitForTimeout(400);
  ok("R petg switch enabled after ADVANCE filled and saved", await p.$eval("#kui-rules-list .kr-card:has(.kr-name:text-is('PETG pressure advance')) .kr-tog", e => !e.disabled).catch(() => false));
  calls();
  // R editor add/remove condition and action (limits 3/3)
  await select(p, "Print finished");
  for (let i = 0; i < 4; i++) { const b2 = await p.$("#kui-rule-addc"); if (b2) await b2.click(); }
  ok("R editor: up to 3 conditions", (await p.$$("#kui-rules-editor .kr-block.cond")).length === 3 && !(await p.$("#kui-rule-addc")));
  await p.click("#kui-rules-editor [data-rmc='0']");
  ok("R editor: remove condition", (await p.$$("#kui-rules-editor .kr-block.cond")).length === 2);
  await p.click("#kui-rules-editor [data-adda='heaters_off']");
  ok("R editor: up to 3 actions", (await p.$$("#kui-rules-editor .kr-block.act")).length === 3 && !(await p.$("#kui-rules-editor [data-adda]")));
  await p.click("#kui-rules-editor [data-rma='2']");
  ok("R editor: remove action", (await p.$$("#kui-rules-editor .kr-block.act")).length === 2);
  // R placeholder inserts at cursor
  await p.fill("#kui-rules-editor [data-msg='1']", "Done: ");
  await p.$eval("#kui-rules-editor [data-msg='1']", t => { t.focus(); t.setSelectionRange(6, 6); });
  await p.click("#kui-rules-editor [data-ph='1'] button:text-is('{layer}')");
  ok("R placeholder inserts at cursor", (await p.inputValue("#kui-rules-editor [data-msg='1']")) === "Done: {layer}", await p.inputValue("#kui-rules-editor [data-msg='1']"));
  ok("R phone preview fills sample values", /Done: 2/.test(await p.$eval("#kui-rules-editor .kr-phone", e => e.textContent).catch(() => "")));
  // R heating confirm blocks save
  await p.selectOption("#kui-rules-editor [data-mac='0']", "PREHEAT");
  ok("R heating confirm shown", await p.$eval("#kui-rules-editor .kr-confirm", e => /heats the printer/.test(e.textContent)).catch(() => false));
  calls();
  await p.click("#kui-rule-save"); await p.waitForTimeout(300);
  ok("R heating confirm blocks save", calls().filter(c => c.m === "POST").length === 0 && /Allow this rule to heat/.test(await p.textContent("#kui-rule-status")));
  await p.check("#kui-rule-heatok"); await p.click("#kui-rule-save"); await p.waitForTimeout(400);
  const hs = calls().filter(c => c.m === "POST" && c.url === "/rules");
  ok("R heating confirm sends heat_ok", hs.length === 1 && hs[0].body.heat_ok === true, hs.map(c => c.body.heat_ok));
  // R blocked macros absent from picker
  const opts = await p.$$eval("#kui-rules-editor [data-mac='0'] option", os => os.map(o => o.value));
  ok("R blocked macros absent from picker", !opts.some(o => ["PARK", "CLEAN_NOZZLE", "PID_BED", "G28"].includes(o)) && opts.includes("COOLDOWN"), opts);
  ok("R blocked note lists the first five and a count", /CLEAN_NOZZLE, LOAD_FILAMENT, MESH_CALIBRATE, PARK, PID_BED and 2 more/.test(await p.textContent("#kui-rules-editor .kr-blocked")));
  // R test posts run_macros false by default
  calls();
  await p.click("#kui-rule-test"); await p.waitForTimeout(400);
  const t1 = calls().filter(c => /\/test$/.test(c.url));
  ok("R test posts run_macros false by default", t1.length === 1 && t1[0].body.run_macros === false && /not run in a test/.test(await p.textContent("#kui-rule-status")), t1.map(c => c.body));
  // R delete confirm (cancel sends nothing)
  await select(p, "Cool down when idle"); calls();
  await p.click("#kui-rule-del"); await p.waitForTimeout(300);
  const dlg = await p.$(".kmodalwrap[role='dialog']:visible:has-text('Delete')");
  const cancel = await p.$(".kmodalwrap[role='dialog']:visible button:has-text('Back')");
  if (cancel) await cancel.click(); await p.waitForTimeout(200);
  ok("R delete confirm (cancel sends nothing)", !!dlg && calls().filter(c => c.m === "DELETE").length === 0);
  await p.click("#kui-rule-del"); await p.waitForTimeout(300);
  const yes = await p.$(".kmodalwrap[role='dialog']:visible .foot button:has-text('Delete')"); if (yes) await yes.click(); await p.waitForTimeout(400);
  ok("R delete after confirm", calls().filter(c => c.m === "DELETE" && c.url === "/rules/r-00000002").length === 1 && !(await cardNames(p)).includes("Cool down when idle"));
  // R new rule
  await p.click("#kui-rules-list .kr-new"); await p.waitForTimeout(200);
  ok("R new rule opens an unsaved draft", (await p.inputValue("#kui-rule-name")) === "New rule");
  // R ntfy test result + fold
  await p.click("#kui-ntfy-fold"); await p.waitForTimeout(150);
  ok("R ntfy panel opens with QR code", await p.$eval("#kui-ntfy-qr", c => {   // opaque, with both dark modules and white quiet zone
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let dark = 0, light = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i + 3] !== 255) return false; if (d[i] < 60) dark++; else if (d[i] > 200) light++; }
    return c.width > 20 && dark > 50 && light > 50;
  }).catch(() => false));
  calls(); await p.click("#kui-ntfy-test"); await p.waitForTimeout(400);
  ok("R ntfy test result", calls().filter(c => c.url === "/rules/notify/test").length === 1 && /Sent/.test(await p.textContent("#kui-ntfy-result")));
  ok("R ntfy folds after a successful test", await p.$eval("#kui-ntfy-body", e => e.hidden || getComputedStyle(e).display === "none"));
  // R one screen 1366×768
  ok("R one screen 1366×768", await p.evaluate(() => { const m = document.getElementById("kui-main"); return document.documentElement.scrollHeight <= innerHeight + 1 && (!m || m.scrollHeight <= m.clientHeight + 1); }));
  // R icons are Font Awesome
  ok("R icons are Font Awesome", await p.$$eval("#kui-insight .kr-ico", els => els.every(e => /\bfa-/.test(e.className.baseVal || e.className) || e.tagName === "svg")));
  ok("R no page errors", p._errs.length === 0, p._errs);
  await p.context().close();

  // R tablet
  seed(); const t = await open(b, 900, 1100);
  ok("R tablet: editor below the list", await t.evaluate(() => { const l = document.getElementById("kui-rules-listcard").getBoundingClientRect(), e = document.getElementById("kui-rules-editor").getBoundingClientRect(); return e.top >= l.bottom - 1; }));
  ok("R tablet: no horizontal scroll", await t.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await t.context().close();
  // R phone (editor overlay + Back, no horizontal scroll)
  seed(); const ph = await open(b, 390, 844, { isMobile: true, hasTouch: true });
  ok("R phone: no horizontal scroll", await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const tg = await ph.$eval("#kui-rules-list .kr-tog", e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  ok("R phone: switches keep their pill shape", tg[0] > tg[1] * 1.4, tg);
  await select(ph, "Print finished"); await ph.waitForTimeout(400);
  ok("R phone: editor slides over the list", await ph.$eval("#kui-rules-editor", e => e.classList.contains("open") && e.getBoundingClientRect().left < 5));
  await ph.click("#kui-rule-back"); await ph.waitForTimeout(400);
  ok("R phone: Back closes the editor", await ph.$eval("#kui-rules-editor", e => !e.classList.contains("open")));
  await ph.context().close();
  // R reduced motion ≤ 80 ms
  seed(); const rm = await open(b, 1366, 768, { reducedMotion: "reduce" });
  const durs = await rm.$$eval("#kui-insight .im-live, #kui-insight .im-warn", els => els.map(e => parseFloat(getComputedStyle(e).animationDuration)));
  ok("R reduced motion ≤ 80 ms", durs.length > 0 && durs.every(d => d <= 0.08), durs);
  await rm.context().close();
  ok("R nothing reached the printer", BLOCKED.length === 0, BLOCKED);
}

async function shots(b) {
  TESTED = true;
  for (const [w, h] of [[1600, 900], [1366, 768], [900, 1100], [390, 844]]) {
    seed(); const p = await open(b, w, h, w < 500 ? { isMobile: true, hasTouch: true } : {});
    if (w >= 500) await select(p, "Layer 2 snapshot");
    await p.waitForTimeout(500); await p.screenshot({ path: SHOTS + "rules-" + w + ".png" });
    await p.context().close();
    const ctx = await b.newContext({ viewport: { width: w, height: h } }), r = await ctx.newPage();
    await r.goto("file://" + REF); await r.waitForTimeout(2500); await r.screenshot({ path: SHOTS + "ref-rules-" + w + ".png" }); await ctx.close();
  }
  ok("R shots written", true, SHOTS + "rules-*.png");
}

(async () => {
  const b = await chromium.launch();
  try { if (MODE === "shots") await shots(b); else await checks(b); } catch (e) { ok("R run", false, e.stack); }
  await b.close();
  console.log(R.join("\n")); const f = R.filter(r => r.startsWith("FAIL")).length;
  console.log("\n" + (R.length - f) + "/" + R.length + " PASS"); process.exit(f ? 1 : 0);
})();
