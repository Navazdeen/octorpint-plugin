#!/usr/bin/env node
/* Writes tests/plot/fixtures/Gerber_PCB_555 timer_2026-10-21.zip: a small synthetic 555 astable board in the format
 * EasyEDA exports (RS-274X, mm, %FSLAX45Y45*%, no X2 attributes). Ours, MIT. Deterministic: fixed file dates in the zip.
 *
 * Board 30 x 20 mm. DIP-8 (round 1.6 mm pads, 0.8 mm holes, 2.54 pitch, rows 7.62 apart), six two-pin parts
 * (R1 R2 R3 C1 C2 J1), 0.6 and 1.0 mm traces (one 45 degree bend), a 6 x 4 mm pour on the bottom, one via,
 * one G75 arc trace (C1.2 -> C2.2, centre (26.54, 6.5), r 2.5, counter-clockwise).
 * Usage: node tests/plot/make_555.js            (writes the fixture)
 */
"use strict";
var fs = require("fs");
var path = require("path");
require("../../kobra_ui/static/vendor/plotlibs.js");
var JSZip = globalThis.KobraPlotLibs.JSZip;

var OUT = path.join(__dirname, "fixtures", "Gerber_PCB_555 timer_2026-10-21.zip");
var DATE = new Date(Date.UTC(2026, 9, 21, 10, 0, 0));

function c(v) { return String(Math.round(v * 1e5)); }          // FSLAX45, leading zeros omitted
function xy(p) { return "X" + c(p[0]) + "Y" + c(p[1]); }
function d3(v) { var s = String(Math.round(v * 1000)); while (s.length < 6) s = "0" + s; return s; }  // drill 3:3

// ---- parts (centres in mm) ----
var DIP = [];
for (var i = 0; i < 4; i++) DIP.push([11.19 + i * 2.54, 6.19]);          // pins 1-4
for (i = 0; i < 4; i++) DIP.push([18.81 - i * 2.54, 13.81]);             // pins 5-8
var TWO_PIN = {
    R1: [[3.0, 4.0], [3.0, 11.62]],
    R2: [[6.0, 4.0], [6.0, 11.62]],
    R3: [[9.0, 17.0], [16.62, 17.0]],
    C1: [[24.0, 4.0], [26.54, 4.0]],
    C2: [[24.0, 9.0], [26.54, 9.0]],
    J1: [[24.0, 15.81], [26.54, 15.81]],
};
var VIA = [21.0, 9.0];

function header(lines) {
    return [
        "G04 EasyEDA v6.5.22, 2026-10-21 10:00:00*",
        "G04 4f3c2a1e8b9d4c7f9e0a1b2c3d4e5f60,10*",
        "G04 Gerber Generator version 0.2*",
        "G04 Scale: 100 percent, Rotated: No, Reflected: No *",
        "G04 Dimensions in millimeters *",
        "G04 leading zeros omitted , absolute positions ,4 integer and 5 decimal *",
        "%FSLAX45Y45*%",
        "%MOMM*%",
        "",
    ].concat(lines);
}

var APERTURES = [
    "%ADD10C,0.6000*%",            // 0.6 mm trace
    "%ADD11C,1.0000*%",            // 1.0 mm trace
    "%ADD12C,1.6000*%",            // round THT pad
    "%ADD13R,1.6000X1.6000*%",     // square pin 1 of J1
    "%ADD14C,0.8000*%",            // via pad
    "",
];

function track(dcode, pts) {
    var out = ["G54D" + dcode + "*", xy(pts[0]) + "D02*"];
    for (var k = 1; k < pts.length; k++) out.push(xy(pts[k]) + "D01*");
    return out;
}

function pads() {
    var out = ["G54D12*"];
    DIP.forEach(function (p) { out.push(xy(p) + "D03*"); });
    Object.keys(TWO_PIN).forEach(function (name) {
        if (name !== "J1") TWO_PIN[name].forEach(function (p) { out.push(xy(p) + "D03*"); });
    });
    out.push(xy(TWO_PIN.J1[1]) + "D03*");
    out.push("G54D13*", xy(TWO_PIN.J1[0]) + "D03*");
    out.push("G54D14*", xy(VIA) + "D03*");
    return out;
}

function top() {
    var lines = APERTURES.slice();
    lines = lines.concat(
        // 1.0 mm supply from J1.1 to DIP pin 5 with the one 45 degree bend
        track(11, [TWO_PIN.J1[0], [20.81, 15.81], DIP[4]]),
        track(10, [TWO_PIN.R1[0], [3.0, 2.0], [11.19, 2.0], DIP[0]]),
        track(10, [TWO_PIN.R2[1], [6.0, 13.81], DIP[7]]),
        track(10, [DIP[5], [16.27, 11.0], [21.0, 11.0], VIA]),
        // arc trace: C1.2 -> C2.2 around (26.54, 6.5), counter-clockwise, multi-quadrant
        ["G54D10*", "G75*", xy(TWO_PIN.C1[1]) + "D02*", "G03" + xy(TWO_PIN.C2[1]) + "I0J" + c(2.5) + "D01*", "G01*"],
        pads(),
        ["M02*"]
    );
    return header(lines).join("\n") + "\n";
}

function bottom() {
    var lines = APERTURES.slice();
    lines = lines.concat(
        track(11, [DIP[3], [18.81, 4.0], TWO_PIN.C1[0]]),
        track(10, [TWO_PIN.R3[1], [16.62, 15.5], [13.73, 15.5], DIP[6]]),
        track(10, [VIA, TWO_PIN.C2[0]]),
        track(10, [[7.0, 17.0], TWO_PIN.R3[0]]),
        // 6 x 4 mm ground pour, touched by the trace above
        ["G36*", "G01*", xy([1, 15]) + "D02*", xy([7, 15]) + "D01*", xy([7, 19]) + "D01*", xy([1, 19]) + "D01*",
            xy([1, 15]) + "D01*", "G37*"],
        pads(),
        ["M02*"]
    );
    return header(lines).join("\n") + "\n";
}

function outline() {
    return header(["%ADD10C,0.2540*%", ""].concat(
        track(10, [[0, 0], [30, 0], [30, 20], [0, 20], [0, 0]]), ["M02*"])).join("\n") + "\n";
}

function drill() {
    var tools = [
        { d: 0.4, pts: [VIA] },
        { d: 0.8, pts: DIP.concat(TWO_PIN.R1, TWO_PIN.R2, TWO_PIN.R3, TWO_PIN.C1, TWO_PIN.C2) },
        { d: 1.0, pts: TWO_PIN.J1 },
    ];
    var out = ["M48", ";DRILL file {EasyEDA v6.5.22} date: 2026-10-21 10:00:00", "METRIC,LZ,000.000",
        ";FILE_FORMAT=3:3", ";TYPE=PLATED"];
    tools.forEach(function (t, k) { out.push("T0" + (k + 1) + "C" + t.d.toFixed(3)); });
    out.push("%", "G05", "G90");
    tools.forEach(function (t, k) {
        out.push("T0" + (k + 1));
        t.pts.forEach(function (p) { out.push("X" + d3(p[0]) + "Y" + d3(p[1])); });
    });
    out.push("M30");
    return out.join("\n") + "\n";
}

function build() {
    var zip = new JSZip();
    var opts = { date: DATE, createFolders: false };
    zip.file("Gerber_TopLayer.GTL", top(), opts);
    zip.file("Gerber_BottomLayer.GBL", bottom(), opts);
    zip.file("Gerber_BoardOutlineLayer.GKO", outline(), opts);
    zip.file("Drill_PTH_Through.DRL", drill(), opts);
    return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", platform: "DOS" });
}

module.exports = { build: build, OUT: OUT };

if (require.main === module) {
    build().then(function (buf) {
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        fs.writeFileSync(OUT, buf);
        console.log("wrote " + OUT + " (" + buf.length + " bytes)");
    });
}
