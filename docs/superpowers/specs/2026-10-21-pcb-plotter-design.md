# PCB pen plotter: design

Date: 2026-10-21. Status: approved in brainstorming (sections 1–3, layout, library, revisions), awaiting spec review.
Visual reference: https://claude.ai/artifact/AzQkW5xvRAAr8tFF2ikoyb (Library, Setting up, Drawing, Settings open).
Builds after branch `live-tuning` is finished; reuses its run path, toasts, safety net, motion helpers and wizard patterns.

## Goal

Draw etch resist straight onto copper-clad board with a spring-loaded 0.4 mm Staedtler marker mounted to the right of
the hotend: load EasyEDA's Gerber export, preview exactly what the pen will draw, place and touch off the pen, frame,
draw. Designs, revisions and past plots live in their own library, never among 3D-print files.

Success: traces and pads come out as continuous, fully covered resist at their real width, gaps stay open, holes are
left as drill marks, and a board can be re-drawn later with the same settings in a few clicks.

## What the user decided

- Single-sided first; double-sided alignment (flip + registration) is designed in later, not built now.
- Input: EasyEDA Gerber zip as exported, or loose `.GTL`, `.GBL`, `.DRL`, `.GKO` files.
- Spring-loaded pen holder. The pen is mounted only for plotting jobs.
- The generator chooses per feature (strokes / rings / hatch); conversion runs in the browser.
- Layout: one-screen workbench (board left, accordion stepper right, settings drawer); a separate Library view with
  thumbnails, rename/edit, draw history with images; revisions with auto-matching plus manual choice.
- Icons: Font Awesome only, never text or unicode glyphs; animated where they signal state.

Out of scope now: double-sided registration, milling/isolation routing, other EDA tools (KiCad Gerbers will likely
work but are not tested), etching-time helpers.

## 1. Workflow

1. **Home with the pen off.** Z homing lowers until the probe triggers about 1 mm above the bed; a pen tip below the
   nozzle would hit first. The tab homes before asking for the pen.
2. **Probe the plate (optional).** `BED_MESH_CALIBRATE` limited to the board area (probe senses the steel sheet through
   the FR4). The result (max − min) is shown against the holder's spring travel.
3. **Mount the pen** and confirm in the tab → "pen mounted" is set (see §5.3).
4. **Place:** jog the pen to the plate's lower-left corner, **Set origin**. The board is placed 3 mm in from it.
   Rotate 90° steps; bottom layers mirrored automatically.
5. **Touch off:** jog Z down (0.1 / 0.02 mm steps) until the pen just touches, **Set pen Z**.
6. **Frame:** the pen traces the board outline (GKO if present, else the copper bounds) 2 mm above touch-off.
7. **Draw:** generate, store, start (§4). Progress, Pause (pen up, park off the plate) and Stop in the panel.
8. **After the plot:** tag the result (Etched clean / Touched up / Bridged / Pinholes, plus a note) → history.

One-time **pen calibration**: draws a cross where the nozzle believes the pen is; the user measures the real cross and
enters the X/Y difference.

## 2. Screens

Same look as the Kobra UI (tokens, Public Sans + JetBrains Mono, data-terminal style, orange accent). Rail entry
**Plot** (`?kui=plot`, sub-view `&design=<id>&rev=<n>` for the workbench).

### 2.1 Library (`?kui=plot`)
- Grid of design cards (scrolls inside its card): thumbnail (copper + strokes), name, size, last drawn, layer tags,
  last result. Search; sort Recent / A–Z / Most drawn. First tile is the drop zone (zip or files).
- Details panel (scrolls inside): large preview, inline **rename** (original file name kept as a hint), layers present,
  **notes**, **revisions** list, **draw history** (stroke thumbnail, date, duration, passes, pen metres, revision, result).
  Actions: **Edit settings** (per-design overrides), **Duplicate**, **Delete** (confirm), **Open on the workbench**.
- Revision compare: pick two revisions → overlay with added copper and removed copper in two colours.

### 2.2 Workbench
- No page scroll at ≥ 1366×768. Board card fills the left: header (layer Top/Bottom, rotate, load), board preview with
  overlays (warnings badge, legend, Strokes/Copper/Travel switch, plate outline, origin, live pen position), and one
  numbers row: thinnest trace, narrowest gap, pen-down metres + passes, plate flatness, per-feature decisions.
- Right panel: accordion stepper — finished steps are one line with their result, only the current step is open with
  its controls inline (jog pad on Place and Touch off). Frame / Draw pinned at the bottom. While drawing: progress bar,
  time left, metres drawn, pen X/Y/Z, pass; Pause / Stop pinned.
- Settings: gear in the panel header → drawer over the panel (bottom sheet on tablet/phone).
- Tablet (< 1100 px or < 640 px tall): board on top, panel below, sticky action bar. Phone: rail becomes a top bar,
  board 4:3, sticky action bar.

### 2.3 Settings (defaults)

| group | setting | default | notes |
|---|---|---|---|
| Pen | tip width | 0.40 mm | 0.1–2.0 |
| Pen | stroke overlap | 25 % | stroke spacing = tip × (1 − overlap) |
| Pen | offset from nozzle X / Y | from calibration | −60…60 mm |
| Motion | drawing speed | 20 mm/s | 2–80 |
| Motion | travel speed | 120 mm/s | 20–250 |
| Motion | press into the spring | 0.5 mm | 0–1.5, below touch-off |
| Motion | lift for travel | 2.0 mm | 0.5–10 |
| Motion | pause at pen-down | 80 ms | 0–1000 |
| Motion | pen up/down speed | 8 mm/s | 1–15 (max_z_velocity 8) |
| Fill | passes | 2 | 1–3; pass 2 hatches at 90° to pass 1 |
| Fill | large areas | hatch | hatch or rings |
| Fill | holes left open | drill size, min 0.6 mm | |
| Fill | copper plate | 70 × 100 mm | |
| Fill | mirror bottom layers | on | |
| Pen life | metres drawn / expected | 0 / 100 m | "New pen" resets |

Global defaults live in plugin settings; a design can override fill and placement settings (stored with the design).

## 3. Path planning (browser)

Libraries, bundled into the plugin's static files and loaded only when the Plot tab opens: tracespace parser/plotter
(Gerber + Excellon → shapes with their kind: stroke with width, flash, region) and Clipper (offset, union, difference,
open-path clipping), plus JSZip for the zip. Exact versions pinned in the plan.

Rules (pen radius r = tip / 2, spacing s = tip × (1 − overlap)):

0. **Edge rule:** every stroke is clipped to *copper offset inward by r*, so ink lands on the copper outline and never
   outside it.
1. **Trace** (stroke of width w): w ≤ tip → one stroke on the centreline; else strokes on the two edges (offset ±(w/2 − r))
   plus evenly spaced strokes between at ≤ s.
2. **Pad** (flash): an outline ring at r inside the edge, then rings inward every s until filled. A pad ≤ 1.5 × tip is
   one short stroke along its long axis (round: a dot).
3. **Region / pour:** two outline rings, then hatch at s (45°; pass 2 at 135°) or rings (setting).
4. **Holes** (drill file; else flashes whose aperture has a hole): an open drill-guide dot is kept free of ink, sized to
   fit the pad: diameter = min("holes left open" (0.6 mm default), 2 · (R_in − 2r)), R_in being the distance from the
   hole centre to the nearest pad edge; strokes are cut at dot/2 + r. Below 0.2 mm the pad is drawn solid with no dot.
   The annulus gets rings like any pad (the drill removes the rest). Only a pad narrower than the pen is warned
   "annular ring too small for the pen". (Amended 2026-10-21: cutting at the full drill size, then at a fixed 0.6 mm
   dot, left most through-hole pads on real boards with no ink at all.)
5. **Pass 2** repeats 1–3 with hatch crossing at 90°.
6. **Ordering:** pads, traces, then fills; within each, greedy nearest-next with stroke reversal; strokes whose ends are
   closer than s are joined without lifting.

Warnings (preview overlay + numbers row): gaps between separate copper < tip (circled), features < tip, board larger
than the plate or off the plate from the chosen origin, nozzle positions outside Klipper's limits (names the edge).

Layer detection by extension (case-insensitive): `.GTL` top, `.GBL` bottom, `.DRL`/`.TXT` with Excellon header drill
(PTH and NPTH merged), `.GKO`/`.GM1` outline; other layers ignored and listed.

## 4. G-code and running

- Written in the browser, stored by the plugin, run through **Klipper's virtual SD card** (`~/printer_data/gcodes/plot/`)
  with `SDCARD_PRINT_FILE` over the API socket. OctoPrint's file list never sees it.
- Header `; KOBRA_PLOT v1`, design, revision, layer, settings, origin, touch-off Z.
- Start: `_PLOT_START` (refuses unless pen mounted, hotend and bed targets 0, Z homed; clear message on refusal), `G90`,
  pen up. Per stroke: travel (pen up) → `G1 Z<touch − press>` at pen speed → `G4 P<dwell>` → draw → lift. End:
  `_PLOT_END` (pen up 10 mm, park off the plate at the front).
- Coordinates: nozzle = origin + design point − pen offset; generation refuses points outside Klipper's limits.
- Hard floor: no Z below touch-off − 1 mm in any file.
- No E moves anywhere.
- Pause / Resume / Stop: the existing `PAUSE`, `RESUME`, `CANCEL_PRINT` macros skip retract/purge/extrude steps while
  a plot runs (saved variable), lift the pen 2 mm and park off the plate; Resume returns and touches down.

## 5. Plugin side

### 5.1 Storage
`<plugin data>/plot/<design-id>/design.json` (name, original name, notes, settings overrides, created, revisions,
history), `rN/` per revision (original files, `meta.json` with EasyEDA project name and generation date, `preview.png`),
history entries reference a revision and their own `stroke.png`. Generated G-code: `~/printer_data/gcodes/plot/<design>-r<N>-<layer>.gcode`
(replaced on regenerate). Atomic writes, a corrupt `design.json` falls back to its last good copy.

### 5.2 Revisions
On upload the plugin reads the EasyEDA project name from the Gerber header (`G04` comments) and the file names
(suffixes like `-v2`, `_rev3`, `(1)` ignored) and proposes a match. The dialog pre-selects **New revision of <match>**
when found, else **New design**, and lets the user pick any design or New design. Revisions are numbered r1, r2…;
settings carry forward; a revision referenced by history can't be deleted (its files stay).

### 5.3 Pen-mounted guard
`SAVE_VARIABLE VARIABLE=plot_pen VALUE=1/0`. While 1: `G28` (any axes incl. Z), heating commands and `_ENSURE_HOMED`
refuse with "Pen mounted: take it off first" (macro wrappers in `macros.cfg`); the Kobra UI disables Home, Preheat and
macro tiles that home or heat, with the reason. A running plot counts as busy for the restart queue, the tuning
wizards and the Printer screen (print_stats printing on a `plot/` file).

### 5.4 Routes (`/plugin/kobra_ui/plot/...`, CONTROL to read/run, SETTINGS to change settings/delete)
List, get, upload (multipart: files or zip; returns proposed match), create/rename/notes/duplicate/delete design,
add/delete revision, save generated G-code + previews, start (`SDCARD_PRINT_FILE`), pause/resume/stop, record result,
pen settings get/set, pen mounted set/clear.

## 6. Motion and icons

The published reference (link at the top) is the target: the Plot tab must match it in layout, spacing, type, colours,
icons and motion. Checked by side-by-side screenshots at 1600×900, 1366×768, 900×1100 and 390×844.

Font Awesome only, never text or unicode glyphs. Status animations: pen icon "writes" while drawing, Set origin
crosshair pulses on the current step, warning badge fades, live pen ring pulses on the preview, "Pen mounted" nib hops.
Hover: rail nudge, rotate spin, upload lift, Draw pen wiggle, E-stop shake, gear quarter-turn, drop-zone zip bounce,
rename pen scribble, jog arrows nudge. Done checks pop in. Transform/opacity only; enter `cubic-bezier(.2,.8,.2,1)`;
reduced motion → ≤ 80 ms fades.

### 6.1 The same icon motion across the whole app

The current views (Printer, Macros, Tune, Files, Mesh, Klipper, console, toasts, dialogs) have static icons. As part
of this project they get the same icon motion vocabulary, so the app and the Plot tab feel like one product:

| role | motion | applies to |
|---|---|---|
| rail entries | nudge up on hover | all rail links |
| emergency stop | hand shakes twice on hover | top bar E-stop |
| rotate / refresh / restart | one spin on hover | refresh, restart Klipper/firmware, rotate |
| upload / load | lift, repeating while hovered | file upload, load Gerber, config load |
| settings | gear quarter-turn on hover | every gear button |
| edit / rename | pen scribble on hover | rename, edit buttons |
| jog arrows | nudge in their direction on hover | Printer jog pad, Plot jog pad |
| primary action icon | role-specific (print: nozzle bob, draw: pen wiggle) on hover | Print, Draw, Run macro |
| completed step / success toast | check pops in once | wizards, setup steps, toasts |
| warning badge | slow fade while the warning stands | warnings, "Changes waiting for a restart" chip |
| live/active state | gentle pulse (beat or ring) | current wizard step, live webcam dot, pen position |
| running job | role icon animates (pen writes, nozzle bobs) | Printer screen while printing, Plot while drawing |

Rules: one shared stylesheet block of named keyframes (`kui-nudge`, `kui-spin`, `kui-lift`, `kui-shake`, `kui-gear`,
`kui-write`, `kui-pop`, `kui-ring`, `kui-fade`), applied by role classes rather than per element; hover motion only
on devices that hover (`@media (hover: hover)`); never on disabled controls; status motion stops when the status
clears. Icons are OctoPrint's bundled Font Awesome font icons (`<i class="fa-...">`), animated as inline-blocks.

## 7. Errors and edge cases

- Zip without a copper layer → "No top or bottom copper in this zip (found: …)".
- Unreadable Gerber → name the file and the line.
- Board off the plate / outside travel → Draw disabled with the reason; preview shows where.
- Klipper not ready, homing lost, pen not mounted, hotend/bed warm → Draw disabled with the reason.
- Upload while a plot runs → allowed; starting another is not.
- Klipper restart mid-plot → the plot stops; history records "Stopped at 62 %".

## 8. Files

| file | change |
|---|---|
| `kobra_ui/plot_store.py` | new, pure: design/revision/history storage, matching (`match_design`) |
| `kobra_ui/__init__.py` | plot routes, SD start/pause/stop, pen-mounted flag |
| `kobra_ui/static/js/plot/` | new: `gerber.js` (import + layer detection), `paths.js` (rules §3), `gcode.js`, `kobra_plot.js` (views) |
| `kobra_ui/static/vendor/` | tracespace, clipper, jszip (pinned) |
| `kobra_ui/static/css/kobra_ui.css`, `templates/kobra_ui_app.jinja2` | Plot views |
| `klipper/macros.cfg` (+ `~/kobra-printer/config/macros.cfg`) | `_PLOT_START`, `_PLOT_END`, pen guard, PAUSE/RESUME/CANCEL_PRINT plot branches |
| `tests/test_plot_store.py` | pytest |
| `tests/plot/*.test.js` + fixtures | Node tests for paths and G-code |
| `tools/shot/plot.js` (+ `tests/live_plot.js`) | Playwright behind the safety net |
| `kobra_ui/static/css/kobra_ui.css`, existing templates/JS | app-wide icon motion (§6.1): shared keyframes + role classes on existing icons |
| `~/kobra-printer/samples/` (outside the repo) | sample Gerbers, incl. third-party boards whose licences forbid redistribution |

## 9. Testing

- pytest: storage round trip, corrupt fallback, matching (project name, `-v2`/`_rev3`/`(1)` suffixes, no match),
  revision delete refused when referenced.
- Node: sample Gerbers (a synthetic set plus one of the user's EasyEDA exports): every stroke inside copper − r;
  0.4 mm trace → 1 stroke; 1.0 mm trace → stroke count from the rule; gap detection; hole cut-outs; pass 2 hatch at 90°;
  Z never below the floor; no E words; coordinates within limits or refused.
- Playwright (safety net: every non-GET faked except `RESPOND`; `SDCARD_PRINT_FILE` and pen-guard writes faked):
  library upload (zip) + match dialog, rename, notes, duplicate, delete confirm, revisions compare, workbench steps,
  settings drawer, draw disabled reasons, one-screen layout at 1366×768 (no page scroll), phone layout.
- App-wide motion (§6.1): every role in the table has its animation on hover/state in each view, none on disabled
  controls, ≤ 80 ms fades under reduced motion; existing deck.js / tune.js suites still pass.
- Sample boards (in `~/kobra-printer/samples/`, outside the repo, see its README):
  - `primitives/`: tracespace's single-feature Gerbers with reference SVGs (strokes, arc strokes, pads incl. holes,
    regions, macros, step-repeat, drill), MIT. Parser and path-rule unit tests.
  - `boards/`: real two-layer boards with their own licences (8bit-mixtape GPL-2.0, usbvil GPL-3.0, arduino-uno and
    bus-pirate CC BY-SA, clockblock, mchck). End-to-end tests: import, warnings, stroke containment, timing.
  - In the repo: a small synthetic 555 astable board written in EasyEDA's format (`Gerber_PCB_555.zip` with
    `Gerber_TopLayer.GTL`, `Gerber_BottomLayer.GBL`, `Gerber_BoardOutlineLayer.GKO`, `Drill_PTH_Through.DRL`, EasyEDA
    `G04` header with project name) — tests zip import, layer detection, revision matching; MIT, ours.
  - Optional: the user's own EasyEDA exports dropped into `samples/`.
- On the printer with the user: pen calibration, frame, one small test board.
