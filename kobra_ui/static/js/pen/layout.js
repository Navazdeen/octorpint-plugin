/* Kobra UI pen studio: handwriting pagination (spec 2026-12-06 §3). UMD: window.KobraPenLayout, module.exports in Node.
 *
 * scale(o) -> mm per model unit = o.xHeightMm / 0.123 (PenGPT's x-height)
 * toWord(text, points: Float32Array, block, type) -> {text, strokes: [[x, y]...][], width, block, type}
 *   points: one engine message = one word, (x, y, pen) triplets from x = 0, y down, baseline 0; pen 0 ends a stroke.
 * estimateSheets(blocks: [{type, text}], o) -> sheets the text will fill, a lower bound, before anything is written
 * paginate(words, o) -> {sheets: [{strokes (mm, y down, sheet top-left origin), lines: [{y, words, type, block}]}], lines}
 *   o = {sheetMm: [w, h], marginMm, lineMm, xHeightMm, maxSheets}; throws {code: "too-many-sheets", sheets} past maxSheets.
 *
 * Words flow greedily into lines of width w - 2 margin (a space is 0.16 model units); list items indent 4 mm; a word wider
 * than its line is scaled down to fit. Lines fill a sheet in line units (lineMm each) with half a line between blocks;
 * a heading never ends a sheet and a block's single last line never starts one alone (the line before moves with it).
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPenLayout = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";
    var X_HEIGHT = 0.123, SPACE = 0.16, INDENT_MM = 4, GAP = 0.5, BASELINE = 0.72;   // baseline at 72% of a line slot

    function scale(o) { return o.xHeightMm / X_HEIGHT; }

    function toWord(text, points, block, type) {
        var strokes = [], cur = null, width = 0;
        for (var i = 0; i + 2 < points.length; i += 3) {
            var x = points[i], y = points[i + 1], pen = points[i + 2];
            if (!cur) { cur = []; strokes.push(cur); }
            cur.push([x, y]);
            if (x > width) width = x;
            if (pen === 0) cur = null;
        }
        return { text: text, strokes: strokes.filter(function (s) { return s.length; }), width: width, block: block, type: type };
    }

    // words -> lines: [{items: [{word, x (mm from the writable left), s (scale)}], block, type, last (block's last line)}]
    function breakLines(words, o, k) {
        var W = o.sheetMm[0] - 2 * o.marginMm, space = SPACE * k, out = [], line = null;
        words.forEach(function (w, i) {
            var indent = w.type === "li" ? INDENT_MM : 0, avail = W - indent, wmm = w.width * k, s = 1;
            if (wmm > avail) { s = avail / wmm; wmm = avail; }
            var newBlock = !line || line.block !== w.block;
            if (!newBlock && line.end + space + wmm <= avail + 1e-9) {
                line.items.push({ word: w, x: indent + line.end + space, s: s });
                line.end += space + wmm;
            } else {
                line = { items: [{ word: w, x: indent, s: s }], end: wmm, block: w.block, type: w.type };
                out.push(line);
            }
        });
        out.forEach(function (l, i) { l.last = !out[i + 1] || out[i + 1].block !== l.block; l.first = !out[i - 1] || out[i - 1].block !== l.block; });
        return out;
    }

    function paginate(words, o) {
        var k = scale(o), cap = (o.sheetMm[1] - 2 * o.marginMm) / o.lineMm, max = o.maxSheets || 20;
        if (cap < 1 || o.sheetMm[0] - 2 * o.marginMm <= 0) throw { code: "no-room" };
        var lines = breakLines(words, o, k), sheets = [[]];
        // place lines into sheets as [{line, at (line units from the sheet top)}]
        function cursor(sheet) { if (!sheet.length) return 0; return sheet[sheet.length - 1].at + 1; }
        for (var i = 0; i < lines.length; i++) {
            var sheet = sheets[sheets.length - 1], l = lines[i];
            var at = cursor(sheet) + (sheet.length && l.first ? GAP : 0);
            if (at + 1 <= cap + 1e-9) { sheet.push({ line: l, at: at }); continue; }
            var moved = [], prev = sheet[sheet.length - 1];
            if (sheet.length > 1 && (prev.line.type === "h" || (l.last && !l.first && prev.line.block === l.block))) {
                moved.push(sheet.pop().line);
            }
            var next = [];
            moved.concat([l]).forEach(function (m, j) {
                var a = j === 0 ? 0 : next[j - 1].at + 1 + (m.first ? GAP : 0);
                next.push({ line: m, at: a });
            });
            sheets.push(next);
            if (sheets.length > max) throw { code: "too-many-sheets", sheets: sheets.length + Math.ceil((lines.length - i - 1) / Math.floor(cap)) };
        }
        var out = sheets.filter(function (s) { return s.length; }).map(function (sheet) {
            var strokes = [], info = [];
            sheet.forEach(function (p) {
                var y = o.marginMm + (p.at + BASELINE) * o.lineMm;
                info.push({ y: y, words: p.line.items.length, type: p.line.type, block: p.line.block });
                p.line.items.forEach(function (it) {
                    var x0 = o.marginMm + it.x, f = k * it.s;
                    it.word.strokes.forEach(function (st) {
                        strokes.push(st.map(function (pt) { return [x0 + pt[0] * f, y + pt[1] * f]; }));
                    });
                });
            });
            return { strokes: strokes, lines: info };
        });
        return { sheets: out, lines: lines.length };
    }

    // before writing: the sheets the blocks will fill, with each letter 0.12 model units wide (PenGPT's are ~0.14), so the
    // estimate is never above the real count. Used to refuse a too-long text before minutes of writing (spec §3).
    var LETTER = 0.12;
    function estimateSheets(blocks, o) {
        var ws = [];
        blocks.forEach(function (b, bi) {
            String(b.text).split(/\s+/).filter(Boolean).forEach(function (t) { ws.push({ text: t, strokes: [], width: t.length * LETTER, block: bi, type: b.type }); });
        });
        return ws.length ? paginate(ws, Object.assign({}, o, { maxSheets: Infinity })).sheets.length : 0;
    }

    return { scale: scale, toWord: toWord, paginate: paginate, estimateSheets: estimateSheets, X_HEIGHT: X_HEIGHT };
});
