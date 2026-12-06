# Live Tuning and Calibration Wizards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Tune view with live sliders for Klipper's run-time settings, a safe "Save to config" that restarts Klipper only when idle, and three guided calibrations (Z offset, PID, rotation distance).

**Architecture:** Two new pure Python modules hold everything testable: `cfgedit.py` edits `printer.cfg` text, `tuning.py` holds the knob table, range checks, the restart decision and the rotation-distance maths. The plugin adds Blueprint routes under `/plugin/kobra_ui/tune/…`, a persisted tune state and a `RestartQueue` thread that reads the watcher's snapshot every 2 s. The frontend is two new files that extend the view model the way `kobra_deck.js` does: `kobra_tune.js` (sliders, save, restart chip, Printer-screen card) and `kobra_wizards.js` (the three wizards).

**Tech Stack:** OctoPrint 1.11 plugin (Python 3.9+, Flask Blueprint), Knockout 3 (OctoPrint's copy), plain CSS, Web Animations API, inline SVG for the PID chart. pytest; Playwright in `~/kobra-printer/tools/shot/` (not in the repo).

**Spec:** `docs/superpowers/specs/2026-10-21-live-tuning-design.md`

## Global Constraints

- Work on branch `live-tuning` in `~/kobra-printer/octorpint-plugin`. `~/kobra-printer/octoprint/kobra_ui` is a symlink to `kobra_ui/` here.
- Deploy only with `~/kobra-printer/tools/deploy.sh` (refuses while printing or paused). Bump `__plugin_version__` on every deploy; current is `2.8.9`, this work starts at `2.9.0`.
- Never start, resume or cancel prints, change the selected file, heat, home or move anything in automated tests. Browser tests run behind the safety net (Task 5, Step 1) and simulate Klipper state with `vm.applyKlipper({delta: …})` and `vm.flags(…)`.
- No new Python or JS dependencies. No chart library: the PID graph is inline SVG.
- Permissions: live commands and wizards need `Permissions.CONTROL`; `/tune/save`, `/tune/queue` need `Permissions.SETTINGS`.
- Live commands are sent on slider release or step press only, never while dragging.
- Only `printer.cfg` is edited by tune saves. The `#*#` block is never touched by `cfgedit`.
- Motion: transform/opacity only; enter `cubic-bezier(.2,.8,.2,1)`; pointer-following 1:1; reduced motion → opacity fades ≤ 80 ms. Timings: wizard step slide 220 ms, Z reading count 180 ms, saved-row flash 400 ms, restart chip slide-in 200 ms. Reuse `anim()`-style helpers like `kobra_deck.js`.
- New CSS is scoped under `#kui`; avoid Bootstrap 2 class names (`.label .caret .close .btn .row .bar .span* .lead .badge .nav .modal`).
- Copy is plain, sentence case. Errors say what happened and what to do.
- Commits end with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_0166PTFHrQZrdbGKgsgyNZX1
  ```

## Decisions this plan adds to the spec

These fill gaps the spec leaves open; flag any you disagree with before execution.

1. **The restart queue only acts on changes made here.** It runs `SAVE_CONFIG`/`RESTART` only when the Tune view caused it (`file_changed`, or `pending_ours` set by a Z offset accept, PID save or Z babystep save). Pending items Klipper got elsewhere (console PID, mesh save) are never saved or dropped on their own; if the queue acts while foreign items are pending it uses `SAVE_CONFIG`, so nothing is discarded.
2. **"Not cancelled by the user"** is a `held` flag: the chip has "Hold" / "Release" while waiting, and "Restart now" only when the printer is idle (as the spec says). `POST /tune/queue {action: "hold"|"release"|"now"}`.
3. **Wizard-active flag expires.** The UI sets it with `POST /tune/wizard {active: true}` and repeats every 60 s; it lapses 10 min after the last call, so a closed tab never blocks restarts forever. A manual probe left open for 600 s is aborted by the queue thread (`ABORT` then `TURN_OFF_HEATERS`).
4. **Heating is non-blocking.** Wizards heat with `M104`/`M140` and wait in the UI for the temperature, so Cancel (`TURN_OFF_HEATERS`) is never stuck behind an `M109`. A running `PID_CALIBRATE` cannot be interrupted by G-code; during it Cancel becomes "Emergency stop…" (confirm, then the existing `estop` command).
5. **Tune state survives an OctoPrint restart**: `file_changed`, `pending_ours`, `held` and the saved values are kept in `<plugin data>/tune_state.json`.
6. **The knob table lives once, in Python** (`tuning.KNOBS`) and is sent to the browser by `GET /tune/state`, so ranges, steps and command templates are not duplicated in JS.

## Review Focus

1. **A `printer.cfg` with commented-out options and the same option in other sections** (`#pid_kp`, `rotation_distance` under every stepper): a save must change only the live line in the named section. → Task 1 tests `test_ignores_commented_and_other_sections`.
2. **Klipper pushes a new value while the slider is being dragged** (another client, the slicer's `M220`): the thumb must stay under the finger and the row follow Klipper again after release. → Task 5 browser check `T5 push during drag`.
3. **The tab is closed in the middle of a wizard**: restarts must not be blocked forever and an open `PROBE_CALIBRATE` must be aborted. → Task 2 `test_wizard_flag_expires`, Task 4 `test_probe_timeout`.
4. **OctoPrint restarts between Save and the end of the print**: the queued restart must still happen. → Task 3 `test_state_survives_reload`.
5. **Float noise in saved values** (`0.1 + 0.2`, `7.0840000001`): the file must get `0.3`, `7.084`. → Task 2 `test_format_value`.

---

### Task 1: `cfgedit.py`: edit options in printer.cfg text

**Files:**
- Create: `kobra_ui/cfgedit.py`, `tests/test_cfgedit.py`, `tests/fixtures/printer.cfg` (copy of `~/kobra-printer/config/printer.cfg`)

**Interfaces:**
- Produces: `set_options(text: str, changes: dict[str, dict[str, str]]) -> str` (values already formatted strings); `unified_diff(old: str, new: str, name: str = "printer.cfg") -> str`. Both raise nothing else than `ValueError` with a user-readable message.

- [ ] **Step 1: Write the failing tests** (load the fixture as `CFG`)

```python
def test_replace_keeps_trailing_comment():
    out = set_options("[extruder]\npressure_advance: 0.04  # tuned\n", {"extruder": {"pressure_advance": "0.045"}})
    assert out == "[extruder]\npressure_advance: 0.045  # tuned\n"

def test_replace_equals_style():
    assert "max_accel = 8000\n" in set_options("[printer]\nmax_accel = 10000\n", {"printer": {"max_accel": "8000"}})

def test_add_missing_after_last_option():
    out = set_options(CFG, {"printer": {"square_corner_velocity": "6"}})
    assert "max_z_accel: 800\nsquare_corner_velocity: 6\n" in out

def test_ignores_commented_and_other_sections():
    out = set_options(CFG, {"extruder": {"rotation_distance": "7.176"}})
    assert out.count("rotation_distance: 40") == 2 and "rotation_distance: 8\n" in out
    assert "rotation_distance: 7.176\n" in out and "#pid_kp: 14.42" in out

def test_save_config_block_untouched():
    out = set_options(CFG, {"extruder": {"pressure_advance": "0.05"}})
    assert out[out.index("#*# <"):] == CFG[CFG.index("#*# <"):]

def test_refuses_option_in_save_config_block():
    with pytest.raises(ValueError, match="SAVE_CONFIG"):
        set_options(CFG, {"extruder": {"pid_kp": "20"}})

def test_refuses_missing_section():
    with pytest.raises(ValueError, match="heater_chamber"):
        set_options(CFG, {"heater_chamber": {"x": "1"}})

def test_idempotent():
    once = set_options(CFG, {"extruder": {"pressure_advance": "0.05"}})
    assert set_options(once, {"extruder": {"pressure_advance": "0.05"}}) == once

def test_unified_diff_names_file():
    d = unified_diff("a: 1\n", "a: 2\n")
    assert d.startswith("--- printer.cfg") and "-a: 1" in d and "+a: 2" in d
```

- [ ] **Step 2: Run** `cd ~/kobra-printer/octorpint-plugin && python -m pytest tests/test_cfgedit.py -q` → FAIL (`ModuleNotFoundError: cfgedit`).

- [ ] **Step 3: Implement** in `kobra_ui/cfgedit.py`. Line-based scan: a section header is `^\[([^\]]+)\]`; an option line is `^([A-Za-z0-9_]+)\s*[:=]` at column 0 (indented lines are continuations; `#`/`;` lines are comments). Stop scanning at the first line starting with `#*#`. Read the `#*#` block's `#*# [section]` / `#*# option = …` pairs to build the refusal set. Insert a missing option right after the section's last option line (or its continuation lines), before blank/comment lines. `unified_diff` wraps `difflib.unified_diff(..., fromfile=name, tofile=name, n=2)`.

- [ ] **Step 4: Run** the same command → all pass.

- [ ] **Step 5: Commit** `git add kobra_ui/cfgedit.py tests/test_cfgedit.py tests/fixtures/printer.cfg && git commit -m "cfgedit: set options in printer.cfg without touching SAVE_CONFIG"`

---

### Task 2: `tuning.py`: knobs, checks, restart decision, rotation distance

**Files:**
- Create: `kobra_ui/tuning.py`, `tests/test_tuning.py`

**Interfaces:**
- Produces:
  - `KNOBS: list[dict]` in spec-table order. Keys per knob: `key, label, cmd, min, max, steps, unit, live` (`[object, field]`), `scale` (live × scale = shown value; 100 for speed/flow, else 1), `index` (only `zoff`: 2 into `homing_origin`), `section`, `option`, `default` (config default when unset), `save` (`"file"|"probe"|None`).
    - `cmd` templates: `"M220 S{v}"`, `"M221 S{v}"`, `"SET_PRESSURE_ADVANCE ADVANCE={v}"`, `"SET_PRESSURE_ADVANCE SMOOTH_TIME={v}"`, `"SET_VELOCITY_LIMIT ACCEL={v}"`, `"SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY={v}"`, `"SET_GCODE_OFFSET Z_ADJUST={d}"` (UI appends ` MOVE=1` when `toolhead.homed_axes` contains `z`).
    - Ranges/steps/targets exactly as the spec table §1.1; defaults `square_corner_velocity` 5, `pressure_advance_smooth_time` 0.04; `zoff` default 0, `save: "probe"`.
  - `ROTATION = {"key": "rotation_distance", "section": "extruder", "option": "rotation_distance", "min": 1, "max": 50}` (accepted by save only with `wizard == "rotation"`).
  - `format_value(v: float) -> str`: rounded to 6 decimals, no trailing zeros, no exponent.
  - `check_changes(changes: dict, wizard: str | None = None) -> dict[str, dict[str, str]]`: validates `{key: value}`, returns `{section: {option: formatted}}` for `cfgedit.set_options`; `ValueError` naming the key for unknown, non-file (`speed`, `flow`, `zoff`), non-numeric, out of range, or empty input.
  - `wizard_active(until: float, now: float) -> bool`.
  - `restart_action(s: dict) -> str` with `s` keys `klippy, print_state, idle_state, wizard, probing, held, file_changed, pending, pending_ours`; returns `"none"|"save_config"|"restart"`.
  - `rotation_distance(old: float, remaining: float, marked: float = 120, requested: float = 100) -> float` (3 decimals); `ValueError` when `abs(actual - requested) > 20`.

- [ ] **Step 1: Write the failing tests**

```python
def test_format_value():
    assert format_value(0.1 + 0.2) == "0.3" and format_value(7.0840000001) == "7.084" and format_value(8000.0) == "8000"

def test_check_changes_maps_to_sections():
    assert check_changes({"pa": 0.045, "accel": 8000}) == {"extruder": {"pressure_advance": "0.045"}, "printer": {"max_accel": "8000"}}

@pytest.mark.parametrize("bad", [{"speed": 100}, {"zoff": 0.1}, {"pa": 1.5}, {"accel": "fast"}, {"nope": 1}, {}])
def test_check_changes_refuses(bad):
    with pytest.raises(ValueError):
        check_changes(bad)

def test_rotation_only_from_wizard():
    with pytest.raises(ValueError):
        check_changes({"rotation_distance": 7.176})
    assert check_changes({"rotation_distance": 7.176}, wizard="rotation") == {"extruder": {"rotation_distance": "7.176"}}

def test_rotation_distance():
    assert rotation_distance(7.084, 18.7) == 7.176
    with pytest.raises(ValueError):
        rotation_distance(7.084, 45)          # actual 75 mm

IDLE = dict(klippy="ready", print_state="standby", idle_state="Idle", wizard=False, probing=False,
            held=False, file_changed=False, pending=False, pending_ours=False)

@pytest.mark.parametrize("over,want", [
    ({}, "none"),
    ({"file_changed": True}, "restart"),
    ({"pending": True, "pending_ours": True}, "save_config"),
    ({"pending": True}, "none"),                                   # someone else's pending items: leave them
    ({"pending": True, "file_changed": True}, "save_config"),      # never drop pending items
    ({"file_changed": True, "print_state": "printing"}, "none"),
    ({"file_changed": True, "print_state": "paused"}, "none"),
    ({"file_changed": True, "idle_state": "Printing"}, "none"),
    ({"file_changed": True, "klippy": "startup"}, "none"),
    ({"file_changed": True, "wizard": True}, "none"),
    ({"file_changed": True, "probing": True}, "none"),
    ({"file_changed": True, "held": True}, "none"),
])
def test_restart_action(over, want):
    assert restart_action(dict(IDLE, **over)) == want

def test_wizard_flag_expires():
    assert wizard_active(1000, 999) and not wizard_active(1000, 1001)

def test_knobs_match_spec():
    k = {x["key"]: x for x in KNOBS}
    assert list(k) == ["speed", "flow", "pa", "pa_smooth", "accel", "scv", "zoff"]
    assert (k["accel"]["min"], k["accel"]["max"], k["accel"]["steps"]) == (100, 20000, [500, 1000])
    assert k["scv"]["default"] == 5 and k["pa_smooth"]["default"] == 0.04 and k["speed"]["save"] is None
```

- [ ] **Step 2: Run** `python -m pytest tests/test_tuning.py -q` → FAIL (import error).
- [ ] **Step 3: Implement** `kobra_ui/tuning.py` per the Interfaces block.
- [ ] **Step 4: Run** `python -m pytest -q` → all tests pass (old + new).
- [ ] **Step 5: Commit** `git commit -m "tuning: knob table, checks, restart decision, rotation distance"`

---

### Task 3: Plugin: subscription, tune state, `/tune/state`, `/tune/preview`, `/tune/save`

**Files:**
- Create: `kobra_ui/tune_state.py`, `tests/test_tune_state.py`, `tests/live_tune_api_check.py`
- Modify: `kobra_ui/__init__.py` (`SUBSCRIBE_OBJECTS`, `_run_script`, `config_save`, new routes, `on_after_startup`)

**Interfaces:**
- Consumes: `cfgedit.set_options`, `cfgedit.unified_diff`, `tuning.KNOBS`, `tuning.ROTATION`, `tuning.check_changes`.
- Produces:
  - `TuneState(folder: str)` in `tune_state.py`: attributes `file_changed: bool`, `pending_ours: bool`, `held: bool`, `wizard_until: float`, `saved: dict` (key → value saved to file, waiting for restart); `save()` writes `tune_state.json` atomically (tmp + `os.replace`); a missing or corrupt file loads defaults; `public() -> dict` returns `{file_changed, pending_ours, held, wizard, saved}` (`wizard` from `tuning.wizard_active`).
  - `KobraUiPlugin._klippy_script(script: str, timeout: float) -> (ok: bool, error: str | None)`: the socket logic extracted from `_run_script` (which now calls it with `RUN_TIMEOUT`). A socket closed after sending counts as `(True, None)` only when `script` is `RESTART` or `SAVE_CONFIG`.
  - `KobraUiPlugin._write_printer_cfg(new: str)`: history copy to `.kui_history/printer.cfg/<ts>.cfg` + atomic replace, extracted from `config_save` and reused there.
  - `KobraUiPlugin._push_tune(extra: dict | None = None)`: `send_plugin_message(..., {"tune": dict(state.public(), **extra)})`.
  - Routes (all JSON):
    - `GET /tune/state` (CONTROL) → `{knobs: KNOBS, rotation: ROTATION, state: public()}`
    - `GET /tune/preview?changes=<json>[&wizard=rotation]` (CONTROL) → `{diff: str}`; 400 `{error}` on `ValueError`.
    - `POST /tune/save {changes, wizard?}` (SETTINGS) → writes, sets `file_changed`, merges `saved`, pushes; `{saved: true, diff}`; 400 `{error}` on refusal; 409 `{error}` when Klipper reports `webhooks.state` ≠ ready ("Klipper is not ready…").
- `SUBSCRIBE_OBJECTS` additions exactly (rotation distance is not in Klipper's status; it is read from `configfile.settings`): `extruder: ["pressure_advance", "smooth_time", "temperature", "target"]`, `toolhead: ["homed_axes", "max_accel", "square_corner_velocity"]`, `gcode_move: ["homing_origin", "gcode_position", "speed_factor", "extrude_factor"]`, `configfile: ["settings", "save_config_pending", "save_config_pending_items"]`, `manual_probe: ["is_active", "z_position", "z_position_lower", "z_position_upper"]`, `heater_bed: ["temperature", "target"]`.

- [ ] **Step 1: Write the failing tests** in `tests/test_tune_state.py`

```python
def test_defaults_when_missing(tmp_path):
    s = TuneState(str(tmp_path))
    assert (s.file_changed, s.pending_ours, s.held, s.saved) == (False, False, False, {})

def test_state_survives_reload(tmp_path):
    s = TuneState(str(tmp_path)); s.file_changed = True; s.saved = {"pa": 0.045}; s.save()
    t = TuneState(str(tmp_path))
    assert t.file_changed and t.saved == {"pa": 0.045}

def test_corrupt_file_loads_defaults(tmp_path):
    (tmp_path / "tune_state.json").write_text("{nope")
    assert TuneState(str(tmp_path)).file_changed is False
```

- [ ] **Step 2: Run** `python -m pytest tests/test_tune_state.py -q` → FAIL.
- [ ] **Step 3: Implement** `tune_state.py`, then the `__init__.py` changes listed in Interfaces. `/tune/save` and `/tune/preview` read `CONFIG_DIR/printer.cfg`, run `check_changes` then `set_options`; when the result equals the file, `save` returns `{saved: false}` without touching history.
- [ ] **Step 4: Run** `python -m pytest -q` → all pass.
- [ ] **Step 5: Write `tests/live_tune_api_check.py`** (pattern of `tests/live_deck_api_check.py`; read-only against the deployed plugin): `GET /tune/state` has 7 knobs; `GET /tune/preview?changes={"pa":0.041}` returns a diff containing `+pressure_advance: 0.041`; `{"pid_kp":1}`, `{"speed":100}`, `{"pa":5}` return 400. It never calls `/tune/save`.
- [ ] **Step 6: Deploy and check**: bump to `2.9.0`, `~/kobra-printer/tools/deploy.sh`, run `python tests/live_tune_api_check.py` → all PASS; open the UI and confirm the Klipper push still arrives (no errors in `~/.octoprint/logs/octoprint.log` on the Cubie for `kobra_ui`).
- [ ] **Step 7: Commit** `git commit -m "Tune API: state, preview and save to printer.cfg with history"`

---

### Task 4: `RestartQueue` thread, `/tune/queue`, `/tune/wizard`

**Files:**
- Modify: `kobra_ui/__init__.py`, `kobra_ui/tuning.py` (add `probe_timed_out`), `tests/test_tuning.py`

**Interfaces:**
- Consumes: `tuning.restart_action`, `TuneState`, `KlippyWatcher.snapshot()` (`{"connected", "status"}`), `_klippy_script`, `_push_tune`.
- Produces:
  - `tuning.probe_timed_out(active_since: float | None, now: float, limit: float = 600) -> bool`.
  - `POST /tune/queue {action: "hold"|"release"|"now"}` (SETTINGS): `hold`/`release` set `held`; `now` clears `held` and runs one queue pass immediately, returning 409 `{error}` with the reason when `restart_action` (computed with `held=False`) is `none`.
  - `POST /tune/wizard {active: bool}` (CONTROL): `wizard_until = now + 600` or `0`.
  - `POST /tune/pending {}` (CONTROL): sets `pending_ours` (called by the UI after `Z_OFFSET_APPLY_PROBE`, Z offset `ACCEPT`, PID "Save").
  - Pushes: `{"tune": {...public(), "restarted": "save_config"|"restart"}}` on success, `{"tune": {...public(), "error": "<Klipper's text>"}}` on failure (flags kept).
- Queue pass (every 2 s, daemon thread `kobra_ui-restart`): build `s` from the snapshot (`webhooks.state`, `print_stats.state`, `idle_timeout.state`, `configfile.save_config_pending`, `manual_probe.is_active`) and the state; track when `manual_probe.is_active` became true and, on `probe_timed_out`, run `"ABORT\nTURN_OFF_HEATERS"` and push `{"tune": {..., "error": "Paper test left open for 10 minutes: probe aborted and heaters off"}}`; otherwise act on `restart_action`. On success clear `file_changed`, `pending_ours`, `saved`; `save()` either way.

- [ ] **Step 1: Write the failing test**

```python
def test_probe_timeout():
    assert not probe_timed_out(None, 5000) and not probe_timed_out(1000, 1599) and probe_timed_out(1000, 1600)
```

- [ ] **Step 2: Run** `python -m pytest tests/test_tuning.py -q` → FAIL.
- [ ] **Step 3: Implement** `probe_timed_out` and the thread/routes above. Start the thread in `on_after_startup` after the watcher.
- [ ] **Step 4: Run** `python -m pytest -q` → pass.
- [ ] **Step 5: Live check, harmless** (printer idle, nothing pending): extend `tests/live_tune_api_check.py` with `POST /tune/queue {"action":"now"}` → 409 with a reason (nothing to do), `hold` then `release` → 200 and `GET /tune/state` reflects `held`. Deploy `2.9.1`, run it → all PASS.
- [ ] **Step 6: Commit** `git commit -m "Restart queue: SAVE_CONFIG or RESTART once idle, hold, wizard flag, probe timeout"`

---

### Task 5: Tune view: sliders, live commands, Printer-screen card

**Files:**
- Create: `kobra_ui/static/js/kobra_tune.js`
- Modify: `kobra_ui/__init__.py` (`get_assets` js: `["js/kobra_deck.js", "js/kobra_tune.js", "js/kobra_ui.js"]`), `kobra_ui/static/js/kobra_ui.js`, `kobra_ui/templates/kobra_ui_app.jinja2`, `kobra_ui/static/css/kobra_ui.css`
- Test: `~/kobra-printer/tools/shot/tune.js`

**Interfaces:**
- Consumes: `GET /tune/state`; `self.kstat()`, `self.applyKlipper`, `self.klipperReady`, `self.isPrinting`, `self.isPaused`, `self.toast`, `self.confirm`, `self.go`.
- Produces (on the view model, used by Tasks 6–10):
  - `self.gcode(cmd: string, after?: (ok: boolean) => void)` — `kobra_ui.js` change: pass `after` to `self.runFeedback`; on the OctoPrint fallback call `after(true)`.
  - `self.tuneKnobs: ko.observableArray<Row>`; `Row = {key, label, cmd, min, max, steps, unit, value: ko.observable(number), config: ko.pureComputed(number), changed: ko.pureComputed(bool), dragging: ko.observable(bool), send(v: number), step(d: number)}`.
  - `self.tuneState: ko.observable({file_changed, pending_ours, held, wizard, saved})`, updated from `/tune/state` and every `{"tune": …}` push.
  - `self.tuneBlock: ko.pureComputed(string)` — `""` or the reason sliders are disabled ("Klipper is <state>").
- `window.KobraTune(self, h)`, called from `kobra_ui.js` next to `KobraDeck` with the same `h`.
- Routing: add `"tune"` to `ROUTES`, the document title map (`tune: "Tune"`), and a rail link `?kui=tune` (`fa-solid fa-sliders`, "Tune") after Macros.
- Row behaviour: `value` follows Klipper (`live` object/field × `scale`, `index` for `zoff`) except while `dragging()`; release or step press clamps to `[min, max]`, builds the command from `cmd` (`{v}` = value, `{d}` = value − current for `zoff`, rounded to 3 decimals; ` MOVE=1` when homed in z) and calls `self.gcode(cmd, after)`; `after(false)` snaps `value` back to Klipper's value. `config` = `configfile.settings[section][option]` or `default`; for `speed`/`flow` it is 100, for `zoff` 0. `changed` when `|value − config| > step/2` of the smallest step.
- Markup: Tune view = sliders card (left) + wizards card placeholder (right) like the visual reference; row = label + command name, track with config tick, `−`/`+` buttons for each step, live value. Printer screen: a "Tune" card visible while printing or paused with rows `speed`, `flow`, `zoff` and a "More" link to `?kui=tune`.

- [ ] **Step 1: Write the safety net and failing browser checks in `tools/shot/tune.js`**: copy `open()` from `deck.js`, widen the intercepted URLs to `/\/api\/|\/plugin\/kobra_ui\/(config|tune)\//`, let `GET`s through, record and fake every non-GET (`/tune/save` → `{saved: true, diff: ""}`, others `{}`); only `RESPOND` runs reach the printer. Checks:
  - `T5 rail` — `?kui=tune` shows 7 rows with labels from the spec table.
  - `T5 release only` — dispatch pointerdown on the `pa` track, 5 pointermoves, pointerup: exactly one blocked `run` with `SET_PRESSURE_ADVANCE ADVANCE=`.
  - `T5 step` — pressing `+1000` on accel blocks `SET_VELOCITY_LIMIT ACCEL=<config+1000>`.
  - `T5 zoff delta` — with simulated `homing_origin [0,0,0.05]`, pressing `+0.01` sends `SET_GCODE_OFFSET Z_ADJUST=0.01` (plus ` MOVE=1` when simulated `homed_axes: "xyz"`).
  - `T5 orange` — simulated `extruder.pressure_advance` ≠ config makes the `pa` row `.is-changed`.
  - `T5 push during drag` — during a drag, `applyKlipper` with a new `pressure_advance` leaves the thumb in place; after pointerup the next push moves it.
  - `T5 snap back` — a forced run failure (`FORCE_RUN_FAIL`) returns the row to Klipper's value.
  - `T5 printer card` — `flags({operational: true, printing: true})` shows the Printer-screen Tune card with 3 rows; hidden when idle.
  - `T5 not ready` — `applyKlipper({delta:{webhooks:{state:"shutdown"}}})` disables the rows and shows the reason.
  - plus deck.js's `no page errors` and `safety net: nothing physical was attempted`.
- [ ] **Step 2: Run** `cd ~/kobra-printer/tools/shot && node tune.js` → the T5 checks FAIL (no Tune view).
- [ ] **Step 3: Implement** the Interfaces above. Deploy `2.9.2`.
- [ ] **Step 4: Run** `node tune.js` → all PASS; `node deck.js` → still all PASS (the `gcode` signature change).
- [ ] **Step 5: Screenshot** desktop 1600×1000 and phone 390×844 (`?kui=tune`) and compare with the reference's "2 · Live tuning + wizards" screen; fix layout gaps.
- [ ] **Step 6: Commit** `git commit -m "Tune view: live sliders and Printer-screen tune card"`

---

### Task 6: Save to config, Revert, restart chip

**Files:**
- Modify: `kobra_ui/static/js/kobra_tune.js`, template, CSS; `tools/shot/tune.js`

**Interfaces:**
- Consumes: Task 5 rows, `/tune/preview`, `/tune/save`, `/tune/queue`, `{"tune"}` pushes.
- Produces: `self.tuneSaveable: ko.pureComputed(Row[])` (changed rows whose knob has `save` = `"file"` or `"probe"`); `self.tuneRevert()`; `self.tuneSaveOpen()`; `self.tuneChip: ko.pureComputed({text, canNow, canHold} | null)`.
- Behaviour:
  - "Revert all to config": confirm, then one `self.gcode` with each changed row's command at its config value (speed/flow → 100, zoff → `Z_ADJUST=-current`).
  - "Save to config…": `GET /tune/preview` with file-target rows → confirm dialog showing the diff (monospace, `+`/`−` coloured) and, when `zoff` is among them, the line "Z offset: Klipper applies it to the probe (Z_OFFSET_APPLY_PROBE)". Confirm → `POST /tune/save` (if any file rows) then, for `zoff`, `self.gcode("Z_OFFSET_APPLY_PROBE", ok => ok && POST /tune/pending)`. Saved rows flash once (400 ms). Errors toast the server's `error`.
  - Chip, sliding in 200 ms, when `file_changed || pending_ours`: text "Changes waiting for a restart" + the saved keys; "Hold"/"Release" (`/tune/queue`) while waiting, "Restart now" only when `canMachine()` (idle). `{"tune": {restarted}}` → toast "Klipper restarted with the new settings"; `{"tune": {error}}` → bad toast.
  - A row whose key is in `state.saved` shows the saved value as a second, hollow tick until the restart clears it.

- [ ] **Step 1: Add failing checks to `tune.js`**: `T6 revert` (one blocked run containing all changed rows' commands); `T6 diff dialog` (simulated `pa` change → dialog contains `+pressure_advance:`; Cancel sends nothing); `T6 save posts` (confirm → one blocked `/tune/save` with `{"changes":{"pa":…}}`; `zoff` change also blocks `Z_OFFSET_APPLY_PROBE`); `T6 chip hidden mid-print` (simulated `tune` push with `file_changed`, `flags printing` → chip has no "Restart now"); `T6 chip idle` (idle → "Restart now" present; click → blocked `/tune/queue {"action":"now"}`); `T6 motion` (chip animation duration 200 ms, flash 400 ms; with `reducedMotion: "reduce"` both ≤ 80 ms).
- [ ] **Step 2: Run** `node tune.js` → T6 FAIL.
- [ ] **Step 3: Implement.** Deploy `2.9.3`.
- [ ] **Step 4: Run** `node tune.js` → all PASS.
- [ ] **Step 5: Commit** `git commit -m "Tune: save to config with diff, revert, restart chip"`

---

### Task 7: Wizard frame and Z offset paper test

**Files:**
- Create: `kobra_ui/static/js/kobra_wizards.js`
- Modify: template (wizards card + full-width step card), CSS, `kobra_ui.js` (call `window.KobraWizards(self, h)` after `KobraTune`), `__init__.py` (`get_assets` js: add `"js/kobra_wizards.js"` before `"js/kobra_ui.js"`); `tools/shot/tune.js`

**Interfaces:**
- Consumes: `self.gcode(cmd, after)`, `self.kstat()`, `self.toolActual/toolTarget/bedActual/bedTarget`, `self.canMachine`, `self.confirm`, `/tune/wizard`, `/tune/pending`.
- Produces:
  - `self.wiz: ko.observable({id, step, data} | null)`; `self.wizStart(id)`, `self.wizNext()`, `self.wizCancel()`; `id ∈ {"zoffset", "pid", "rotation"}`.
  - Frame contract per wizard: `{title, steps: [{key, title, text, physical?: string, run?(data, done), ready?(data) → bool}], cleanup: string}`. A step with `physical` is behind `self.confirm(title, physical, …)`; `cleanup` is the G-code Cancel sends (Z: `"ABORT\nTURN_OFF_HEATERS"` while `manual_probe.is_active`, else `"TURN_OFF_HEATERS"`).
  - Persistence: `sessionStorage["kobra_ui.wizard"] = {id, step, data}`; on load, a stored wizard shows "Continue" / "Abort and cool down" (the latter sends `cleanup`).
  - While a wizard is open: `POST /tune/wizard {active:true}` on start and every 60 s; `{active:false}` on finish/cancel. Wizards refuse to start (reason shown) unless `self.canMachine()`.
  - Steps slide horizontally 220 ms.
- Z offset steps (values from the spec §2.1): heat — `M140 S<save_variables.variables.mesh_bed_temp || 60>` and `M104 S<configfile.settings["gcode_macro _printer_settings"].variable_probe_nozzle_temp || 150>`, ready when both are within 2 °C; home+probe — `G28` then `PROBE_CALIBRATE`, ready when `manual_probe.is_active`; paper — nudge pad `−0.1 / −0.025 / +0.025 / +0.1` → `TESTZ Z=<d>`, reading `manual_probe.z_position` counting to its new value in 180 ms, nozzle/paper picture (inline SVG); "Feels right" → `ACCEPT`, then `POST /tune/pending`, then `TURN_OFF_HEATERS`, done step says "Saved after the next restart (the chip shows when)".

- [ ] **Step 1: Add failing checks**: `T7 blocked mid-print` (simulated printing → Start disabled with reason); `T7 confirm gates heat` (Start → confirm dialog text mentions heating; Cancel sends nothing); `T7 steps` (confirm → blocked `M140 S60`/`M104 S150`; simulated temps reach targets → step 2; confirm → blocked `G28` + `PROBE_CALIBRATE`; simulated `manual_probe.is_active` → nudge `−0.025` blocks `TESTZ Z=-0.025`; Feels right → blocked `ACCEPT`, `/tune/pending`, `TURN_OFF_HEATERS`); `T7 cancel` (cancel during paper step blocks `ABORT` + `TURN_OFF_HEATERS` and `/tune/wizard {"active":false}`); `T7 reload` (reload mid-wizard → Continue/Abort offered); `T7 slide` (220 ms; reduced ≤ 80 ms).
- [ ] **Step 2: Run** `node tune.js` → T7 FAIL.
- [ ] **Step 3: Implement.** Deploy `2.9.4`.
- [ ] **Step 4: Run** `node tune.js` → all PASS.
- [ ] **Step 5: Commit** `git commit -m "Wizards: frame with confirms and resume; Z offset paper test"`

---

### Task 8: PID wizard with live graph

**Files:**
- Modify: `kobra_ui/static/js/kobra_wizards.js`, template, CSS; `tools/shot/tune.js`

**Interfaces:**
- Consumes: Task 7 frame; `self.fromCurrentData` (wrap it, as deck.js tests do, to record `{t, actual, target}` for the chosen heater while the PID step runs, from `data.temps`); `configfile.settings[heater].pid_kp|pid_ki|pid_kd`; `configfile.save_config_pending_items[heater]`; the existing `estop` API command.
- Steps: choose heater (`extruder` → `PID_HOTEND TEMP=<t>`, default 220; `heater_bed` → `PID_BED TEMP=<t>`, default 60; target range 40–280 hotend, 40–100 bed) → confirm ("Heats the hotend to 220 °C and cycles it for a few minutes; the part fan runs at full speed") → run with `self.gcode(cmd, after)`; chart: SVG polyline of actual + dashed target, x = seconds since start, appended as data arrives → on `after(true)`: table old vs new Kp/Ki/Kd → "Save" = `POST /tune/pending` then finish; "Discard" = confirm "Restart Klipper to drop the new values?" → `RESTART` via `self.gcode`; declining keeps them pending and closes the wizard.
- While the PID command runs, Cancel is "Emergency stop…" (confirm → `OctoPrint.simpleApiCommand(PLUGIN, "estop")`).

- [ ] **Step 1: Add failing checks**: `T8 command` (bed, 65 → blocked `PID_BED TEMP=65`; 120 refused inline); `T8 graph` (feed 20 simulated `fromCurrentData` samples → polyline has 20 points); `T8 result` (simulated `save_config_pending_items.heater_bed` + run completion → table shows old 59.499 / new value); `T8 save` (blocked `/tune/pending`); `T8 discard` (confirm → blocked `RESTART`); `T8 cancel is estop` (Cancel while running shows the emergency-stop confirm; dismissing sends nothing).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement**, deploy `2.9.5`. **Step 4: Run** `node tune.js` → all PASS.
- [ ] **Step 5: Commit** `git commit -m "PID wizard with live temperature graph and old/new values"`

---

### Task 9: Rotation distance wizard

**Files:**
- Modify: `kobra_ui/static/js/kobra_wizards.js`, template, CSS; `tools/shot/tune.js`

**Interfaces:**
- Consumes: Task 7 frame; `configfile.settings.extruder.rotation_distance` (old); `configfile.settings["gcode_macro _printer_settings"].variable_filament_temp` (else 220); `/tune/preview` and `/tune/save` with `wizard: "rotation"` and `changes: {rotation_distance: new}`.
- Steps: heat (`M104 S<temp>`; next enabled only when nozzle within 5 °C of target) → "Mark the filament 120 mm above the extruder inlet" → confirm ("Extrudes 100 mm at 1 mm/s, about 2 minutes") → `M83\nG1 E100 F60` (re-checks temperature first) → input remaining length r (number, 0–120) → shows actual = 120 − r, old, new = old × actual / 100 (3 decimals, same maths as `tuning.rotation_distance`); |actual − 100| > 20 refuses with "Measured <a> mm instead of 100; re-mark and run again" → "Save" = diff confirm then `/tune/save` → restart chip; then `TURN_OFF_HEATERS`.

- [ ] **Step 1: Add failing checks**: `T9 cold refuses` (simulated nozzle 150 with target 210 → Extrude disabled); `T9 extrude` (simulated 208 → confirm → blocked `M83` + `G1 E100 F60`); `T9 maths` (r = 18.7, old 7.084 → shows 7.176; save blocks `/tune/save` with `{"changes":{"rotation_distance":7.176},"wizard":"rotation"}`); `T9 refuse` (r = 45 → refusal text, Save disabled).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement**, deploy `2.9.6`. **Step 4: Run** `node tune.js` → all PASS.
- [ ] **Step 5: Commit** `git commit -m "Rotation distance wizard"`

---

### Task 10: Final verification, ledger, on-printer runs

**Files:**
- Modify: `docs/ledger.md` (new section "Live tuning (2026-10-21, branch live-tuning)" in the existing table style), `README.md` if it lists views

- [ ] **Step 1:** `python -m pytest -q` → all pass; `node tune.js`, `node deck.js`, `node verify.js` → all PASS, `nothing physical was attempted`.
- [ ] **Step 2:** Phone layout check at 390×844 for `?kui=tune`, an open wizard and the Printer card (no horizontal scroll, `document.documentElement.scrollWidth <= 390`).
- [ ] **Step 3: With the user, on the printer** (ask first, printer idle): one Z offset paper test end to end (accept or abort is their call), and one PID run (save optional). Confirm the restart chip, the automatic `SAVE_CONFIG` once idle, and the new values in `printer.cfg`'s `#*#` block.
- [ ] **Step 4:** Update `docs/ledger.md` with each item and its verified status; commit `git commit -m "Ledger: live tuning"`; push the branch only when the user asks.
