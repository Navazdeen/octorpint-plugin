/* Kobra UI plot: pen-art worker. The page posts {id, base, input, opts}; the worker answers {id, plan} or {id, error}.
 * Tracing and hatching run here so the page stays responsive; nothing of it runs on the Cubie. */
/* global importScripts, self */
var loaded = null;
self.onmessage = function (e) {
    var m = e.data || {};
    try {
        if (loaded !== m.base) {
            var q = "?v=" + encodeURIComponent(m.v || "0");
            importScripts(m.base + "vendor/plotlibs.js" + q, m.base + "vendor/imagetracer.js" + q, m.base + "js/plot/paths.js" + q,
                          m.base + "js/plot/art.js" + q, m.base + "js/plot/art_build.js" + q);
            loaded = m.base;
        }
        self.postMessage({ id: m.id, plan: self.KobraPlotArtBuild.build(m.input, m.opts) });
    } catch (x) {
        self.postMessage({ id: m.id, error: String((x && x.message) || x) });
    }
};
