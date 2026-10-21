// Vendored plot libraries, bundled into kobra_ui/static/vendor/plotlibs.js by build.sh.
// Sets globalThis.KobraPlotLibs; loaded on demand when the Plot tab first opens.
"use strict";

var libs = {
  gerberParser: require("gerber-parser"),
  gerberPlotter: require("gerber-plotter"),
  whatsThatGerber: require("whats-that-gerber"),
  ClipperLib: require("clipper-lib"),
  JSZip: require("jszip"),
};

var root = typeof globalThis !== "undefined" ? globalThis
  : typeof window !== "undefined" ? window : this;
root.KobraPlotLibs = libs;
