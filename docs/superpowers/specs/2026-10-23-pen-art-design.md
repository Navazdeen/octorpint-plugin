# Pen art: pictures and line SVGs on the plotter, in several pen colours

Date: 2026-10-23. Status: approved in brainstorming (sections 1–4); the user asked to skip the spec review and implement inline.
Visual reference: https://claude.ai/artifact/N5gujiWC7xBZJUsEpUSNbG (`assets/2026-10-23-art-import-reference.html`).
Builds on the PCB plotter (`2026-10-21-pcb-plotter-design.md`): same Plot tab, library, workbench, touch-off, frame and run path.

## Goal

Draw flat-colour art on paper or card with the pens the user owns. Two inputs, one workbench:

- **Traced into lines**: a picture (PNG/JPG/WebP) or an SVG made of filled shapes. Colours are snapped to the pens
  switched on in the pen box, traced into filled outlines, then drawn as outline + hatch (never solid fills).
- **Drawn as is**: an SVG of stroked lines. Every path is kept; only its stroke colour is matched to a pen.

Success: a two-pen drawing on a cut card, swapped by hand, lines up between pens; colours are the nearest pens; nothing
heavy runs on the Cubie.

## Decisions

- Flat-colour art first (logos, stickers, clip art). Photo shading is a later mode.
- Surface: paper or card cut to fit; the sheet defaults to the largest safe area (the plate rule), or a set size.
- Manual pen change: one spring holder; park at the front, swap, touch off again.
- All conversion runs in the browser (a Web Worker for tracing). The Cubie stores files and runs G-code only.
- Tracing: snap pixels to pen colours (CIE Lab ΔE76), trace with ImageTracer.js (public domain, vendored) using the pens
  as a fixed palette, then fill with the planner's Clipper code (outline ring + hatch, ink kept inside the edge).

## 1. Pipeline (browser)

| module | job |
|---|---|
| `static/js/plot/art.js` | sniff a file; SVG parse + flatten (path/rect/circle/ellipse/line/polyline/polygon/use, transforms, `<style>` classes, inherited fill/stroke); colour parse; Lab ΔE; pen matching; raster snap + trace via ImageTracer; fit to the sheet |
| `static/js/plot/art_worker.js` | Worker: runs art.js + paths.js off the main thread (`importScripts`) |
| `paths.js` `artPlan()` | filled shapes → outline ring at r inside + hatch (angle per pen, spacing by pen darkness, crosshatch on dark pens); strokes kept; per-pen greedy order with reversal; joins ends closer than 0.2 mm |
| `gcode.js` `write(plan, job)` | `job.end` names the closing macro: `_PLOT_PEN_DONE` between pens, `_PLOT_END` after the last |

Sniffing: `.zip`/Gerber extensions → board; raster magic bytes → picture; SVG → "lines" when unfilled stroked length is
at least the filled shapes' perimeter, else "traced".

## 2. Lines and Pens steps

Lines (traced): style Hatch / Crosshatch / Outline (default Hatch); smallest shape kept 1.5 mm (0.5–4); spacing on the
darkest pen 0.6 mm (never under the tip), on the lightest 3.2 mm (1.2–5); hatch angle 45° + 30° per pen; edge outline
on. Pictures are traced at ≤ 1600 px on the long side; the original is stored unchanged.
Lines (SVG lines): skipped, "Kept as drawn"; filled shapes in the file: Outline (default) / Hatch / Leave out.
Pens: each source colour → nearest pen that is on (ΔE76 in Lab); rows past ΔE 15 are flagged; a row can be set to
another pen (saved with the design). Draw order light → dark (by Lab L), swaps = pens − 1.
Pen box (plot settings `pens`): [{id, name, color "#rrggbb", tip, on}], seeded with Black 0.4. Max 16 pens.
Sheet: plate rule (largest safe area or a set size); fit with an 8 mm margin; rotate 90° steps; mark the corner.

## 3. Pen swaps

One G-code file per pen: `plot/<id>-r<n>-p<k>.gcode` (k = 1…16), each `_PLOT_START` … `_PLOT_PEN_DONE` (last:
`_PLOT_END`). `_PLOT_PEN_DONE`: pen up 10 mm relative, park at the front (as `_PLOT_END`), raise the idle timeout to
`pause_idle_timeout` so the motors stay on during the swap. `_PLOT_END` puts the idle timeout back.
The page chains the files: after pen k ends it shows the swap card (park → swap → touch off → "Set pen Z and draw"),
writes pen k+1's file with the new touch-off and starts it through the existing `/plot/start`. Skip moves on. Stop ends
the job. The job state (design, revision, pens, current, done, skipped) is kept in the browser's plot view model and
in `localStorage` so a reload returns to the swap card; nothing moves until the user presses a button. If the motors
were switched off, the card asks to Home first (pen is out, the marked corner is in bed coordinates).
Unchanged safety: `_PLOT_START` refusals, 1 mm floor, no E words, no silent holds over ~20 s.

## 4. Plugin side

- Upload accepts `.png .jpg .jpeg .webp .svg` (one file per revision) besides Gerbers; meta `kind`: `pcb` (default),
  `art-traced`, `art-lines`, set by the browser's sniff; layers `["art"]` for art.
- G-code names accept layer `p1`…`p16`; save/start work as for boards.
- Settings: `pens` list validated (name ≤ 32 chars, `#rrggbb`, tip 0.1–2.0, on bool, ≤ 16 pens, unique ids).

## 5. Testing

Node: sniff, SVG flatten (transforms, arcs, use, classes, colours), ΔE matching, raster snap + trace region count,
artPlan edge rule + spacing + crosshatch, per-pen G-code ends. pytest: art upload, p-k G-code names, pens settings,
`_PLOT_PEN_DONE` render. Live: art import + swap chain with the plot routes faked (nothing reaches the printer).

## Tasks (inline execution)

1. art.js + tests (sniff, SVG, colour, matching, raster trace, fit).
2. paths.artPlan + gcode `job.end` + tests.
3. Macros `_PLOT_PEN_DONE` / idle timeout + render tests.
4. Plugin: art uploads, p-k names, pens settings + pytest.
5. UI: library sniff/upload, workbench art mode (ribbon, Lines, Pens), pen box drawer, swap chain; worker.
6. Live check, deploy, commit.
