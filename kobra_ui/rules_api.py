# coding=utf-8
"""Request handling behind /plugin/kobra_ui/rules* (spec §2-§3), without Flask, so pytest drives it.

Every method returns (http status, body). Permissions are applied by the plugin from PERMISSIONS.
"""
from __future__ import absolute_import

import logging
import re
import threading
import time
import uuid

try:
    from . import notify
    from . import rules as rules_mod
    from .rule_engine import Fired, skipped_actions
except ImportError:  # run as top-level modules by the tests
    import notify
    import rules as rules_mod
    from rule_engine import Fired, skipped_actions

PERMISSIONS = {"list": "CONTROL", "save": "SETTINGS", "delete": "SETTINGS", "test": "SETTINGS",
               "notify_get": "SETTINGS", "notify_save": "SETTINGS", "notify_test": "SETTINGS", "notify_topic": "SETTINGS"}
SAMPLE = {"file": "bracket_v3.gcode", "layer": 2, "progress": "4 %", "duration": "2 h 14 min",
          "reason": "shut down: MCU timer too close", "nozzle": 212, "bed": 60, "printer": "Kobra", "result": "complete"}
ID_RE = re.compile(r"^r-[0-9a-f]{8}\Z")


class RulesApi(object):
    def __init__(self, store, macros_provider, settings_load, settings_save, run_script, logger=None, clock=time.time,
                 sender=notify.send, snapper=notify.snapshot):
        self._store = store
        self._macros = macros_provider
        self._load = lambda: dict(notify.DEFAULTS, **{k: v for k, v in (settings_load() or {}).items() if v is not None})
        self._save = settings_save
        self._lock = threading.Lock()
        self._cache = store.load()
        self.worker = notify.ActionWorker(self._load, run_script, self.set_last, logger or logging.getLogger(__name__),
                                          clock=clock, sender=sender, snapper=snapper)
        self.on_change = None   # the plugin pushes rule changes to browsers
        self.on_test = None     # (job, result): a test's result, pushed to browsers (the route already answered)
        self.plotting = lambda: False
        self._test_lock = threading.Lock()
        self._test_thread = None

    # ---------- for the plugin ----------

    def rules(self):
        with self._lock:
            return list(self._cache)

    def set_last(self, rule_id, at, result):
        with self._lock:
            self._store.set_last(rule_id, at, result)
            self._cache = self._store.load()
        if self.on_change:
            self.on_change({"id": rule_id, "last": {"at": at, "result": result}})

    # ---------- test jobs: never on OctoPrint's web thread (ntfy, the snapshot and a macro can take seconds) ----------

    def _start_test(self, work):
        with self._test_lock:
            if self._test_thread and self._test_thread.is_alive():
                return 409, {"error": "A test is already running. Wait for its result."}
            job = uuid.uuid4().hex[:8]

            def run():
                try:
                    result = work()
                except Exception as e:   # a test must always answer
                    result = "failed: %s" % e
                if self.on_test:
                    self.on_test(job, result)
            self._test_thread = threading.Thread(target=run, name="kobra_ui-rules-test", daemon=True)
            self._test_thread.start()
        return 202, {"job": job}

    def join_tests(self, timeout=30):
        t = self._test_thread
        if t:
            t.join(timeout)

    # ---------- routes ----------

    def _picker(self):
        macros = self._macros() or []
        names = {m["name"] for m in macros}
        out = [{"name": m["name"], "heats": rules_mod.heats(m["name"], macros), "description": m.get("description", "")}
               for m in macros if not m.get("internal") and not m["name"].startswith("_") and not rules_mod.blocked_reason(m["name"], macros)]
        out += [{"name": c, "heats": rules_mod.heats(c, macros), "description": "Klipper command"} for c in sorted(rules_mod.COMMANDS) if c not in names]
        return sorted(out, key=lambda m: m["name"])

    def list(self, can_settings):
        s = self._load() or {}
        info = {"configured": bool(s.get("topic")), "has_token": bool(s.get("token")), "click_url": s.get("click_url", "")}
        if can_settings:
            info.update(server=s.get("server", ""), topic=s.get("topic", ""))
        macros = self._macros() or []
        blocked = sorted(m["name"] for m in macros if not m.get("internal") and not m["name"].startswith("_")
                         and not m.get("slicer") and rules_mod.blocked_reason(m["name"], macros))
        return 200, {"rules": self.rules(), "macros": self._picker(), "blocked": blocked, "notify": info}

    def save(self, body):
        try:
            rule = rules_mod.validate_rule(body, self._macros() or [])
        except rules_mod.RuleError as e:
            return 400, {"error": str(e)}
        with self._lock:
            if not (rule.get("id") and ID_RE.match(rule["id"]) and any(r.get("id") == rule["id"] for r in self._cache)):
                rule.pop("id", None)
            saved = self._store.save_rule(rule)
            self._cache = self._store.load()
        return 200, saved

    def delete(self, rule_id):
        with self._lock:
            ok = self._store.delete(rule_id)
            self._cache = self._store.load()
        return (200, {"deleted": rule_id}) if ok else (404, {"error": "That rule no longer exists. Reload the page."})

    def test(self, rule_id, run_macros):
        rule = next((r for r in self.rules() if r.get("id") == rule_id), None)
        if not rule:
            return 404, {"error": "That rule no longer exists. Reload the page."}
        ctx = dict(SAMPLE, event=rule["trigger"]["type"])
        fired = Fired(rule_id, rule["actions"], ctx, skipped_actions(rule, self._macros() or [], plotting=self.plotting(), test=not run_macros))
        return self._start_test(lambda: self.worker.run(fired, record=False))

    def notify_get(self):
        s = dict(self._load() or {})
        has = bool(s.pop("token", ""))
        return 200, dict(s, has_token=has)

    def notify_save(self, body):
        body = dict(body or {})
        current = self._load() or {}
        if body.get("token") is None:
            body["token"] = current.get("token", "")
        try:
            s = notify.validate_settings(body)
        except rules_mod.RuleError as e:
            return 400, {"error": str(e)}
        self._save(s)
        return self.notify_get()

    def notify_test(self, body):
        body = body or {}
        s = dict(self._load() or {})
        if body.get("topic") is not None:
            if not notify.TOPIC_RE.match(str(body["topic"])):
                return 400, {"error": "The topic can use letters, digits, - and _, up to 64 characters."}
            s["topic"] = body["topic"]
        if not s.get("topic"):
            return 400, {"error": "Set a topic first."}
        action = {"type": "notify", "title": "Test from Kobra", "message": "Phone notifications work. Sample file: {file}.",
                  "priority": "normal", "snapshot": bool(body.get("snapshot"))}
        return self._start_test(lambda: self.worker.notify(s, action, dict(SAMPLE, event="test")))

    def notify_topic(self):
        s = dict(self._load() or {})
        s["topic"] = notify.new_topic()
        self._save(s)
        return 200, {"topic": s["topic"]}
