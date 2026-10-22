"""Rule routes (spec §2, §3): the request handling behind /plugin/kobra_ui/rules*, with Klipper and ntfy faked."""
import pytest

import rules_api
from rules import RuleStore
from rules_api import RulesApi

MACROS = [{"name": "COOLDOWN", "hints": []}, {"name": "PREHEAT", "hints": ["heats"]}, {"name": "PARK", "hints": ["moves"]},
          {"name": "_PARK", "hints": ["moves"]}, {"name": "SET_PRESSURE_ADVANCE", "hints": []}]


class Rig(object):
    def __init__(self, tmp):
        self.scripts, self.sent = [], []
        self.settings = {"server": "https://ntfy.sh", "topic": "kobra-abcdefghijklmnopqrst", "token": "tk_x", "click_url": ""}
        self.store = RuleStore(str(tmp / "rules.json"))
        self.api = RulesApi(self.store, lambda: MACROS, lambda: dict(self.settings), self._save, self._run, sender=self._send, snapper=lambda: b"jpg")
        self.results = {}
        self.api.on_test = lambda job, result: self.results.__setitem__(job, result)

    def wait(self, reply):
        """A test route's 202 {job}: wait for its result like the browser does (a plugin message)."""
        code, body = reply
        assert code == 202 and body["job"]
        self.api.join_tests()
        return self.results[body["job"]]

    def _save(self, s):
        self.settings = s

    def _run(self, script):
        self.scripts.append(script)
        return True, ""

    def _send(self, settings, title, message, priority, tags, image=None):
        self.sent.append({"topic": settings["topic"], "title": title, "message": message, "image": image})
        return "sent"


@pytest.fixture
def rig(tmp_path):
    return Rig(tmp_path)


def test_permissions_map():
    assert rules_api.PERMISSIONS == {"list": "CONTROL", "save": "SETTINGS", "delete": "SETTINGS", "test": "SETTINGS",
                                     "notify_get": "SETTINGS", "notify_save": "SETTINGS", "notify_test": "SETTINGS", "notify_topic": "SETTINGS"}


def test_list_has_starters_and_safe_macros_only(rig):
    code, body = rig.api.list(can_settings=True)
    assert code == 200 and len(body["rules"]) == 5
    names = [m["name"] for m in body["macros"]]
    assert "COOLDOWN" in names and "SET_PRESSURE_ADVANCE" in names and "PARK" not in names and "_PARK" not in names
    assert [m for m in body["macros"] if m["name"] == "PREHEAT"][0]["heats"] is True
    assert body["notify"]["topic"] == "kobra-abcdefghijklmnopqrst" and body["notify"]["has_token"] is True
    assert "token" not in body["notify"]
    assert body["blocked"] == ["PARK"]   # what the editor says it left out (internal macros aren't named)


def test_list_hides_topic_without_settings(rig):
    _, body = rig.api.list(can_settings=False)
    assert "topic" not in body["notify"] and "server" not in body["notify"] and body["notify"]["configured"] is True


def test_save_refuses_with_reason(rig):
    code, body = rig.api.save({"name": "x", "trigger": {"type": "idle", "minutes": 5}, "actions": [{"type": "macro", "name": "PARK"}]})
    assert code == 400 and body["error"] == "A rule can't run PARK: it moves the printer."


def test_save_new_and_update(rig):
    code, saved = rig.api.save({"name": "Ping", "enabled": True, "trigger": {"type": "idle", "minutes": 5},
                                "actions": [{"type": "notify", "title": "Idle", "message": "", "priority": "low"}]})
    assert code == 200 and saved["id"].startswith("r-")
    code, again = rig.api.save(dict(saved, name="Ping 2"))
    assert code == 200 and again["id"] == saved["id"]
    assert [r["name"] for r in rig.api.rules() if r["id"] == saved["id"]] == ["Ping 2"]


def test_save_ignores_forged_id(rig):
    code, saved = rig.api.save({"id": "../../etc", "name": "x", "trigger": {"type": "idle", "minutes": 5}, "actions": [{"type": "heaters_off"}]})
    assert code == 200 and saved["id"] != "../../etc"


def test_delete(rig):
    rid = rig.api.rules()[0]["id"]
    assert rig.api.delete(rid)[0] == 200 and rig.api.delete(rid)[0] == 404


def test_test_route_never_runs_macros_unless_asked(rig):
    rid = [r for r in rig.api.rules() if r["name"] == "Print finished"][0]["id"]
    assert rig.wait(rig.api.test(rid, run_macros=False)) == "skipped: not run in a test, sent" and rig.scripts == []
    assert rig.sent[0]["message"] == "bracket_v3.gcode in 2 h 14 min."
    assert [r for r in rig.api.rules() if r["id"] == rid][0]["last"]["result"] == ""   # a test doesn't count as a run
    assert rig.wait(rig.api.test(rid, run_macros=True)) == "ran COOLDOWN, sent" and rig.scripts == ["COOLDOWN"]


def test_notify_save_keeps_token_when_not_sent(rig):
    code, body = rig.api.notify_save({"server": "https://ntfy.sh/", "topic": "kobra-new", "click_url": "http://octoprint-kobra:5000/"})
    assert code == 200 and rig.settings["token"] == "tk_x" and rig.settings["server"] == "https://ntfy.sh"
    assert rig.api.notify_save({"server": "https://ntfy.sh", "topic": "a/b"})[0] == 400


def test_notify_test_with_topic_override_leaves_saved_topic(rig):
    assert rig.wait(rig.api.notify_test({"snapshot": True, "topic": "kobra-livecheck-abc123"})) == "sent"
    assert rig.sent[0]["topic"] == "kobra-livecheck-abc123" and rig.sent[0]["image"] == b"jpg"
    assert rig.settings["topic"] == "kobra-abcdefghijklmnopqrst"
    assert rig.api.notify_test({"topic": "bad/topic"})[0] == 400


def test_notify_topic_regenerates(rig):
    code, body = rig.api.notify_topic()
    assert code == 200 and body["topic"].startswith("kobra-") and rig.settings["topic"] == body["topic"]


def test_partial_saved_settings_fall_back_to_defaults(rig):
    rig.settings = {"topic": "kobra-abcdefghijklmnopqrst", "click_url": ""}   # OctoPrint returns only the stored keys
    assert rig.wait(rig.api.notify_test({})) == "sent"
    _, listed = rig.api.list(can_settings=True)
    assert listed["notify"]["server"] == "https://ntfy.sh"


def test_test_routes_return_at_once_and_one_at_a_time(rig):   # final review I5: never block OctoPrint's web thread
    import threading
    import time
    gate = threading.Event()
    rig.api.worker._send = lambda *a, **k: (gate.wait(5), "sent")[1]
    t0 = time.time()
    code, body = rig.api.notify_test({})
    assert code == 202 and time.time() - t0 < 0.2
    assert rig.api.notify_test({})[0] == 409
    gate.set()
    rig.api.join_tests()
    assert rig.results[body["job"]] == "sent"


def test_test_with_macros_refuses_during_a_plot(rig):   # a test must not run a macro while a plot runs
    rig.api.plotting = lambda: True
    rid = [r for r in rig.api.rules() if r["name"] == "Print finished"][0]["id"]
    assert rig.wait(rig.api.test(rid, run_macros=True)) == "skipped: a plot is running, sent" and rig.scripts == []
