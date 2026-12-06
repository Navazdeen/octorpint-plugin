# PCB Pen Plotter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Plot tab in the Kobra UI that turns EasyEDA Gerbers into pen strokes for a spring-loaded 0.4 mm marker, keeps designs/revisions/history in its own library, and runs plots through Klipper's virtual SD card; plus the same icon motion across the whole app.

**Architecture:** Everything geometric runs in the browser: three small UMD modules (`gerber.js` import, `paths.js` stroke rules, `gcode.js` writer) on top of one vendored bundle (tracespace v4 parser/plotter, Clipper, JSZip), testable in Node with `node --test`. The plugin stores designs in its data folder (`plot_store.py`, pure, pytest), writes generated G-code to `~/printer_data/gcodes/plot/` and starts it with `SDCARD_PRINT_FILE`. `macros.cfg` gets the plot start/end, the pen-mounted guard and plot branches in PAUSE/RESUME/CANCEL_PRINT. The UI is `kobra_plot.js` (Library + Workbench), matching the published reference.

**Tech Stack:** OctoPrint 1.11 plugin (Python 3.9+, Flask Blueprint), Klipper macros (Jinja), Knockout 3, plain CSS, Font Awesome (OctoPrint's bundled font icons), gerber-parser 4.2.7, gerber-plotter 4.2.8, whats-that-gerber 4.2.7, clipper-lib 6.4.2, jszip 3.10.1 (bundled once with esbuild into an IIFE), Node 20 `node:test`, pytest, Playwright (`~/kobra-printer/tools/shot/`).

**Spec:** `docs/superpowers/specs/2026-10-21-pcb-plotter-design.md`
**Visual reference:** `docs/superpowers/specs/assets/2026-10-21-plot-reference.html` (copy of https://claude.ai/artifact/AzQkW5xvRAAr8tFF2ikoyb, v5). Open it locally in a browser; its draft switcher (Library / Setting up / Drawing / Settings open) is not part of the product.

## Global Constraints

- Start only after branch `live-tuning` is finished. Work on a new branch `pcb-plotter` created from the tip of `live-tuning`. Plugin version starts at `3.0.0`; bump on every deploy (including CSS-only).
- Deploy with `~/kobra-printer/tools/deploy.sh` (refuses while printing/paused); macros with `deploy.sh --macros` only when the printer is idle. Source of `macros.cfg` is `~/kobra-printer/config/macros.cfg`; keep `klipper/macros.cfg` in the repo identical.
- Never move, heat, home or plot on the real printer in automated tests. Browser tests run behind the safety net (every non-GET under `/api/` and `/plugin/kobra_ui/` faked; only `run` with a `RESPOND ` script passes). `SDCARD_PRINT_FILE`, pen-guard writes and plot routes that change state are faked.
- Icons: Font Awesome only (`<i class="fa-...">`, OctoPrint's bundled font), never text, unicode glyphs or emoji. Motion: transform/opacity only; enter `cubic-bezier(.2,.8,.2,1)`; hover motion only under `@media (hover: hover)` and never on `[disabled]`; reduced motion → ≤ 80 ms fades.
- New CSS scoped under `#kui`; avoid Bootstrap 2 class names (`.label .caret .close .btn .row .bar .span* .lead .badge .nav .modal`). The reference uses `.row`, `.bar`, `.badge`, `.card` etc. — rename them in the product (e.g. `.kp-row`, `.kp-bar`, `.kp-badge`).
- The Plot tab matches the reference in layout, spacing, type, colours, icons and motion at 1600×900, 1366×768, 900×1100 and 390×844; no page scroll at ≥ 1366×768.
- Stroke rules, G-code shape, settings ranges/defaults, storage layout, routes and guard behaviour exactly as in the spec §2.3, §3, §4, §5.
- Sample Gerbers with third-party licences stay in `~/kobra-printer/samples/` (outside the repo); the repo only gets MIT-compatible fixtures written by us.
- Copy plain, sentence case; errors say what happened and what to do.
- Commits end with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_0166PTFHrQZrdbGKgsgyNZX1
  ```

## Decisions this plan adds to the spec

1. **EasyEDA project name comes from the zip name**, not the Gerber header: EasyEDA names the export `Gerber_PCB_<name>[_<date>].zip`; the `G04` header carries the EasyEDA version and the generation date (`G04 EasyEDA v6.5.22, 2023-01-15 10:05:19*`). Matching uses the zip name (or the file stem for loose files); the header supplies "generated" only.
2. **One vendored bundle** `kobra_ui/static/vendor/plotlibs.js` (IIFE setting `globalThis.KobraPlotLibs = {gerberParser, gerberPlotter, whatsThatGerber, ClipperLib, JSZip}`), built by `tools/plot-vendor/build.sh` with the exact versions above. Loaded on demand when the Plot tab first opens, not in `get_assets`.
3. **Browser modules are UMD** (`module.exports` in Node, `window.KobraPlot*` in the browser) so the same file runs in `node --test`.
4. **Board placement:** board coordinates are normalised so the copper/outline bounding box starts at (0,0); plate position = origin + (3, 3) mm + board point (after rotate/mirror). Nozzle = plate position − pen offset.
5. **A plot is "running"** when Klipper's `print_stats.state ∈ {printing, paused}` and `print_stats.filename` starts with `plot/`. The UI's `canMachine`/`canJog` and the Printer screen treat it as busy; the restart queue already blocks on print_stats.
6. **Macro guards render-test in pytest** (Jinja with Klipper's `{` `}` delimiters and a mocked `printer`), so no test ever executes `G28` on the printer; the live check of the guards happens only in the final task with the user.

## Review Focus

1. **A Gerber in inches with leading/trailing-zero quirks and arcs** (EasyEDA exports inches or mm; many boards use `G75` arcs): coordinates must come out in mm and arcs as segments within 0.05 mm. → Task 2 `inch board converts to mm`, `arc stroke flattened within 0.05 mm`.
2. **Overlapping copper** (a trace ending inside a pad, a pour touching traces): strokes from both must stay inside the merged copper shrunk by r, and no gap warning between touching features. → Task 3 `touching features give no gap warning`, `every stroke inside copper minus r`.
3. **A board that doesn't fit, or nozzle positions past Klipper's limits because of the pen offset** (pen +28 mm in X): Draw must be refused with the edge named, never clamped. → Task 4 `refuses x-max with edge named`; Task 9 `Draw disabled with the reason`.
4. **Pausing, cancelling or Klipper erroring during a plot** (`on_error_gcode: CANCEL_PRINT`): no extrude or retract with a cold hotend, pen lifted. → Task 6 render tests `PAUSE/RESUME/CANCEL_PRINT skip E moves while a plot runs`.
5. **Uploading a second zip of the same board with a different date suffix** (`Gerber_PCB_Motor driver_2026-10-22.zip`): proposed as a new revision of "Motor driver", user can override. → Task 5 `match_design ignores date and rev suffixes`; Task 8 `upload proposes revision, override to new design`.

---

### Task 1: App-wide icon motion

**Files:**
- Modify: `kobra_ui/static/css/kobra_ui.css` (one block of named keyframes + role classes), `kobra_ui/templates/kobra_ui_app.jinja2` and JS files that render icons (`kobra_ui.js`, `kobra_deck.js`, `kobra_tune.js`, `kobra_wizards.js`) to add role classes
- Create: `~/kobra-printer/tools/shot/motion.js` (+ copy `tests/live_motion.js`)

**Interfaces:**
- Produces (used by Tasks 8–10): keyframes `kui-nudge kui-nudge-x kui-spin kui-lift kui-shake kui-gear kui-write kui-pop kui-ring kui-fade kui-bob` and role classes on the button/link that contains the icon: `.im-nudge` (rail), `.im-shake` (E-stop), `.im-spin` (refresh/restart/rotate), `.im-lift` (upload/load), `.im-gear`, `.im-edit` (rename/edit, uses kui-write), `.im-jog-up/-down/-left/-right` (kui-nudge in that direction), `.im-print` (kui-bob), `.im-draw` (kui-write), `.im-pop` (on the icon; plays once on insert), `.im-warn` (on the icon; kui-fade infinite while present), `.im-live` (on the icon; kui-ring/beat infinite while present), `.im-running` (on the icon; kui-write or kui-bob infinite).
- Durations (from the reference): nudge .45 s, spin .6 s, lift .7 s infinite while hovered, shake .35 s ×2, gear .4 s (quarter-turn, holds), write .8–1.2 s, pop .5 s, ring 1.6 s, fade 2.4 s, bob .9 s.

- [ ] **Step 1: Inventory** every icon role in the six views, console, toasts and dialogs against spec §6.1's table; list in the report which element gets which class.
- [ ] **Step 2: Write `motion.js` (failing)**: opens each view behind the safety net, hovers one element per role and asserts `getComputedStyle(icon).animationName` equals the role's keyframe; asserts `[disabled]` controls have `animationName === "none"` on hover; asserts with `reducedMotion: "reduce"` every animation duration ≤ 0.08 s; asserts a fresh success toast's check has `kui-pop`, the restart chip's icon has `kui-fade`, the current wizard step's icon has `kui-ring` or FA beat.
- [ ] **Step 3: Run** `cd ~/kobra-printer/tools/shot && LD_LIBRARY_PATH=$PWD/libs/root/usr/lib/x86_64-linux-gnu node motion.js` → FAIL (no animations).
- [ ] **Step 4: Implement** keyframes and role classes; font icons need `display: inline-block` for transforms.
- [ ] **Step 5: Deploy 3.0.0**, run `node motion.js`, `node deck.js`, `node tune.js` → all PASS.
- [ ] **Step 6: Commit** `git commit -m "App-wide icon motion by role"`

---

### Task 2: Vendored libraries + Gerber import (`gerber.js`)

**Files:**
- Create: `tools/plot-vendor/build.sh`, `tools/plot-vendor/entry.js`, `kobra_ui/static/vendor/plotlibs.js` (built, committed), `kobra_ui/static/vendor/LICENSES.md` (MIT notices of all five packages), `kobra_ui/static/js/plot/gerber.js`, `tests/plot/gerber.test.js`, `tests/plot/make_555.js`, `tests/plot/fixtures/Gerber_PCB_555 timer_2026-10-21.zip` (generated by `make_555.js`, committed)

**Interfaces:**
- Produces:
  - `KobraPlotGerber.unpack(input: Array<{name: string, data: Uint8Array}>) -> Promise<Array<{name, data}>>` (expands any `.zip`, keeps loose files, drops directories).
  - `KobraPlotGerber.detect(name: string) -> "top"|"bottom"|"outline"|"drill"|null` per spec §3 (case-insensitive `.GTL .GBL .GKO .GM1 .DRL`, `.TXT` only when its text starts with `M48`/Excellon).
  - `KobraPlotGerber.importFiles(files) -> Promise<Import>`; `Import = {layers: {top?: Layer, bottom?: Layer, outline?: Layer}, drill: {holes: Array<{x, y, d}>}, ignored: string[], project: string|null, generated: string|null, units: "mm"}`; `Layer = {features: Feature[], bbox: [x0, y0, x1, y1]}`; `Feature = {kind: "trace", width, path: [[x,y],...]} | {kind: "pad", poly: [[x,y],...], center: [x,y], size: [w,h], round: boolean, hole: number|0} | {kind: "region", outer: [[x,y],...], holes: [[[x,y],...]]}`. All mm. PTH and NPTH drill files merged.
  - `KobraPlotGerber.projectFromName(zipOrFile: string) -> string` (strip `Gerber_PCB_`, `Gerber_`, trailing `_YYYY-MM-DD`, extension).
- Make the 555 fixture with `make_555.js`: 30 × 20 mm, mm units, EasyEDA file names (`Gerber_TopLayer.GTL`, `Gerber_BottomLayer.GBL`, `Gerber_BoardOutlineLayer.GKO`, `Drill_PTH_Through.DRL`), header `G04 EasyEDA v6.5.22, 2026-10-21 10:00:00*`; an 8-pin DIP (round 1.6 mm pads, 0.8 mm holes, 2.54 pitch), 6 two-pin parts, 0.6 mm and 1.0 mm traces with one 45° bend, one 6 × 4 mm pour (region), 1 via; one arc trace (`G75`).

- [ ] **Step 1: Write `build.sh`** pinning `gerber-parser@4.2.7 gerber-plotter@4.2.8 whats-that-gerber@4.2.7 clipper-lib@6.4.2 jszip@3.10.1` (verify each is ≥ 2 weeks old with `npm view <pkg>@<ver> time`), bundling `entry.js` with `npx esbuild@0.20.2 --bundle --format=iife --minify` into `plotlibs.js`. Run it; commit the output.
- [ ] **Step 2: Write failing tests** in `tests/plot/gerber.test.js` (`node --test tests/plot/`):

```js
test("detects EasyEDA layer names", () => {
  assert.equal(detect("Gerber_TopLayer.GTL"), "top"); assert.equal(detect("x.gbl"), "bottom");
  assert.equal(detect("Gerber_BoardOutlineLayer.GKO"), "outline"); assert.equal(detect("Drill_PTH_Through.DRL"), "drill");
  assert.equal(detect("Gerber_TopSilkscreenLayer.GTO"), null);
});
test("imports the 555 zip", async () => {
  const imp = await importFiles(await unpack([zip555]));
  assert.equal(imp.project, "555 timer"); assert.equal(imp.generated, "2026-10-21 10:00:00");
  assert.deepEqual(Object.keys(imp.layers).sort(), ["bottom", "outline", "top"]);
  assert.equal(imp.drill.holes.length, 8 + 12 + 1);
  assert.ok(imp.ignored.length === 0);
});
test("inch board converts to mm", ...);             // samples/primitives or a tiny inch Gerber written in the test: 0.1 in pad → 2.54 mm
test("arc stroke flattened within 0.05 mm", ...);   // every segment midpoint within 0.05 mm of the true arc
test("pad with hole keeps its hole", ...);          // primitives/pads/circle-with-hole.gbr → hole > 0
test("region with cut-out", ...);                   // primitives/regions → outer + holes
test("zip without copper is reported", ...);        // importFiles rejects with message containing "No top or bottom copper" and the files found
test("unreadable Gerber names the file and line", ...); // corrupt GTL → message contains the file name and a line number
```
  Tests that read `~/kobra-printer/samples/` are skipped (`t.skip`) when the folder is missing.
- [ ] **Step 3: Run** `node --test tests/plot/` → FAIL.
- [ ] **Step 4: Implement** `gerber.js` (gerber-parser → gerber-plotter object stream: `stroke` → trace, `pad` + `shape` → pad polygon, `fill` → region; unit from plotter `units`; arcs flattened to ≤ 0.05 mm chord error).
- [ ] **Step 5: Run** → PASS; also run against every board in `~/kobra-printer/samples/boards/` (a test that only asserts import succeeds with top + bottom present).
- [ ] **Step 6: Commit** `git commit -m "Plot: vendored Gerber/Clipper/JSZip bundle and Gerber import"`

---

### Task 3: Stroke planner (`paths.js`)

**Files:**
- Create: `kobra_ui/static/js/plot/paths.js`, `tests/plot/paths.test.js`

**Interfaces:**
- Consumes: `Import`, `Layer`, `Feature` (Task 2).
- Produces: `KobraPlotPaths.plan(layer: Layer, drill: {holes}, opts) -> Plan`; `opts = {tip: 0.4, overlap: 0.25, passes: 1|2|3, fill: "hatch"|"rings", holeMin: 0.6, mirror: boolean, rotate: 0|90|180|270, plate: [w, h] (mm)}`; `Plan = {strokes: Array<{pass, kind: "pad"|"trace"|"fill"|"outline", pts: [[x,y],...]}>, warnings: Array<{code: "gap"|"thin"|"plate", at: [x,y], value: number, text: string}>, stats: {thinnest, narrowestGap, penDownMm, counts: {traces, pads, pours, holes}}, bounds: [0, 0, w, h], copper: Array<poly>}` — coordinates already rotated/mirrored and normalised to start at (0,0).
- Rules exactly as spec §3 0–6 (r = tip/2, s = tip × (1 − overlap); hatch 45°, pass 2 at 135°; small pad ≤ 1.5 × tip → one stroke along the long axis, round → a dot = zero-length stroke; holes cut with radius max(d, holeMin)/2 + r; pass order pads, traces, fills; greedy nearest-next with reversal; join when gap < s).
- Clipper scale: integer units of 1 µm (`× 1000`).

- [ ] **Step 1: Write failing tests**:

```js
test("0.4 mm trace is one centreline stroke", ...);          // pts equal the trace path
test("1.0 mm trace: two edge strokes plus fillers", ...);     // count = ceil((1.0 - 0.4) / 0.3) + 1 = 3, outer strokes at ±0.3
test("every stroke inside copper minus r", ...);              // 555 board and samples/boards: each point inside offset(copper, -r + 0.001)
test("touching features give no gap warning", ...);           // trace ending inside a pad
test("gap narrower than the pen is warned with its position", ...); // two pads 0.30 mm apart → code "gap", value 0.30
test("thin trace warned", ...);                                // 0.25 mm trace → "thin"
test("holes are cut out", ...);                                // no stroke point within max(0.8, 0.6)/2 + 0.2 of a hole centre
test("pass 2 hatch crosses at 90 degrees", ...);               // fill strokes of pass 2 at 135°, pass 1 at 45°
test("mirror and rotate", ...);                                // mirror flips x; rotate 90 swaps w/h; bounds start at 0,0
test("board larger than the plate warns", ...);                // plate [20, 20] with the 30 × 20 board → "plate"
test("ordering joins close strokes and shortens travel", ...); // travel length < 60 % of the unsorted order on the 555 board
```
- [ ] **Step 2: Run** `node --test tests/plot/paths.test.js` → FAIL.
- [ ] **Step 3: Implement** `paths.js` per the Interfaces.
- [ ] **Step 4: Run** → PASS; plan each sample board once and print counts + time (must be < 3 s per board on this PC; record in the report).
- [ ] **Step 5: Commit** `git commit -m "Plot: stroke planner with per-feature rules and warnings"`

---

### Task 4: G-code writer (`gcode.js`)

**Files:**
- Create: `kobra_ui/static/js/plot/gcode.js`, `tests/plot/gcode.test.js`

**Interfaces:**
- Consumes: `Plan` (Task 3).
- Produces: `KobraPlotGcode.write(plan, job) -> {text: string, lines: number, estSeconds: number, nozzleBounds: [x0, y0, x1, y1]}`; `job = {origin: [x, y], touchZ, press: 0.5, lift: 2.0, dwellMs: 80, drawSpeed: 20, travelSpeed: 120, zSpeed: 8, penOffset: [dx, dy], limits: {x: [-14, 235], y: [-3, 240], z: [-4, 250]}, header: {design, revision, layer, settings}}`; throws `{code: "limits", edge: "x-min"|"x-max"|"y-min"|"y-max", value}` before producing text.
- File shape exactly as spec §4: first line `; KOBRA_PLOT v1`, header comments, `_PLOT_START`, `G90`, pen up to `touchZ + lift`; per stroke travel `G0`, `G1 Z<touchZ - press> F<zSpeed*60>`, `G4 P<dwellMs>`, draw `G1 X Y F<drawSpeed*60>`, lift; `_PLOT_END`. Feed rates in mm/min. Coordinates 3 decimals.
- `KobraPlotGcode.frame(plan, job) -> string` (outline at `touchZ + lift`, used by the Frame button).

- [ ] **Step 1: Write failing tests**:

```js
test("no E words anywhere", ...);                   // !/\bE[-\d.]/.test(text)
test("Z never below touch-off minus 1 mm", ...);    // every Z ≥ touchZ - 1
test("pen down, dwell, draw, lift per stroke", ...); // sequence for a 2-stroke plan exactly
test("nozzle = origin + 3 mm + point - pen offset", ...); // origin [42, 31.5], offset [28, -4.5], point [0,0] → X17.000 Y39.000
test("refuses x-max with edge named", ...);         // board 220 mm wide → throws {code:"limits", edge:"x-max"}
test("header names design, revision, layer", ...);
test("estimate within 10 % of summed move times", ...);
```
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Plot: G-code writer with limits and Z floor"`

---

### Task 5: Library storage (`plot_store.py`)

**Files:**
- Create: `kobra_ui/plot_store.py`, `tests/test_plot_store.py`

**Interfaces:**
- Produces:
  - `match_design(designs: list[dict], project: str | None, filename: str) -> str | None` — compares normalised names (case-folded, `Gerber_PCB_`/`Gerber_` prefix, `_YYYY-MM-DD`, `-v2`/`_rev3`/` r4`/`(1)` suffixes and extension removed) against each design's `name`, `original` and revision `project`.
  - `PlotStore(root: str)` with: `list() -> list[dict]` (id, name, original, size_mm, layers, last_drawn, drawn_count, last_result, created), `get(id) -> dict`, `create(name: str, original: str) -> str`, `rename(id, name)`, `set_notes(id, text)`, `set_settings(id, overrides: dict)`, `duplicate(id) -> str`, `delete(id)`, `add_revision(id, files: dict[str, bytes], meta: dict) -> int`, `delete_revision(id, n)` (raises `InUse` when history references it), `save_image(id, rel: str, png: bytes)` (`rN/preview.png` or `history/<hid>.png`), `add_history(id, entry: dict) -> str`, `set_result(id, hid, result: str, note: str)`.
  - Layout exactly as spec §5.1; ids are `[a-z0-9-]{1,40}` slugs + 4 random chars; atomic writes (tmp + `os.replace`), `design.json.bak` kept and used when `design.json` is corrupt.
  - Limits: names ≤ 80 chars, notes ≤ 2000, files per revision ≤ 20, 20 MB per revision; `result ∈ {"clean", "touched", "bridged", "pinholes", "stopped"}`.

- [ ] **Step 1: Write failing tests**:

```python
def test_match_design_ignores_date_and_rev_suffixes():
    ds = [{"id": "motor-1a2b", "name": "Motor driver", "original": "Gerber_PCB_Motor driver_2026-10-12.zip", "revisions": []}]
    assert match_design(ds, None, "Gerber_PCB_Motor driver_2026-10-22.zip") == "motor-1a2b"
    assert match_design(ds, None, "motor driver-v3.zip") == "motor-1a2b"
    assert match_design(ds, None, "Gerber_PCB_Relay.zip") is None

def test_round_trip_and_revisions(tmp_path): ...       # create → add_revision ×2 → get shows r1, r2, files on disk
def test_revision_in_use_cannot_be_deleted(tmp_path): ...
def test_corrupt_design_json_falls_back(tmp_path): ... # write garbage → get returns the .bak content
def test_duplicate_copies_revisions_not_history(tmp_path): ...
def test_limits(tmp_path): ...                          # 81-char name / bad result → ValueError
def test_list_summary(tmp_path): ...                    # drawn_count, last_result from history
```
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_plot_store.py -q` → FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run** full `.venv/bin/python -m pytest -q` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Plot: library storage with revisions, history and name matching"`

---

### Task 6: Klipper macros for plots

**Files:**
- Modify: `~/kobra-printer/config/macros.cfg` and `klipper/macros.cfg` (identical)
- Create: `tests/test_macros_plot.py`

**Interfaces:**
- Produces (G-code names used by Tasks 4, 7, 10): `_PLOT_START` (raises `action_raise_error` unless `save_variables.plot_pen == 1`, `extruder.target == 0`, `heater_bed.target == 0`, `"z" in toolhead.homed_axes`; messages: "Pen not mounted: confirm it in the Plot tab", "Hotend or bed is heating: turn them off first", "Home first (with the pen off)"), `_PLOT_END` (pen up 10 mm relative, then park the nozzle at X 110, Y 230 at travel speed), `PLOT_PEN VALUE=0|1` (SAVE_VARIABLE plot_pen), guard wrappers: `[gcode_macro G28] rename_existing: G28.1`, and wrappers for `M104 M109 M140 M190 SET_HEATER_TEMPERATURE` that refuse with "Pen mounted: take it off first" while `plot_pen == 1` and pass `{rawparams}` through unchanged otherwise. `PAUSE`, `RESUME`, `CANCEL_PRINT`: when `print_stats.filename` starts with `plot/`, skip every E move/heater change and only lift 2 mm + park (pause), return + touch down (resume), lift 10 mm + park (cancel).

- [ ] **Step 1: Write failing render tests** in `tests/test_macros_plot.py`: load `klipper/macros.cfg` with `configparser` (Klipper's format: `gcode:` multi-line), render each macro with `jinja2.Environment('{%', '%}', '{', '}')` and a mocked `printer`/`params`, then assert on the rendered lines:

```python
def test_g28_refused_when_pen_mounted(): assert "action_raise_error" in render("G28", pen=1) and "G28.1" not in render("G28", pen=1)
def test_g28_passes_through_otherwise(): assert render("G28", pen=0, raw="X Y").strip().endswith("G28.1 X Y")
def test_heaters_refused_when_pen_mounted(): ...      # M104 S200 / M109 / M140 / M190 / SET_HEATER_TEMPERATURE
def test_plot_start_refusals(): ...                    # each of the three messages
def test_pause_resume_cancel_skip_e_moves_while_a_plot_runs(): ...   # filename "plot/x.gcode": no line matches r"\bE-?\d"
def test_pause_unchanged_for_prints(): ...             # filename "part.gcode": rendered text equal to the pre-change macro's
```
  (`render(...)` needs a stand-in for `action_raise_error` that records its message; Klipper's macro objects like `printer["gcode_macro _PRINTER_SETTINGS"]` come from the file's own `variable_` lines.)
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** in `~/kobra-printer/config/macros.cfg`, copy to `klipper/macros.cfg`. **Step 4: Run** full pytest → PASS.
- [ ] **Step 5: Upload when idle**: `~/kobra-printer/tools/deploy.sh --macros` (it RESTARTs Klipper); confirm Klipper reaches ready and `GET /plugin/kobra_ui/macros` lists `PLOT_PEN` and the `_PLOT_*` macros. No other live checks (Decision 6).
- [ ] **Step 6: Commit** `git commit -m "Plot macros: start/end, pen guard, plot-safe pause/resume/cancel"`

---

### Task 7: Plugin routes, SD run, settings

**Files:**
- Modify: `kobra_ui/__init__.py` (routes, `SUBSCRIBE_OBJECTS`, settings defaults), `kobra_ui/tuning.py` only if `queue_state` needs the plot flag (it should not: print_stats covers it — assert in a test)
- Create: `tests/live_plot_api_check.py` (runs from `~/kobra-printer/tools/` like `live_tune_api_check.py`)

**Interfaces:**
- Consumes: `PlotStore`, `match_design` (Task 5); `_klippy_script` (existing); macros (Task 6).
- Produces routes under `/plugin/kobra_ui/plot` (JSON; CONTROL to read/run, SETTINGS to change settings/delete), used by Tasks 8–10:
  - `GET /plot/designs` → `{designs: list()}`; `GET /plot/designs/<id>` → design
  - `POST /plot/upload` multipart `files[]` (+ optional `design`, `as: "revision"|"new"`) → without `as`: `{proposal: {design: id|null, name}}` and stages files under a token; with `as`: `{design, revision}`
  - `POST /plot/designs/<id>` `{name?, notes?, settings?}`; `POST /plot/designs/<id>/duplicate`; `DELETE /plot/designs/<id>`; `DELETE /plot/designs/<id>/revisions/<n>` (409 on InUse)
  - `GET /plot/designs/<id>/revisions/<n>/files/<name>` (raw bytes for the browser importer); `GET .../preview.png`
  - `POST /plot/designs/<id>/revisions/<n>/gcode` body `{layer, text, preview_png_b64}` → writes `~/printer_data/gcodes/plot/<id>-r<n>-<layer>.gcode` (≤ 50 MB; must start with `; KOBRA_PLOT v1`) → `{file}`
  - `POST /plot/start {file}` → `SDCARD_PRINT_FILE FILENAME="plot/<file>"` (409 unless Klipper ready, idle, `plot_pen == 1`); `POST /plot/pause|resume|stop` → `PAUSE`/`RESUME`/`CANCEL_PRINT`
  - `POST /plot/designs/<id>/history {revision, layer, seconds, passes, pen_mm, result?, note?, stroke_png_b64}`; `POST /plot/designs/<id>/history/<hid> {result, note}`
  - `GET/POST /plot/settings` (spec §2.3 defaults and ranges; 400 out of range); `POST /plot/pen {mounted: bool}` → `PLOT_PEN VALUE=`; `POST /plot/pen/new` resets pen metres
- `SUBSCRIBE_OBJECTS` additions: `virtual_sdcard: ["progress", "file_path", "is_active"]`, `print_stats` gains `"filename", "print_duration"`, `"gcode_macro PLOT_PEN"` not needed (use `save_variables.variables.plot_pen`).

- [ ] **Step 1: Write failing tests**: pytest for the settings validator (`plot_settings_validate(dict) -> dict`, pure, in `plot_store.py`): defaults equal spec §2.3, each range refused just outside its bounds; and `test_queue_blocks_on_sd_plot` in `tests/test_tuning.py` (print_stats printing with filename `plot/x.gcode` → `restart_action == "none"`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** routes + validator. **Step 4: Run** pytest → PASS.
- [ ] **Step 5: Deploy 3.0.x** and run `live_plot_api_check.py`: creates a design from the 555 zip, renames, adds a revision, fetches a file back byte-identical, uploads a tiny G-code (header only), lists, deletes everything it made; `POST /plot/start` with `plot_pen` 0 → 409 (never 200). → all PASS, nothing left behind on the Cubie.
- [ ] **Step 6: Commit** `git commit -m "Plot API: library routes, G-code store, SD start/pause/stop, pen flag, settings"`

---

### Task 8: Library view

**Files:**
- Create: `kobra_ui/static/js/kobra_plot.js` (`window.KobraPlot = function (self, h) {...}`, called after `KobraWizards`), `~/kobra-printer/tools/shot/plot.js` (+ `tests/live_plot.js`)
- Modify: `kobra_ui/__init__.py` (`get_assets`: add `js/plot/gerber.js`, `js/plot/paths.js`, `js/plot/gcode.js`, `js/kobra_plot.js` before `js/kobra_ui.js`; the vendor bundle is loaded on demand), `kobra_ui.js` (route `plot`, title "Plot", rail link after Tune with `fa-pen-nib` and `.im-nudge`), template, CSS

**Interfaces:**
- Consumes: routes (Task 7), `KobraPlotGerber` (Task 2), `KobraPlotPaths.plan` (Task 3) for thumbnails, motion classes (Task 1).
- Produces (used by Tasks 9–10): `self.plotDesigns` (observableArray of summaries), `self.plotSel` (selected design observable), `self.plotOpen(id, rev)` (navigates to `?kui=plot&design=<id>&rev=<n>`), `self.plotLibs()` → Promise that loads `vendor/plotlibs.js` once.
- Layout and content exactly as the reference's Library state: grid (drop tile first, cards with thumbnail, name, size · last drawn, layer tags, last result), search, sort Recent / A–Z / Most drawn, details panel (big preview, inline rename with original name hint, layers, notes autosave on blur, revisions list with compare, history rows with stroke thumbnails and result tags), footer Edit settings / Open on the workbench, Duplicate and Delete (confirm) icons. Upload: drop or choose → `/plot/upload` → dialog "New revision of <name>" (pre-selected when proposed) / "New design" / any other design from a list → `as`. Thumbnails: rendered in the browser from the revision's files (copper + strokes, canvas → PNG) and saved via `preview_png_b64` the first time; later loads use `preview.png`.

- [ ] **Step 1: Write failing checks in `plot.js`** (net on; all `/plot/*` non-GETs faked with realistic responses; GETs of designs may hit the real API, which is empty or test data): `L rail` (Plot after Tune); `L grid` (cards from a faked list render name, size, tags, result); `L upload proposes revision, override to new design` (faked proposal → dialog pre-selects revision; choosing New design posts `as: "new"`); `L rename` (inline edit → POST name; Escape cancels); `L notes`; `L delete confirm` (cancel sends nothing); `L compare` (two revisions → overlay with two colours); `L history thumbnails`; `L one screen` (1366×768: `scrollHeight === innerHeight`); `L phone` (390×844, no horizontal scroll, 2-column grid); `L icons are Font Awesome` (no text-only icon nodes: every `.kp-icon` contains an `i.fa-*` or FA svg).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Deploy, run** `node plot.js` → all PASS; `node deck.js`, `node tune.js`, `node motion.js` → PASS.
- [ ] **Step 5: Screenshot** the Library at the four sizes next to the reference's Library state (same sizes) → `~/kobra-printer/shots/plot-lib-*.png` and `ref-lib-*.png`; list visible differences in the report and fix them.
- [ ] **Step 6: Commit** `git commit -m "Plot tab: library with thumbnails, revisions, history, rename"`

---

### Task 9: Workbench view

**Files:**
- Modify: `kobra_ui/static/js/kobra_plot.js`, template, CSS; `tools/shot/plot.js` (+ copy)

**Interfaces:**
- Consumes: Tasks 2–4, 7, 8; existing jog (`self.gcode` relative moves), `self.kstat()`, `self.canMachine`.
- Produces (used by Task 10): `self.plotPlan` (current `Plan`), `self.plotJob` (origin, touchZ, penOffset, settings), `self.plotStep` (1–7), `self.plotBlock` (string reason or ""), `self.plotGenerate() -> {text, ...}`.
- Exactly the reference's Setting up and Settings open states: board card (layer Top/Bottom, rotate 90°, load; preview SVG with plate outline, origin, live pen ring, warning badge, legend, Strokes/Copper/Travel switch; numbers row); right panel accordion (steps 1–7 with their results; current step open; Place and Touch off contain the jog pad, step size 0.1/1/10 mm, readout, Set origin / Set pen Z); pinned Frame / Draw; settings drawer from the gear (all spec §2.3 fields, Defaults, Calibrate, pen life meter + New pen).
- Step logic: 1 done when `toolhead.homed_axes` has xyz and pen flag is 0 ("Home" button sends `G28` only while the pen flag is 0); 2 optional, only before the pen is mounted: `BED_MESH_CALIBRATE MESH_MIN=<x0>,<y0> MESH_MAX=<x1>,<y1> PROBE_COUNT=5,5` where the box is the board's plate area converted to probe coordinates (nozzle + probe offset 24, 13.35) and clamped to the mesh limits X 14–210, Y 11–215; the step's result shows max − min of the probed matrix; 3 "Pen mounted" → `POST /plot/pen {mounted:true}`; 4 Set origin = current pen position (nozzle + offset); 5 Set pen Z = current Z; 6 Frame = `KobraPlotGcode.frame` sent through `self.gcode`; 7 Draw (Task 10).
- `self.plotBlock` reasons (Draw disabled, shown under the buttons): "Klipper is <state>", "Home first (with the pen off)", "Mount the pen and confirm it", "Set the origin", "Set the pen Z", "Turn the hotend and bed off", "Board is off the plate", "Out of reach at <edge>: move the origin", "A print or plot is running".
- Calibrate: draws a 10 mm cross at the plate centre as the pen sees it (`frame`-style moves at touch Z − press), then shows inputs for the measured X/Y difference and saves the offset.

- [ ] **Step 1: Write failing checks**: `W steps` (simulated kstat walks steps 1→6: each step's button posts/sends the right thing — `G28` only when pen flag 0, `/plot/pen`, origin from simulated position, pen Z, frame G-code has no Z below touch + lift − 0.001); `W pen guard` (pen flag 1 → Home button disabled with "Take the pen off first"); `W Draw disabled with the reason` (each reason above by simulation); `W warnings` (555 board with a 0.30 mm gap fixture → badge + circle); `W settings drawer` (opens/closes, out-of-range input refused inline, Defaults); `W calibrate` (cross G-code sent only after confirm, Z floor respected); `W one screen 1366×768`; `W tablet` (board above panel, sticky actions); `W phone`; `W motion` (Set origin beat, pen ring, gear quarter-turn, Draw wiggle on hover, reduced motion ≤ 80 ms).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Deploy, run** all suites → PASS.
- [ ] **Step 5: Screenshot** Setting up and Settings open at the four sizes beside the reference; fix differences; list remaining ones (should be none) in the report.
- [ ] **Step 6: Commit** `git commit -m "Plot tab: workbench with placement, touch-off, frame, settings"`

---

### Task 10: Drawing, history and busy guards

**Files:**
- Modify: `kobra_ui/static/js/kobra_plot.js`, `kobra_ui/static/js/kobra_ui.js` (`canMachine`, `canJog`, Printer screen status), template, CSS; `tools/shot/plot.js` (+ copy)

**Interfaces:**
- Consumes: `self.plotGenerate()` (Task 9), routes (Task 7), macros (Task 6).
- Produces: `self.plotRunning` (pureComputed: `print_stats.state ∈ {printing, paused}` and filename starts with `plot/`), included in `canMachine`/`canJog` (false while running) and in the Printer screen's status line ("Plotting <design>, 62 %").
- Draw: generate → `POST .../gcode` (with preview PNG) → `POST /plot/start` → panel switches to the reference's Drawing state: progress from `virtual_sdcard.progress`, time left from `print_duration`, metres drawn (progress × plan pen-down), live pen X/Y/Z, pass (from the G-code line → pass map), already-drawn strokes bright on the preview; Pause → `/plot/pause` (button becomes Resume), Stop → confirm → `/plot/stop`. On finish (state complete/cancelled/error) → result dialog (Etched clean / Touched up / Bridged / Pinholes + note) → `POST .../history` with a stroke thumbnail; Stopped records `"stopped"` with the percentage; pen metres added to the pen-life counter.

- [ ] **Step 1: Write failing checks**: `D start` (Draw → blocked `/gcode` with text starting `; KOBRA_PLOT v1`, then blocked `/plot/start`); `D progress` (simulated virtual_sdcard progress 0.62 → bar 62 %, metres, drawn strokes bright); `D pause/resume/stop` (posts, Stop needs confirm); `D finish → result → history` (simulated complete → dialog → POST history with result and PNG); `D Klipper restart mid-plot` (simulated webhooks shutdown/startup while drawing at 62 % → history posted with result `"stopped"` and note "Stopped at 62 %"); `D busy elsewhere` (plot running → Printer screen Home/Preheat disabled, macro tiles that home/heat disabled, Tune wizards refuse, status line shows "Plotting"); `D drawing one screen` and `D phone`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Deploy, run** all suites + pytest → PASS.
- [ ] **Step 5: Screenshot** Drawing state at four sizes beside the reference; fix differences.
- [ ] **Step 6: Commit** `git commit -m "Plot tab: drawing, progress, result history, busy guards"`

---

### Task 11: Final verification and the first real board

**Files:**
- Modify: `docs/ledger.md` (new section "PCB plotter (branch pcb-plotter)"), `README.md` if it lists views

- [ ] **Step 1:** `.venv/bin/python -m pytest -q`, `node --test tests/plot/`, `node plot.js`, `node motion.js`, `node tune.js`, `node deck.js` → all PASS, nothing physical attempted.
- [ ] **Step 2:** Side-by-side screenshot sheet of every reference state at the four sizes (`~/kobra-printer/shots/plot-vs-ref-*.png`); no visible differences.
- [ ] **Step 3: With the user, on the printer** (ask first; printer idle; pen not mounted): check the guards live (`PLOT_PEN VALUE=1`, then `G28 X` refused with the message, then `PLOT_PEN VALUE=0`), home, mount the pen, calibrate the offset, frame the 555 board, draw it on paper taped to the bed first, then on a copper plate if the user wants.
- [ ] **Step 4:** Ledger entries with verified status; commit `git commit -m "Ledger: PCB plotter"`; push only when the user asks.
