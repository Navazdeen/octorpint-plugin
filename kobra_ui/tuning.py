"""Live-tuning knobs, save checks and the restart decision.

Pure functions only (no OctoPrint, no I/O). KNOBS is sent to the browser as
JSON, so it holds lists and plain numbers only.
"""

import math
import re

KNOBS = [
    {"key": "speed", "label": "Speed", "cmd": "M220 S{v}", "min": 10, "max": 300, "steps": [5, 10],
     "unit": "%", "live": ["gcode_move", "speed_factor"], "scale": 100, "index": None,
     "section": None, "option": None, "default": 100, "save": None},
    {"key": "flow", "label": "Flow", "cmd": "M221 S{v}", "min": 50, "max": 150, "steps": [1, 2],
     "unit": "%", "live": ["gcode_move", "extrude_factor"], "scale": 100, "index": None,
     "section": None, "option": None, "default": 100, "save": None},
    {"key": "pa", "label": "Pressure advance", "cmd": "SET_PRESSURE_ADVANCE ADVANCE={v}",
     "min": 0, "max": 1, "steps": [0.001, 0.005], "unit": "",
     "live": ["extruder", "pressure_advance"], "scale": 1, "index": None,
     "section": "extruder", "option": "pressure_advance", "default": None, "save": "file"},
    {"key": "pa_smooth", "label": "Smooth time", "cmd": "SET_PRESSURE_ADVANCE SMOOTH_TIME={v}",
     "min": 0, "max": 0.2, "steps": [0.005], "unit": "s",
     "live": ["extruder", "smooth_time"], "scale": 1, "index": None,
     "section": "extruder", "option": "pressure_advance_smooth_time", "default": 0.04, "save": "file"},
    {"key": "accel", "label": "Acceleration", "cmd": "SET_VELOCITY_LIMIT ACCEL={v}",
     "min": 100, "max": 20000, "steps": [500, 1000], "unit": "mm/s²",
     "live": ["toolhead", "max_accel"], "scale": 1, "index": None,
     "section": "printer", "option": "max_accel", "default": None, "save": "file"},
    {"key": "scv", "label": "Square corner velocity",
     "cmd": "SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY={v}",
     "min": 1, "max": 20, "steps": [0.5, 1], "unit": "mm/s",
     "live": ["toolhead", "square_corner_velocity"], "scale": 1, "index": None,
     "section": "printer", "option": "square_corner_velocity", "default": 5, "save": "file"},
    {"key": "zoff", "label": "Z offset (babystep)", "cmd": "SET_GCODE_OFFSET Z_ADJUST={d}",
     "min": -2, "max": 2, "steps": [0.01, 0.05], "unit": "mm",
     "live": ["gcode_move", "homing_origin"], "scale": 1, "index": 2,
     "section": None, "option": None, "default": 0, "save": "probe"},
]

ROTATION = {"key": "rotation_distance", "section": "extruder", "option": "rotation_distance",
            "min": 1, "max": 50}


def format_value(v):
    """Round to 6 decimals, no trailing zeros, no exponent."""
    s = f"{round(float(v), 6):.6f}".rstrip("0").rstrip(".")
    return "0" if s in ("", "-0") else s


def check_changes(changes, wizard=None):
    """Validate {key: value}; return {section: {option: text}} for cfgedit.set_options."""
    if not changes:
        raise ValueError("no changes given")
    by_key = {k["key"]: k for k in KNOBS}
    out = {}
    for key, raw in changes.items():
        if key == ROTATION["key"]:
            if wizard != "rotation":
                raise ValueError(f"{key}: only saved from the rotation wizard")
            knob = ROTATION
        elif key in by_key:
            knob = by_key[key]
            if knob["save"] != "file":
                raise ValueError(f"{key}: not saved to the config file")
        else:
            raise ValueError(f"{key}: unknown setting")
        if isinstance(raw, bool):
            raise ValueError(f"{key}: not a number")
        try:
            v = float(raw)
        except (TypeError, ValueError):
            raise ValueError(f"{key}: not a number") from None
        if not math.isfinite(v) or not knob["min"] <= v <= knob["max"]:
            raise ValueError(f"{key}: must be between {knob['min']} and {knob['max']}")
        out.setdefault(knob["section"], {})[knob["option"]] = format_value(v)
    return out


WIZARD_TTL = 600  # a wizard's flag lapses this long after its last heartbeat
WIZARD_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")


def wizard_active(tokens, now):
    """True while any wizard's flag is unexpired. `tokens` is {token: until}; a plain number is one `until`."""
    if isinstance(tokens, dict):
        return any(now <= until for until in tokens.values())
    return now <= tokens


def wizard_conflict(tokens, token, now):
    """True when another wizard's flag is active and `token` is not an active one: a calibration is open on another screen.

    The same token (its heartbeats, or the tab reloading mid-run) is never a conflict."""
    live = {t for t, until in tokens.items() if now <= until}
    return bool(live) and token not in live


def wizard_token_ok(token):
    return isinstance(token, str) and bool(WIZARD_TOKEN_RE.match(token))


def wizard_set(tokens, token, active, now, ttl=WIZARD_TTL):
    """Turn one wizard's flag on (refresh) or off. Returns (new tokens dict, newly_active).

    Expired tokens are pruned. newly_active is True only when this token was not already active,
    so the 60 s heartbeats don't count as a new wizard. Clearing a token leaves the others alone."""
    out = {t: u for t, u in tokens.items() if now <= u}
    newly = bool(active) and token not in out
    if active:
        out[token] = now + ttl
    else:
        out.pop(token, None)
    return out, newly


HOLD_TTL_MAX = 600  # s: the longest lease a client hold may take


def queue_held(manual, lease_until, now):
    """The queue waits while the user's manual Hold is on or a client's lease has not run out."""
    return bool(manual) or (lease_until is not None and now < lease_until)


def hold_update(manual, lease_until, action, ttl, now):
    """(manual, lease_until) after a /tune/queue request.

    hold without ttl: the chip's manual Hold (no end). hold with ttl: a lease until now + ttl (never shortened, never
    touches the manual Hold). release: the manual Hold only. release_lease: the lease only. ValueError for a bad ttl."""
    if action == "hold" and ttl is not None:
        if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not 0 < ttl <= HOLD_TTL_MAX:
            raise ValueError("ttl: 1-%d seconds" % HOLD_TTL_MAX)
        return manual, max(lease_until or 0, now + ttl)
    if action == "hold":
        return True, lease_until
    if action == "release":
        return False, lease_until
    if action == "release_lease":
        return manual, None
    raise ValueError("unknown hold action")


def restart_action(s):
    """'none' | 'save_config' | 'restart' for the background queue."""
    if (s["klippy"] != "ready" or s["print_state"] in ("printing", "paused")
            or s["idle_state"] == "Printing" or s.get("paused") or s.get("octoprint_busy")
            or s["wizard"] or s["probing"] or s["held"]):
        return "none"
    if s["pending"]:
        # SAVE_CONFIG keeps foreign pending items; RESTART would drop them.
        return "save_config" if (s["pending_ours"] or s["file_changed"]) else "none"
    return "restart" if s["file_changed"] else "none"


PENDING_GRACE = 10  # s after a /tune/pending during which Klipper's status may not show the pending items yet


def stale_flags(s, now, last_pending_at, last_save_at, klippy_started):
    """(clear_pending_ours, clear_file_changed): flags that outlived what they stood for.

    A restart from elsewhere (PID Discard, FIRMWARE_RESTART, a power cycle) consumes what the Tune view caused
    without the queue noticing. `s` is queue_state(); times are epoch seconds (None = unknown).
    - pending_ours: Klipper is ready, holds nothing for SAVE_CONFIG, and no /tune/pending came in the last
      PENDING_GRACE seconds -> what we marked was saved or dropped already.
    - file_changed: Klipper is ready and started after the last tune save -> it has loaded the file."""
    ready = s["klippy"] == "ready"
    clear_pending = bool(s["pending_ours"] and ready and not s["pending"]
                         and now - (last_pending_at or 0) > PENDING_GRACE)
    clear_file = bool(s["file_changed"] and ready and klippy_started is not None and last_save_at is not None
                      and klippy_started > last_save_at)
    return clear_pending, clear_file


def rotation_distance(old, remaining, marked=120, requested=100):
    """New rotation_distance from the filament left after a `requested` mm extrusion."""
    actual = marked - remaining
    if abs(actual - requested) > 20:
        raise ValueError(f"extruded {actual:g} mm, expected about {requested:g} mm")
    return round(old * actual / requested, 3)


def probe_timed_out(active_since, now, limit=600):
    """True when a manual probe (paper test) has been open for `limit` seconds."""
    return active_since is not None and now - active_since >= limit


def queue_state(status, tune, now, connected=True, octoprint_busy=False):
    """The `s` dict for restart_action, from Klipper's status and a TuneState.

    Not connected -> the last status is stale, so klippy reads "unknown" (blocks)."""
    g = lambda obj, key: ((status.get(obj) or {}).get(key))
    return {"klippy": (g("webhooks", "state") or "unknown") if connected else "unknown",
            "paused": bool(g("pause_resume", "is_paused")), "octoprint_busy": bool(octoprint_busy), "print_state": g("print_stats", "state") or "",
            "idle_state": g("idle_timeout", "state") or "", "wizard": wizard_active(tune.wizards, now),
            "probing": bool(g("manual_probe", "is_active")), "held": queue_held(tune.held, getattr(tune, "held_until", None), now),
            "file_changed": tune.file_changed, "pending": bool(g("configfile", "save_config_pending")),
            "pending_ours": tune.pending_ours}


def blocked_reason(s):
    """Plain-words reason the queue cannot act now (ignoring `held`), or None when it can."""
    if s["klippy"] != "ready":
        return "Klipper is not ready"
    if s["print_state"] in ("printing", "paused") or s["idle_state"] == "Printing":
        return "The printer is printing"
    if s.get("paused"):
        return "A print is paused"
    if s.get("octoprint_busy"):
        return "OctoPrint is printing"
    if s["wizard"]:
        return "A calibration wizard is open"
    if s["probing"]:
        return "A paper test is in progress"
    if restart_action(dict(s, held=False)) == "none":
        return "Nothing is waiting for a restart"
    return None
