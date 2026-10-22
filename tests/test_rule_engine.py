from rule_engine import RuleEngine


class Clock(object):
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def st(state="standby", file="part.gcode", layer=None, nozzle=25.0, bed=24.0, paused=False, webhooks="ready", message="", progress=0.0):
    return {
        "print_stats": {"state": state, "filename": file, "message": message, "total_duration": 8040.0, "info": {"current_layer": layer}},
        "virtual_sdcard": {"progress": progress},
        "pause_resume": {"is_paused": paused},
        "webhooks": {"state": webhooks, "state_message": "MCU 'mcu' shutdown: Timer too close" if webhooks == "shutdown" else ""},
        "extruder": {"temperature": nozzle}, "heater_bed": {"temperature": bed},
        "gcode_macro PAUSE": {"reason": "runout"},
        "save_variables": {"variables": {"plot_pen": 0}},
    }


def notify():
    return {"type": "notify", "title": "t", "message": "m", "priority": "normal", "snapshot": False}


def mk(rid, trigger, conditions=(), actions=None, **kw):
    r = {"id": rid, "name": rid, "enabled": True, "trigger": trigger, "conditions": list(conditions),
         "actions": actions or [notify()], "cooldown_min": 0, "heat_ok": False}
    r.update(kw)
    return r


MACROS = [{"name": "COOLDOWN", "hints": []}, {"name": "PREHEAT", "hints": ["heats"]}]


def engine(rules, macros=None, clock=None):
    box = {"macros": macros if macros is not None else MACROS}
    e = RuleEngine(lambda: rules, lambda: box["macros"], clock=clock or Clock())
    e.feed(st(), True)   # first status seeds, never fires
    return e, box


def run(e, statuses):
    out = []
    for s in statuses:
        out += e.feed(s, True)
    return out


def ids(fired):
    return [f.rule_id for f in fired]


def test_print_done_fires_once_per_print():
    e, _ = engine([mk("done", {"type": "print_done", "result": "complete", "kind": "print"})])
    fired = run(e, [st("printing"), st("complete"), st("complete"), st("standby")])
    assert ids(fired) == ["done"]
    assert fired[0].ctx["file"] == "part.gcode" and fired[0].ctx["duration"] == "2 h 14 min"
    assert ids(run(e, [st("printing", file="b.gcode"), st("complete", file="b.gcode")])) == ["done"]


def test_print_done_result_filter():
    e, _ = engine([mk("fail", {"type": "print_done", "result": "error", "kind": "print"})])
    assert ids(run(e, [st("printing"), st("complete")])) == []
    fired = run(e, [st("printing", file="c.gcode"), st("error", file="c.gcode", message="Move out of range")])
    assert ids(fired) == ["fail"] and fired[0].ctx["reason"] == "Move out of range"


def test_print_started_ignores_resume():
    e, _ = engine([mk("start", {"type": "print_started", "kind": "print"})])
    assert ids(run(e, [st("printing"), st("paused", paused=True), st("printing")])) == ["start"]


def test_layer_2_fires_once():
    e, _ = engine([mk("l2", {"type": "layer", "layer": 2})])
    fired = run(e, [st("printing", layer=1), st("printing", layer=2), st("printing", layer=2), st("printing", layer=3)])
    assert ids(fired) == ["l2"] and fired[0].ctx["layer"] == 2


def test_paused_carries_reason():
    e, _ = engine([mk("p", {"type": "paused"})])
    fired = run(e, [st("printing"), st("paused", paused=True)])
    assert ids(fired) == ["p"] and fired[0].ctx["reason"] == "runout"


def test_klipper_down():
    e, _ = engine([mk("k", {"type": "klipper_down"})])
    fired = run(e, [st(webhooks="shutdown"), st(webhooks="shutdown")])
    assert ids(fired) == ["k"] and "Timer too close" in fired[0].ctx["reason"] and fired[0].ctx["event"] == "klipper_down"


def test_idle_fires_after_minutes_and_rearms():
    c = Clock()
    e, _ = engine([mk("idle", {"type": "idle", "minutes": 10})], clock=c)
    c.t += 9 * 60
    assert e.tick() == []
    c.t += 61
    assert ids(e.tick()) == ["idle"]
    c.t += 600
    assert e.tick() == []
    run(e, [st("printing"), st("complete")])
    c.t += 601
    assert ids(e.tick()) == ["idle"]


def test_temp_crossing_rearms_only_after_clearing():
    e, _ = engine([mk("hot", {"type": "temp", "heater": "extruder", "dir": "above", "value": 50})])
    assert ids(run(e, [st(nozzle=60), st(nozzle=70)])) == ["hot"]
    assert ids(run(e, [st(nozzle=40), st(nozzle=55)])) == ["hot"]


def test_temp_already_above_at_start_does_not_fire():
    c = Clock()
    e = RuleEngine(lambda: [mk("hot", {"type": "temp", "heater": "extruder", "dir": "above", "value": 50})], lambda: MACROS, clock=c)
    assert e.feed(st(nozzle=200), True) == []
    assert e.feed(st(nozzle=201), True) == []


def test_conditions_all_must_hold():
    rule = mk("petg", {"type": "print_started", "kind": "print"},
              conditions=[{"type": "file_contains", "text": "petg"}, {"type": "temp", "heater": "extruder", "dir": "above", "value": 50}])
    e, _ = engine([rule])
    assert ids(run(e, [st("printing", file="cube_PETG.gcode", nozzle=30)])) == []
    run(e, [st("complete", file="cube_PETG.gcode")])
    assert ids(run(e, [st("printing", file="cube_PETG.gcode", nozzle=230)])) == ["petg"]
    run(e, [st("complete", file="cube_PETG.gcode")])
    assert ids(run(e, [st("printing", file="cube_pla.gcode", nozzle=230)])) == []


def test_pen_condition():
    e, _ = engine([mk("pen", {"type": "print_started", "kind": "any"}, conditions=[{"type": "pen", "state": "mounted"}])])
    s = st("printing", file="plot/a-r1-top.gcode")
    s["save_variables"]["variables"]["plot_pen"] = 1
    assert ids(run(e, [s])) == ["pen"]


def test_plot_kind_filter_and_macro_skipped_while_plotting():
    acts = [{"type": "macro", "name": "COOLDOWN", "params": ""}, notify()]
    e, _ = engine([mk("print", {"type": "print_started", "kind": "print"}), mk("any", {"type": "print_started", "kind": "any"}, actions=acts)])
    fired = run(e, [st("printing", file="plot/a-r1-top.gcode")])
    assert ids(fired) == ["any"]
    assert fired[0].skipped == [(0, "a plot is running")]


def test_reconnect_mid_print_does_not_refire():
    e, _ = engine([mk("start", {"type": "print_started", "kind": "print"}), mk("l2", {"type": "layer", "layer": 2})])
    assert ids(run(e, [st("printing", layer=1), st("printing", layer=2)])) == ["start", "l2"]
    assert e.feed({}, False) == []
    assert run(e, [st("printing", layer=2), st("printing", layer=3)]) == []


def test_restart_into_a_running_print_does_not_fire_start():
    c = Clock()
    e = RuleEngine(lambda: [mk("start", {"type": "print_started", "kind": "print"})], lambda: MACROS, clock=c)
    assert e.feed(st("printing", layer=40), True) == []


def test_done_fires_once_from_event_or_status():
    e, _ = engine([mk("fail", {"type": "print_done", "result": "error", "kind": "print"})])
    run(e, [st("printing")])
    assert e.feed({}, False) == []
    fired = e.event("PrintFailed", {"name": "part.gcode", "reason": "error"})
    assert ids(fired) == ["fail"]
    assert run(e, [st("error", message="Lost communication")]) == []


def test_event_for_unknown_print_ignored():
    e, _ = engine([mk("done", {"type": "print_done", "result": "any", "kind": "print"})])
    assert e.event("PrintDone", {"name": "x.gcode"}) == []


def test_cooldown_minutes_suppress_refire():
    c = Clock()
    e, _ = engine([mk("hot", {"type": "temp", "heater": "extruder", "dir": "above", "value": 50}, cooldown_min=30)], clock=c)
    assert ids(run(e, [st(nozzle=60)])) == ["hot"]
    c.t += 60
    assert run(e, [st(nozzle=40), st(nozzle=60)]) == []
    c.t += 30 * 60
    assert ids(run(e, [st(nozzle=40), st(nozzle=60)])) == ["hot"]


def test_runtime_recheck_uses_current_macro_hints():
    acts = [{"type": "macro", "name": "COOLDOWN", "params": ""}, {"type": "macro", "name": "PREHEAT", "params": ""}]
    e, box = engine([mk("done", {"type": "print_done", "result": "any", "kind": "print"}, actions=acts)])
    box["macros"] = [{"name": "COOLDOWN", "hints": ["moves"]}, {"name": "PREHEAT", "hints": ["heats"]}]
    fired = run(e, [st("printing"), st("complete")])
    assert fired[0].skipped == [(0, "COOLDOWN now moves the printer"), (1, "PREHEAT heats, and this rule isn't allowed to heat")]


def test_disabled_rules_never_fire():
    e, _ = engine([mk("done", {"type": "print_done", "result": "any", "kind": "print"}, enabled=False)])
    assert run(e, [st("printing"), st("complete")]) == []


def test_idle_rule_waits_for_its_condition():   # final review I2: the starter "Cool down when idle"
    c = Clock()
    e, _ = engine([mk("idle", {"type": "idle", "minutes": 10}, conditions=[{"type": "temp", "heater": "extruder", "dir": "above", "value": 50}])], clock=c)
    c.t += 11 * 60
    assert e.tick() == []                 # idle but cold: nothing, and the rule stays armed
    assert ids(e.feed(st(nozzle=200), True)) == ["idle"]   # preheated and left alone: fires as soon as it's hot
    c.t += 60
    assert e.tick() == []


def test_print_rule_with_failing_condition_can_still_fire_on_layer():
    e, _ = engine([mk("l2", {"type": "layer", "layer": 2}, conditions=[{"type": "temp", "heater": "extruder", "dir": "above", "value": 50}])])
    assert run(e, [st("printing", layer=2, nozzle=30)]) == []
    assert ids(run(e, [st("printing", layer=3, nozzle=210)])) == []   # the layer-2 edge has passed; no late fire
    assert ids(run(e, [st("complete"), st("printing", file="n.gcode", layer=1, nozzle=210), st("printing", file="n.gcode", layer=2, nozzle=210)])) == ["l2"]


def test_temp_rule_in_cooldown_fires_when_cooldown_ends_if_still_true():
    c = Clock()
    e, _ = engine([mk("hot", {"type": "temp", "heater": "extruder", "dir": "above", "value": 50}, cooldown_min=10)], clock=c)
    assert ids(run(e, [st(nozzle=60)])) == ["hot"]
    run(e, [st(nozzle=40)])
    c.t += 60
    assert run(e, [st(nozzle=60)]) == []      # in cooldown, but not used up
    c.t += 10 * 60
    assert ids(run(e, [st(nozzle=61)])) == ["hot"]
