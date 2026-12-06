# Printing hero and skeleton loading (3.3.0)

Approved in chat on 2026-10-23, from the "Kobra UI polish" mockup (Main.dc.html desktop, Phone.dc.html phone).

## 1. Data: temperature history
- `kobra_ui/temp_history.py`: `TempHistory` keeps a 1 h ring of samples at 2 s, and the current (or last) print's
  series, merged pairwise to stay at or under 600 points (temperatures averaged, load max, retransmits summed).
- A sampler thread reads the Klipper watcher every 2 s: nozzle and bed actual/target, MCU retransmits (delta of
  `mcu.last_stats.bytes_retransmit`), host CPU temperature (`/sys/class/thermal/thermal_zone0/temp`) and load average.
  The print series follows Klipper's `print_stats.state` (printing or paused), so it also survives an OctoPrint restart.
  `mcu` is subscribed but never forwarded to the browser (it changes every second).
- `GET /plugin/kobra_ui/temps?range=10m|1h|print` returns columns `{t, n, nt, b, bt, cpu, load, rtx}`; 1 h is bucketed
  to 600 points. Each new sample is pushed as plugin message `{"temps": sample}`.

## 2. Layout (only while a print, not a plot, runs or is paused)
- Header: "Printing <name>, finishes at HH:MM"; a status pill ("Printing layer 112 of 240", "Paused",
  "Filament change at layer N") that pulses unless reduced motion is set; E-stop unchanged.
- Card order: Live view, Print job, Temperatures (wide), Live tune, then Filament, Motion, Quick macros.
  Recent files and Machine are hidden.
- Live view: Webcam / 3D / 2D tabs; Live chip; Snapshot and Fullscreen on the webcam tab; a HUD on every tab with
  Progress, Layer, Left, Nozzle, Bed and a progress bar. Objects stay where they are.
- Print job: 196 px ring (SVG stroke) around the thumbnail, name, elapsed / left, tiles Finishes / Filament / Speed;
  Pause or Resume, Change filament now (M600), Cancel; "Pause later" disclosure (layer box, Next layer, Pause / M600);
  the armed line; the layer track (moved in from the Live view while printing). The M600 dialog is unchanged.
- Temperatures: 10 min / 1 h / This print tablist; Nozzle, Bed and Host load tiles with a big figure and a sparkline
  (target dashed). Preheat buttons are hidden while printing (they are disabled then anyway).
- Live tune: the existing Speed / Flow / Z offset knobs plus a Part fan readout.
- Phone (<= 760 px): compact job card (120 px ring beside the text), Pause / Change filament / Cancel at 44 px,
  Pause later and the track below; HUD shows Nozzle, Bed, Layer; Host load tile hidden.
- Plotter jobs keep their current card.

## 3. Skeleton loading
- `.skel` blocks (`--skel` token), shimmer by `transform` on `::after`, 1.4 s loop, static with reduced motion,
  paused while the view is hidden. Shapes match the real layout; real content fades in over 0.2 s.
- `ready` flags per source: status, temps, webcam, files, macros, rules, plot, mesh, klipper, editor.
- Nothing is drawn if data lands within 150 ms; after 10 s a skeleton becomes the card's empty or error message with
  Retry where a fetch can be repeated. Containers carry `aria-busy`.

## 4. Testing
- pytest: `TempHistory` (ring, print start/stop, downsampling, missing values), the `/temps` route.
- node: `kobra_hero.js` pure functions (sparkline points, ring offset, finish text, pill text, ready timing).
- Live, read-only `tests/live_hero.js`: synthetic printing state fed through the view model's own handlers (no G-code);
  layout order, pill, ring, HUD on every tab, pause tools, M600 dialog, temps ranges, phone, skeletons with delayed
  responses, screenshots. `live_perf.js` gains a printing case. Existing suites stay green.
