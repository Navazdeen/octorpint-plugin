# coding=utf-8
"""Rule engine: turns Klipper status snapshots and OctoPrint events into fired rules (spec §1-§2).

Pure: the plugin feeds it every status snapshot it already receives, OctoPrint events, and a 30 s tick. It only decides
what fires; the action worker (notify.py) runs the actions. Firing is once per edge: print, layer and done rules once per
print, idle and temperature rules again only after their condition has cleared.
"""
from __future__ import absolute_import

import collections
import os
import time

try:
    from . import rules as rules_mod
except ImportError:  # run as a top-level module by the tests
    import rules as rules_mod

Fired = collections.namedtuple("Fired", "rule_id actions ctx skipped")

RUNNING = ("printing", "paused")
DONE = ("complete", "error", "cancelled")
EVENT_RESULT = {"PrintDone": "complete", "PrintFailed": "error", "PrintCancelled": "cancelled"}
PRINTER = "Kobra"


def _get(status, obj, key, default=None):
    return (status.get(obj) or {}).get(key, default)


def _duration(seconds):
    m = int(round((seconds or 0) / 60.0))
    return "%d min" % m if m < 60 else "%d h %d min" % (m // 60, m % 60)


class RuleEngine(object):
    def __init__(self, rules_provider, macros_provider, clock=time.time):
        self._rules = rules_provider
        self._macros = macros_provider
        self._clock = clock
        self._prev = None
        self._connected = False
        self._key = None           # current print: (filename, start time, sequence)
        self._done = set()         # print keys whose end has been handled
        self._fired = set()        # (rule id, print key) for once-per-print rules
        self._armed = {}           # rule id -> False after an idle/temp fire, until the condition clears
        self._last_fire = {}       # rule id -> clock of the last fire (cooldown)
        self._idle_since = None
        self._seq = 0

    # ---------- inputs ----------

    def feed(self, status, connected):
        if not connected or not status:
            self._connected = False
            return []
        if not self._connected:
            self._seed(status)
            return []
        prev, self._prev = self._prev, status
        state, pstate = _get(status, "print_stats", "state"), _get(prev, "print_stats", "state")
        fname, pname = _get(status, "print_stats", "filename") or "", _get(prev, "print_stats", "filename") or ""
        out = []
        if state == "printing" and (pstate not in RUNNING or fname != pname):
            self._key = self._new_key(fname)
            out += self._fire("print_started", status)
        if self._key and state in RUNNING:
            layer, player = _get(status, "print_stats", "info", {}) or {}, _get(prev, "print_stats", "info", {}) or {}
            out += self._fire("layer", status, layer=layer.get("current_layer"), prev_layer=player.get("current_layer"))
        if _get(status, "pause_resume", "is_paused") and not _get(prev, "pause_resume", "is_paused"):
            out += self._fire("paused", status)
        if state in DONE and pstate in RUNNING:
            out += self._end(status, state)
        ws, pws = _get(status, "webhooks", "state"), _get(prev, "webhooks", "state")
        if ws in ("shutdown", "error") and pws != ws:
            out += self._fire("klipper_down", status)
        out += self._fire("temp", status)
        self._track_idle(status)
        out += self._fire("idle", status)
        return out

    def event(self, name, payload):
        if name in EVENT_RESULT and self._key and self._key not in self._done:
            return self._end(self._prev or {}, EVENT_RESULT[name], (payload or {}).get("reason"))
        return []

    def tick(self):
        if not self._connected or self._prev is None:
            return []
        return self._fire("idle", self._prev)

    # ---------- internals ----------

    def _seed(self, status):
        """First status after start or a reconnect: remember it, fire nothing."""
        self._prev = status
        self._connected = True
        state, fname = _get(status, "print_stats", "state"), _get(status, "print_stats", "filename") or ""
        if state in RUNNING and not (self._key and self._key[0] == fname):
            self._key = self._new_key(fname)
        for r in self._enabled():
            if r["trigger"]["type"] == "temp":
                self._armed[r["id"]] = not self._temp_holds(r["trigger"], status)
        self._track_idle(status)

    def _new_key(self, fname):
        self._seq += 1
        return (fname, self._clock(), self._seq)

    def _track_idle(self, status):
        idle = _get(status, "print_stats", "state") not in RUNNING and _get(status, "webhooks", "state") == "ready"
        if not idle:
            self._idle_since = None
            for r in self._enabled():
                if r["trigger"]["type"] == "idle":
                    self._armed[r["id"]] = True
        elif self._idle_since is None:
            self._idle_since = self._clock()

    def _end(self, status, result, reason=None):
        key = self._key
        if not key or key in self._done:
            return []
        self._done.add(key)
        return self._fire("print_done", status, result=result, reason=reason)

    def _enabled(self):
        return [r for r in (self._rules() or []) if r.get("enabled") and r.get("id")]

    @staticmethod
    def _temp_holds(spec, status):
        t = _get(status, spec["heater"], "temperature")
        if t is None:
            return False
        return t > spec["value"] if spec["dir"] == "above" else t < spec["value"]

    @staticmethod
    def _is_plot(status):
        return (_get(status, "print_stats", "filename") or "").startswith("plot/")

    def _kind_ok(self, trig, status):
        kind = trig.get("kind", "print")
        plot = self._is_plot(status)
        return kind == "any" or (kind == "plot") == plot

    def _conditions_hold(self, rule, status):
        for c in rule.get("conditions") or []:
            if c["type"] == "file_contains":
                if c["text"].lower() not in (_get(status, "print_stats", "filename") or "").lower():
                    return False
            elif c["type"] == "temp":
                if not self._temp_holds(c, status):
                    return False
            elif c["type"] == "pen":
                pen = ((_get(status, "save_variables", "variables") or {}).get("plot_pen") or 0) == 1
                if pen != (c["state"] == "mounted"):
                    return False
        return True

    def _fire(self, kind, status, **info):
        """Fire every enabled rule of this trigger kind whose edge, conditions and cooldown all pass. A trigger is
        used up (once per print, or until its condition clears) only when its rule actually fires."""
        out = []
        for r in self._enabled():
            trig = r["trigger"]
            if trig["type"] != kind:
                continue
            claim = self._edge(r, trig, status, info)
            if claim is None or not self._conditions_hold(r, status):
                continue
            now = self._clock()
            cool = (r.get("cooldown_min") or 0) * 60
            if cool and r["id"] in self._last_fire and now - self._last_fire[r["id"]] < cool:
                continue
            claim()
            self._last_fire[r["id"]] = now
            out.append(Fired(r["id"], r["actions"], dict(self._ctx(status, info), event=kind), self._skipped(r, status)))
        return out

    def _edge(self, r, trig, status, info):
        """None when this status is not the rule's edge; otherwise a function that uses the edge up."""
        kind, rid = trig["type"], r["id"]
        if kind in ("print_started", "layer", "print_done"):
            if kind != "layer" and not self._kind_ok(trig, status):
                return None
            if kind == "layer":
                layer, prev = info.get("layer"), info.get("prev_layer")
                if layer is None or layer < trig["layer"] or (prev is not None and prev >= trig["layer"]):
                    return None
            if kind == "print_done" and trig.get("result", "any") not in ("any", info.get("result")):
                return None
            once = (rid, self._key)
            if once in self._fired:
                return None
            return lambda: self._fired.add(once)
        if kind in ("temp", "idle"):
            if kind == "temp":
                if not self._temp_holds(trig, status):
                    self._armed[rid] = True      # the condition cleared: the rule may fire again
                    return None
            elif self._idle_since is None or self._clock() - self._idle_since < trig["minutes"] * 60:
                return None
            if not self._armed.get(rid, True):
                return None
            return lambda: self._armed.__setitem__(rid, False)
        return lambda: None   # paused, klipper_down: the caller already found the edge

    def _ctx(self, status, info):
        fname = _get(status, "print_stats", "filename") or (self._key[0] if self._key else "")
        reason = info.get("reason")
        if not reason:
            if _get(status, "webhooks", "state") in ("shutdown", "error"):
                reason = _get(status, "webhooks", "state_message") or _get(status, "webhooks", "state")
            elif _get(status, "pause_resume", "is_paused"):
                reason = _get(status, "gcode_macro PAUSE", "reason") or "paused"
            else:
                reason = _get(status, "print_stats", "message") or info.get("result") or ""
        prog = _get(status, "virtual_sdcard", "progress") or 0
        info_l = _get(status, "print_stats", "info") or {}
        noz, bed = _get(status, "extruder", "temperature"), _get(status, "heater_bed", "temperature")
        return {
            "file": os.path.basename(fname), "progress": "%d %%" % round(prog * 100), "reason": reason,
            "layer": info.get("layer") if info.get("layer") is not None else info_l.get("current_layer"),
            "nozzle": int(round(noz)) if noz is not None else "", "bed": int(round(bed)) if bed is not None else "",
            "duration": _duration(_get(status, "print_stats", "total_duration")), "printer": PRINTER,
            "result": info.get("result", ""),
        }

    def _skipped(self, rule, status):
        plotting = _get(status, "print_stats", "state") in RUNNING and self._is_plot(status)
        return skipped_actions(rule, self._macros() or [], plotting)


def skipped_actions(rule, macros, plotting=False, test=False):
    """[(action index, reason)] for macro actions that must not run now: blocked, heating without heat_ok, a plot running."""
    out = []
    for i, a in enumerate(rule.get("actions") or []):
        if a.get("type") != "macro":
            continue
        why = rules_mod.blocked_reason(a["name"], macros)
        if why:
            out.append((i, "%s now %s" % (a["name"], why)))
        elif rules_mod.heats(a["name"], macros) and not rule.get("heat_ok"):
            out.append((i, "%s heats, and this rule isn't allowed to heat" % a["name"]))
        elif plotting:
            out.append((i, "a plot is running"))
        elif test:
            out.append((i, "not run in a test"))
    return out
