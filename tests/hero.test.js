"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const U = require("../kobra_ui/static/js/kobra_hero.js").util;

test("ring offset: full circle at 0, none at 100, clamped outside", () => {
    assert.equal(U.ringOffset(0), +U.RING_C.toFixed(1));
    assert.equal(U.ringOffset(100), 0);
    assert.equal(U.ringOffset(41), +(U.RING_C * 0.59).toFixed(1));
    assert.equal(U.ringOffset(140), 0);
    assert.equal(U.ringOffset(-5), +U.RING_C.toFixed(1));
    assert.equal(U.ringOffset(undefined), +U.RING_C.toFixed(1));
});

test("finish text: clock today, 'tomorrow' past midnight, dash when unknown", () => {
    const now = new Date(2026, 9, 23, 13, 0, 0).getTime();
    assert.equal(U.finishText(now, 3600 + 52 * 60), "14:52");
    assert.equal(U.finishText(now, 12 * 3600 + 10 * 60), "tomorrow 01:10");
    assert.equal(U.finishText(now, 50 * 3600), "25/10 15:00");
    assert.equal(U.finishText(now, null), "—");
});

test("status pill: printing, paused, filament change, no layers", () => {
    assert.deepEqual(U.pillText({ layer: 112, total: 240 }), { text: "Printing layer 112 of 240", kind: "run" });
    assert.deepEqual(U.pillText({ layer: 0, total: 0, progress: 46.7 }), { text: "Printing 46%", kind: "run" });
    assert.deepEqual(U.pillText({ paused: true, layer: 140, total: 240 }), { text: "Paused at layer 140", kind: "warn" });
    assert.deepEqual(U.pillText({ paused: true, m600: true, layer: 140, total: 240 }), { text: "Filament change at layer 140", kind: "warn" });
    assert.deepEqual(U.pillText({ paused: true, layer: 0, total: 0 }), { text: "Paused", kind: "warn" });
    assert.deepEqual(U.pillText({ starting: true, layer: 0, total: 205 }), { text: "Starting: heating and probing", kind: "run" });
});

test("scale covers values and target, with a minimum span", () => {
    const s = U.scale([219.8, 220.2], 220, 2);
    assert.ok(s.lo < 219 && s.hi > 221);
    const t = U.scale([60, 60], 0, 2);                   // flat line still gets a 2 degree band
    assert.ok(Math.abs((t.hi - t.lo) - 2.4) < 1e-9);
    assert.equal(U.scale([null, null], 0, 1), null);
    const g = U.scale([25], 200, 2);                     // heating: target far above sits inside the scale
    assert.ok(g.hi > 200 && g.lo < 25);
});

test("sparkline: path across the window, target line, breaks at gaps and missing values", () => {
    const sp = U.spark([0, 300, 600], [200, 210, 220], { t0: 0, t1: 600, target: 220, minSpan: 2 });
    assert.match(sp.d, /^M0\.0,[\d.]+L150\.0,[\d.]+L300\.0,[\d.]+$/);
    assert.ok(sp.target > 0 && sp.target < 56);
    assert.equal(U.spark([0, 2, 4, 6], [1, null, 3, 4], { minSpan: 1 }).d.split("M").length - 1, 2);
    assert.equal(U.spark([0, 2, 100, 102], [1, 2, 3, 4], { minSpan: 1, gap: 20 }).d.split("M").length - 1, 2);
    assert.equal(U.spark([], [], {}), null);
    assert.equal(U.spark([0, 2], [null, null], {}), null);
    const one = U.spark([10], [5], { t0: 0, t1: 10, minSpan: 1 });
    assert.equal(one.d.split("M").length - 1, 1);
    assert.equal(U.spark([0, 2], [1, 2], { minSpan: 1 }).target, null);
});

test("sparkline: samples older than the window are left out", () => {
    const sp = U.spark([-100, 0, 600], [1, 2, 3], { t0: 0, t1: 600, minSpan: 1 });
    assert.ok(sp.d.startsWith("M0.0,"));
});

test("ready phase: nothing for 150 ms, then the skeleton, then failed at 10 s", () => {
    assert.equal(U.readyPhase(0, 100, false, false), "hidden");
    assert.equal(U.readyPhase(0, U.SHOW_AFTER, false, false), "skeleton");
    assert.equal(U.readyPhase(0, 9999, false, false), "skeleton");
    assert.equal(U.readyPhase(0, U.GIVE_UP, false, false), "failed");
    assert.equal(U.readyPhase(0, 50, false, true), "failed");
    assert.equal(U.readyPhase(0, 50, true, false), "ready");
    assert.equal(U.readyPhase(0, 20000, true, false), "ready");
});
