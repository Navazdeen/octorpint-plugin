// Kobra UI pen studio: the Cache API only exists on secure pages (https or localhost). OctoPrint on the LAN is plain http,
// so PenGPT's model cache would throw before its own fallback runs: here it opens nothing and the engine fetches the
// model parts from the plugin (the browser's HTTP cache keeps them; the route sends Cache-Control: immutable).
if (typeof self.caches === "undefined") self.caches = { open: function () { return Promise.reject(new Error("no Cache API on this page")); } };
