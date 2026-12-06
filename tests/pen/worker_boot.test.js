"use strict";
/* Pen studio: the worker boot shims the Cache API on plain-http pages, then loads the vendored engine. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");

test("the boot imports the shim before the engine", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../kobra_ui/static/js/pen/worker_boot.js"), "utf8");
    const imports = [...src.matchAll(/^import "([^"]+)";/gm)].map((m) => m[1]);
    assert.deepEqual(imports, ["./caches_shim.js", "../../vendor/pengpt/pen_worker.js"]);
});

test("without a Cache API the shim makes caches.open reject (the engine's own fallback)", async () => {
    const had = globalThis.caches; delete globalThis.caches;
    globalThis.self = globalThis;
    await import(pathToFileURL(path.join(__dirname, "../../kobra_ui/static/js/pen/caches_shim.js")).href + "?t=" + Date.now());
    await assert.rejects(globalThis.caches.open("pengpt"), /no Cache API/);
    if (had) globalThis.caches = had; else delete globalThis.caches;
});
