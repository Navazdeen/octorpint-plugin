# Rules and phone notifications — design

Date: 2026-10-22. Status: approved in brainstorming (sections 1–5), awaiting spec review.
Project #3 (charts, history, rules), first part: **rules**. Charts and history get their own specs later.
Branch `rules`, worktree `~/kobra-printer/octorpint-plugin-rules`, from `pcb-plotter` 027c85f (the deployed 3.0.18; branching from `live-tuning` would remove the plotter from the printer on the first deploy).

## Goal

Rules that run on the Cubie inside the Kobra UI plugin, with no browser open: "When *trigger* and *conditions* → *actions*", where actions notify the user's phone through ntfy (optionally with a webcam snapshot), run a chosen macro, or turn heaters off. Rules never move the printer and never start or resume prints.

Success: the user subscribes to their ntfy topic on the phone, switches on "Print finished → notify", and the notification arrives at the end of the next real print; the five starter rules cover the user's examples.

## 1. Rule model

Stored as JSON in `<plugin data>/rules.json` (atomic write, schema version 1):

```json
{"version": 1, "rules": [{
  "id": "r-…", "name": "Print finished", "enabled": false, "starter": true,
  "trigger": {"type": "print_done", "result": "complete", "kind": "print"},
  "conditions": [{"type": "file_contains", "text": "petg"}],
  "actions": [{"type": "notify", "title": "…", "message": "…", "priority": "normal", "snapshot": false}],
  "cooldown_min": 0, "heat_ok": false,
  "last": {"at": 0, "result": ""}
}]}
```

**Triggers** (one per rule):

| type | fires when | settings |
|---|---|---|
| `print_started` | `print_stats.state` → `printing` with a new filename | `kind`: `print` / `plot` / `any` |
| `print_done` | `print_stats.state` → `complete` / `error` / `cancelled` | `result`: one of those or `any`; `kind`; carries `print_stats.message` as `{reason}` |
| `paused` | `pause_resume.is_paused` → true | carries `gcode_macro PAUSE.reason` (runout / m600 / user) |
| `layer` | `print_stats.info.current_layer` reaches N | `layer` (default 2) |
| `klipper_down` | `webhooks.state` → `shutdown` or `error` | carries `webhooks.state_message` |
| `idle` | not printing/paused for N minutes | `minutes` (1–240) |
| `temp` | nozzle or bed crosses X °C | `heater`: `extruder`/`heater_bed`, `dir`: `above`/`below`, `value` (0–300) |

"Plot" = filename starts with `plot/` (plotter Decision 5).

**Conditions** (0–3, all must hold at fire time): `file_contains` (case-insensitive, 1–40 chars); `temp` (heater, above/below, value); `pen` (`mounted` / `off`, from `save_variables.variables.plot_pen`).

**Actions** (1–3, run in order):
- `notify`: `title` (≤ 80), `message` (≤ 500) with placeholders `{file} {progress} {reason} {layer} {nozzle} {bed} {duration} {printer}`; `priority` low/normal/high; `snapshot` bool.
- `macro`: `name` (from the plugin's macro list) + `params` (string, `KEY=VALUE` tokens only, ≤ 200 chars, no newlines or `;`).
- `heaters_off`: `TURN_OFF_HEATERS`.

**Firing**: once per edge — print/layer/done rules once per print (keyed by rule id + print key = filename + start time); idle and temp rules re-arm only after their condition clears. Optional `cooldown_min` (0–1440) suppresses re-fires within N minutes.

**Starter rules** (installed once, disabled, `starter: true`):
1. Print finished (`print_done`, complete, print) → `macro COOLDOWN` + notify "Print finished: {file} in {duration}".
2. Idle 10 min + condition nozzle > 50 °C → `macro COOLDOWN`.
3. Layer 2 started → notify "First layer done: {file}" with snapshot.
4. Klipper shut down → notify high "Klipper {reason}".
5. Print started + file contains "petg" → `macro SET_PRESSURE_ADVANCE` with `ADVANCE=` empty; cannot be enabled until the value is filled in (400 "Fill in ADVANCE first").

## 2. Engine and safety

- `kobra_ui/rules.py`: `RuleEngine` (pure, no OctoPrint imports) fed by the plugin with every Klipper status snapshot it already receives plus OctoPrint events (`PrintStarted`, `Connected`, `Disconnected`); diffs against the previous snapshot to detect edges. A 30 s tick drives idle rules. A Klipper reconnect re-seeds the previous snapshot without firing.
- Fired actions go to one worker thread (queue, max 50 pending); the engine never blocks the status callback. Each rule's `last` records time and result ("sent", "ran COOLDOWN", "skipped: plot running", "failed: ntfy answered 429", "rate limited").
- **Blocked** (refused on save with 400 and the reason, and checked again at run time): any macro or command named `G0 G1 G2 G3 G28 G29 M24 RESUME PRINT_START START_PRINT SDCARD_PRINT_FILE PLOT_PEN FIRMWARE_RESTART RESTART SAVE_CONFIG BED_MESH_CALIBRATE PROBE PROBE_ACCURACY PROBE_CALIBRATE PID_CALIBRATE Z_ENDSTOP_HIT`, any `_PLOT_*`, any name starting with `_`, and any macro whose `gcode:` body (as parsed by `kobra_ui/macros.py`) calls a blocked command or another macro that does (checked transitively, so e.g. `CLEAN_NOZZLE` and `PARK` are blocked, `COOLDOWN` is not).
- **Heating** (`M104 M109 M140 M190 SET_HEATER_TEMPERATURE` and macros the deck tags "heats") is allowed only when the rule has `heat_ok: true`, set by an explicit confirm in the editor; otherwise refused on save. The pen guard still refuses heating while the pen is mounted.
- While a plot is running, `macro` actions are skipped (logged); `notify` and `heaters_off` still run.
- Global rate limit: 20 notifications per rolling hour; extras dropped and recorded "rate limited".
- Routes under `/plugin/kobra_ui/rules`: `GET /rules` (CONTROL), `POST /rules` (create/update, SETTINGS), `DELETE /rules/<id>` (SETTINGS), `POST /rules/<id>/test` (SETTINGS; body `{run_macros: bool}`), `GET/POST /rules/notify` (ntfy settings, SETTINGS), `POST /rules/notify/test` (SETTINGS). Errors are plain sentences that say what to do.

## 3. ntfy and snapshot

- Settings: `server` (default `https://ntfy.sh`, http/https only), `topic` (generated `kobra-` + 20 random `[a-z0-9]`; "New topic" regenerates; `[A-Za-z0-9_-]{1,64}`), optional `token`, `click_url` (default the Kobra UI's Tailscale URL, editable). Stored in plugin settings, excluded from `GET` responses except to SETTINGS, never logged. The editor shows a QR code and copy button for `server/topic`.
- Text: `POST {server}/{topic}`, body = message, headers `Title`, `Priority` (low 2, normal 3, high 5), `Tags` (`white_check_mark` done, `warning` failed/paused, `rotating_light` Klipper down, `printer` otherwise), `Click`, `Authorization: Bearer` when a token is set. 10 s timeout.
- With snapshot: `PUT {server}/{topic}`, body = JPEG, `Filename: snapshot.jpg`, text in the `Message` header. Snapshot from `http://127.0.0.1:8080/?action=snapshot`, 5 s timeout, ≤ 2 MB; on failure the text is sent alone with " (no snapshot)".
- Header values: control characters and newlines stripped, non-Latin-1 text RFC 2047-encoded (ntfy accepts UTF-8 in `Message` via that encoding). Unknown placeholders stay literal.

## 4. Insight tab — Rules screen

- New rail item **Insight** (`fa-chart-line`, `.im-nudge`) after Plot; route `insight`; holds **Rules** now (Charts/History sub-tabs later).
- Top: ntfy card (server, topic with QR and copy, token, click URL, Send test with inline result); folds to "Sending to kobra-…" once a test succeeded.
- Left: rule list — "New rule" tile first, then cards: switch, name, one-line summary ("When a print finishes → COOLDOWN, notify me"), last fired + result, warning chip on failure, "Starter" tag.
- Right: editor as a sentence of chips: **When** (trigger + inline settings) **and** (up to 3 conditions) **do** (up to 3 action cards). Macro picker lists the deck's macros minus blocked ones; heating macros show the confirm. Footer: Save, Test (notify for real, macros only with "also run the macro"), Duplicate, Delete (confirm).
- Phone/tablet: list full width; editor opens over it with Back.
- Style: the app's data-terminal look, orange accent, Font Awesome only (never glyphs), Task 1 motion roles (`.im-live` on rules fired in the last 10 min, `.im-warn` on failures, `.im-pop` on save), no page scroll at ≥ 1366×768, sentence-case copy. CSS under `#kui`, no Bootstrap 2 class names.
- A clickable reference mockup (private artifact, saved to `docs/superpowers/specs/assets/2026-10-22-rules-reference.html`) is approved before planning; the product matches it at 1600×900, 1366×768, 900×1100, 390×844.

## 5. Testing

- pytest (no OctoPrint, no printer): engine timelines (each trigger's edge, once-per-print, re-arm, idle tick, reconnect without spurious fires), conditions, every blocked name on save and at run time, heating confirm, macro skip during a plot, rate limit, route permissions, ntfy sender against a fake HTTP server (headers sanitised, priority/tag map, PUT with snapshot, timeouts, snapshot failure still sends text, token absent from logs), storage (atomic write, invalid rule 400, starters installed once).
- Browser `tools/shot/rules.js` (+ `tests/live_rules.js`) behind the safety net (every non-GET faked except `run` with `RESPOND `; rule saves faked): list, editor, conditions/actions add/remove, starters, blocked macros absent, heating confirm, layouts at four sizes, Font Awesome only, motion roles.
- `tests/live_rules_check.py` (from `~/kobra-printer/tools/`): one real ntfy send with snapshot to a throwaway random topic, confirmed by reading the topic's JSON back; never runs a macro; nothing moves or heats.
- With the user: subscribe on the phone, enable "Print finished → notify", confirm on the next real print.

## Out of scope

Charts, print history, Telegram, inbound commands, rules that move the printer or start prints, per-rule quiet hours.

## Constraints carried over

Plugin version continues from 3.0.18 and bumps on every deploy; deploy with `KUI_SRC=<this worktree>/kobra_ui ~/kobra-printer/tools/deploy.sh` (no other flags; refuses while printing). Never move, heat, home or plot the printer in tests. `tools/testprint.py` is never run with an argument (it prints that file). Icons Font Awesome only. Commits end with the session's Co-Authored-By / Claude-Session lines.
