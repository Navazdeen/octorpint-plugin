// Live perf check (read-only): idle style-recalc cost on the Printer screen, view switches stay responsive,
// and PrettyGCode's rewritten :has() rules still follow .pg-maximized. Run from tools/shot (reads .session.json beside it).
const { chromium } = require("playwright"); const fs = require("fs");
const R = []; function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + JSON.stringify(d) : "")); }
(async () => { const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  const p = await ctx.newPage(); const cdp = await ctx.newCDPSession(p); await cdp.send("Performance.enable");
  await p.goto("http://octoprint-kobra:5000/?kui=printer", { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForSelector("html.kui-on #kui .app", { timeout: 120000 }); await p.waitForTimeout(7000);
  const m = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(x => [x.name, x.value]));
  const a = await m(); await p.waitForTimeout(4000); const z = await m();
  const style = Math.round((z.RecalcStyleDuration - a.RecalcStyleDuration) * 1000), task = Math.round((z.TaskDuration - a.TaskDuration) * 1000);
  ok("P idle on Printer: style recalc under 300 ms per 4 s", style < 300, { style, task });
  const hasLive = () => p.evaluate(() => { let n = 0; for (const s of document.styleSheets) { try { for (const r of s.cssRules) if (/\.pg-dark:has\(/.test(r.selectorText || "")) n++; } catch (e) {} } return n; });
  ok("P PrettyGCode's html-level :has() selectors are out while the Kobra UI is on", (await hasLive()) === 0, await hasLive());
  // a view switch paints within a few frames
  const t0 = Date.now(); await p.click('#kui .rail a[href="?kui=files"]');
  await p.waitForFunction(() => location.search === "?kui=files" && !!document.querySelector("#kui .filebar").offsetParent);
  await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); const sw = Date.now() - t0;
  ok("P switching to Files paints within 800 ms (headless, CPU-rendered; was 1.66 s with the slow :has rules)", sw < 800, sw);
  // the rewrite keeps PrettyGCode's styling: its flag on <html> follows .pg-maximized coming and going
  const flag = async on => { await p.evaluate(on => document.querySelector(".page-container") && document.querySelector(".page-container").classList.toggle("pg-maximized", on), on);
    await p.waitForTimeout(300); return p.evaluate(() => [...document.documentElement.attributes].map(a => a.name).filter(n => n.startsWith("data-kui-has-")).length); };
  const fOn = await flag(true), fOff = await flag(false);
  ok("P PrettyGCode's maximized styling still switches on and off (flag on <html>)", fOn > fOff, { fOn, fOff });
  // a print in progress (synthetic: the page alone is fed a print; nothing is sent): the hero, sparklines and pushes stay cheap
  await p.click('#kui .rail a[href="?kui=printer"]'); await p.waitForTimeout(1500);
  await p.evaluate(() => {
    const v = ko.dataFor(document.getElementById("kui")), fcd = v.fromCurrentData, ak = v.applyKlipper;
    v.fromCurrentData = v.fromHistoryData = function () {};
    const f = v.allFiles()[0], path = f ? f.path : "x.gcode";
    let pct = 40;
    const tick = () => { pct += 0.1; fcd.call(v, { state: { flags: { operational: true, printing: true } }, progress: { completion: pct, printTime: 3900, printTimeLeft: 4140 }, job: { file: { path: path, name: path, display: path, origin: "local" } } });
      ak.call(v, { delta: { print_stats: { state: "printing", info: { current_layer: 112, total_layer: 240 } }, gcode_move: { speed_factor: 1 } } }); };
    tick(); v._perfTick = setInterval(tick, 500);   // OctoPrint's and Klipper's push rates
    v.fileLayers({ path: path, total: 240, z: Array.from({ length: 240 }, (_, i) => 0.2 * (i + 1)), tracking: true });
  });
  await p.waitForTimeout(4000);
  const pa = await m(); await p.waitForTimeout(4000); const pz = await m();
  const pstyle = Math.round((pz.RecalcStyleDuration - pa.RecalcStyleDuration) * 1000), ptask = Math.round((pz.TaskDuration - pa.TaskDuration) * 1000);
  const hero = await p.evaluate(() => !!document.querySelector("#kui .hjob") && !!document.querySelector("#kui .htile .sp-line"));
  ok("P printing (hero, sparklines, pushes every 0.5 s): style recalc under 300 ms per 4 s", hero && pstyle < 300, { hero, style: pstyle, task: ptask });
  console.log(R.join("\n")); await b.close();
})().catch(e => { console.error(e); process.exit(1); });
