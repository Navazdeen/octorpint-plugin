# Kobra UI ledger

Status: `open` → `fixed (local)` → `deployed + verified`. Nothing that restarts OctoPrint or
Klipper is deployed while a print is running.

## From the user, during the Assembly test print (2026-10-20)

| # | Issue | Status |
|---|---|---|
| U1 | Cancel object isn't available on the 2D layer view (no way to skip an object) | deployed + verified |
| U2 | Hovering the **3D (PrettyGCode)** segment slider shows info that covers the slider (corrected by the user: not the 2D view) | deployed + verified (PrettyGCode segment tooltip hidden; layer "Z" label kept) |
| U3 | While printing, the Printer screen can't be scrolled: it jumps back to the top | deployed + verified |
| U4 | Clicking a G-code image should load the file and show the 3D/2D preview before printing | deployed + verified |
| U5 | Back to top on Files should appear after scrolling a little, not only at the very bottom | deployed + verified |
| U6 | Pop-ups are good, but also send a system (browser) notification | deployed + verified |
| U8 | Show seconds on Elapsed and Left, and add a Layer time | deployed + verified |
| U9 | Layer track: dock-style magnifier on hover, layer number label, colour-coded pause / filament change (armed and past) with legend | deployed + verified |
| U10 | Cancelobject plugin's bar and overlay land on top of the 2D view (it inserts them next to the moved canvas); hidden inside Kobra UI, objects are skipped via Klipper EXCLUDE_OBJECT instead | deployed + verified |
| U11 | Uninstall the Cancelobject plugin (Klipper's [exclude_object] + Orca's EXCLUDE_OBJECT_DEFINE already cover it) | done: uninstalled |
| U12 | 2D view is a small centred square instead of filling the Live view; resize the canvas to the pane and let the renderer re-fit the bed | deployed + verified |
| U15 | Magnified layer line lagged behind / drifted from the cursor (slow and fast moves). Rebuilt as a lens over a fixed track: exact bar edges measured once per hover, ~15 lens bars per frame, GPU transform; 58-59 fps headless, lens within 2 px of the cursor | deployed + verified |
| U16 | Magnifier animation broken after the lens rewrite (no zoom on the bars). Dock effect back on the real bars, transforms only: continuous Gaussian zoom, pointer pinned to its bar (81/81), bars ease back on leave, ~40 fps headless | deployed + verified |
| U7 | Console shortcut (`) sometimes doesn't work; add a full set of keyboard shortcuts | deployed + verified |
| U13 | Skip-object dialog for the last object had two "Back" buttons; now an info dialog with one OK | deployed + verified |
| U14 | Pause-at-layer track empty in preview and for files sliced before layer tracking; layers now read from the G-code file (pre-arm before printing; untracked files show the track with the layer worked out from Z, pausing disabled with a re-slice note) | deployed + verified |

## Found by the runtime test (testprint.py / testprint_cont.py)

| # | Issue | Status |
|---|---|---|
| T1 | SET_PRINT_STATS_INFO override ran the pause before recording the new layer, so for a moment the pause reported the previous layer (14 instead of 15, and 39 instead of 40 for M600) | deployed (Klipper restarted after the print) |
| T2 | Test run so far: START_PRINT + adaptive mesh, pause at layer 15 (reason, park +10 mm, OctoPrint Paused), resume via OctoPrint, M600 at layer 40 (reason m600, park Z 50) all worked. Not yet exercised: LOAD_FILAMENT while paused, OctoPrint Pause button, Z babystep, PRINT_END | PRINT_END verified at the end of the run (parked X20 Y200 Z51, heaters off, motors off); still to exercise on a print: LOAD_FILAMENT while paused, OctoPrint's Pause button, Z babystep |

## Found while verifying (2026-10-21)

| # | Issue | Status |
|---|---|---|
| V1 | Objects menu closed the moment it opened (the outside-click handler didn't count it as a menu) | deployed + verified |
| V2 | Bed map overlapped the 2D canvas corner and segment slider; moved to the top-right corner | deployed + verified |
| V3 | Layer track lost its magnification when the bars re-rendered (once per layer); re-applied on re-render | deployed + verified |
| V4 | Gallery Preview pill overlapped the Print button; Preview centred on the image | deployed + verified |
| V6 | At sub-pixel bar boundaries a click could arm the neighbouring layer; a click now arms the layer in the label (81/81 clicks matched) | deployed + verified |
| V7 | Deploys no longer need the password: SSH key login to the Cubie, OctoPrint restarted via its API (tools/deploy.sh); password helper deleted | done |
| V5 | deploy.sh only refused to restart while Klipper reported Printing; a paused print would have been killed. Now also refuses while paused | fixed |

## Webcam drops (2026-10-21)

| # | Issue | Status |
|---|---|---|
| W1 | Live webcam sometimes freezes or goes blank, then comes back. Cause: mjpg-streamer itself never crashed (one start per boot, no errors, 8 fps steady over 90 s), but the Cubie's Wi-Fi (AIC8800) ran with power saving on, which holds packets while dozing (ping spikes to 67 ms), and the UI's plain `<img src>` never recovers once an MJPEG connection stalls | fixed: Wi-Fi power save off now (`iwconfig`) and on every boot (`/etc/NetworkManager/conf.d/99-wifi-powersave-off.conf`) |
| W2 | UI webcam had no recovery or status. Now reads the stream with fetch: a stall (no frame for 5 s) or a dropped connection reconnects with backoff (1, 2, 4, 8, 10 s), shows "Reconnecting in N s" with Retry now, a Live + fps chip, and stops streaming while the tab is hidden or another view is shown. Also follows webcam URL changes from Settings | deployed + verified (`tools/shot/cam.js`: stall caught at 5.0 s, live again 1.2 s later) |

## Production polish (2026-10-21)

| # | Issue | Status |
|---|---|---|
| P1 | Live view didn't use big screens (fixed 420 px pane, 640×480 image). The Live card now spans as many card columns as the screen height can feed at the camera's 4:3, keeping two columns for the other cards; the pane height follows and stops at the viewport; the image scales to fill (2560: 1556×1099, 1920: 908×681) | deployed + verified |
| P2 | Config editor, Klipper log and 3D mesh had fixed heights; they now fill the viewport. The mesh map keeps the probed area's real X:Y proportions and fits the screen | deployed + verified |
| P3 | Magnifier animation: strength now eases in (~90 ms) and out (~160 ms) in one rAF loop; the focus stays on the pointer (no lag); re-entering mid-way continues without snapping | deployed + verified (probe13: 80-81/81 aligned, monotonic ease in/out) |
| P4 | Feedback: toast stack (busy → done/failed, hover to hold, dismiss); button G-code runs through Klipper's API socket so the UI knows when it finished and shows Klipper's error text; the clicked button shows a spinner; toasts for print start/pause/resume/finish/cancel, Klipper ready/shutdown/error, and lost/regained OctoPrint connection | deployed + verified (polish.js) |
| P5 | Page could scroll sideways on phones (OctoPrint's hidden navbar was wider than the screen) | deployed + verified |
| P6 | Back/forward into printer.cfg before it had loaded showed an empty editor | deployed + verified |

## Macro deck and Ctrl+K palette (2026-10-21, branch macro-deck)

| # | Item | Status |
|---|---|---|
| D1 | Macros read from Klipper's live config: parameters, defaults (from _PRINTER_SETTINGS), choices, hints | deployed + verified (pytest 33/33) |
| D2 | Shared deck on the Cubie (deck.json): versioned saves, 20-version history, corrupt-file fallback, 409 merge | deployed + verified |
| D3 | run_macro: the plugin builds and checks the command (known macro, known params, numbers for number params) | deployed + verified |
| D4 | Macros view, parameter panel, Quick macros card on the Printer screen | deployed + verified (deck.js) |
| D5 | Edit deck: drag reorder, tile menu (pin, hide, colour, ask first, rename/delete presets), Undo, new groups | deployed + verified |
| D6 | Ctrl+K / "/" palette: macros, presets, config sections, settings, files, views; Tab for parameters; > for raw G-code | deployed + verified |
| D7 | Motion per the spec table; reduced motion = short fades; phone bottom sheet | deployed + verified |
| D8 | Whole-UI speed-up: other plugins' root :has() rules (PrettyGCode) restyled ~37k elements on every DOM change; rewritten to attribute flags (style recalc per deck switch 18 → 4 ms) | deployed + verified (PrettyGCode 3D renders) |
| D10 | Final review fixes: Ctrl+K/"/" then Enter no longer runs anything; mid-print confirms for anything that moves, ends the print, heats, homes or restarts (hints now follow called macros); Enter on edit-mode menus no longer runs the macro; Enter keeps typed values; edit only in Groups; OctoPrint fallback fixed; :has rewrite narrowed; run counts flushed every 30 s and on shutdown; macro list refreshed before pushes | deployed + verified (deck.js R1-R6) |
| D9 | INCIDENT during testing: a palette test sent PURGE_FILAMENT LENGTH=5x to the printer (homed, heated to 210 C, purged at the tower). Heater turned off right after. Tests now run behind a network safety net that blocks every command except RESPOND and server-rejected calls | fixed |

Verification: `tools/shot/verify.js` + `probe8.js` (U1, U3–U12 pass; print-only states simulated in the browser only).

## Live tuning (2026-10-21, branch live-tuning)

| # | Item | Status |
|---|---|---|
| L1 | Tune API: knob table in Python (`tuning.KNOBS`) sent via `GET /tune/state`; `POST /tune/save` edits only the live line in the named `printer.cfg` section (never the `#*#` block) | deployed + verified (pytest 85/85, tune.js) |
| L2 | Restart queue: `SAVE_CONFIG`/`RESTART` once idle, only for changes made here; hold / release / now; state survives an OctoPrint restart | deployed + verified (pytest, tune.js) |
| L3 | Tune view: sliders for live values (sent on release only), Klipper pushes follow the row, Printer-screen Tune card | deployed + verified (tune.js) |
| L4 | Save / revert / restart chip | deployed + verified (tune.js) |
| L5 | Wizard frame + Z offset paper test | deployed + verified (tune.js, commands held by the safety net); on-printer paper test pending: with the user |
| L6 | PID wizard (inline SVG graph, no chart library) | deployed + verified (tune.js, commands held by the safety net); on-printer PID run pending: with the user |
| L7 | Rotation distance wizard | deployed + verified (tune.js) |
| L8 | Review fix: restart blocked during an OctoPrint-streamed pause | deployed + verified (pytest) |
| L9 | Review fix: wizard cleanup never touches a running print | deployed + verified (tune.js) |
| L10 | Review fix: per-tab wizard token, so one tab cannot clear another's wizard flag | deployed + verified (tune.js) |
| L11 | Review fix: PID never queued twice | deployed + verified (tune.js) |
| L12 | Review fix: extrusion waits for `M400` before the measured length is taken | deployed + verified (tune.js) |
| L13 | Phone layout at 390x844: `?kui=tune`, open Z offset wizard, Printer-screen Tune card: no horizontal scroll | verified (scrollWidth 390; shots/t10-phone-*.png) |

Verification: pytest 85 passed; `tools/shot/tune.js` 108 PASS / 0 FAIL and `deck.js` 65 PASS / 0 FAIL, both ending "nothing physical was attempted". `verify.js` was not run: it predates the safety net, clicks a gallery image (selects a file on the printer) and sends commands unguarded.

## Pen studio (2026-12-06, branch pen-studio, Kobra UI 3.7.0)

Spec `docs/superpowers/specs/2026-12-06-pen-studio-design.md`, plan `docs/superpowers/plans/2026-12-06-pen-studio.md`.

| # | Item | Status |
|---|---|---|
| P1 | PenGPT weights: one download to the printer, SHA-256 checked, served with Range (`/pengpt/*`) | deployed + verified (pytest) |
| P2 | `pen-note` / `pen-drawing` designs, `meta.pengpt`, sheet G-code `s1..s20` | deployed + verified (pytest) |
| P3 | PenGPT engine vendored (1f53c20) in a module worker; Cache API shim for plain-http pages | deployed + verified (node, live_pen) |
| P4 | PDF text with pdf.js 4.10.38: headings, lists, hyphen joins, run-on across pages; scans refused | deployed + verified (node) |
| P5 | Pagination onto sheets (no lone heading at a sheet's foot, no single last line at the top) | deployed + verified (node) |
| P6 | SVG sheets in the pen's exact colour; drawing centred with its caption | deployed + verified (node) |
| P7 | Pen designs placed 1:1 on the workbench, size/crop hidden, bigger-than-plate refused | deployed + verified (node, live_pen) |
| P8 | Sheet-swap chain ("Next sheet"), skip, history per sheet; a swap survives a reload (pen art too) | deployed + verified (live_pen, live_art) |
| P9 | Library tiles, Write and Draw studios, Edit in the studio; Font Awesome icons only | deployed + verified (live_pen) |
| P10 | On paper with the user: a 2-sheet note from a PDF and a drawing with a caption | pending: with the user |
| P12 | Review fix: a note of 17–20 sheets is recorded in the history (limit 20 per entry; the pen box stays 16) | deployed + verified (pytest) |
| P13 | Review fix: a text past 20 sheets or 64 KB is refused before writing; writing stops if the sheets run out | deployed + verified (node, live_pen) |
| P11 | Phase 2 (asked 2026-12-06): an image as input, redrawn as strokes with an animation, for hands and pictures | open |

Verification: pytest 812 passed; node 142 pass / 0 fail; live checks against 3.7.0 on the Cubie: live_pen 25 / 0,
live_art 23 / 0, live_plot 78 / 0. Weights on the Cubie: 81,528,834 bytes, SHA-256 matches the pin. Real-engine smoke test in
headless Chromium: hand model 5.8 MB wrote "hello there" on a sheet (14 s); drawing model 76 MB gave four drawings of
"a cat" (52 s) — shots/pen-real-write.png, pen-real-draw.png. Found and fixed during shipping: the studio sent OctoPrint-client
requests to `//plugin/...` (host "plugin"); the faked live check now asserts the host.

| P14 | From the user: "This sheet is bigger than the plate (156 × 200 mm)" on a note made at the default size. The studio assumed a 186 × 200 plate; with the pen offset (57.5 mm) the pen reaches 156 mm. The default sheet is now the largest that fits the plate the pen reaches (here 156 × 190); custom sizes are capped there; an older note reopened with "Edit in the studio" is resized to fit | deployed + verified (live_pen, real settings) |
| P16 | From the user: "Board is off the plate" with a 156 × 190 note on the 156 × 200 plate. The workbench keeps a design 3 mm in from the plate corner, so a sheet as wide as the plate never fits. The studio's largest sheet is now the plate less 3 mm (153 × 190 here); a too-big sheet is refused on the workbench with the room it has ("153 × 197 mm on a 156 × 200 plate") instead of a greyed-out Draw | deployed + verified (node, live_pen, live_art, real settings) |
| P17 | The P14/P16 fixes didn't reach the user's open tab: OctoPrint restarted and the tab only reconnected (same plugin version, so no reload prompt), and it kept the old studio. Released as 3.7.1 so the page asks to reload; a fix ships with a version bump from now on | deployed + verified |
| P15 | The seven review minors below | deployed + verified (pytest, live_pen) |

Fixed later (P15), deferred from the final review (minor): the download error says "Try again." twice; a cut-off download is reported as a
checksum mismatch; the model-status poll never gives up if OctoPrint stops answering; the Printer screen shows a raw
`…-sN.gcode` name for a sheet in another tab; after Skip the swap card says the skipped sheet was drawn; `pengpt.npz`
is cached as immutable under a fixed URL; characters dropped from a caption aren't counted. Ruling: a note is one
history entry listing its sheets (spec §6 said one per sheet).

## Pen studio phase 2, "My hand" (2026-12-07, branch pen-hand, Kobra UI 3.8.5, pen-hand 0.1.1)

| # | What | State |
|---|------|-------|
| H1 | `services/pen_hand`: a photo of the template sheet → InkSight traces each word (tight crops) → PenGPT style fit; one job at a time, bearer token, models unload when idle; install script, systemd unit, ha-lab updater with rollback | deployed on the board (0.1.1), real fit 16/16 words in 294 s |
| H2 | Home Assistant: start/status/version/latest sensors, `update.lab_pen_hand`, models/last-fit/up; home3d Services card | deployed + verified (Install 0.1.0 → 0.1.1) |
| H3 | Plugin: `/pen/hands*` relay and store (12 hands, token restricted and never in a response or log) | pytest 845 |
| H5 | Found in the real run: OctoPrint dropped the sheet photo (600 KB) with an empty 400, because only the plot uploads were allowed past its 100 KB body cap; the studio then said the service wasn't answering. `/pen/hands/fit` now has 15 MB + 2 MB in the bodysize hook, and a refused upload says so (3.8.1). Then the route read `request.files`, which OctoPrint never fills: its upload handler gives `photo.path` / `photo.name`; `pen_hands.read_upload` reads only a file it wrote (3.8.2) | deployed + verified (pytest 846, real run) |
| H6 | Seen in the real-run screenshot: the Add a hand panel was see-through (`--card` is a width in this theme, not a colour) and steps 1-2 were too narrow ("Download to print" cut off). Opaque panel, steps 1-2 stacked beside the fit; a live check pins both (3.8.3; step 2 sits right under step 1 in 3.8.4) | deployed + verified (live_pen) |
| H7 | Seen in the real run: the Rock 5C rebooted once mid-fit (its journal is volatile, so no log). A monitored rerun passed (16/16 words, 267 s) but the big cores climbed to 85 °C, the passive trip point, at full clock. Reported to the user; the service limits are unchanged | open: the user decides |
| H8 | Real run on the printer and the Rock 5C (3.8.4): a fresh browser added a hand from a synthetic sheet (16/16 words, 267 s), it wrote the test line and a note, then saved, renamed (real PATCH), deleted. **Plot it** saved a real `pen-drawing` "Handwriting template" at 153 × 190 and opened it on the workbench, with "Edit in the studio" hidden. Test hands and the design were removed afterwards | verified |
| H9 | Final review fixes (3.8.5, pen-hand 0.1.2; 0.1.3 adds the heap trim): a failing hands list no longer says a note's hand was deleted (only a list that was read can); closing Add a hand mid-fit keeps the job and reopening resumes it (a new upload would be refused as busy for minutes); the photo picker no longer offers HEIC (the board can't read it; phones convert to JPEG for `image/*`); a box InkSight reads as nothing is rejected (spec: own read within 0.34); the plan doc names no user paths | deployed + verified (pytest 851, service 42 + real fit 242 s 16/16 reads, live_pen 49/0) |
| H10 | Review Focus 4 measured on the board (0.1.2 and 0.1.3, installed through HA): rkllama answered all 93-94 checks during a fit (slowest 41 ms); available memory never under 4.6 GB; big cores peak 84-85 °C. 11 min after a fit the models are unloaded (`loaded: false`) but the service still holds 1.8 GB anonymous memory. 0.1.3 adds `malloc_trim(0)` on unload: through the same job flow on x86 it drops 1.96 GB to 0.26 GB, but not on the board (aarch64 torch) | open: the user decides (a fit per child process would free it all) |
| H4 | Studio: Add a hand (template Plot it / Download, photo upload, word chips while tracing, test line, Save), user hands first (`fa-user-pen`), More hands with rename/delete, writing with the user's style (top-k 5, neat from the fitted temperature), deleted-hand fallback, Plot settings → Hand service (admins) | deployed + verified (node 155, live_pen 46/0, live_art 23/0, live_plot 78/0 with the browser on UTC; 76/2 between midnight and about 02:30 IST, see below) |

Rulings: the hand-service fields live in the Plot settings drawer of the app template (studio JS owns them), not
`kobra_plot.js`; the drawer's group list in `live_plot.js` now expects "Hand service". The template design
(`pengpt.source` "pen-hand template v1") is not editable in a studio. live_plot's "L grid" and "L history thumbnails"
fail between midnight and about 02:30 (fixtures dated a few hours back read "Yesterday"): a pre-existing clock flake,
unrelated to this change (confirmed: 78/0 with `TZ=UTC`).

Deferred from the final review (minor): the template-id marker alone hidden says "This isn't a pen-hand template"; the
neat slider clamps a fitted temperature above 1 while the test line writes at it; no watchdog for a hung fit job; a
decompression-bomb photo shows "The fit stopped unexpectedly"; `Jobs.get` copies without the lock, a 401 doesn't drain
the body, a negative Content-Length; Install during a fit restarts it, and the updater doesn't re-check weights; a 403
while polling ends as "isn't answering", and non-admins are pointed at Plot settings; no systemd hardening. Ruling: the
trace order is PLAIN first (mono, raw: gives InkSight's own read), then TEXT (clean, mono) only for boxes that failed,
instead of the spec's single TEXT round, so the read can be checked. A fit job doesn't survive a page reload (the panel
resumes it only within the same page).
