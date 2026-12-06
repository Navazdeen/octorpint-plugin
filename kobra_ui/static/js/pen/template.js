/* Kobra UI pen studio, phase 2: the "My hand" template sheet (spec 2026-12-06-pen-hand §1). UMD: window.KobraPenTemplate, module.exports.
 *
 * V1: the template's words and geometry (mm, from the top-left). The single source of truth is
 *   services/pen_hand/pen_hand/template_v1.json, which the Rock 5C service reads; tests/pen/template.test.js keeps this copy equal.
 * strokes(t) -> [[[x, y], ...], ...]   every line of the sheet in mm: the four corner markers and the template-id marker
 *   (ArUco DICT_4X4_50, black cells hatched at 0.4 mm so a 0.4 mm pen fills them), 3 mm corner ticks per box (no ruled lines
 *   in the crops), each prompt word in single-stroke capitals above its box, and the instructions at the foot.
 * sheet(t) -> SVG text at t.sheetMm, in black (KobraPenSvg.sheetSvg, so the plotter reads it as "lines").
 * markerCells(id) -> 6 × 6 cells, 1 = black (border included), for ids 0, 1, 2, 3 and 11.
 */
(function (root, factory) {
    "use strict";
    var svg = typeof module === "object" && module.exports ? require("./svg.js") : root.KobraPenSvg;
    var api = factory(svg);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPenTemplate = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Svg) {
    "use strict";
    var HATCH = 0.4, LABEL_CAP = 2.5, FOOT_CAP = 2;

    var V1 = {
        version: 1, sheetMm: [153, 190], markerMm: 12, tickMm: 3, labelMm: 4,
        markers: {
            corners: [{ id: 0, x: 4, y: 4 }, { id: 1, x: 137, y: 4 }, { id: 2, x: 137, y: 174 }, { id: 3, x: 4, y: 174 }],
            template: { id: 11, x: 70.5, y: 4 }
        },
        boxes: ["the", "quick", "brown", "foxes", "jumping", "over", "lazy", "dogs", "station", "window", "mother", "and", "should",
            "every", "little", "garden"].map(function (w, i) {
            return { word: w, x: [10, 81][i % 2], y: 21 + Math.floor(i / 2) * 19, w: 62, h: 14 };
        })
    };

    // ArUco DICT_4X4_50: the 4 × 4 inner bits, row by row, 1 = black (from OpenCV; tests/pen/fixtures/aruco_4x4_50.json)
    var BITS = { 0: "0100101011001101", 1: "1111000001100101", 2: "1100110011010010", 3: "0110011010111001", 11: "1110111001011000" };

    function markerCells(id) {
        var b = BITS[id];
        if (!b) throw new Error("no marker " + id);
        var out = [];
        for (var r = 0; r < 6; r++) {
            var row = [];
            for (var c = 0; c < 6; c++) row.push(r === 0 || r === 5 || c === 0 || c === 5 ? 1 : +b[(r - 1) * 4 + (c - 1)]);
            out.push(row);
        }
        return out;
    }

    // a marker: each run of black cells in a row is outlined and hatched with horizontal lines at most HATCH apart
    function marker(id, x, y, size) {
        var cells = markerCells(id), cell = size / 6, out = [];
        cells.forEach(function (row, r) {
            for (var c = 0; c < 6;) {
                if (!row[c]) { c++; continue; }
                var c0 = c;
                while (c < 6 && row[c]) c++;
                var x0 = x + c0 * cell, x1 = x + c * cell, y0 = y + r * cell, y1 = y0 + cell;
                out.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]);
                var n = Math.ceil(cell / HATCH);
                for (var k = 1; k < n; k++) { var yy = y0 + k * cell / n; out.push([[x0, yy], [x1, yy]]); }
            }
        });
        return out;
    }

    function ticks(b, t) {
        var k = t.tickMm, x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
        return [[[x0, y0 + k], [x0, y0], [x0 + k, y0]], [[x1 - k, y0], [x1, y0], [x1, y0 + k]],
            [[x1, y1 - k], [x1, y1], [x1 - k, y1]], [[x0 + k, y1], [x0, y1], [x0, y1 - k]]];
    }

    // single-stroke capitals on a 4 × 6 grid (y down, baseline 6), advance 5.5; enough for the prompt words and the footer
    var O = [[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]], P = [[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]];
    var GLYPHS = {
        A: [[[0, 6], [2, 0], [4, 6]], [[1, 4], [3, 4]]],
        B: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [0, 6]]],
        C: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]],
        D: [[[0, 0], [0, 6], [3, 6], [4, 5], [4, 1], [3, 0], [0, 0]]],
        E: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3, 3]]],
        F: [[[4, 0], [0, 0], [0, 6]], [[0, 3], [3, 3]]],
        G: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3], [2, 3]]],
        H: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]],
        I: [[[1, 0], [3, 0]], [[2, 0], [2, 6]], [[1, 6], [3, 6]]],
        J: [[[4, 0], [4, 5], [3, 6], [1, 6], [0, 5]]],
        K: [[[0, 0], [0, 6]], [[4, 0], [0, 4]], [[1, 3], [4, 6]]],
        L: [[[0, 0], [0, 6], [4, 6]]],
        M: [[[0, 6], [0, 0], [2, 3], [4, 0], [4, 6]]],
        N: [[[0, 6], [0, 0], [4, 6], [4, 0]]],
        O: [O],
        P: [P],
        Q: [O, [[2, 4], [4, 6]]],
        R: [P, [[2, 3], [4, 6]]],
        S: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
        T: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]],
        U: [[[0, 0], [0, 5], [1, 6], [3, 6], [4, 5], [4, 0]]],
        V: [[[0, 0], [2, 6], [4, 0]]],
        W: [[[0, 0], [1, 6], [2, 3], [3, 6], [4, 0]]],
        X: [[[0, 0], [4, 6]], [[4, 0], [0, 6]]],
        Y: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]],
        Z: [[[0, 0], [4, 0], [0, 6], [4, 6]]],
        ".": [[[2, 5.5], [2, 6]]],
        ",": [[[2, 5.5], [1.5, 7]]]
    };

    function text(s, x, baseline, cap) {
        var k = cap / 6, out = [], cx = x;
        String(s).toUpperCase().split("").forEach(function (ch) {
            (GLYPHS[ch] || []).forEach(function (line) {
                out.push(line.map(function (p) { return [cx + p[0] * k, baseline - 6 * k + p[1] * k]; }));
            });
            cx += (ch === " " ? 4 : 5.5) * k;
        });
        return out;
    }
    function textWidth(s, cap) { return String(s).split("").reduce(function (w, ch) { return w + (ch === " " ? 4 : 5.5); }, 0) * cap / 6; }

    var FOOT = ["Write each word in its box, in your normal hand, dark pen.", "Photograph the whole sheet, flat and in good light."];

    function strokes(t) {
        var out = [];
        t.markers.corners.concat([t.markers.template]).forEach(function (m) { out = out.concat(marker(m.id, m.x, m.y, t.markerMm)); });
        t.boxes.forEach(function (b) {
            out = out.concat(ticks(b, t), text(b.word, b.x + 1, b.y - 1, LABEL_CAP));
        });
        var mid = t.sheetMm[0] / 2, y = t.sheetMm[1] - 12;
        FOOT.forEach(function (line, i) { out = out.concat(text(line, mid - textWidth(line, FOOT_CAP) / 2, y + i * 4, FOOT_CAP)); });
        return out;
    }

    function sheet(t) { return Svg.sheetSvg(strokes(t || V1), { sheetMm: (t || V1).sheetMm, color: "#000000" }); }

    return { V1: V1, strokes: strokes, sheet: sheet, markerCells: markerCells };
});
