import pytest

from tuning import KNOBS, check_changes, format_value, restart_action, rotation_distance, wizard_active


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
