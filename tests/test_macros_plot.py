"""Render tests for the plot macros in klipper/macros.cfg (spec §4, §5.3).

The macros are rendered the way Klipper renders them (Jinja with `{` `}` variable
delimiters, the macro's own variables, `params`/`rawparams`, a mocked `printer`), and
calls to other macros in the file are expanded, so no G-code ever reaches a printer.
`tests/fixtures/macros_before_plot.cfg` is macros.cfg as it was before the plot macros:
with no pen mounted and no plot running, everything must render exactly as it did.
"""
import ast
import configparser
import copy
import os
import re

import jinja2
import pytest

HERE = os.path.dirname(__file__)
MACROS = os.path.join(os.path.dirname(HERE), "klipper", "macros.cfg")
BEFORE = os.path.join(HERE, "fixtures", "macros_before_plot.cfg")
CONFIG_COPY = os.path.expanduser("~/kobra-printer/config/macros.cfg")

PEN_MSG = "Pen mounted: take it off first"
E_MOVE = re.compile(r"\bE-?\d")
HEATER_CHANGE = re.compile(r"^(M104|M109|M140|M190|SET_HEATER_TEMPERATURE|TURN_OFF_HEATERS)\b")
# the guard wrappers rename the commands they wrap; map them back to compare with the old file
RENAMED = {"G28.1": "G28", "M104.1": "M104", "M109.1": "M109", "M140.1": "M140", "M190.1": "M190",
           "SET_HEATER_TEMPERATURE_BASE": "SET_HEATER_TEMPERATURE", "PID_CALIBRATE_BASE": "PID_CALIBRATE",
           "PROBE_BASE": "PROBE", "PROBE_ACCURACY_BASE": "PROBE_ACCURACY", "PROBE_CALIBRATE_BASE": "PROBE_CALIBRATE",
           "BED_MESH_CALIBRATE_BASE": "BED_MESH_CALIBRATE"}
PROBING = ["PROBE", "PROBE_ACCURACY", "PROBE_CALIBRATE", "BED_MESH_CALIBRATE"]


class Raised(Exception):
    pass


def _raise(msg):
    raise Raised(msg)


ENV = jinja2.Environment("{%", "%}", "{", "}")


def load(path):
    cp = configparser.RawConfigParser(strict=False, inline_comment_prefixes=(";", "#"))
    with open(path) as f:
        cp.read_file(f)
    macros = {}
    for sec in cp.sections():
        if not sec.startswith("gcode_macro "):
            continue
        name = sec.split(None, 1)[1].upper()
        opts = dict(cp.items(sec))
        variables = {k[len("variable_"):]: ast.literal_eval(v) for k, v in opts.items() if k.startswith("variable_")}
        macros[name] = {"gcode": opts.get("gcode", ""), "vars": variables, "rename": opts.get("rename_existing"),
                        "template": ENV.from_string(opts.get("gcode", ""))}
    return macros


def is_traditional(cmd):
    try:
        float(cmd[1:])
        return cmd[0].isalpha() and cmd[1].isdigit()
    except (ValueError, IndexError):
        return False


def parse_params(cmd, raw):
    if is_traditional(cmd):
        return {t[0].upper(): t[1:] for t in raw.split()}
    return {k.upper(): v.strip('"') for k, v in re.findall(r'(\S+?)=("[^"]*"|\S*)', raw)}


def state(pen=0, filename="", pstate=None, ext_target=0.0, bed_target=0.0, homed="xyz", paused=False,
          can_extrude=True, pos=(100.0, 120.0, 5.0)):
    if pstate is None:
        pstate = ("paused" if paused else "printing") if filename else "standby"
    xyz = dict(zip("xyz", pos))
    return {
        "save_variables": {"variables": {} if pen is None else {"plot_pen": pen}},
        "extruder": {"target": ext_target, "temperature": ext_target, "can_extrude": can_extrude},
        "heater_bed": {"target": bed_target, "temperature": bed_target},
        "toolhead": {"homed_axes": homed, "position": dict(xyz),
                     "axis_minimum": {"x": -14.0, "y": -3.0, "z": -4.0}, "axis_maximum": {"x": 235.0, "y": 240.0, "z": 250.0}},
        "gcode_move": {"homing_origin": {"x": 0.0, "y": 0.0, "z": 0.0}, "gcode_position": dict(xyz)},
        "pause_resume": {"is_paused": paused},
        "print_stats": {"filename": filename, "state": pstate},
        "configfile": {"settings": {"pause_resume": {"recover_velocity": 100.0}, "idle_timeout": {"timeout": 600.0},
                                    "extruder": {"min_extrude_temp": 170.0}}},
    }


def run(macros, name, raw="", st=None, macro_vars=None, expand=True):
    """Rendered lines of NAME (callees expanded); a refusal ends it with 'action_raise_error(<msg>)'."""
    st = copy.deepcopy(st or state())
    for m, mac in macros.items():
        st["gcode_macro " + m] = dict(mac["vars"], **(macro_vars or {}).get(m, {}))
    out = []

    def call(cmd, rawp, depth):
        mac = macros[cmd]
        ctx = dict(st["gcode_macro " + cmd])
        ctx.update(printer=st, action_raise_error=_raise, action_respond_info=lambda m: "",
                   params=parse_params(cmd, rawp), rawparams=rawp)
        for line in mac["template"].render(ctx).splitlines():
            line = line.split(";", 1)[0].strip()
            if not line or line.startswith("#"):
                continue
            head, _, rest = line.partition(" ")
            if expand and head.upper() in macros and depth < 8:
                call(head.upper(), rest.strip(), depth + 1)
            else:
                out.append(line)

    try:
        call(name, raw, 0)
    except Raised as e:
        out.append("action_raise_error(%s)" % e)
    return out


NEW = load(MACROS)
OLD = load(BEFORE)


def render(name, pen=0, raw="", **kw):
    return "\n".join(run(NEW, name, raw, state(pen=pen, **kw)))


def refusal(lines):
    m = re.search(r"action_raise_error\((.*)\)$", lines if isinstance(lines, str) else "\n".join(lines))
    return m and m.group(1)


def unrename(lines):
    return [" ".join([RENAMED.get(l.split(" ", 1)[0], l.split(" ", 1)[0])] + l.split(" ", 1)[1:]) for l in lines]


# --- the file itself -------------------------------------------------------------------------

def test_config_copy_is_identical():
    if not os.path.exists(CONFIG_COPY):
        pytest.skip("no ~/kobra-printer/config on this machine")
    with open(CONFIG_COPY, "rb") as a, open(MACROS, "rb") as b:
        assert a.read() == b.read()


def test_wrappers_rename_what_they_wrap():
    assert {n: NEW[n]["rename"] for n in RENAMED.values()} == {v: k for k, v in RENAMED.items()}


def test_other_macros_unchanged():
    changed = {"PAUSE", "RESUME", "CANCEL_PRINT", "Z_ENDSTOP_HIT",
               # 2026-10-23: START_PRINT clears the last print's layer info (a reprint showed every layer printed)
               "START_PRINT",
               # 2026-10-23: idle purges moved from the X0 Y0 tower to a front-edge line (_GOTO_PURGE, _FRONT_PURGE)
               "LOAD_FILAMENT", "UNLOAD_FILAMENT", "PURGE_FILAMENT"}
    removed = {"_GOTO_TOWER"}
    for name, mac in OLD.items():
        if name not in changed | removed and name != "_PRINTER_SETTINGS":
            assert NEW[name]["gcode"] == mac["gcode"], name
    assert not removed & set(NEW)
    gone = {"tower_x", "tower_y", "tower_z"}
    old_vars = {k: v for k, v in OLD["_PRINTER_SETTINGS"]["vars"].items() if k not in gone}
    assert {k: v for k, v in NEW["_PRINTER_SETTINGS"]["vars"].items() if k in old_vars} == old_vars


# --- G28 and heater guards ---------------------------------------------------------------------

def test_g28_refused_when_pen_mounted():
    out = render("G28", pen=1)
    assert "action_raise_error" in out and "G28.1" not in out
    assert refusal(out) == PEN_MSG
    for raw in ("X Y", "Z", "X"):
        assert refusal(render("G28", pen=1, raw=raw)) == PEN_MSG


def test_probing_refused_when_pen_mounted():
    for cmd in PROBING:
        for raw in ("", "ADAPTIVE=1", "SAMPLES=10"):
            out = render(cmd, pen=1, raw=raw)
            assert refusal(out) == PEN_MSG and not any(l.startswith(cmd + "_BASE") for l in out.splitlines()), (cmd, raw)
    out = render("Z_ENDSTOP_HIT", pen=1)
    assert refusal(out) == PEN_MSG and not any(l.startswith(("G1", "SAVE_VARIABLE")) for l in out.splitlines())


def test_probing_passes_through_otherwise():
    for cmd in PROBING:
        for raw in ("", "ADAPTIVE=1", "SAMPLES=10 SAMPLE_RETRACT_DIST=2"):
            for pen in (0, None):
                assert render(cmd, pen=pen, raw=raw).splitlines() == [(cmd + "_BASE " + raw).strip()], (cmd, raw)


def test_guard_refusal_stops_the_wrapper():
    # Klipper re-raises a nested macro's error (gcode.py _process_commands, need_ack=False): the wrapper's
    # pass-through line after _PEN_GUARD never runs. The renderer here aborts the same way.
    for name in ["G28", "M104", "PID_CALIBRATE"] + PROBING:
        first, second = NEW[name]["gcode"].strip().splitlines()[:2]
        assert first.strip().startswith("_PEN_GUARD") and second.strip() == NEW[name]["rename"] + " {rawparams}", name
    assert run(NEW, "_PEN_GUARD", "", state(pen=1)) == ["action_raise_error(%s)" % PEN_MSG]
    assert run(NEW, "_PEN_GUARD", "TARGET=0", state(pen=1)) == []
    assert run(NEW, "_PEN_GUARD", "", state(pen=0)) == []


def test_g28_passes_through_otherwise():
    assert render("G28", pen=0, raw="X Y").strip().endswith("G28.1 X Y")
    assert render("G28", pen=0).strip() == "G28.1"
    assert render("G28", pen=None, raw="Z").strip() == "G28.1 Z"   # plot_pen never saved yet


def test_heaters_refused_when_pen_mounted():
    for cmd, raw in [("M104", "S200"), ("M104", "T0 S210"), ("M109", "S200"), ("M140", "S60"), ("M190", "S60"),
                     ("SET_HEATER_TEMPERATURE", "HEATER=extruder TARGET=200"),
                     ("SET_HEATER_TEMPERATURE", "HEATER=heater_bed TARGET=60"),
                     ("PID_CALIBRATE", "HEATER=extruder TARGET=220"), ("PID_CALIBRATE", "HEATER=heater_bed TARGET=60 WRITE_FILE=1")]:
        out = render(cmd, pen=1, raw=raw)
        assert refusal(out) == PEN_MSG, (cmd, raw)
        assert not any(l.startswith((cmd + ".1", cmd + "_BASE")) for l in out.splitlines()), (cmd, raw)


def test_heaters_pass_through_otherwise():
    for cmd, new in [("M104", "M104.1"), ("M109", "M109.1"), ("M140", "M140.1"), ("M190", "M190.1"),
                     ("SET_HEATER_TEMPERATURE", "SET_HEATER_TEMPERATURE_BASE"), ("PID_CALIBRATE", "PID_CALIBRATE_BASE")]:
        for raw in ("S200", "T0 S215.5", "HEATER=extruder TARGET=200", "HEATER=heater_bed TARGET=60 WRITE_FILE=1", ""):
            assert render(cmd, pen=0, raw=raw).splitlines() == [(new + " " + raw).strip()], (cmd, raw)


def test_switching_heaters_off_is_allowed_with_the_pen_mounted():
    # idle_timeout runs M104 S0 while paused; turning a heater off never needs the pen off
    assert render("M104", pen=1, raw="S0").splitlines() == ["M104.1 S0"]
    assert render("M140", pen=1, raw="S0").splitlines() == ["M140.1 S0"]
    assert render("SET_HEATER_TEMPERATURE", pen=1, raw="HEATER=extruder").splitlines() == ["SET_HEATER_TEMPERATURE_BASE HEATER=extruder"]
    assert render("SET_HEATER_TEMPERATURE", pen=1, raw="HEATER=extruder TARGET=0").splitlines() == \
        ["SET_HEATER_TEMPERATURE_BASE HEATER=extruder TARGET=0"]


def test_macros_that_home_or_heat_refused_when_pen_mounted():
    for name, kw in [("_ENSURE_HOMED", {"homed": ""}), ("PREHEAT", {}), ("START_PRINT", {}), ("CLEAN_NOZZLE", {"homed": ""}),
                     ("MESH_CALIBRATE", {}), ("DRY_FILAMENT", {}), ("_RECOVER_XY", {}), ("LOAD_FILAMENT", {}),
                     ("PID_HOTEND", {}), ("PID_BED", {}), ("Z_ENDSTOP_HIT", {})]:
        assert refusal(render(name, pen=1, **kw)) == PEN_MSG, name


# Load / Unload / Purge left this list on 2026-10-23 (idle purge moved to the front edge): tested below instead
CALLERS = ["START_PRINT", "_RECOVER_XY", "_ENSURE_HOMED", "CLEAN_NOZZLE", "MESH_CALIBRATE", "PREHEAT", "COOLDOWN",
           "DRY_FILAMENT", "STOP_DRYING", "_HEAT_FOR_FILAMENT", "PRINT_END", "PID_HOTEND", "PID_BED", "PARK", "Z_ENDSTOP_HIT"]


@pytest.mark.parametrize("name", CALLERS)
@pytest.mark.parametrize("raw", ["", "TEMP=230", "BED_TEMP=70 EXTRUDER_TEMP=215", "MATERIAL=PETG", "MESH=adaptive", "MESH=saved"])
@pytest.mark.parametrize("homed", ["", "xyz"])
def test_callers_render_as_before_without_the_pen(name, raw, homed):
    st = state(pen=0, homed=homed, ext_target=0.0)
    new = [l for l in run(NEW, name, raw, st) if l != LAYER_RESET]   # START_PRINT's layer reset is newer than the plot macros
    assert unrename(new) == run(OLD, name, raw, st)


# --- idle purge: a line along the front edge where START_PRINT primes, never the old X0 Y0 tower -------------------

def moves(lines):
    return [l for l in lines if re.match(r"G1 ", l)]


def test_idle_load_purges_a_front_line_then_wipes():
    out = run(NEW, "LOAD_FILAMENT", "", state(pen=0, ext_target=220.0))
    mv = moves(out)
    assert not any(re.search(r"X0(\.0)? Y0(\.0)?\b", l) for l in mv)                     # the tower is gone
    assert any(re.match(r"G1 X70(\.0)? Y-2(\.0)? ", l) for l in mv)                      # hovers over the line start
    line = [l for l in mv if " E" in l and " X" in l]
    assert line == ["G1 X118.0 E20.0 F900"]                                               # 20 mm purge: 48 mm of line
    assert out.index("G1 Z0.60 F600") < out.index(line[0])                                 # laid at prime height
    assert any(l.startswith("G1 X140") for l in mv)                                       # wipe off the end
    assert "G1 X95.0 Y240.0 F9000.0" in out or any("Y240" in l for l in mv)               # then the rear wiper


def test_long_purge_stacks_passes_back_and_forth():
    out = run(NEW, "PURGE_FILAMENT", "LENGTH=60", state(pen=0, ext_target=220.0))
    line = [l for l in moves(out) if " E" in l and " X" in l]
    assert line == ["G1 X130.0 E25.0 F900", "G1 X70.0 E25.0 F900", "G1 X94.0 E10.0 F900"]   # 10 mm left: a 24 mm line
    zs = [l for l in out if re.match(r"G1 Z\d", l) and "F600" in l]
    assert zs[:3] == ["G1 Z0.60 F600", "G1 Z1.20 F600", "G1 Z1.80 F600"]


def test_idle_unload_hovers_left_of_the_line():
    mv = moves(run(NEW, "UNLOAD_FILAMENT", "", state(pen=0, ext_target=220.0)))
    assert any(re.match(r"G1 X45(\.0)? Y-2(\.0)? ", l) for l in mv)
    assert not any(re.match(r"G1 X70(\.0)? Y-2", l) for l in mv)


def test_paused_load_and_purge_stay_at_the_park_spot():
    for name in ("LOAD_FILAMENT", "PURGE_FILAMENT", "UNLOAD_FILAMENT"):
        out = run(NEW, name, "", state(pen=0, ext_target=220.0, filename="x.gcode", paused=True))
        assert not any("Y-2" in l for l in moves(out)), name


# what the live-tuning wizards and the Kobra UI send (kobra_wizards.js, kobra_ui.js)
WIZARD = ["PID_HOTEND TEMP=220", "PID_BED TEMP=60", "PID_HOTEND TEMP=245.5", "M140 S60", "M104 S200", "M104 S0",
          "G28", "PROBE_CALIBRATE", "TESTZ Z=-0.1", "ACCEPT", "TURN_OFF_HEATERS",
          "PID_CALIBRATE HEATER=extruder TARGET=220", "BED_MESH_CALIBRATE", "PROBE"]


@pytest.mark.parametrize("line", WIZARD)
def test_wizard_commands_render_as_before_without_the_pen(line):
    def lines(macros):
        cmd, _, raw = line.partition(" ")
        if cmd not in macros:
            return [line]
        return run(macros, cmd, raw, state(pen=0))
    assert unrename(lines(NEW)) == lines(OLD)
    assert NEW["PID_HOTEND"]["gcode"] == OLD["PID_HOTEND"]["gcode"]


# --- PLOT_PEN, _PLOT_START, _PLOT_END ----------------------------------------------------------

def test_plot_pen_saves_the_flag():
    assert "SAVE_VARIABLE VARIABLE=plot_pen VALUE=1" in render("PLOT_PEN", raw="VALUE=1").splitlines()
    assert "SAVE_VARIABLE VARIABLE=plot_pen VALUE=0" in render("PLOT_PEN", pen=1, raw="VALUE=0").splitlines()
    for raw in ("", "VALUE=2", "VALUE=yes"):
        out = render("PLOT_PEN", raw=raw)
        assert refusal(out) and "SAVE_VARIABLE" not in out, raw


def test_plot_start_refusals():
    assert refusal(render("_PLOT_START", pen=0)) == "Pen not mounted: confirm it in the Plot tab"
    assert refusal(render("_PLOT_START", pen=None)) == "Pen not mounted: confirm it in the Plot tab"
    assert refusal(render("_PLOT_START", pen=1, ext_target=200.0)) == "Hotend or bed is heating: turn them off first"
    assert refusal(render("_PLOT_START", pen=1, bed_target=60.0)) == "Hotend or bed is heating: turn them off first"
    assert refusal(render("_PLOT_START", pen=1, homed="xy")) == "Home first (with the pen off)"
    assert refusal(render("_PLOT_START", pen=1, homed="")) == "Home first (with the pen off)"


def test_plot_start_passes_and_moves_nothing():
    out = run(NEW, "_PLOT_START", "", state(pen=1, filename="plot/a-r1-top.gcode", homed="xyz"))
    assert not refusal(out)
    assert not any(re.match(r"(G0|G1|G28|G91)\b", l) for l in out)
    assert "SET_GCODE_VARIABLE MACRO=CANCEL_PRINT VARIABLE=cancelled VALUE=False" in out
    assert "SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=plot_x VALUE=None" in out
    assert "SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=plot_y VALUE=None" in out
    assert NEW["PAUSE"]["vars"]["plot_x"] is None and NEW["PAUSE"]["vars"]["plot_y"] is None


def test_plot_end_lifts_10_relative_then_parks():
    out = run(NEW, "_PLOT_END", "", state(pen=1, filename="plot/a.gcode"))
    moves = [l for l in out if re.match(r"(G90|G91|G1)\b", l)]
    assert moves == ["G91", "G1 Z10.0 F480.0", "G90", "G1 X110.0 Y230.0 F9000.0"]
    assert not any(E_MOVE.search(l) or HEATER_CHANGE.match(l) for l in out)


# --- PAUSE / RESUME / CANCEL_PRINT -------------------------------------------------------------

PLOT = "plot/motor-r2-top.gcode"


def plot_lines(name, raw="", **kw):
    return run(NEW, name, raw, state(pen=1, filename=PLOT, **kw), macro_vars={"PAUSE": {"plot_x": 42.5, "plot_y": 77.25}})


def test_pause_resume_cancel_skip_e_moves_while_a_plot_runs():
    cases = [("PAUSE", "", {}), ("PAUSE", "PARK=0", {}), ("RESUME", "", {"paused": True}),
             ("CANCEL_PRINT", "", {}), ("CANCEL_PRINT", "", {"paused": True})]
    for name, raw, kw in cases:
        out = plot_lines(name, raw, **kw)
        assert out and not refusal(out), (name, out)
        assert not any(E_MOVE.search(l) for l in out), (name, out)
        assert not any(HEATER_CHANGE.match(l) for l in out), (name, out)
    # m600 or a hot extruder_temp left over from a print must not bring back purges or reheating
    out = run(NEW, "RESUME", "", state(pen=1, filename=PLOT, paused=True),
              macro_vars={"PAUSE": {"m600": True, "extruder_temp": 210.0}})
    assert not any(E_MOVE.search(l) or HEATER_CHANGE.match(l) for l in out)


def test_plot_pause_lifts_2_and_parks_off_the_plate():
    out = plot_lines("PAUSE", pos=(42.5, 77.25, 1.4))
    assert "PAUSE_BASE" in out
    assert "SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=plot_x VALUE=42.5" in out
    assert "SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=plot_y VALUE=77.25" in out
    assert "SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=extruder_temp VALUE=0" in out
    moves = [l for l in out if l.startswith("G1")]
    assert moves == ["G1 Z3.4 F480.0", "G1 X110.0 Y230.0 F9000.0"]
    assert out.index("PAUSE_BASE") < out.index(moves[0])


def test_plot_resume_returns_then_touches_down():
    out = plot_lines("RESUME", paused=True, pos=(110.0, 230.0, 3.4))
    moves = [l for l in out if l.startswith(("G1", "RESUME_BASE"))]
    # travel back at pen-up height, then RESUME_BASE restores the paused position: only Z goes down
    assert moves == ["G1 X42.5 Y77.25 F9000.0", "RESUME_BASE VELOCITY=8.0"]


def test_plot_resume_without_a_saved_position_only_touches_down():
    out = run(NEW, "RESUME", "", state(pen=1, filename=PLOT, paused=True), macro_vars={"PAUSE": {"plot_x": None, "plot_y": None}})
    assert [l for l in out if l.startswith(("G1", "RESUME_BASE"))] == ["RESUME_BASE VELOCITY=8.0"]
    assert not any(E_MOVE.search(l) or HEATER_CHANGE.match(l) for l in out)


def test_plot_cancel_lifts_10_and_parks():
    out = plot_lines("CANCEL_PRINT", pos=(42.5, 77.25, 1.4))
    assert [l for l in out if l.startswith("G1")] == ["G1 Z11.4 F480.0", "G1 X110.0 Y230.0 F9000.0"]
    assert "CANCEL_PRINT_BASE" in out
    out = plot_lines("CANCEL_PRINT", paused=True, pos=(110.0, 230.0, 3.4))
    assert [l for l in out if l.startswith("G1")] == ["G1 Z13.4 F480.0", "G1 X110.0 Y230.0 F9000.0"]


def test_plot_on_error_cancel_skips_extruding():   # on_error_gcode: CANCEL_PRINT, hotend cold
    out = run(NEW, "CANCEL_PRINT", "", state(pen=1, filename=PLOT, can_extrude=False))
    assert not any(E_MOVE.search(l) or l.startswith("RESPOND MSG=\"Nozzle too cold") for l in out)


PRINT_CASES = [
    ("PAUSE", "", {}, {}), ("PAUSE", "", {"paused": True}, {}), ("PAUSE", "X=10 Y=20 Z_MIN=50 REASON=m600", {}, {}),
    ("PAUSE", "PARK=0", {}, {"PAUSE": {"layer_trigger": True}}), ("PAUSE", "", {"ext_target": 215.0}, {}),
    ("RESUME", "", {}, {}), ("RESUME", "", {"paused": True, "homed": "xy"}, {}),
    ("RESUME", "", {"paused": True}, {"PAUSE": {"extruder_temp": 215.0}}),
    ("RESUME", "VELOCITY=50 KEEP_OFFSETS=1", {"paused": True, "ext_target": 215.0}, {"PAUSE": {"extruder_temp": 215.0, "m600": True}}),
    ("CANCEL_PRINT", "", {}, {}), ("CANCEL_PRINT", "", {"paused": True}, {}),
    ("CANCEL_PRINT", "", {}, {"CANCEL_PRINT": {"cancelled": True}}),
    ("CANCEL_PRINT", "", {"paused": True}, {"CANCEL_PRINT": {"cancelled": True}}),
    ("M600", "", {}, {}),
]


@pytest.mark.parametrize("filename,pstate", [
    ("part.gcode", None), ("", "standby"),
    ("plot/old.gcode", "complete"),    # a finished plot leaves its name in print_stats: an OctoPrint print after it is a print
    ("plot/old.gcode", "cancelled"), ("plot/old.gcode", "error"), ("plots/part.gcode", None), ("myplot/x.gcode", None)])
@pytest.mark.parametrize("case", PRINT_CASES, ids=lambda c: c[0] + ":" + c[1] + ":" + ",".join(sorted(c[2])))
def test_pause_unchanged_for_prints(filename, pstate, case):
    name, raw, kw, mv = case
    for pen in (0, None):
        st = state(pen=pen, filename=filename, pstate=pstate, **kw)
        assert run(NEW, name, raw, st, mv, expand=False) == run(OLD, name, raw, st, mv, expand=False)
        assert unrename(run(NEW, name, raw, st, mv)) == run(OLD, name, raw, st, mv)


# --- layer info: OctoPrint streams the print, so Klipper never resets print_stats between jobs ----------------

LAYER_RESET = "SET_PRINT_STATS_INFO_BASE TOTAL_LAYER=0"


def test_start_print_clears_the_last_prints_layers_before_anything_slow():
    # a reprint sends the same TOTAL_LAYER, which Klipper ignores, so the old CURRENT_LAYER showed every layer printed
    lines = run(NEW, "START_PRINT", "EXTRUDER_TEMP=220 BED_TEMP=60", state())
    assert lines.count(LAYER_RESET) == 1
    assert lines.index(LAYER_RESET) < 3


# --- pen art: between pens the head parks and the motors stay on for the swap -------------------------------

def test_plot_pen_done_parks_like_plot_end_and_holds_the_motors():
    out = run(NEW, "_PLOT_PEN_DONE", "", state(pen=1, filename="plot/a-r1-p1.gcode"))
    moves = [l for l in out if re.match(r"(G90|G91|G1)\b", l)]
    assert moves == ["G91", "G1 Z10.0 F480.0", "G90", "G1 X110.0 Y230.0 F9000.0"]
    assert "SET_IDLE_TIMEOUT TIMEOUT=3600" in out
    assert not any(E_MOVE.search(l) or HEATER_CHANGE.match(l) for l in out)


def test_plot_end_puts_the_idle_timeout_back():
    out = run(NEW, "_PLOT_END", "", state(pen=1, filename="plot/a.gcode"))
    assert any(l.startswith("SET_IDLE_TIMEOUT TIMEOUT=") and not l.endswith("=3600") for l in out), out
