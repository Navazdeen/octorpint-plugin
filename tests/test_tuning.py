import pytest

from tuning import KNOBS, PENDING_GRACE, HOLD_TTL_MAX, hold_update, queue_held, blocked_reason, stale_flags, wizard_conflict, probe_timed_out, queue_state, check_changes, format_value, restart_action, rotation_distance, wizard_active, wizard_set, wizard_token_ok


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


def test_wizard_tokens_two_tabs():
    t, new_a = wizard_set({}, "a", True, 100.0)
    t, new_b = wizard_set(t, "b", True, 110.0)
    assert new_a and new_b and wizard_active(t, 120.0)
    t, _ = wizard_set(t, "a", False, 130.0)          # tab A finishes
    assert set(t) == {"b"} and wizard_active(t, 130.0)  # tab B still holds the flag
    t, _ = wizard_set(t, "b", False, 140.0)
    assert t == {} and not wizard_active(t, 140.0)


def test_wizard_tokens_expire_and_prune():
    t, _ = wizard_set({}, "a", True, 100.0)
    assert wizard_active(t, 700.0) and not wizard_active(t, 701.0)
    t, newly = wizard_set(t, "b", True, 800.0)        # "a" lapsed: pruned on the next call
    assert set(t) == {"b"} and newly
    t, _ = wizard_set(t, "zzz", False, 801.0)          # clearing an unknown token changes nothing
    assert set(t) == {"b"}


def test_wizard_newly_active_only_for_new_token():
    t, newly = wizard_set({}, "a", True, 100.0)
    assert newly
    t, newly = wizard_set(t, "a", True, 160.0)         # heartbeat
    assert not newly and t["a"] == 760.0
    t, newly = wizard_set(t, "b", True, 170.0)         # a second wizard opens while "a" is active
    assert newly
    t, newly = wizard_set(t, "a", True, 2000.0)        # "a" had lapsed: counts as new again
    assert newly
    t, newly = wizard_set(t, "c", False, 2001.0)
    assert not newly


def test_wizard_token_ok():
    assert wizard_token_ok("w-1a2b_C") and wizard_token_ok("x" * 40)
    assert not wizard_token_ok("") and not wizard_token_ok("x" * 41) and not wizard_token_ok("a b") and not wizard_token_ok(5) and not wizard_token_ok(None)

def test_knobs_match_spec():
    k = {x["key"]: x for x in KNOBS}
    assert list(k) == ["speed", "flow", "pa", "pa_smooth", "accel", "scv", "zoff"]
    assert (k["accel"]["min"], k["accel"]["max"], k["accel"]["steps"]) == (100, 20000, [500, 1000])
    assert k["scv"]["default"] == 5 and k["pa_smooth"]["default"] == 0.04 and k["speed"]["save"] is None


def test_probe_timeout():
    assert not probe_timed_out(None, 5000) and not probe_timed_out(1000, 1599) and probe_timed_out(1000, 1600)


class _T:
    file_changed = True
    pending_ours = False
    held = True
    wizards = {}


def test_queue_state_and_reason():
    st = {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby"},
          "idle_timeout": {"state": "Idle"}, "configfile": {"save_config_pending": True},
          "manual_probe": {"is_active": False}}
    s = queue_state(st, _T, 100.0)
    assert s == {"paused": False, "octoprint_busy": False, "klippy": "ready", "print_state": "standby", "idle_state": "Idle", "wizard": False,
                 "probing": False, "held": True, "file_changed": True, "pending": True, "pending_ours": False}
    assert restart_action(s) == "none" and restart_action(dict(s, held=False)) == "save_config"
    assert blocked_reason(dict(s, held=False)) is None
    assert blocked_reason(dict(s, print_state="printing")) == "The printer is printing"
    assert blocked_reason(dict(s, klippy="startup")) == "Klipper is not ready"
    assert blocked_reason(dict(s, wizard=True)) == "A calibration wizard is open"
    assert blocked_reason(dict(s, probing=True)) == "A paper test is in progress"
    assert blocked_reason(dict(s, file_changed=False, pending=False)) == "Nothing is waiting for a restart"
    assert queue_state({}, _T, 100.0)["klippy"] != "ready"


def test_queue_blocks_on_pause_octoprint_and_disconnect():
    st = {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby"},
          "idle_timeout": {"state": "Ready"}, "configfile": {"save_config_pending": False},
          "pause_resume": {"is_paused": True}}
    t = _T()
    t.held = False
    s = queue_state(st, t, 1.0)
    assert s["paused"] and restart_action(s) == "none" and blocked_reason(s) == "A print is paused"
    st["pause_resume"]["is_paused"] = False
    s = queue_state(st, t, 1.0)
    assert restart_action(s) == "restart" and blocked_reason(s) is None
    s = queue_state(st, t, 1.0, octoprint_busy=True)
    assert restart_action(s) == "none" and blocked_reason(s) == "OctoPrint is printing"
    s = queue_state(st, t, 1.0, connected=False)
    assert s["klippy"] == "unknown" and restart_action(s) == "none" and blocked_reason(s) == "Klipper is not ready"


# I2: flags left behind by a restart from elsewhere (PID Discard -> RESTART, FIRMWARE_RESTART, power cycle)
def test_stale_pending_ours_cleared_when_klipper_holds_nothing():
    s = dict(IDLE, pending_ours=True)
    assert stale_flags(s, 1000, last_pending_at=1000 - PENDING_GRACE - 1, last_save_at=None, klippy_started=None) == (True, False)

@pytest.mark.parametrize("over,last_pending", [
    ({"pending": True}, 0),                 # Klipper still holds them: keep
    ({"klippy": "startup"}, 0),             # can't tell yet
    ({"klippy": "unknown"}, 0),             # watcher not connected: stale status
    ({}, 995),                              # /tune/pending 5 s ago: Klipper's status may lag
])
def test_pending_ours_kept(over, last_pending):
    s = dict(IDLE, pending_ours=True, **over)
    assert stale_flags(s, 1000, last_pending_at=last_pending, last_save_at=None, klippy_started=None)[0] is False

def test_file_changed_cleared_after_a_klipper_start_later_than_the_save():
    s = dict(IDLE, file_changed=True)
    assert stale_flags(s, 1000, last_pending_at=0, last_save_at=500, klippy_started=600) == (False, True)

@pytest.mark.parametrize("save,started,over", [
    (500, 400, {}),                         # Klipper started before the save: restart still due
    (500, None, {}),                        # start time unknown (log rotated)
    (None, 600, {}),                        # save time unknown
    (500, 600, {"klippy": "startup"}),      # not ready
])
def test_file_changed_kept(save, started, over):
    s = dict(IDLE, file_changed=True, **over)
    assert stale_flags(s, 1000, last_pending_at=0, last_save_at=save, klippy_started=started)[1] is False

def test_nothing_to_clear():
    assert stale_flags(dict(IDLE), 1000, 0, 500, 600) == (False, False)


# M5: a second screen can't open a calibration while one is open elsewhere
def test_wizard_conflict():
    assert wizard_conflict({}, "a", 100) is False
    assert wizard_conflict({"a": 200}, "a", 100) is False          # own heartbeat / reload of the same run
    assert wizard_conflict({"a": 200}, "b", 100) is True           # another screen
    assert wizard_conflict({"a": 50}, "b", 100) is False           # the other one lapsed


# (c) a client hold is a lease that ends by itself; a manual Hold from the chip has no end
def test_lease_expires():
    manual, until = hold_update(False, None, "hold", 60, 100.0)
    assert (manual, until) == (False, 160.0)
    assert queue_held(manual, until, 159.9) and not queue_held(manual, until, 160.0)

def test_manual_hold_has_no_ttl_and_survives_a_lease_release():
    manual, until = hold_update(False, None, "hold", None, 100.0)          # chip
    assert manual and until is None and queue_held(manual, until, 1e12)
    manual, until = hold_update(manual, until, "hold", 60, 110.0)           # the save sequence takes a lease
    manual, until = hold_update(manual, until, "release_lease", None, 120.0)  # ...and lets go of it
    assert manual and until is None and queue_held(manual, until, 1e12)

def test_lease_never_shortens_and_manual_release_keeps_the_lease():
    _, until = hold_update(False, None, "hold", 60, 100.0)
    _, until2 = hold_update(False, until, "hold", 10, 110.0)
    assert until2 == 160.0
    manual, until3 = hold_update(True, until2, "release", None, 120.0)     # chip Release: the manual hold only
    assert not manual and until3 == 160.0 and queue_held(manual, until3, 150.0)

@pytest.mark.parametrize("ttl", [0, -5, HOLD_TTL_MAX + 1, "60", True, float("nan")])
def test_lease_ttl_refused(ttl):
    with pytest.raises(ValueError):
        hold_update(False, None, "hold", ttl, 100.0)

def test_queue_state_uses_the_lease():
    class T(_T):
        held = False
        held_until = 200.0
    st = {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby"}, "idle_timeout": {"state": "Idle"}}
    assert queue_state(st, T(), 100.0)["held"] is True and queue_state(st, T(), 200.0)["held"] is False


def test_queue_blocks_on_sd_plot():
    """A plot runs from Klipper's virtual SD (OctoPrint idle): print_stats alone keeps the queue from restarting."""
    st = {"webhooks": {"state": "ready"}, "print_stats": {"state": "printing", "filename": "plot/x.gcode"},
          "idle_timeout": {"state": "Ready"}, "configfile": {"save_config_pending": False}}
    t = _T()
    t.held = False
    s = queue_state(st, t, 1.0, octoprint_busy=False)
    assert restart_action(s) == "none" and blocked_reason(s) == "The printer is printing"
    st["print_stats"]["state"] = "paused"
    assert restart_action(queue_state(st, t, 1.0)) == "none"
    st["print_stats"]["state"] = "complete"
    assert restart_action(queue_state(st, t, 1.0)) == "restart"
