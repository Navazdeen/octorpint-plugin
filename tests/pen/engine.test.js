"use strict";
/* Pen studio engine adapter (spec 2026-12-06 §1): a promise API over PenGPT's worker protocol. The worker is faked. */
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../../kobra_ui/static/js/pen/engine.js");

class FakeWorker {
    constructor(url, opts) { this.url = url; this.opts = opts; this.sent = []; FakeWorker.last = this; }
    postMessage(m) { this.sent.push(m); if (this.reply) this.reply(m, this); }
    emit(data) { this.onmessage({ data }); }
}
const URL_NPZ = "/plugin/kobra_ui/pengpt/pengpt.npz";
const make = (reply) => { const e = E.create({ url: URL_NPZ, workerUrl: "/w.js", Worker: FakeWorker }); FakeWorker.last.reply = reply; return { e, w: FakeWorker.last }; };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("worker is a module worker from the plugin's static URL", () => {
    const { w } = make();
    assert.equal(w.url, "/w.js");
    assert.deepEqual(w.opts, { type: "module" });
});

test("load posts the model and resolves with writers", async () => {
    const progress = [];
    const { e } = make((m, w) => { w.emit({ progress: "hand", got: 5, total: 10 }); w.emit({ id: m.id, ready: true, writers: ["sam", "ann"], fast: true }); });
    const r = await e.load("write", (got, total, name) => progress.push([got, total, name]));
    const m = FakeWorker.last.sent[0];
    assert.equal(m.model, "hand"); assert.equal(m.file, URL_NPZ); assert.equal(m.text, undefined); assert.equal(m.words, undefined);
    assert.deepEqual(r, { writers: ["sam", "ann"], fast: true });
    assert.deepEqual(progress, [[5, 10, "hand"]]);
});

test("draw loads the sketch model with the words reader", async () => {
    const { e } = make((m, w) => w.emit({ id: m.id, ready: true, writers: [], fast: false }));
    await e.load("draw");
    const m = FakeWorker.last.sent[0];
    assert.equal(m.model, "sketch"); assert.equal(m.words, "words");
});

test("write streams points then resolves", async () => {
    const got = [];
    const { e } = make((m, w) => { w.emit({ id: m.id, k: 0, points: new Float32Array([1, 2]) }); w.emit({ id: m.id, k: 0, points: new Float32Array([3]) }); w.emit({ id: m.id, done: true, ms: 12 }); });
    const r = await e.write("hello there", { writer: "sam", neat: 0.3, seed: 0 }, (p) => got.push(Array.from(p)));
    const m = FakeWorker.last.sent[0];
    assert.deepEqual([m.model, m.text, m.writer, m.temperature, m.seed, m.draw], ["hand", "hello there", "sam", 0.3, 0, undefined]);
    assert.deepEqual(got, [[1, 2], [3]]);
    assert.deepEqual(r, { ms: 12 });
});

test("draw tags each points message with k", async () => {
    const got = [];
    const { e } = make((m, w) => { w.emit({ id: m.id, k: 0, points: new Float32Array([1]) }); w.emit({ id: m.id, k: 3, points: new Float32Array([2]) }); w.emit({ id: m.id, done: true, ms: 5 }); });
    await e.draw("a cat", { n: 4, seed: 7, literal: 2, dense: 1 }, (k, p) => got.push([k, p[0]]));
    const m = FakeWorker.last.sent[0];
    assert.deepEqual([m.model, m.words, m.draw, m.text, m.source, m.temperature, m.seed], ["sketch", "words", 4, "a cat", "", 0.6, 7]);
    assert.deepEqual(m.tune, { guidance: 2, ink: 1 });
    assert.deepEqual(got, [[0, 1], [3, 2]]);
});

test("dense 0 sends ink null (the engine's default)", async () => {
    const { e } = make((m, w) => w.emit({ id: m.id, done: true, ms: 1 }));
    await e.draw("a cat", { n: 4, seed: 0, literal: 2, dense: 0 }, () => {});
    assert.equal(FakeWorker.last.sent[0].tune.ink, null);
});

test("cancel ignores late points", async () => {
    const got = [];
    const { e, w } = make();
    const p = e.write("one two", { writer: "sam", neat: 0.3, seed: 0 }, (x) => got.push(x));
    const id = w.sent[0].id;
    e.cancel();
    w.emit({ id, k: 0, points: new Float32Array([9]) });
    w.emit({ id, done: true, ms: 1 });
    await assert.rejects(p, (x) => x.cancelled === true);
    assert.deepEqual(got, []);
});

test("error message rejects", async () => {
    const { e } = make((m, w) => w.emit({ id: m.id, error: "bad model" }));
    await assert.rejects(e.write("x", { writer: "sam", neat: 0.3, seed: 0 }, () => {}), /bad model/);
});

test("pause posts pause", () => {
    const { e, w } = make();
    e.pause(true);
    assert.deepEqual(w.sent[0], { pause: true });
});

test("cleanText drops unwritable characters", () => {
    assert.deepEqual(E.cleanText("Hi 😀 你好!"), { text: "Hi  !", dropped: 3 });
    assert.deepEqual(E.cleanText("Café – naïve\nline"), { text: "Café - naïve\nline", dropped: 0 });
    assert.deepEqual(E.cleanText("“quotes” and ‘ticks’…"), { text: "\"quotes\" and 'ticks'...", dropped: 0 });
});

test("cancel stops writing and drawing, not a model that is loading", async () => {
    const { e, w } = make();
    const loading = e.load("write");
    const writing = e.write("one", { writer: "sam", neat: 0.3, seed: 0 }, () => {});
    e.cancel();
    await assert.rejects(writing, (x) => x.cancelled === true);
    w.emit({ id: w.sent[0].id, ready: true, writers: ["sam"], fast: true });
    assert.deepEqual(await loading, { writers: ["sam"], fast: true });
});

test("write passes a vector writer and topK", async () => {
    const { e } = make((m, w) => { if (m.text !== undefined) w.emit({ id: m.id, done: true, ms: 1 }); });
    const v = new Float32Array(208).fill(0.25);
    await e.write("hello", { writer: v, neat: 0.6, seed: 3, topK: 5 }, () => {});
    const m = FakeWorker.last.sent[0];
    assert.ok(m.writer instanceof Float32Array && m.writer.length === 208);
    assert.equal(m.topK, 5); assert.equal(m.temperature, 0.6); assert.equal(m.seed, 3);
    await e.write("hello", { writer: "sam", neat: 0.3 }, () => {});
    assert.equal(FakeWorker.last.sent[1].topK, null);                // stock hands: the worker's default sampling
});
