// Button G-code goes to Klipper's API socket, behind OctoPrint's back. While Klipper waits silently for queued motion
// (M400, or a move behind a long one), OctoPrint's temperature polls go unanswered and it drops the serial link after
// ~20 s. These checks keep the app's own scripts and the filament macros' defaults under 15 s of silent motion.
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, ".."), JS = path.join(ROOT, "kobra_ui/static/js");

function jsFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? jsFiles(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []);
}

test("no UI script sends M400", () => {
    const hits = [];
    for (const f of jsFiles(JS)) {
        fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
            const code = line.replace(/\/\/.*$/, "");
            if (/["'`][^"'`]*\bM400\b/.test(code)) hits.push(path.relative(ROOT, f) + ":" + (i + 1));
        });
    }
    assert.deepStrictEqual(hits, []);
});

test("filament macros' default motion stays under 15 s", () => {
    const cfg = fs.readFileSync(path.join(ROOT, "klipper/macros.cfg"), "utf8");
    const v = name => { const m = cfg.match(new RegExp("variable_" + name + ":\\s*([\\d.]+)")); assert.ok(m, name); return Number(m[1]); };
    const load = (v("load_length") + v("load_purge")) / v("load_speed");
    const purge = v("load_purge") / 5;   // PURGE_FILAMENT extrudes at 5 mm/s
    const unload = 10 / 5 + 15 / 50 + (v("unload_length") - 15) / v("unload_speed");
    assert.ok(load < 15, "LOAD_FILAMENT " + load + " s");
    assert.ok(purge < 15, "PURGE_FILAMENT " + purge + " s");
    assert.ok(unload < 15, "UNLOAD_FILAMENT " + unload + " s");
});
