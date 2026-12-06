/* Kobra UI pen studio: SVG sheets and drawing placement (spec 2026-12-06 §4, §5). UMD: window.KobraPenSvg, module.exports.
 *
 * sheetSvg(strokes, {sheetMm: [w, h], color: "#rrggbb"}) -> SVG text: width/height in mm with a matching viewBox, one
 *   <path> per stroke, no fill, the pen's colour exactly (so pen matching is ΔE 0), round caps. Read by plot/art.js as "lines".
 * drawingSheet(strokes, {sheetMm, marginMm, longestMm, caption?}) -> strokes in mm on the sheet
 *   strokes: a drawing in any units (PenGPT's are about 1 across); caption: strokes in mm with any origin (handwritten).
 *   The drawing's longest side is longestMm; drawing + 6 mm + caption are centred in the sheet minus its margins, the
 *   drawing shrinking if they don't fit.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPenSvg = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";
    var CAPTION_GAP = 6, HEX = /^#[0-9a-fA-F]{6}$/;

    function n3(v) { var s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, ""); return s === "-0" ? "0" : s; }

    function sheetSvg(strokes, o) {
        if (!HEX.test(String(o.color))) throw new Error("The pen colour must be #rrggbb");
        var w = o.sheetMm[0], h = o.sheetMm[1];
        var paths = strokes.filter(function (s) { return s && s.length; }).map(function (s) {
            return '<path d="M' + s.map(function (p) { return n3(p[0]) + " " + n3(p[1]); }).join(" L") + '"/>';
        });
        return '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<svg xmlns="http://www.w3.org/2000/svg" width="' + n3(w) + 'mm" height="' + n3(h) + 'mm" viewBox="0 0 ' + n3(w) + " " + n3(h) + '">' +
            '<g fill="none" stroke="' + o.color.toLowerCase() + '" stroke-width="0.4" stroke-linecap="round" stroke-linejoin="round">' +
            paths.join("") + "</g></svg>\n";
    }

    function bbox(strokes) {
        var b = [Infinity, Infinity, -Infinity, -Infinity];
        strokes.forEach(function (s) { s.forEach(function (p) {
            b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]);
        }); });
        return b;
    }
    function place(strokes, b, s, x0, y0) {
        return strokes.map(function (st) { return st.map(function (p) { return [x0 + (p[0] - b[0]) * s, y0 + (p[1] - b[1]) * s]; }); });
    }

    function drawingSheet(strokes, o) {
        var W = o.sheetMm[0] - 2 * o.marginMm, H = o.sheetMm[1] - 2 * o.marginMm;
        var db = bbox(strokes), dw = db[2] - db[0], dh = db[3] - db[1];
        var cap = o.caption && o.caption.length ? o.caption : null, cb = cap ? bbox(cap) : null, cs = 1, capH = 0;
        if (cap) {
            cs = Math.min(1, W / Math.max(cb[2] - cb[0], 1e-9));
            capH = CAPTION_GAP + (cb[3] - cb[1]) * cs;
        }
        var s = o.longestMm / Math.max(dw, dh, 1e-9);
        s = Math.min(s, W / Math.max(dw, 1e-9), (H - capH) / Math.max(dh, 1e-9));
        var top = o.marginMm + (H - (dh * s + capH)) / 2, cx = o.sheetMm[0] / 2;
        var out = place(strokes, db, s, cx - dw * s / 2, top);
        if (cap) out = out.concat(place(cap, cb, cs, cx - (cb[2] - cb[0]) * cs / 2, top + dh * s + CAPTION_GAP));
        return out;
    }

    return { sheetSvg: sheetSvg, drawingSheet: drawingSheet, CAPTION_GAP: CAPTION_GAP };
});
