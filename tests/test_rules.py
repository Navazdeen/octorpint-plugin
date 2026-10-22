import json
import os

import pytest

import rules
from rules import BLOCKED_NAMES, RuleError, RuleStore, starter_rules, validate_rule

MACROS = [
    {"name": "COOLDOWN", "hints": []},
    {"name": "MOTORS_OFF", "hints": ["ends"]},
    {"name": "PREHEAT", "hints": ["heats"]},
    {"name": "PARK", "hints": ["moves"]},
    {"name": "CLEAN_NOZZLE", "hints": ["heats", "homes", "moves"]},
    {"name": "PID_HOTEND", "hints": ["heats", "restarts"]},
    {"name": "PID_BED", "hints": ["heats", "calibrates"]},
    {"name": "SET_PRESSURE_ADVANCE", "hints": []},
]


def rule(**kw):
    r = {"name": "Test", "enabled": True,
         "trigger": {"type": "print_done", "result": "complete", "kind": "print"},
         "conditions": [], "actions": [{"type": "notify", "title": "Done", "message": "{file}", "priority": "normal", "snapshot": False}]}
    r.update(kw)
    return r


def macro(name, params=""):
    return [{"type": "macro", "name": name, "params": params}]


def test_starters_installed_once_and_disabled(tmp_path):
    s = RuleStore(str(tmp_path / "rules.json"))
    first = s.load()
    assert [r["name"] for r in first] == ["Print finished", "Cool down when idle", "Layer 2 snapshot", "Klipper shut down", "PETG pressure advance"]
    assert all(not r["enabled"] and r["starter"] for r in first)
    s.delete(first[0]["id"])
    assert len(RuleStore(str(tmp_path / "rules.json")).load()) == 4


def test_starters_validate():
    for r in starter_rules():
        validate_rule(dict(r, enabled=False), MACROS)


@pytest.mark.parametrize("name", sorted(BLOCKED_NAMES) + ["_PLOT_START", "_ANYTHING", "PARK", "CLEAN_NOZZLE", "PID_HOTEND", "PID_BED"])
def test_blocked_macro_refused(name):
    with pytest.raises(RuleError) as e:
        validate_rule(rule(actions=macro(name)), MACROS)
    assert str(e.value).startswith("A rule can't run %s: it " % name)


def test_cooldown_allowed():
    assert validate_rule(rule(actions=macro("COOLDOWN")), MACROS)["actions"][0]["name"] == "COOLDOWN"
    validate_rule(rule(actions=macro("MOTORS_OFF")), MACROS)


@pytest.mark.parametrize("name,params", [("PREHEAT", "MATERIAL=PLA"), ("M104", "S=200"), ("SET_HEATER_TEMPERATURE", "HEATER=extruder TARGET=200")])
def test_heating_needs_heat_ok(name, params):
    with pytest.raises(RuleError) as e:
        validate_rule(rule(actions=macro(name, params)), MACROS)
    assert "heat" in str(e.value).lower()
    validate_rule(rule(actions=macro(name, params), heat_ok=True), MACROS)


@pytest.mark.parametrize("params", ["S=0\nG28", "S=0;G28", "G28", "S=0 G28", "A=" + "x" * 200])
def test_params_rejects_newline_semicolon_and_non_key_value(params):
    with pytest.raises(RuleError):
        validate_rule(rule(actions=macro("COOLDOWN", params)), MACROS)


def test_unknown_macro_refused():
    with pytest.raises(RuleError):
        validate_rule(rule(actions=macro("NOT_A_MACRO")), MACROS)


def test_petg_starter_cannot_enable_with_empty_advance():
    petg = [r for r in starter_rules() if r["name"] == "PETG pressure advance"][0]
    with pytest.raises(RuleError) as e:
        validate_rule(dict(petg, enabled=True), MACROS)
    assert str(e.value) == "Fill in ADVANCE first"
    filled = json.loads(json.dumps(petg))
    filled["enabled"] = True
    filled["actions"][0]["params"] = "ADVANCE=0.05"
    validate_rule(filled, MACROS)


@pytest.mark.parametrize("bad", [
    {"conditions": [{"type": "file_contains", "text": "a"}] * 4},
    {"actions": []},
    {"actions": [{"type": "heaters_off"}] * 4},
    {"actions": [{"type": "notify", "title": "x" * 81, "message": "", "priority": "normal", "snapshot": False}]},
    {"actions": [{"type": "notify", "title": "t", "message": "x" * 501, "priority": "normal", "snapshot": False}]},
    {"actions": [{"type": "notify", "title": "t", "message": "", "priority": "urgent", "snapshot": False}]},
    {"trigger": {"type": "idle", "minutes": 0}},
    {"trigger": {"type": "idle", "minutes": 241}},
    {"trigger": {"type": "temp", "heater": "extruder", "dir": "above", "value": 301}},
    {"trigger": {"type": "layer", "layer": 0}},
    {"trigger": {"type": "nope"}},
    {"conditions": [{"type": "file_contains", "text": ""}]},
    {"conditions": [{"type": "file_contains", "text": "x" * 41}]},
    {"cooldown_min": 1441},
    {"name": ""},
])
def test_limits(bad):
    with pytest.raises(RuleError):
        validate_rule(rule(**bad), MACROS)


def test_save_assigns_id_and_set_last(tmp_path):
    s = RuleStore(str(tmp_path / "rules.json"))
    s.load()
    saved = s.save_rule(validate_rule(rule(), MACROS))
    assert saved["id"].startswith("r-") and len(saved["id"]) == 10
    s.set_last(saved["id"], 123.0, "sent")
    again = [r for r in RuleStore(str(tmp_path / "rules.json")).load() if r["id"] == saved["id"]][0]
    assert again["last"] == {"at": 123.0, "result": "sent"}


def test_atomic_save_keeps_old_file_on_error(tmp_path, monkeypatch):
    path = str(tmp_path / "rules.json")
    s = RuleStore(path)
    s.load()
    before = open(path).read()

    def boom(*a):
        raise OSError("disk full")
    monkeypatch.setattr(rules.os, "replace", boom)
    with pytest.raises(OSError):
        s.save_rule(validate_rule(rule(), MACROS))
    assert open(path).read() == before
    assert not [f for f in os.listdir(str(tmp_path)) if f.startswith(".rules-")]
