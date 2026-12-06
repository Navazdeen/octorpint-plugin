// App-wide icon motion (spec 6.1) against the deployed plugin. Harmless only: every live command is intercepted by the
// safety net below and never reaches the printer. Hovers one control per role and checks the icon's animation name.
const { chromium } = require("playwright"); const fs = require("fs");
const R = []; const BLOCKED = []; let FORCE_RUN_FAIL = false; let FORCE_403 = false; let FORCE_RUN_500 = false; let FORCE_UNCHANGED = false;
function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + (typeof d === "string" ? d : JSON.stringify(d)).slice(0, 300) : "")); }
const VM = "ko.dataFor(document.getElementById('kui'))";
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
const MT = "#kui [data-mt]";
const anim = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); const i = e && e.querySelector("i"); return i ? getComputedStyle(i).animationName : "missing:" + s; }, sel);
const dur = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); const i = e && (e.matches("i") ? e : e.querySelector("i")); if (!i) return null;
  return getComputedStyle(i).animationDuration.split(",").map(x => parseFloat(x) * (/ms$/.test(x.trim()) ? .001 : 1)); }, sel);
const mark = async (p, sel) => { await p.evaluate(() => document.querySelectorAll("[data-mt]").forEach(e => e.removeAttribute("data-mt")));
  for (const e of await p.$$(sel)) { if (await e.isVisible()) { await e.evaluate(x => x.setAttribute("data-mt", "1")); return e; } } return null; };
// The page believes it is idle, connected, with one file listed and selected (the file list goes through the page's own
// loader with a stubbed OctoPrint.files.list, so the real row markup is used). Nothing is sent anywhere.
const seed = async p => {
  await p.evaluate(`(function (v) { if (!v._fcdm) { v._fcdm = v.fromCurrentData; v.fromCurrentData = function () {}; }
    v.flags({ operational: true }); v.toolActual(28); v.toolTarget(0); v.bedActual(27); v.bedTarget(0);
    v.applyKlipper({ delta: { webhooks: { state: "ready" } } });
    OctoPrint.files.list = function () { return $.Deferred().resolve({ files: [{ name: "motion-test.gcode", display: "motion-test.gcode", path: "motion-test.gcode", type: "machinecode", origin: "local", size: 1000, date: 1700000000 }] }).promise(); };
    v.filePath("motion-test.gcode"); v.fileName("motion-test.gcode"); return v.loadFiles(); })(${VM})`);
  await p.waitForTimeout(300);
};
// role -> [route, selector of the button/link, expected keyframe, prepare(page)]. Playwright's :text-is picks the exact label.
const HOVER = [
  ["nudge (rail)", "printer", '#kui .rail a[href="?kui=macros"]', "kui-nudge"],
  ["shake (E-stop)", "printer", "#kui .estop", "kui-shake"],
  ["jog up", "printer", '#kui button[aria-label="Y plus"]', "kui-nudge"],
  ["jog down", "printer", '#kui button[aria-label="Y minus"]', "kui-nudge"],
  ["jog left", "printer", '#kui button[aria-label="X minus"]', "kui-nudge-x"],
  ["jog right", "printer", '#kui button[aria-label="X plus"]', "kui-nudge-x"],
  ["gear (rail)", "printer", '#kui .rail a:has(i.fa-gear)', "kui-gear"],
  ["spin (restart)", "klipper", '#kui button.kb:text-is("Restart…")', "kui-spin"],
  ["lift (upload)", "files", '#kui button.kb:text-is("Upload")', "kui-lift"],
  ["edit (rename)", "files", '#kui button.kb:text-is("Rename…")', "kui-write"],
  ["print (Start print)", "printer", '#kui button.kb:text-is("Start print")', "kui-bob"],
  ["run macro (Run)", "macros", "#kui #kui-deck-run", "kui-bob", async p => { await p.click("#kui-deck [data-name]"); await p.waitForTimeout(400); }],
];
// status icons: [name, route, how to put the page in that state, selector of the icon, expected keyframe, expected iteration count]
const STATUS = [
  ["success toast check", "printer", p => p.evaluate(`${VM}.toast("Motion test", "good")`), "#kui .toast.good .ti i", "kui-pop", "1"],
  ["restart chip warning", "tune", p => p.evaluate(`${VM}.flags({ operational: true, printing: true })`).then(() => p.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }),
    { file_changed: true, pending_ours: false, held: false, wizard: false, saved: { pa: 0.05 } })), "#kui-tune-chip i.im-warn", "kui-fade", "infinite"],
  ["current wizard step", "tune", async p => { BLOCKED.length = 0; await p.evaluate(`${VM}.flags({ operational: true, printing: false })`); await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(300);
    await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(600); }, "#kui-wiz .wizstep i.im-live", "kui-ring", "infinite"],
  ["running job (printing)", "printer", p => p.evaluate(`${VM}.flags({ operational: true, printing: true })`), "#kui h2 > i.im-running", "kui-bob", "infinite"],
  ["running job (paused)", "printer", p => p.evaluate(`${VM}.flags({ operational: true, printing: false, paused: true })`), "#kui h2 > i.im-running", "kui-bob", "infinite"],
];
const statusName = (p, sel) => p.evaluate(s => { const i = document.querySelector(s); return i ? getComputedStyle(i).animationName + "|" + getComputedStyle(i).animationIterationCount : "missing"; }, sel);
const statusDur = (p, sel) => p.evaluate(s => { const i = document.querySelector(s); return i ? getComputedStyle(i).animationDuration + "|" + getComputedStyle(i).animationName : "missing"; }, sel);
const idle = p => p.evaluate(`(function (v) { v.flags({ operational: true, printing: false, paused: false }); })(${VM})`);
(async () => {
  const b = await chromium.launch(); const p = await open(b, 1600, 1000, "printer");
  try {
    ok("safety net active", await p.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/__netcheck", { method: "POST", headers: { "Content-Type": "application/json", "X-Api-Key": UI_API_KEY }, body: "{}" }).then(r => r.status)) === 200 && BLOCKED.length === 1 && /__netcheck/.test(BLOCKED.splice(0)[0]));
    // 1) hover roles at full motion, each also checked disabled
    const hoverRoles = async (pg, reduced) => {
      for (const [name, route, sel, want, prep] of HOVER) {
        await go(pg, route); await pg.waitForTimeout(500); await seed(pg); if (prep) await prep(pg); await pg.waitForTimeout(150);
        const el = await mark(pg, sel);
        if (!el) { ok((reduced ? "reduced: " : "") + "hover " + name, false, "control not found/visible: " + sel); continue; }
        const enabled = await el.isEnabled();
        await pg.mouse.move(2, 2); await pg.waitForTimeout(50);
        const before = await anim(pg, MT); await el.hover({ force: true }); await pg.waitForTimeout(120);
        const got = await anim(pg, MT);
        if (reduced) { const d = await dur(pg, MT); ok("reduced motion: " + name + " <= 0.08 s", enabled && got === want && !!d && d.every(x => x > 0 && x <= 0.08), { enabled, got, d }); }
        else {
          ok("hover " + name + " -> " + want, enabled && got === want && before === "none", { enabled, before, got });
          await el.evaluate(e => e.setAttribute("disabled", "disabled"));
          await pg.mouse.move(2, 2); await pg.waitForTimeout(50); await el.hover({ force: true }); await pg.waitForTimeout(120);
          const off = await anim(pg, MT); ok("disabled " + name + " has no motion", off === "none", off);
          await el.evaluate(e => e.removeAttribute("disabled"));
        }
        await pg.mouse.move(2, 2);
      }
    };
    await hoverRoles(p, false);
    // 2) status icons
    for (const [name, route, setup, sel, want, count] of STATUS) {
      await go(p, route); await p.waitForTimeout(500); await seed(p); await idle(p); await setup(p); await p.waitForTimeout(400);
      const got = await statusName(p, sel); ok("status " + name + " -> " + want + " (" + count + ")", got === want + "|" + count, got);
      await idle(p);
    }
    // status motion stops when the status clears: the wizard step icon stops ringing on the resume prompt; the job icon goes with the job
    await go(p, "tune"); await p.waitForTimeout(500); await seed(p); await idle(p); BLOCKED.length = 0;
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(300); await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(600);
    await p.evaluate(`(function (v) { var w = v.wiz(); v.wiz(Object.assign({}, w, { phase: "resume" })); })(${VM})`); await p.waitForTimeout(300);
    const resumeIcon = await p.evaluate(() => { const i = document.querySelector("#kui-wiz .wizstep h3 > i"); return i ? i.classList.contains("im-live") + "|" + getComputedStyle(i).animationName : "missing"; });
    ok("wizard step icon stops ringing on the resume prompt", resumeIcon === "false|none", resumeIcon);
    // status motion stops when the status clears
    await go(p, "printer"); await p.waitForTimeout(300); await idle(p); await p.waitForTimeout(300);
    ok("running job icon gone when idle", (await statusName(p, "#kui h2 > i.im-running")) === "missing");
    ok("no page errors", p._errs.length === 0, p._errs.join(" | "));
    // starting the Z-offset wizard queues its own wizard flags and a heating `run`; the net holds all of them back (none reach the printer)
    ok("safety net: only the wizard's own held calls were attempted", BLOCKED.every(x => /\/tune\/wizard /.test(x) || /"command":"run"/.test(x) && /^\/api\/plugin\/kobra_ui \{"script":"M140 S\d+\\nM104 S\d+"/.test(x)), BLOCKED);
    // 3) reduced motion: every role above is at most an 80 ms fade
    const rp = await open(b, 1600, 1000, "printer", { reducedMotion: "reduce" });
    await hoverRoles(rp, true);
    for (const [name, route, setup, sel, want] of STATUS) {
      await go(rp, route); await rp.waitForTimeout(500); await seed(rp); await idle(rp); await setup(rp); await rp.waitForTimeout(400);
      const d = await statusDur(rp, sel); const m = /^([\d.]+)(m?s)\|(.*)$/.exec(d); const sec = m ? parseFloat(m[1]) * (m[2] === "ms" ? .001 : 1) : NaN;
      ok("reduced motion: status " + name + " <= 0.08 s", !!m && m[3] === want && sec > 0 && sec <= 0.08, d); await idle(rp);
    }
    ok("reduced: no page errors", rp._errs.length === 0, rp._errs.join(" | "));
    await rp.context().close();
  } catch (e) { ok("no exception", false, String(e && e.stack || e)); }
  finally { console.log(R.join("\n")); await b.close(); process.exitCode = R.some(x => /^FAIL/.test(x)) ? 1 : 0; }
})();
