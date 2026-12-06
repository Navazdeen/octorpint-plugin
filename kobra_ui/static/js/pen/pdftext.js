/* Kobra UI pen studio: PDF text to blocks (spec 2026-12-06 §3). UMD: window.KobraPenPdf, module.exports in Node.
 *
 * joinItems(pages: Item[][]) -> Block[]       Item = pdf.js text item {str, transform: [a, b, c, d, x, y], height}
 *                                             Block = {type: "h"|"p"|"li", text}
 * extract(buf: ArrayBuffer, {lib?}) -> Promise<{blocks, pages, words}>   lib: pdf.js (default: the one load() set)
 * load(moduleUrl, workerUrl) -> Promise<lib>   imports the vendored pdf.js module once and points it at its worker
 * blocksToText(blocks) / textToBlocks(text)    the editable Text view: "# " heading, "- " list item, blank line between
 *
 * Only text is used: pictures, tables and layout are left out (spec non-goals). Lines are items sharing a baseline; a gap
 * over 1.5 line heights starts a paragraph; a line at least 1.25 x the page's median height is a heading; a leading
 * bullet or "1." makes a list item; a word hyphenated at a line end is joined; a paragraph that doesn't end a sentence
 * runs on across a page break.
 */
(function (root, factory) {
    "use strict";
    var api = factory(root);
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KobraPenPdf = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
    "use strict";
    var NO_TEXT = "This PDF has no text in it (a scan?). Type or paste the text instead.";
    var BULLET = /^\s*(?:[•‣◦⁃∙·*\-–]|\d{1,3}[.)])\s+/;
    var HEADING = 1.25, GAP = 1.5;

    function squash(s) { return String(s).replace(/\s+/g, " ").trim(); }
    function median(v) { var s = v.slice().sort(function (a, b) { return a - b; }); return s.length ? s[Math.floor(s.length / 2)] : 0; }

    function lines(items) {
        var rows = [];
        items.forEach(function (t) {
            if (!t || typeof t.str !== "string" || !t.str.trim()) return;
            var h = Math.abs(t.height || (t.transform && t.transform[3]) || 10), y = t.transform[5], x = t.transform[4];
            var row = null;
            for (var i = 0; i < rows.length; i++) if (Math.abs(rows[i].y - y) <= rows[i].h * 0.5) { row = rows[i]; break; }
            if (!row) { row = { y: y, h: h, items: [] }; rows.push(row); }
            row.h = Math.max(row.h, h);
            row.items.push({ x: x, str: t.str });
        });
        rows.sort(function (a, b) { return b.y - a.y; });
        return rows.map(function (r) {
            r.items.sort(function (a, b) { return a.x - b.x; });
            return { y: r.y, h: r.h, x: r.items[0].x, text: squash(r.items.map(function (i) { return i.str; }).join(" ")) };
        });
    }

    function append(cur, text) {
        if (/[A-Za-zÀ-ÿ]-$/.test(cur) && /^[a-zß-ÿ]/.test(text)) return cur.slice(0, -1) + text;
        return cur ? cur + " " + text : text;
    }

    function joinItems(pages) {
        var blocks = [], last = null;
        (pages || []).forEach(function (items, pi) {
            var ls = lines(items || []), med = median(ls.map(function (l) { return l.h; })), prev = null;
            ls.forEach(function (l) {
                var type = l.h >= med * HEADING && ls.length > 1 ? "h" : BULLET.test(l.text) ? "li" : "p";
                var text = type === "li" ? l.text.replace(BULLET, "") : l.text;
                var gapOk = prev && (prev.y - l.y) <= Math.max(prev.h, l.h) * GAP;
                var runOn = !prev && pi > 0 && last && last.type === "p" && type === "p" && !/[.!?:"')\]]$/.test(last.text);
                if (last && type !== "li" && last.type === type && (gapOk || runOn) && type !== "li") {
                    last.text = append(last.text, text);
                } else if (last && type === "p" && last.type === "li" && gapOk && l.x > prev.x + 1) {
                    last.text = append(last.text, text);              // a list item's wrapped line, indented under it
                } else {
                    last = { type: type, text: text };
                    blocks.push(last);
                }
                prev = l;
            });
        });
        return blocks.filter(function (b) { return b.text; });
    }

    function countWords(blocks) {
        return blocks.reduce(function (n, b) { return n + b.text.split(/\s+/).filter(Boolean).length; }, 0);
    }

    var loaded = null;
    function load(moduleUrl, workerUrl) {
        if (!loaded) loaded = import(moduleUrl).then(function (lib) { lib.GlobalWorkerOptions.workerSrc = workerUrl; return lib; });
        return loaded;
    }

    function extract(buf, o) {
        var lib = (o && o.lib) || null;
        var ready = lib ? Promise.resolve(lib) : (loaded || Promise.reject(new Error("pdf.js isn't loaded")));
        return ready.then(function (pdfjs) {
            return pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
        }).then(function (doc) {
            var pages = [];
            for (var n = 1; n <= doc.numPages; n++) pages.push(n);
            return Promise.all(pages.map(function (n) {
                return doc.getPage(n).then(function (p) { return p.getTextContent(); }).then(function (c) { return c.items || []; });
            })).then(function (items) {
                var blocks = joinItems(items);
                if (!blocks.length) throw new Error(NO_TEXT);
                return { blocks: blocks, pages: doc.numPages, words: countWords(blocks) };
            });
        });
    }

    function blocksToText(blocks) {
        var out = "";
        blocks.forEach(function (b, i) {
            var line = b.type === "h" ? "# " + b.text : b.type === "li" ? "- " + b.text : b.text;
            if (i) out += b.type === "li" && blocks[i - 1].type === "li" ? "\n" : "\n\n";
            out += line;
        });
        return out;
    }

    function textToBlocks(text) {
        var blocks = [], cur = null;
        String(text || "").replace(/\r/g, "").split("\n").forEach(function (raw) {
            var line = raw.trim();
            if (!line) { cur = null; return; }
            var m;
            if ((m = /^#+\s+(.*)$/.exec(line))) { blocks.push({ type: "h", text: squash(m[1]) }); cur = null; return; }
            if ((m = /^[-*•]\s+(.*)$/.exec(line))) { blocks.push({ type: "li", text: squash(m[1]) }); cur = null; return; }
            if (cur) cur.text = append(cur.text, squash(line));
            else { cur = { type: "p", text: squash(line) }; blocks.push(cur); }
        });
        return blocks;
    }

    return { joinItems: joinItems, extract: extract, load: load, blocksToText: blocksToText, textToBlocks: textToBlocks,
             countWords: countWords, NO_TEXT: NO_TEXT };
});
