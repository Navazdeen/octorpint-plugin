# Pen studio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two Plot-library tiles, Write by hand (PDF/text → paginated 180 × 190 mm handwritten sheets) and Draw a picture (prompt → pick one of four), generated in the browser by PenGPT, saved as library designs and drawn through the existing workbench, with a sheet-swap card for multi-sheet notes.

**Architecture:** The PenGPT engine runs in a Web Worker in the browser; the Cubie only downloads, checks and serves the 81.5 MB weights file and stores designs. Pure modules under `static/js/pen/` (engine adapter, PDF text, pagination, SVG writer) are UMD like `static/js/plot/*.js` and tested with `node --test`; plugin changes stay in OctoPrint-free modules tested with pytest (`plot_api.py`, `plot_store.py`, new `pengpt_store.py`). The studios produce stroked-line SVGs; the workbench places them 1:1 and the pen-art chain is generalised to chain sheets.

**Tech Stack:** Python 3.9 (OctoPrint 2.0 plugin, Flask blueprint), Knockout + vanilla JS (UMD modules), PenGPT browser engine (JS + inline WASM, Apache-2.0, commit `1f53c20`), pdf.js (Apache-2.0), Font Awesome 6, pytest, `node --test`, Playwright live checks (`tools/shot`).

**Spec:** `docs/superpowers/specs/2026-12-06-pen-studio-design.md` (mockup `docs/superpowers/specs/assets/2026-12-06-pen-studio-reference.html`, screens 1–4).

## Global Constraints

- Plugin version starts at `3.7.0` (`__plugin_version__` in `kobra_ui/__init__.py`).
- Nothing heavy runs on the Cubie: no inference, PDF parsing or layout in Python.
- Weights: `pengpt.npz` from release `models-2026-11-16` of `greydanus/pengpt`, 81.5 MB, never committed; stored at `~/.octoprint/data/kobra_ui/pengpt/pengpt.npz`, served with Range support, CONTROL permission.
- Sheets default 180 × 190 mm; Custom sizes must fit the current plate; placement is 1:1 (no fit margin, no resize) for kinds `pen-note` and `pen-drawing`.
- Defaults: hand `sam`, neat 0.30, x-height 3.0 mm, line spacing 9 mm, margins 12 mm; drawing sizes 80 / 120 / 170 mm (longest side), 4 drawings per Draw.
- A note revision holds 1–20 SVGs `sheet-01.svg`…`sheet-20.svg`; a drawing revision one `drawing.svg`; `meta.pengpt.text` ≤ 64 KB.
- G-code names `<id>-r<n>-s<k>.gcode`, k = 1…20; each sheet ends `_PLOT_PEN_DONE`, the last `_PLOT_END`.
- Icons: Font Awesome 6 only (`fa-solid`/`fa-regular`) with the plugin's motion classes; never emoji or text glyphs.
- Safety path unchanged: `_PLOT_START` refusals, `plot_pen` flag, 1 mm Z floor, no E words, touch-off before every sheet.
- The PDF is not stored; only its text and file name.

## Review Focus

1. **A PDF with no text layer (a scan)**: the user expects "This PDF has no text in it (a scan?). Type or paste the text instead.", not an empty note. → Task 4 test `extract reports no text`.
2. **Text longer than 20 sheets**: expect a refusal naming the limit before writing ("This fills more than 20 sheets. Shorten the text or use smaller writing."), not a failed upload at the end. → Task 5 test `refuses past 20 sheets`.
3. **The weights download interrupted or the Cubie offline**: expect a clear retry state and no half file served; a later click resumes from scratch. → Task 1 test `partial download is never served`.
4. **Characters PenGPT can't write** (emoji, CJK, symbols in the PDF): expect them dropped with a count shown ("12 characters it can't write were left out"), not an engine error. → Task 3 test `cleanText drops unwritable characters`.
5. **Reload or closed tab mid-note**: expect the sheet-swap card to come back on reload, like pen swaps. → Task 8 live check step `reload returns to the swap card`.

---

### Task 1: Weights store and route

**Files:**
- Create: `kobra_ui/pengpt_store.py`
- Modify: `kobra_ui/__init__.py` (routes next to `/plot/*`, `plot_body_sizes` untouched)
- Test: `tests/test_pengpt_store.py`

**Interfaces:**
- Produces: `PENGPT_URL`, `PENGPT_SHA256`, `PENGPT_BYTES` constants; `class PengptStore(root, fetch)` with `status() -> {"state": "missing"|"downloading"|"ready"|"failed", "got": int, "total": int, "error": str|None}`, `start_download() -> status`, `path() -> str|None` (only when ready); `parse_range(header: str|None, size: int) -> (status: int, start: int, end: int)` (200 full, 206 slice, 416 bad).
- Routes: `GET /plugin/kobra_ui/pengpt/status`, `POST /plugin/kobra_ui/pengpt/download`, `GET /plugin/kobra_ui/pengpt/pengpt.npz` (Range, `Accept-Ranges: bytes`, `Cache-Control: max-age=31536000, immutable`), all `Permissions.CONTROL`.

- [ ] **Step 1: Record the pinned hash.** Download the release asset once on the dev machine (`gh release download models-2026-11-16 --repo greydanus/pengpt --pattern pengpt.npz`), `sha256sum` it, and put the value and byte size into the constants. Do not commit the file.
- [ ] **Step 2: Write failing tests** in `tests/test_pengpt_store.py` with a fake `fetch(url, on_chunk)`:
  - `test_status_missing_then_ready`: fresh store → `state == "missing"`; after `start_download()` with a fake that yields bytes hashing to the pinned value (monkeypatch `PENGPT_SHA256`) → `"ready"`, `path()` ends with `pengpt.npz`.
  - `test_hash_mismatch_deletes_and_fails`: wrong bytes → `"failed"`, error mentions the checksum, no file left in root.
  - `test_partial_download_is_never_served`: fake raises midway → `"failed"`, `path() is None`, only a `.part` file existed during the download and it is gone after.
  - `test_parse_range`: `(None, 100) == (200, 0, 99)`, `("bytes=10-19", 100) == (206, 10, 19)`, `("bytes=90-", 100) == (206, 90, 99)`, `("bytes=-5", 100) == (206, 95, 99)`, `("bytes=100-", 100)[0] == 416`, `("items=0-1", 100)[0] == 416`.
- [ ] **Step 3: Run** `../octorpint-plugin/.venv/bin/python -m pytest -q tests/test_pengpt_store.py` — expect import errors (FAIL).
- [ ] **Step 4: Implement `pengpt_store.py`.** The download runs in a daemon thread, writes `pengpt.npz.part`, hashes while writing, `os.replace` on success. One download at a time (lock).
- [ ] **Step 5: Wire routes** in `__init__.py`: the store lives at `self._pengpt = pengpt_store.PengptStore(os.path.join(self.get_plugin_data_folder(), "pengpt"), <urllib fetch>)`; the file route streams the range from `parse_range` with `flask.Response` (chunked read, 256 KB).
- [ ] **Step 6: Run** the full pytest — expect all pass (795 + new).
- [ ] **Step 7: Commit** `git commit -m "Pen studio 3.7.0: PenGPT weights download, check and ranged serving"`.

### Task 2: Plugin storage for pen-note / pen-drawing and sheet G-code

**Files:**
- Modify: `kobra_ui/plot_api.py` (`ART_KINDS`, `_form_meta`, `upload`, `GCODE_RE`, `save_gcode`), `kobra_ui/plot_store.py:262` (revision meta keeps `pengpt`)
- Test: `tests/test_plot_api.py` (append), `tests/test_plot_store.py` (append)

**Interfaces:**
- Produces: kinds `"pen-note"` (1–20 `.svg`, names `sheet-NN.svg`) and `"pen-drawing"` (one `drawing.svg`); `layers == ["art"]`; `meta.pengpt` stored on the revision and returned by `GET /plot/designs/<id>` under `revisions[i].pengpt`; layer token `s1`…`s20` accepted by `save_gcode`/`start` (regex alternative `s(?:[1-9]|1[0-9]|20)`); `pengpt_validate(d: dict) -> dict` in `plot_api.py`.
- `upload` with `as=new` and a pen kind skips the proposal step (no token needed).

- [ ] **Step 1: Write failing tests:**
  - `test_pen_note_upload_creates_sheets`: 3 SVGs `sheet-01.svg..sheet-03.svg`, `as=new`, `meta={"kind":"pen-note","size_mm":[180,190],"pengpt":{"mode":"write","text":"hi","hand":"sam"}}` → 200; revision files are the three names; `pengpt.hand == "sam"`.
  - `test_pen_note_refusals` (parametrised): 21 sheets → 400 "at most 20"; a `.png` among them → 400; a name not `sheet-NN.svg` → 400; `pengpt.text` of 65 537 bytes → 400 "64 KB"; unknown `pengpt` key → 400.
  - `test_pen_drawing_upload_one_svg`: one `drawing.svg` → 200; two files → 400.
  - `test_sheet_gcode_names`: `save_gcode(id, 1, {"layer": "s3", "text": GCODE})` → file `<id>-r1-s3.gcode`; `"s21"` and `"s0"` → 400; `start({"file": "<id>-r1-s3.gcode"})` sends `SDCARD_PRINT_FILE FILENAME="plot/<id>-r1-s3.gcode"`.
  - `test_existing_art_and_pcb_uploads_unchanged`: rerun the existing `test_art_upload_creates_an_art_design` cases (no change expected).
- [ ] **Step 2: Run** them — FAIL.
- [ ] **Step 3: Implement.** `pengpt_validate` allows only the spec's keys (`mode, text, hand, neat, xHeightMm, lineMm, marginMm, sheetMm, pen, prompt, seed, literal, dense, sizeMm, caption, source`) with types and ranges: `mode` in `write|draw`; numbers finite; `text` ≤ 65 536 UTF-8 bytes; strings ≤ 200 chars otherwise.
- [ ] **Step 4: Run** full pytest — PASS.
- [ ] **Step 5: Commit** `"Pen studio: pen-note / pen-drawing designs, meta.pengpt, sheet G-code s1..s20"`.

### Task 3: Engine vendoring and adapter

**Files:**
- Create: `kobra_ui/static/vendor/pengpt/pen_worker.js` (the `<script id="pen">` module of `web/index.html` at `1f53c20`, verbatim, header comment with source URL and commit), `kobra_ui/static/js/pen/engine.js`
- Modify: `kobra_ui/static/vendor/LICENSES.md` (PenGPT, Apache-2.0, copyright line from its LICENSE)
- Test: `tests/pen/engine.test.js`

**Interfaces:**
- Produces (UMD `window.KobraPenEngine` / `module.exports`):
  - `create({url, Worker}) -> engine`; `engine.load(mode: "write"|"draw", onProgress(got, total)) -> Promise<{writers: string[], fast: bool}>`
  - `engine.write(text, {writer, neat, seed}, onPoints(points: Float32Array)) -> Promise<{ms}>` (sends `{model:"hand", file:url, id, text, writer, temperature: neat, seed}`)
  - `engine.draw(prompt, {n: 4, seed, literal, dense}, onPoints(k, points)) -> Promise<{ms}>` (sends `{model:"sketch", words:"words", draw:n, source:"", temperature:0.6, tune:{guidance: literal, ink: dense||null}}`)
  - `engine.pause(on)`, `engine.cancel()` (next id; late messages ignored)
  - `cleanText(s) -> {text, dropped: number}`: keeps printable ASCII, common Latin-1 letters and newlines; everything else dropped and counted.
- Note: the worker is a module worker (`{type: "module"}`); load it from the plugin static URL, not a Blob.

- [ ] **Step 1: Write failing tests** with a fake Worker class that records `postMessage` and replies:
  - `load posts the model and resolves with writers`, `write streams points then resolves`, `draw tags each points message with k`, `cancel ignores late points` (messages with an old id don't reach `onPoints`), `error message rejects`.
  - `cleanText drops unwritable characters`: `cleanText("Hi 😀 你好!") → {text: "Hi  !", dropped: 3}` (emoji counts as 1).
- [ ] **Step 2: Run** `node --test tests/pen/engine.test.js` — FAIL.
- [ ] **Step 3: Vendor the worker** (copy the module text exactly; confirm `diff` against the `<script id="pen">` block is empty apart from the header) and **implement `engine.js`**.
- [ ] **Step 4: Measure what one `points` message holds for `write`** (one word, or one stroke): run the vendored worker in Node 22 with `hand.npz` from the release and log message counts for `"The quick brown fox"`; write the answer as a comment at the top of `engine.js`. Task 5 builds words from it.
- [ ] **Step 5: Run** node tests — PASS. **Commit** `"Pen studio: vendor PenGPT engine (1f53c20) and a promise adapter"`.

### Task 4: PDF to text

**Files:**
- Create: `kobra_ui/static/vendor/pdfjs/` (pdf.js legacy build `pdf.min.mjs` + `pdf.worker.min.mjs`, pinned version, LICENSE line in `LICENSES.md`), `kobra_ui/static/js/pen/pdftext.js`
- Test: `tests/pen/pdftext.test.js`, fixture `tests/pen/fixtures/items-notes.json` (text items as pdf.js returns them: `{str, transform, height, hasEOL}` per page)

**Interfaces:**
- Produces (`window.KobraPenPdf`): `joinItems(pages: Item[][]) -> Block[]` where `Block = {type: "h"|"p"|"li", text}`; `extract(buf: ArrayBuffer) -> Promise<{blocks: Block[], pages: number, words: number}>`; `blocksToText(blocks) -> string` and `textToBlocks(text) -> Block[]` (round trip for the editable Text view: headings `# `, list items `- `, blank line between paragraphs).

- [ ] **Step 1: Write failing tests:** `joins lines into paragraphs` (two items on consecutive baselines → one `p`), `bigger font is a heading` (item height ≥ 1.25 × the page's median → `h`), `bullets become li` (leading `•`, `-`, `*`, `–` or `1.` → `li` with the marker removed), `hyphen at line end joins the word` (`"evapo-" + "ration"` → `"evaporation"`), `round trip` (`textToBlocks(blocksToText(b))` deep-equals `b`), `extract reports no text` (zero items on every page → rejects with message `This PDF has no text in it (a scan?). Type or paste the text instead.`; test `joinItems` path with an empty fixture and a stubbed pdf.js).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `"Pen studio: PDF text to blocks with pdf.js"`.

### Task 5: Pagination

**Files:**
- Create: `kobra_ui/static/js/pen/layout.js`
- Test: `tests/pen/layout.test.js`

**Interfaces:**
- Consumes: words as `{text, strokes: [[x, y]...][], width, block: index, type: "h"|"p"|"li"}` in **model units** (from Task 3's stream, grouped per Task 3 Step 4).
- Produces (`window.KobraPenLayout`):
  - `scale(o) -> mmPerUnit` = `o.xHeightMm / 0.123`.
  - `paginate(words, o) -> {sheets: Sheet[], lines: number}` where `o = {sheetMm: [w, h], marginMm, lineMm, xHeightMm, maxSheets: 20}` and `Sheet = {strokes: [[x, y]...][] in mm, y down, origin top-left of the sheet}`.
  - Throws `{code: "too-many-sheets", sheets}` past `maxSheets`.
- Rules (from the spec, exact): words flow greedily into lines of width `w − 2·margin`; space between words = 0.16 model units scaled; a paragraph gap is half a line; a heading is never the last line on a sheet; a paragraph's single last line never starts a sheet alone (one more line moves with it); a word wider than a line is scaled down to fit; list items indent by 4 mm.

- [ ] **Step 1: Write failing tests** with synthetic words (fixed widths, one stroke each): `fills a line then wraps`, `lines per sheet = floor((h − 2·margin) / lineMm)` (180 × 190, 12, 9 → 18), `heading never last on a sheet`, `single last line never alone at top`, `oversized word scaled to the line`, `paragraph gap is half a line`, `li indents 4 mm`, `refuses past 20 sheets` (throws `too-many-sheets`), `strokes stay inside the margins` (every point within `[margin, w − margin] × [margin, h − margin]`).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Step 5: Commit** `"Pen studio: handwriting pagination onto sheets"`.

### Task 6: SVG writer

**Files:**
- Create: `kobra_ui/static/js/pen/svg.js`
- Test: `tests/pen/svg.test.js`

**Interfaces:**
- Produces (`window.KobraPenSvg`): `sheetSvg(strokes, {sheetMm: [w, h], color: "#rrggbb"}) -> string`; `drawingSheet(drawingStrokes, {sheetMm, marginMm, longestMm, caption?: Sheet-strokes-in-mm}) -> strokes in mm` (centres the drawing in the sheet minus margins, caption below it, both inside the margins; the drawing shrinks if drawing + caption don't fit).
- SVG: `width="180mm" height="190mm" viewBox="0 0 180 190"`, one `<path d="M… L…">` per stroke, `fill="none" stroke="<pen color>" stroke-width="0.4" stroke-linecap="round" stroke-linejoin="round"`, numbers to 3 decimals.

- [ ] **Step 1: Write failing tests:** `round-trips through KobraPlotArt.parseSvg` (parse the output with `static/js/plot/art.js`: `width == 180`, `height == 190`, items are all `kind: "stroke"`, count equals the input strokes, colour equals the pen), `sniffs as lines` (`art.sniff("sheet-01.svg", bytes) === "lines"`), `drawing centred and sized` (longest side 120 within 0.01 mm, centre at sheet centre when no caption), `caption below and inside margins`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Step 5: Commit** `"Pen studio: SVG sheets and drawing placement"`.

### Task 7: 1:1 placement on the workbench

**Files:**
- Modify: `kobra_ui/static/js/plot/art_build.js` (`build` option `exact`), `kobra_ui/static/js/kobra_plot_bench.js` (pass `exact: true`, sheet = SVG size, hide resize/scale/crop controls for pen kinds)
- Test: `tests/plot/art.test.js` (append)

**Interfaces:**
- Produces: `build(input, {…, exact: true})` uses `art.fit(d, {sheet: [w, h] of the SVG, margin: 0, rotate, scale: 1})`; `plan.size` equals the SVG mm size; `self.plotPenKind()` (bench, ko computed) true for `pen-note`/`pen-drawing`.

- [ ] **Step 1: Write failing tests:** `exact keeps the SVG size` (a 180 × 190 SVG with one stroke from (12,12) to (168,178) → plan bounds equal those points mapped with scale 1), `exact refuses a sheet larger than the plate` (sheet 200 × 210 on plate 186 × 200 → error `This sheet is bigger than the plate (186 × 200 mm). Make it smaller in the studio.`).
- [ ] **Step 2: Run** `node --test tests/plot/art.test.js` — FAIL. **Step 3: Implement.** **Step 4: Run** all node tests — PASS.
- [ ] **Step 5: Commit** `"Pen studio: pen designs placed 1:1 on the workbench"`.

### Task 8: Sheet chain

**Files:**
- Modify: `kobra_ui/static/js/kobra_plot_draw.js` (generalise the pen-art chain at `artStart`/`artEntry`/`artFinish`, lines ~200–300), `kobra_ui/static/js/kobra_plot_bench.js` (`plotSheetGcode(k, touchZ)` next to `plotArtGcode` at ~973), `kobra_ui/templates/kobra_ui_app.jinja2` (swap card copy for sheets)
- Test: `tests/live_pen.js` (new, modelled on `tests/live_art.js`: plot routes faked, nothing reaches the printer)

**Interfaces:**
- Consumes: Task 2 layer `s<k>`; Task 7 plans per sheet.
- Produces: run record `art` gains `unit: "pen"|"sheet"`; for sheets `art.pens` holds `{id: "s<k>", name: "Sheet k"}`; `plotSheetGcode(k, touchZ) -> {text, plan, layer: "s"+(k+1), pen, estSeconds}` ends with `_PLOT_PEN_DONE` except the last (`_PLOT_END`). Card heading "Next sheet" with `fa-arrows-rotate im-swap`; steps: "Sheet k drawn · <time> · pen parked at the front", "Take sheet k off, put sheet k+1 on.", "Touch off again (paper thickness can change)", "Draw sheet k+1"; buttons "Skip sheet k+1" (`fa-forward`), "Sheet is on, touch off" (`fa-location-crosshairs`). History: one entry per sheet, layer `"art"`, `pens` = the sheet list, PCB pen counter untouched.

- [ ] **Step 1: Write the live check** `tests/live_pen.js` (fail first against current code): a faked 3-sheet `pen-note`; start sheet 1 → saved layer `s1`, file ends `_PLOT_PEN_DONE`; complete → card shows "Next sheet"; **reload returns to the swap card**; touch off → sheet 2 starts; skip sheet 3 → `_PLOT_END` never sent for a skipped sheet, the job ends, history has 2 drawn + 1 skipped.
- [ ] **Step 2: Run** from `tools/shot`: `LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node ../../octorpint-plugin-rules/tests/live_pen.js` against a local mock (as `live_art.js` does) — FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run** `live_pen.js` and `live_art.js` (pen swaps unchanged) — PASS.
- [ ] **Step 5: Commit** `"Pen studio: sheet-swap chain for multi-sheet notes"`.

### Task 9: Library tiles and the two studios

**Files:**
- Create: `kobra_ui/static/js/kobra_pen_studio.js` (view model part, `window.KobraPenStudio = function (self, h)` like `KobraPlot`), CSS block `/* pen studio */` in `kobra_ui/static/css/kobra_ui.css` using existing tokens
- Modify: `kobra_ui/templates/kobra_ui_app.jinja2` (tiles before `#kui-plot-drop` at ~762; studio sections next to the workbench), `kobra_ui/__init__.py` `get_assets` (add `js/pen/engine.js`, `js/pen/pdftext.js`, `js/pen/layout.js`, `js/pen/svg.js`, `js/kobra_pen_studio.js` before `js/kobra_ui.js`), `kobra_ui/static/js/kobra_plot.js` (route `?kui=plot&studio=write|draw[&design=<id>]`, "Edit in the studio" button in the detail panel)
- Test: `tests/live_pen.js` (extend)

**Interfaces:**
- Consumes: Tasks 1, 3–6 modules; Task 2 upload (`POST /plot/upload` form `as=new|revision`, `design`, `meta` JSON, files `file0..file19`).
- Produces: `self.penStudio()` (`null|"write"|"draw"`), `self.penOpen(mode, designId?)`, `self.penSave()` (uploads, then `self.plotOpen(id, rev)` to the workbench).
- UI exactly as mockup screens 1–3: tiles "Write by hand" (`fa-signature`, button "Choose a PDF" `fa-file-pdf im-drop`) and "Draw a picture" (`fa-pencil`, "Surprise me" `fa-wand-magic-sparkles im-spin`), "PenGPT" badge; Write panel: Source, Hand (chips + "another hand" `fa-shuffle`), Neat to loose, Letter size, Line spacing, Sheet (180 × 190 / Custom), Margins, Pen; status `fa-signature im-running im-draw`; sheet strip; Ink / Layout / Text views. Draw: prompt + Draw (`fa-pen-nib im-draw`) + Surprise me, 2 × 2 results with skeleton, pick `fa-check im-pop`, Ideas chips (the engine's IDEAS list), Literal, Dense, Size (80/120/170), Caption, Pen, warning `fa-triangle-exclamation im-warn`. Model state "Get the pen models, 82 MB, once" → progress → "hand model 5.8 MB · cached".
- Changing spacing/margins re-paginates without rewriting; hand, neat or x-height rewrites.

- [ ] **Step 1: Extend `live_pen.js`** (fail first) with the engine replaced by a fake worker (fixed strokes) and the weights route faked: library shows both tiles; Write: load a 2-page fixture PDF → 3 sheets at defaults → Save → upload has `sheet-01.svg..sheet-03.svg` and `meta.pengpt.hand == "sam"` → workbench opens on the new design; changing line spacing re-lays out without a new `write` message; Draw: Draw → 4 results → pick 2 → caption → Save uploads one `drawing.svg`; "Edit in the studio" restores the prompt and settings; no element in the studios contains emoji or non-ASCII glyph icons (scan text nodes of buttons and labels for `\p{Extended_Pictographic}`).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `live_pen.js`, `live_plot.js`, `live_art.js`, all node tests and pytest — PASS.
- [ ] **Step 5: Commit** `"Pen studio 3.7.0: library tiles, Write and Draw studios"`.

### Task 10: Ship

**Files:**
- Modify: `kobra_ui/__init__.py` (`__plugin_version__ = "3.7.0"`), `README.md` (Pen studio section), `docs/ledger.md`

- [ ] **Step 1: Full verification:** `../octorpint-plugin/.venv/bin/python -m pytest -q`; `node --test tests/*.test.js tests/plot/*.test.js tests/pen/*.test.js`; live checks `live_pen.js`, `live_art.js`, `live_plot.js` — all pass.
- [ ] **Step 2: Deploy** while idle: `KOBRA_HOST=<user>@<cubie-ip> KOBRA_WEB=<cubie-ip> KOBRA_URL=http://<cubie-ip>:5000 KUI_SRC=$PWD/kobra_ui ../tools/deploy.sh`; expect `Kobra UI (3.7.0)` in the log.
- [ ] **Step 3: On the Cubie,** press "Get the pen models" once; expect `ready` and `pengpt.npz` of the pinned size in `~/.octoprint/data/kobra_ui/pengpt/`.
- [ ] **Step 4: With the user, on paper:** one 2-sheet note from a PDF and one drawing with a caption. Record results in history.
- [ ] **Step 5: Commit** `"Pen studio 3.7.0: docs and ledger"`.
