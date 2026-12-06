# coding=utf-8
"""Rules: "when <trigger> and <conditions> -> <actions>", their validation and their store (spec §1-§2).

Pure: no OctoPrint imports. Safety lives here, not in the browser: a rule can never run anything that moves, homes,
probes, starts or resumes a print, restarts Klipper or changes the pen flag, and heating needs an explicit heat_ok.
"""
from __future__ import absolute_import

import copy
import json
import os
import re
import tempfile
import uuid

TRIGGERS = ("print_started", "print_done", "paused", "layer", "klipper_down", "idle", "temp")
KINDS = ("print", "plot", "any")
RESULTS = ("complete", "error", "cancelled", "any")
HEATERS = ("extruder", "heater_bed")
PRIORITIES = ("low", "normal", "high")

_STARTS = ("M24", "RESUME", "PRINT_START", "START_PRINT", "SDCARD_PRINT_FILE")
_MOVES = ("G0", "G1", "G2", "G3", "G28", "G29", "BED_MESH_CALIBRATE", "PROBE", "PROBE_ACCURACY", "PROBE_CALIBRATE", "Z_ENDSTOP_HIT")
_RESTARTS = ("FIRMWARE_RESTART", "RESTART", "SAVE_CONFIG")
BLOCKED_NAMES = frozenset(_STARTS + _MOVES + _RESTARTS + ("PLOT_PEN", "PID_CALIBRATE"))
# a macro that writes these can arm another macro (pause at layer) or change the pen flag
_STATE_WRITERS = frozenset(("SAVE_VARIABLE", "SET_GCODE_VARIABLE"))
HEATING_NAMES = frozenset(("M104", "M109", "M140", "M190", "SET_HEATER_TEMPERATURE"))
# Klipper commands (not macros) a rule may run
COMMANDS = frozenset(("SET_PRESSURE_ADVANCE", "M106", "M107", "SET_FAN_SPEED", "TURN_OFF_HEATERS", "M220", "M221",
                      "SET_VELOCITY_LIMIT", "M117", "RESPOND")) | HEATING_NAMES

_NAME = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}\Z")
_PARAM = re.compile(r"^[A-Z][A-Z0-9_]{0,31}=[^\s;=]{0,60}\Z")


class RuleError(ValueError):
    pass


def _macro(name, macros):
    for m in macros or []:
        if m.get("name", "").upper() == name:
            return m
    return None


def blocked_reason(name, macros):
    """Why a rule may not run `name`, or None."""
    name = (name or "").upper()
    if name.startswith("_PLOT") or name == "PLOT_PEN":
        return "controls the plotter pen"
    if name.startswith("_"):
        return "is internal"
    if name in _STARTS:
        return "starts or resumes a print"
    if name in _RESTARTS:
        return "restarts Klipper or saves the config"
    if name in _MOVES:
        return "moves the printer"
    if name == "PID_CALIBRATE":
        return "runs a PID calibration"
    m = _macro(name, macros) or {}
    hints = m.get("hints") or []
    if m.get("slicer"):
        return "is run by the slicer during a print"
    if "dynamic" in hints:
        return "runs a command chosen while it runs"
    for c in m.get("calls") or []:
        if c in BLOCKED_NAMES or c.startswith("_PLOT") or c in _STATE_WRITERS:
            return "calls %s" % c
    if "moves" in hints:
        return "moves the printer"
    if "homes" in hints:
        return "homes the printer"
    if "restarts" in hints:
        return "restarts Klipper or saves the config"
    if "calibrates" in hints:
        return "runs a calibration"
    return None


def heats(name, macros):
    name = (name or "").upper()
    return name in HEATING_NAMES or "heats" in ((_macro(name, macros) or {}).get("hints") or [])


def _int(v, lo, hi, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != int(v) or not lo <= v <= hi:
        raise RuleError("%s must be a whole number from %d to %d." % (what, lo, hi))
    return int(v)


def _num(v, lo, hi, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
        raise RuleError("%s must be from %d to %d." % (what, lo, hi))
    return float(v)


def _text(v, lo, hi, what):
    if not isinstance(v, str) or not lo <= len(v.strip()) <= hi or len(v) > hi:
        raise RuleError("%s must be %d to %d characters." % (what, lo, hi) if lo else "%s can be up to %d characters." % (what, hi))
    return v.strip() if lo else v


def _pick(v, options, what):
    if v not in options:
        raise RuleError("%s must be one of: %s." % (what, ", ".join(options)))
    return v


def _trigger(t):
    if not isinstance(t, dict):
        raise RuleError("Pick what starts the rule.")
    kind = _pick(t.get("type"), TRIGGERS, "The trigger")
    out = {"type": kind}
    if kind in ("print_started", "print_done"):
        out["kind"] = _pick(t.get("kind", "print"), KINDS, "Print kind")
    if kind == "print_done":
        out["result"] = _pick(t.get("result", "complete"), RESULTS, "Print result")
    if kind == "layer":
        out["layer"] = _int(t.get("layer", 2), 1, 10000, "Layer")
    if kind == "idle":
        out["minutes"] = _int(t.get("minutes", 10), 1, 240, "Idle minutes")
    if kind == "temp":
        out["heater"] = _pick(t.get("heater", "extruder"), HEATERS, "Heater")
        out["dir"] = _pick(t.get("dir", "above"), ("above", "below"), "Direction")
        out["value"] = _num(t.get("value"), 0, 300, "Temperature")
    return out


def _condition(c):
    if not isinstance(c, dict):
        raise RuleError("A condition is incomplete.")
    kind = _pick(c.get("type"), ("file_contains", "temp", "pen"), "The condition")
    if kind == "file_contains":
        return {"type": kind, "text": _text(c.get("text"), 1, 40, "The file name text")}
    if kind == "pen":
        return {"type": kind, "state": _pick(c.get("state", "off"), ("mounted", "off"), "Pen state")}
    return {"type": kind, "heater": _pick(c.get("heater", "extruder"), HEATERS, "Heater"),
            "dir": _pick(c.get("dir", "above"), ("above", "below"), "Direction"), "value": _num(c.get("value"), 0, 300, "Temperature")}


def _params(p, name):
    if not isinstance(p, str) or len(p) > 200 or "\n" in p or "\r" in p or ";" in p:
        raise RuleError("Parameters for %s can be up to 200 characters, as KEY=VALUE, without new lines or ';'." % name)
    tokens = p.split()
    for tok in tokens:
        if not _PARAM.match(tok.upper()):
            raise RuleError("Write the parameters for %s as KEY=VALUE, for example ADVANCE=0.05 (got '%s')." % (name, tok))
    return " ".join(tok.upper().split("=", 1)[0] + "=" + tok.split("=", 1)[1] for tok in tokens)


def _action(a, macros, heat_ok):
    if not isinstance(a, dict):
        raise RuleError("An action is incomplete.")
    kind = _pick(a.get("type"), ("notify", "macro", "heaters_off"), "The action")
    if kind == "heaters_off":
        return {"type": kind}
    if kind == "notify":
        return {"type": kind, "title": _text(a.get("title", ""), 0, 80, "The title"), "message": _text(a.get("message", ""), 0, 500, "The message"),
                "priority": _pick(a.get("priority", "normal"), PRIORITIES, "Priority"), "snapshot": bool(a.get("snapshot"))}
    name = (a.get("name") or "").strip().upper()
    if not _NAME.match(name):
        raise RuleError("Pick a macro to run.")
    why = blocked_reason(name, macros)
    if why:
        raise RuleError("A rule can't run %s: it %s." % (name, why))
    if name not in COMMANDS and not _macro(name, macros):
        raise RuleError("%s isn't a macro in your config." % name)
    if heats(name, macros) and not heat_ok:
        raise RuleError("%s heats the printer. Tick \"Allow this rule to heat\" to save it." % name)
    return {"type": kind, "name": name, "params": _params(a.get("params", ""), name)}


def validate_rule(rule, macros):
    """Return the cleaned rule or raise RuleError with a sentence that says what to fix."""
    if not isinstance(rule, dict):
        raise RuleError("A rule must be an object.")
    heat_ok = bool(rule.get("heat_ok"))
    conds = rule.get("conditions") or []
    acts = rule.get("actions") or []
    if not isinstance(conds, list) or len(conds) > 3:
        raise RuleError("A rule can have up to 3 conditions.")
    if not isinstance(acts, list) or not 1 <= len(acts) <= 3:
        raise RuleError("A rule needs 1 to 3 actions.")
    out = {
        "name": _text(rule.get("name", ""), 1, 60, "The name"),
        "enabled": bool(rule.get("enabled")),
        "starter": bool(rule.get("starter")),
        "trigger": _trigger(rule.get("trigger")),
        "conditions": [_condition(c) for c in conds],
        "actions": [_action(a, macros, heat_ok) for a in acts],
        "cooldown_min": _int(rule.get("cooldown_min", 0), 0, 1440, "The cooldown"),
        "heat_ok": heat_ok,
        "last": rule.get("last") if isinstance(rule.get("last"), dict) else {"at": 0, "result": ""},
    }
    if rule.get("id"):
        out["id"] = str(rule["id"])
    if out["enabled"]:
        for a in out["actions"]:
            for tok in (a.get("params") or "").split():
                if tok.endswith("="):
                    raise RuleError("Fill in %s first" % tok[:-1])
    return out


def starter_rules():
    def notify(title, message, priority="normal", snapshot=False):
        return {"type": "notify", "title": title, "message": message, "priority": priority, "snapshot": snapshot}
    base = {"enabled": False, "starter": True, "conditions": [], "cooldown_min": 0, "heat_ok": False, "last": {"at": 0, "result": ""}}
    rules = [
        {"name": "Print finished", "trigger": {"type": "print_done", "result": "complete", "kind": "print"},
         "actions": [{"type": "macro", "name": "COOLDOWN", "params": ""}, notify("Print finished", "{file} in {duration}.")]},
        {"name": "Cool down when idle", "trigger": {"type": "idle", "minutes": 10},
         "conditions": [{"type": "temp", "heater": "extruder", "dir": "above", "value": 50}],
         "actions": [{"type": "macro", "name": "COOLDOWN", "params": ""}]},
        {"name": "Layer 2 snapshot", "trigger": {"type": "layer", "layer": 2},
         "actions": [notify("First layer done", "{file}: layer {layer}, {progress} done.", snapshot=True)]},
        {"name": "Klipper shut down", "trigger": {"type": "klipper_down"},
         "actions": [notify("Klipper {reason}", "Nozzle {nozzle} °C, bed {bed} °C.", priority="high")]},
        {"name": "PETG pressure advance", "trigger": {"type": "print_started", "kind": "print"},
         "conditions": [{"type": "file_contains", "text": "petg"}],
         "actions": [{"type": "macro", "name": "SET_PRESSURE_ADVANCE", "params": "ADVANCE="}]},
    ]
    return [dict(copy.deepcopy(base), **r) for r in rules]


class RuleStore(object):
    """rules.json in the plugin's data folder. One RuleStore per file; callers serialise access."""

    def __init__(self, path):
        self.path = path
        self.folder = os.path.dirname(path)

    def _read(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("rules"), list):
                return data
        except (IOError, OSError, ValueError):
            pass
        return {"version": 1, "starters_installed": False, "rules": []}

    def _write(self, data):
        if not os.path.isdir(self.folder):
            os.makedirs(self.folder)
        fd, tmp = tempfile.mkstemp(dir=self.folder, prefix=".rules-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=1, ensure_ascii=False)
            os.replace(tmp, self.path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def load(self):
        data = self._read()
        if not data.get("starters_installed"):
            for r in starter_rules():
                r["id"] = self._new_id()
                data["rules"].append(r)
            data["starters_installed"] = True
            self._write(data)
        return data["rules"]

    @staticmethod
    def _new_id():
        return "r-" + uuid.uuid4().hex[:8]

    def save_rule(self, rule):
        data = self._read()
        rule = dict(rule)
        if not rule.get("id"):
            rule["id"] = self._new_id()
        for i, r in enumerate(data["rules"]):
            if r.get("id") == rule["id"]:
                rule["last"] = r.get("last", rule.get("last"))
                data["rules"][i] = rule
                break
        else:
            data["rules"].append(rule)
        self._write(data)
        return rule

    def delete(self, rule_id):
        data = self._read()
        kept = [r for r in data["rules"] if r.get("id") != rule_id]
        if len(kept) == len(data["rules"]):
            return False
        data["rules"] = kept
        self._write(data)
        return True

    def set_last(self, rule_id, at, result):
        data = self._read()
        for r in data["rules"]:
            if r.get("id") == rule_id:
                r["last"] = {"at": at, "result": result}
                self._write(data)
                return True
        return False
