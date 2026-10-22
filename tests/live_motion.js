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
const anim = (p, sel, icon) => p.evaluate(a => { const e = document.querySelector(a[0]); const i = e && (a[1] ? e.querySelector(a[1]) : e.querySelector("i")); return i ? getComputedStyle(i).animationName : "missing:" + a[0]; }, [sel, icon]);
const dur = (p, sel, icon) => p.evaluate(a => { const e = document.querySelector(a[0]); const i = e && (a[1] ? e.querySelector(a[1]) : e.querySelector("i")); if (!i) return null;
  return getComputedStyle(i).animationDuration.split(",").map(s => parseFloat(s) * (/ms$/.test(s.trim()) ? .001 : 1)); }, [sel, icon]);
// role -> [route, selector of the button/link, expected keyframe]. Playwright's :text-is picks the exact label.
const MT = "#kui [data-mt]";
const mark = async (p, sel) => { await p.evaluate(() => document.querySelectorAll("[data-mt]").forEach(e => e.removeAttribute("data-mt")));
  for (const e of await p.$$(sel)) { if (await e.isVisible()) { await e.evaluate(x => x.setAttribute("data-mt", "1")); return e; } } return null; };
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
];
(async () => {
  const b = await chromium.launch(); const p = await open(b, 1600, 1000, "printer");
  try {
    ok("safety net active", await p.evaluate(() => fetch(BASEURL + "plugin/kobra_ui/__netcheck", { method: "POST", headers: { "Content-Type": "application/json", "X-Api-Key": UI_API_KEY }, body: "{}" }).then(r => r.status)) === 200 && BLOCKED.length === 1 && /__netcheck/.test(BLOCKED.splice(0)[0]));
    // make the page believe it is idle and connected so controls are enabled (nothing is sent)
    const fakeIdle = () => p.evaluate(`(function (v) { if (!v._fcdm) { v._fcdm = v.fromCurrentData; v.fromCurrentData = function () {}; }
      v.flags({ operational: true }); v.toolActual(28); v.toolTarget(0); v.bedActual(27); v.bedTarget(0);
      v.applyKlipper({ delta: { webhooks: { state: "ready" } } }); })(${VM})`);
    await fakeIdle();
    const seen = {};
    for (const [name, route, sel, want] of HOVER) {
      await go(p, route); await p.waitForTimeout(500); await fakeIdle(); await p.waitForTimeout(200);
      const el = await mark(p, sel);
      if (!el) { ok("hover " + name, false, "control not found/visible: " + sel); continue; }
      await p.mouse.move(2, 2); await p.waitForTimeout(50);
      const before = await anim(p, MT); await el.hover({ force: true }); await p.waitForTimeout(120);
      const got = await anim(p, MT); ok("hover " + name + " -> " + want, got === want && before === "none", { before, got });
      // the same control disabled: no motion
      await el.evaluate(e => e.setAttribute("disabled", "disabled"));
      await p.mouse.move(2, 2); await p.waitForTimeout(50); await el.hover({ force: true }); await p.waitForTimeout(120);
      const off = await anim(p, MT); ok("disabled " + name + " has no motion", off === "none", off);
      await el.evaluate(e => e.removeAttribute("disabled")); await p.mouse.move(2, 2);
    }
    // file rename (edit) lives on the selected file's detail; use the first file if the printer has any
    await go(p, "files"); await p.waitForTimeout(800);
    const row = await p.$("#kui .frow, #kui .filerow, #kui [data-file]");
    const ren = '#kui button.kb:text-is("Rename…")';
    if (row) { await row.click(); await p.waitForTimeout(400); }
    const renEl = await mark(p, ren);
    if (renEl) { await renEl.hover({ force: true }); await p.waitForTimeout(120); const g = await anim(p, MT); ok("hover edit (rename) -> kui-write", g === "kui-write", g); }
    else ok("hover edit (rename) -> kui-write", false, "no Rename control reachable (needs a file in the list)");
    // gear on the account menu: skip; one gear role is enough
    // print: Start print icon hover (control only exists with a file selected; force the observable that shows it)
    await go(p, "printer"); await p.waitForTimeout(400);
    const pr = '#kui button.kb:has(i.fa-play):text-is("Start print")';
    const prEl = await mark(p, pr);
    if (prEl) { await prEl.evaluate(e => e.removeAttribute("disabled")); await prEl.hover({ force: true }); await p.waitForTimeout(120); const g = await anim(p, MT); ok("hover print (Start print) -> kui-bob", g === "kui-bob", g); }
    else ok("hover print (Start print) -> kui-bob", false, "Start print not visible (needs a selected file)");
    // running job: the job icon animates while printing
    await p.evaluate(`(function (v) { v.fileName("motion-test.gcode"); v.flags({ operational: true, printing: true }); })(${VM})`); await p.waitForTimeout(400);
    const run = await p.evaluate(() => { const i = document.querySelector("#kui .job .noimg i, #kui .job i.im-running"); return i ? getComputedStyle(i).animationName + "|" + getComputedStyle(i).animationIterationCount : "missing"; });
    ok("running job icon animates (infinite)", /^kui-(bob|write)\|infinite$/.test(run), run);
    await p.evaluate(`(function (v) { v.fileName(""); v.flags({ operational: true, printing: false }); })(${VM})`);
    // success toast: check pops in once
    await p.evaluate(`${VM}.toast("Motion test", "good")`); await p.waitForTimeout(150);
    const pop = await p.evaluate(() => { const i = document.querySelector("#kui .toast.good .ti i"); return i ? getComputedStyle(i).animationName + "|" + getComputedStyle(i).animationIterationCount : "missing"; });
    ok("success toast check pops once", pop === "kui-pop|1", pop);
    // restart chip: warning icon fades while the chip stands
    await go(p, "tune"); await p.waitForTimeout(500); await fakeIdle();
    await p.evaluate(`(function (v) { v.flags({ operational: true, printing: true }); })(${VM})`);
    await p.evaluate(t => ko.dataFor(document.getElementById("kui")).onDataUpdaterPluginMessage("kobra_ui", { tune: t }), { file_changed: true, pending_ours: false, held: false, wizard: false, saved: { pa: 0.05 } });
    await p.waitForTimeout(400);
    const chip = await p.evaluate(() => { const i = document.querySelector("#kui-tune-chip i.im-warn"); return i ? getComputedStyle(i).animationName + "|" + getComputedStyle(i).animationIterationCount : "missing"; });
    ok("restart chip icon fades (infinite)", chip === "kui-fade|infinite", chip);
    await p.evaluate(`(function (v) { v.flags({ operational: true, printing: false }); })(${VM})`);
    // current wizard step: live icon rings
    await fakeIdle(); await p.waitForTimeout(300);
    BLOCKED.length = 0;
    await p.click("#kui-wiz-start-zoffset"); await p.waitForTimeout(300); await p.click("#kui .kmodal .foot .kb.primary:visible"); await p.waitForTimeout(600);
    const live = await p.evaluate(() => { const i = document.querySelector("#kui-wiz .wizstep i.im-live"); return i ? getComputedStyle(i).animationName : "missing"; });
    ok("current wizard step icon rings", /^(kui-ring|fa-beat)$/.test(live), live);
    // reduced motion: every animated icon is at most an 80 ms fade
    const rp = await open(b, 1600, 1000, "printer", { reducedMotion: "reduce" });
    await rp.evaluate(`${VM}.toast("Motion test", "good")`); await rp.waitForTimeout(150);
    const rtoast = await rp.evaluate(() => { const i = document.querySelector("#kui .toast.good .ti i"); return i ? getComputedStyle(i).animationDuration + "|" + getComputedStyle(i).animationName : "missing"; });
    ok("reduced motion: toast check is a <= 0.08 s pop", /^0\.0[1-8]\d*s\|kui-pop$/.test(rtoast) || /^0\.08s\|kui-pop$/.test(rtoast), rtoast);
    for (const [name, route, sel] of [["rail", "printer", HOVER[0][2]], ["E-stop", "printer", HOVER[1][2]], ["jog", "printer", HOVER[2][2]], ["gear", "printer", HOVER[6][2]]]) {
      await go(rp, route); await rp.waitForTimeout(300); const rel = await mark(rp, sel); await rel.hover({ force: true }); await rp.waitForTimeout(150);
      const d = await dur(rp, MT); ok("reduced motion: " + name + " hover duration <= 0.08 s", !!d && d.length > 0 && d.every(x => x > 0 && x <= 0.08), d);
    }
    await rp.context().close();
    ok("no page errors", p._errs.length === 0, p._errs.join(" | "));
    ok("safety net: nothing physical was attempted (only the wizard's own bookkeeping was held)", BLOCKED.every(x => /\/tune\/wizard /.test(x)), BLOCKED);
  } catch (e) { ok("no exception", false, String(e && e.stack || e)); }
  finally { console.log(R.join("\n")); await b.close(); process.exitCode = R.some(x => /^FAIL/.test(x)) ? 1 : 0; }
})();
