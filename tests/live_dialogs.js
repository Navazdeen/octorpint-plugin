// OctoPrint / OctoKlipper dialogs open over the Kobra UI and close without leaving a backdrop behind (3.3.0 regression:
// a backdrop styled straight to .55 never fired the transitionend Bootstrap waits for, leaving an empty click-eating overlay).
// Read-only: every non-GET is answered here. Run from tools/shot.
const { chromium } = require("playwright"); const fs = require("fs");
const R = []; function ok(n, p, d) { R.push((p ? "PASS " : "FAIL ") + n + (d !== undefined ? " - " + JSON.stringify(d) : "")); }
(async () => {
  const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.addCookies(JSON.parse(fs.readFileSync(__dirname + "/.session.json", "utf8")).cookies);
  await ctx.route(/\/api\/|\/plugin\//, r => r.request().method() === "GET" || /\/api\/login/.test(r.request().url()) ? r.continue() : r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  const p = await ctx.newPage(); await p.goto("http://octoprint-kobra:5000/?kui=klipper"); await p.waitForSelector("html.kui-on #kui .app"); await p.waitForTimeout(6000);
  for (const [label, id] of [["Analyse Klipper log", "klipper_graph_dialog"], ["Offset", "klipper_offset_dialog"]]) {
    await p.evaluate(l => [...document.querySelectorAll("#kui button")].find(x => x.textContent.indexOf(l) >= 0).click(), label);
    await p.waitForTimeout(1200);
    const open = await p.evaluate(id => { const d = document.getElementById(id), r = d.getBoundingClientRect(); return { shown: getComputedStyle(d).display === "block" && r.width > 100, top: (document.elementFromPoint(r.x + r.width / 2, r.y + 20) || {}).closest ? !!document.elementFromPoint(r.x + r.width / 2, r.y + 20).closest("#" + id) : false }; }, id);
    ok(`D ${label}: the dialog shows on top and takes the clicks`, open.shown && open.top, open);
    await p.evaluate(id => $("#" + id).modal("hide"), id); await p.waitForTimeout(900);
    const left = await p.evaluate(() => ({ backdrops: document.querySelectorAll(".modal-backdrop").length, scrollables: [...document.querySelectorAll(".modal-scrollable")].filter(e => getComputedStyle(e).display !== "none").length }));
    ok(`D ${label}: closing leaves no backdrop or overlay`, left.backdrops === 0 && left.scrollables === 0, left);
  }
  const clickable = await p.evaluate(() => { const el = document.elementFromPoint(800, 500); return !!(el && el.closest("#kui")); });
  ok("D the Kobra UI takes clicks again afterwards", clickable);
  console.log(R.join("\n")); await b.close();
})().catch(e => { console.error(e); process.exit(1); });
