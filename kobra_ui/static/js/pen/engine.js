/* Kobra UI pen studio: PenGPT engine adapter (spec 2026-12-06 §1). UMD: window.KobraPenEngine, module.exports in Node.
 *
 * create({url, workerUrl, Worker}) -> engine          url: the weights route; workerUrl: static/vendor/pengpt/pen_worker.js
 *   engine.load(mode: "write"|"draw", onProgress(got, total, file: "hand"|"sketch"|"words")) -> Promise<{writers, fast}>
 *   engine.write(text, {writer, neat, seed, topK}, onPoints(points: Float32Array)) -> Promise<{ms}>
 *     writer: a stock hand's name, or a fitted style (Float32Array, the user's own hand); topK: sample from the k likeliest
 *   engine.draw(prompt, {n, seed, literal, dense}, onPoints(k, points)) -> Promise<{ms}>
 *   engine.pause(on), engine.cancel()                  cancel rejects running writes and draws with {cancelled: true}; loads run on
 * cleanText(s) -> {text, dropped}                       what the hand model can write; the rest is dropped and counted
 *
 * What one `points` message holds (measured on the real engine and hand.npz, plan Task 3 Step 4):
 *   write: ONE WORD per message ("The quick brown fox" -> 4 messages), a Float32Array of (x, y, pen) triplets in model
 *          units, the word starting at x = 0, y down, baseline 0 (x-height 0.123); pen 1 = pen down, a 0 triplet ends a
 *          stroke. The word's width is its largest x.
 *   draw:  a CUMULATIVE snapshot of drawing k (every 8 tokens and once at the end), not an increment: replace, don't append.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPenEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";
    var POINTS = { write: "word", draw: "snapshot" };

    var SWAP = { "‘": "'", "’": "'", "‚": "'", "‛": "'", "“": "\"", "”": "\"", "„": "\"",
        "–": "-", "—": "-", "−": "-", "…": "...", " ": " ", "\t": " ", "\r": "" };
    function cleanText(s) {
        var out = "", dropped = 0;
        Array.from(String(s == null ? "" : s)).forEach(function (ch) {
            if (Object.prototype.hasOwnProperty.call(SWAP, ch)) { out += SWAP[ch]; return; }
            var c = ch.codePointAt(0);
            if ((c >= 0x20 && c <= 0x7e) || c === 0x0a || (c >= 0xc0 && c <= 0xff && c !== 0xd7 && c !== 0xf7)) out += ch;
            else dropped++;
        });
        return { text: out, dropped: dropped };
    }

    function create(o) {
        var W = o.Worker || (typeof Worker !== "undefined" ? Worker : null);
        var worker = new W(o.workerUrl, { type: "module" });
        var seq = 0, calls = {}, progress = null;
        worker.onmessage = function (ev) {
            var m = ev.data || {};
            if (m.progress) { if (progress) progress(m.got, m.total, m.progress); return; }
            var c = calls[m.id];
            if (!c) return;                                   // cancelled or unknown: ignore late messages
            if (m.error) { delete calls[m.id]; c.reject(new Error(m.error)); return; }
            if (m.ready) { delete calls[m.id]; c.resolve({ writers: m.writers || [], fast: !!m.fast }); return; }
            if (m.done) { delete calls[m.id]; c.resolve({ ms: m.ms }); return; }
            if (m.points && c.onPoints) c.onPoints(m.k, m.points);
        };
        function call(msg, onPoints) {
            var id = ++seq;
            return new Promise(function (resolve, reject) {
                calls[id] = { resolve: resolve, reject: reject, onPoints: onPoints };
                worker.postMessage(Object.assign({ id: id, file: o.url }, msg));
            });
        }
        function files(mode) { return mode === "draw" ? { model: "sketch", words: "words" } : { model: "hand" }; }
        return {
            load: function (mode, onProgress) { progress = onProgress || null; return call(files(mode)); },
            write: function (text, w, onPoints) {
                return call(Object.assign(files("write"), { text: text, writer: w.writer, temperature: w.neat, seed: w.seed || 0, topK: w.topK || null }),
                    function (k, p) { onPoints(p); });
            },
            draw: function (prompt, d, onPoints) {
                return call(Object.assign(files("draw"), { draw: d.n || 4, text: String(prompt).toLowerCase(), source: "", temperature: 0.6,
                    seed: d.seed || 0, tune: { guidance: d.literal, ink: d.dense || null } }), onPoints);
            },
            pause: function (on) { worker.postMessage({ pause: !!on }); },
            cancel: function () {
                Object.keys(calls).forEach(function (id) { var c = calls[id]; if (!c.onPoints) return; delete calls[id]; c.reject({ cancelled: true }); });   // a load runs on
            },
            terminate: function () { if (worker.terminate) worker.terminate(); }
        };
    }
    return { create: create, cleanText: cleanText, POINTS: POINTS };
});
