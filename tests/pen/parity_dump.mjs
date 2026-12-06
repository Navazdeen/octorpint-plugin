// Pen studio phase 2 parity (plan Task 1): the browser engine's own Pen class (vendored pen_worker.js, unchanged) writes words
// greedily with a style vector, and the result goes to tests/pen/fixtures/parity.json for services/pen_hand's
// test_browser_worker_writes_the_same_strokes, which writes the same words with pen.py and compares.
//
//   PENGPT_NPZ=/path/to/pengpt.npz node tests/pen/parity_dump.mjs
//
// The weights are served to the engine over a local HTTP server with Range, as the plugin does; nothing leaves the machine.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const npz = process.env.PENGPT_NPZ;
if (!npz || !fs.existsSync(npz)) { console.error("set PENGPT_NPZ to the studio's pengpt.npz"); process.exit(2); }

const size = fs.statSync(npz).size;
const server = http.createServer((req, res) => {
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (!m) { res.writeHead(200, { "Content-Length": size }); fs.createReadStream(npz).pipe(res); return; }
    const start = m[1] ? +m[1] : size - +m[2], end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    res.writeHead(206, { "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}` });
    fs.createReadStream(npz, { start, end }).pipe(res);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/pengpt.npz`;

globalThis.self = globalThis;
globalThis.caches = { open: () => Promise.reject(new Error("no Cache API")) };   // what caches_shim.js gives plain-http pages
const { Pen } = await import(pathToFileURL(path.join(here, "../../kobra_ui/static/vendor/pengpt/pen_worker.js")).href);
const pen = await Pen.load(url, "hand", () => {});

const sam = Float32Array.from(pen.style("sam"));
const other = Float32Array.from(pen.style(pen.writers[7]));
const mixed = sam.map((v, i) => 0.5 * v + 0.5 * other[i]);   // a vector that is no writer's row, like a fitted style
const cases = [];
for (const [text, style] of [["minimum", sam], ["minimum", mixed], ["hello world", mixed]]) {
    const points = [];
    for await (const p of pen.write(text, style, 0, null, 0)) points.push(...p);
    cases.push({ text, style: Array.from(style), points });
}
fs.mkdirSync(path.join(here, "fixtures"), { recursive: true });
fs.writeFileSync(path.join(here, "fixtures", "parity.json"), JSON.stringify({ engine: "pen_worker.js", temperature: 0, cases }) + "\n");
console.log(cases.map((c) => `${c.text}: ${c.points.length / 3} points`).join(", "));
server.close();
