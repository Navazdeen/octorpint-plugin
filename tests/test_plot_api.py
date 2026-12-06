"""Plot routes (spec §4, §5): the request handling behind /plugin/kobra_ui/plot/*, with Klipper mocked.

No test here reaches a printer: `klippy` records the scripts it is given."""
import base64
import io
import json
import os
import zipfile

import pytest

import plot_api
from plot_api import PlotApi
from plot_store import PlotStore

HERE = os.path.dirname(__file__)
ZIP_NAME = "Gerber_PCB_555 timer_2026-10-21.zip"
with open(os.path.join(HERE, "plot", "fixtures", ZIP_NAME), "rb") as _f:
    ZIP = _f.read()
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32
PNG_B64 = base64.b64encode(PNG).decode()
GCODE = "; KOBRA_PLOT v1\n; design: x\n_PLOT_START\nG1 X1 Y1\n_PLOT_END\n"

IDLE = {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby", "filename": ""},
        "idle_timeout": {"state": "Idle"}, "pause_resume": {"is_paused": False},
        "save_variables": {"variables": {"plot_pen": 1}}}


class Rig:
    def __init__(self, tmp):
        self.scripts = []
        self.klippy_result = (True, None)
        self.status = json.loads(json.dumps(IDLE))
        self.connected = True
        self.octoprint_busy = False
        self.saved = {}
        self.gdir = os.path.join(tmp, "gcodes", "plot")
        self.api = PlotApi(PlotStore(os.path.join(tmp, "plot")), self.gdir, os.path.join(tmp, "staging"),
                           lambda: dict(self.saved), self._save, self._klippy, self._state)

    def _save(self, s):
        self.saved = dict(s)

    def _klippy(self, script, timeout):
        self.scripts.append(script)
        return self.klippy_result

    def _state(self):
        return {"connected": self.connected, "status": self.status, "octoprint_busy": self.octoprint_busy}

    def running(self, filename, state="printing"):
        self.status["print_stats"] = {"state": state, "filename": filename}


@pytest.fixture
def rig(tmp_path):
    return Rig(str(tmp_path))


def new_design(rig, name=ZIP_NAME, data=ZIP):
    code, body = rig.api.upload([(name, data)], {"as": "new"})
    assert code == 200, body
    return body["design"]


def with_gcode(rig, layer="top"):
    did = new_design(rig)
    code, body = rig.api.save_gcode(did, 1, {"layer": layer, "text": GCODE})
    assert code == 200, body
    return did, body["file"]


# --- upload, proposal, revisions -------------------------------------------------------------------------
def test_upload_proposes_then_creates_with_meta(rig):
    code, body = rig.api.upload([(ZIP_NAME, ZIP)], {})
    assert code == 200 and body["proposal"] == {"design": None, "name": "555 timer"} and body["token"]
    code, made = rig.api.upload([], {"as": "new", "token": body["token"]})
    assert code == 200 and made["revision"] == 1
    d = rig.api.get(made["design"])[1]
    assert d["name"] == "555 timer" and d["original"] == ZIP_NAME
    r = d["revisions"][0]
    assert r["project"] == "555 timer" and r["generated"] == "2026-10-21 10:00:00"
    assert r["layers"] == ["top", "bottom", "drill", "outline"] and r["files"] == [ZIP_NAME]
    # the token is used up
    assert rig.api.upload([], {"as": "new", "token": body["token"]})[0] == 400


def test_second_zip_with_other_date_proposes_a_revision(rig):
    did = new_design(rig)
    other = "Gerber_PCB_555 timer_2026-10-22.zip"
    code, body = rig.api.upload([(other, ZIP)], {})
    assert body["proposal"] == {"design": did, "name": "555 timer"}
    code, made = rig.api.upload([], {"as": "revision", "design": did, "token": body["token"]})
    assert code == 200 and made == {"design": did, "revision": 2}
    # override: a new design from the same files
    code, body = rig.api.upload([(other, ZIP)], {})
    code, made = rig.api.upload([], {"as": "new", "token": body["token"], "name": "555 copy board"})
    assert code == 200 and made["design"] != did and rig.api.get(made["design"])[1]["name"] == "555 copy board"


def test_upload_size_meta_and_loose_files(rig):
    code, body = rig.api.upload([("Gerber_TopLayer.GTL", b"G04 EasyEDA v6.5.22, 2026-01-02 03:04:05*\nM02*\n"),
                                 ("Drill_PTH_Through.DRL", b"M48\nM30\n"), ("notes.txt", b"hello")],
                                {"as": "new", "meta": json.dumps({"size_mm": [30, 20]})})
    assert code == 200, body
    r = rig.api.get(body["design"])[1]["revisions"][0]
    assert r["layers"] == ["top", "drill"] and r["size_mm"] == [30, 20] and r["generated"] == "2026-01-02 03:04:05"


@pytest.mark.parametrize("form,code", [
    ({"as": "revision"}, 400),                                   # no design named
    ({"as": "revision", "design": "nope-1234"}, 404),
    ({"as": "revision", "design": "../etc"}, 404),
    ({"as": "maybe"}, 400),
    ({"as": "new", "meta": "{not json"}, 400),
    ({"as": "new", "meta": json.dumps({"size_mm": [-1, 5]})}, 400),
    ({"as": "new", "token": "0123456789abcdef"}, 400),          # unknown token (files also given: refused)
])
def test_upload_refusals(rig, form, code):
    assert rig.api.upload([(ZIP_NAME, ZIP)], form)[0] == code


@pytest.mark.parametrize("token", ["../../etc", "0123456789ABCDEF", "abc", "", "0123456789abcdef\n"])
def test_upload_token_must_be_ours(rig, token):
    assert rig.api.upload([], {"as": "new", "token": token})[0] == 400


@pytest.mark.parametrize("files", [
    [],
    [("..", b"x")], [(".hidden", b"x")], [("meta.json", b"x")], [("preview.png", b"x")], [("a\nb.gtl", b"x")],
    [("broken.zip", b"PK not really")],
    [("a.gtl", b"1"), ("b/a.gtl", b"2")],                       # same stored name twice
    [("f%d.gtl" % i, b"x") for i in range(21)],
])
def test_upload_file_refusals(rig, files):
    code, body = rig.api.upload(files, {"as": "new"})
    assert code == 400 and body["error"]
    assert rig.api.list()[1]["designs"] == []


def test_upload_strips_folders_from_names(rig):
    code, body = rig.api.upload([("../../evil/x.gtl", b"G04 x*\n")], {"as": "new"})
    assert code == 200
    assert rig.api.get(body["design"])[1]["revisions"][0]["files"] == ["x.gtl"]


def test_upload_too_big(rig, monkeypatch):
    monkeypatch.setattr(plot_api, "UPLOAD_MAX", 10)
    assert rig.api.upload([("a.gtl", b"x" * 11)], {"as": "new"})[0] == 400


def test_staging_expires(rig, monkeypatch):
    code, body = rig.api.upload([(ZIP_NAME, ZIP)], {})
    monkeypatch.setattr(plot_api, "STAGE_TTL", -1)
    rig.api.upload([(ZIP_NAME, ZIP)], {})  # any upload sweeps old tokens
    assert rig.api.upload([], {"as": "new", "token": body["token"]})[0] == 400


# --- design edits ------------------------------------------------------------------------------------------
def test_update_duplicate_delete(rig):
    did = new_design(rig)
    assert rig.api.update(did, {"name": "Timer board", "notes": "etched twice"})[0] == 200
    assert rig.api.update(did, {"settings": {"passes": 3, "rotate": 90}})[0] == 200
    d = rig.api.get(did)[1]
    assert (d["name"], d["notes"], d["settings"]) == ("Timer board", "etched twice", {"passes": 3, "rotate": 90})
    for bad in ({"name": ""}, {"notes": "x" * 2001}, {"settings": {"tip": 1}}, {"settings": {"passes": 9}}, ["x"]):
        assert rig.api.update(did, bad)[0] == 400
    code, body = rig.api.duplicate(did)
    assert code == 200 and body["design"] != did
    assert rig.api.delete(body["design"])[0] == 200
    assert rig.api.get(body["design"])[0] == 404
    assert rig.api.update("nope-1234", {"name": "x"})[0] == 404


def test_update_settings_flag(rig):
    assert PlotApi.update_needs_settings({"settings": {}}) and not PlotApi.update_needs_settings({"name": "x"})


def test_delete_revision_in_use_is_409(rig):
    did = new_design(rig)
    rig.api.upload([(ZIP_NAME, ZIP)], {"as": "revision", "design": did})
    assert rig.api.add_history(did, {"revision": 1, "layer": "top", "seconds": 60, "passes": 2, "pen_mm": 1000})[0] == 200
    code, body = rig.api.delete_revision(did, 1)
    assert code == 409 and "history" in body["error"]
    assert rig.api.delete_revision(did, 2)[0] == 200
    assert rig.api.delete_revision(did, 2)[0] == 404


def test_delete_removes_only_that_designs_gcode(rig):
    did, f = with_gcode(rig)
    other, g = with_gcode(rig)
    assert rig.api.delete(did)[0] == 200
    assert sorted(os.listdir(rig.gdir)) == [g]


def test_delete_revision_removes_its_gcode(rig):
    did = new_design(rig)
    rig.api.upload([(ZIP_NAME, ZIP)], {"as": "revision", "design": did})
    rig.api.save_gcode(did, 1, {"layer": "top", "text": GCODE})
    rig.api.save_gcode(did, 2, {"layer": "top", "text": GCODE})
    assert rig.api.delete_revision(did, 2)[0] == 200
    assert os.listdir(rig.gdir) == ["%s-r1-top.gcode" % did]


def test_delete_refused_while_its_plot_runs(rig):
    did, f = with_gcode(rig)
    rig.running("plot/" + f)
    assert rig.api.delete(did)[0] == 409
    assert rig.api.delete_revision(did, 1)[0] == 409
    assert rig.api.save_gcode(did, 1, {"layer": "top", "text": GCODE})[0] == 409
    assert os.path.exists(os.path.join(rig.gdir, f))


# --- files back to the browser -------------------------------------------------------------------------------
def test_file_comes_back_byte_identical(rig):
    did = new_design(rig)
    code, data, mime = rig.api.file(did, 1, ZIP_NAME)
    assert code == 200 and data == ZIP and mime == "application/octet-stream"


@pytest.mark.parametrize("did,n,name", [
    ("x", 1, ZIP_NAME), ("../plot", 1, ZIP_NAME), (None, 1, ZIP_NAME),
    ("OK", 0, ZIP_NAME), ("OK", -1, ZIP_NAME), ("OK", "1/../1", ZIP_NAME), ("OK", 99, ZIP_NAME),
    ("OK", 1, "../design.json"), ("OK", 1, ".."), ("OK", 1, "meta.json"), ("OK", 1, "preview.png"),
    ("OK", 1, "/etc/passwd"), ("OK", 1, "r1/" + ZIP_NAME), ("OK", 1, ZIP_NAME + "\n"),
])
def test_file_paths_stay_in_the_revision(rig, did, n, name):
    real = new_design(rig)
    code = rig.api.file(real if did == "OK" else did, n, name)[0]
    assert code == 404


def test_preview_save_and_get(rig):
    did = new_design(rig)
    assert rig.api.preview(did, 1)[0] == 404
    assert rig.api.save_preview(did, 1, {"preview_png_b64": PNG_B64})[0] == 200
    code, data, mime = rig.api.preview(did, 1)
    assert code == 200 and data == PNG and mime == "image/png"
    for bad in ({"preview_png_b64": "!!!"}, {"preview_png_b64": base64.b64encode(b"GIF89a").decode()}, {}):
        assert rig.api.save_preview(did, 1, bad)[0] == 400
    assert rig.api.save_preview(did, 7, {"preview_png_b64": PNG_B64})[0] == 404


# --- generated G-code -----------------------------------------------------------------------------------------
def test_save_gcode_writes_the_sd_file(rig):
    did = new_design(rig)
    code, body = rig.api.save_gcode(did, 1, {"layer": "bottom", "text": GCODE,
                                             "preview_png_b64": "data:image/png;base64," + PNG_B64})
    assert code == 200 and body == {"file": "%s-r1-bottom.gcode" % did}
    with open(os.path.join(rig.gdir, body["file"])) as f:
        assert f.read() == GCODE
    assert rig.api.preview(did, 1)[1] == PNG
    # replaced on regenerate
    rig.api.save_gcode(did, 1, {"layer": "bottom", "text": GCODE + "; again\n"})
    with open(os.path.join(rig.gdir, body["file"])) as f:
        assert f.read().endswith("; again\n")
    assert os.listdir(rig.gdir) == [body["file"]]  # no temp files left


@pytest.mark.parametrize("body", [
    {"layer": "top", "text": "G28\n" + GCODE},                  # missing the header
    {"layer": "top", "text": " ; KOBRA_PLOT v1\n"},
    {"layer": "top", "text": "; KOBRA_PLOT v10\n"},
    {"layer": "top", "text": b"; KOBRA_PLOT v1\n"},
    {"layer": "top"},
    {"layer": "top/../../x", "text": GCODE}, {"layer": "../top", "text": GCODE}, {"layer": "top\n", "text": GCODE},
    {"layer": "TOP", "text": GCODE}, {"layer": "middle", "text": GCODE}, {"text": GCODE},
    {"layer": "top", "text": GCODE, "preview_png_b64": "notbase64!"},
])
def test_save_gcode_refusals(rig, body):
    did = new_design(rig)
    assert rig.api.save_gcode(did, 1, body)[0] == 400
    assert not os.path.isdir(rig.gdir) or os.listdir(rig.gdir) == []


def test_save_gcode_cap(rig, monkeypatch):
    did = new_design(rig)
    assert plot_api.GCODE_MAX == 50 * 1024 * 1024
    monkeypatch.setattr(plot_api, "GCODE_MAX", len(GCODE))
    assert rig.api.save_gcode(did, 1, {"layer": "top", "text": GCODE})[0] == 200
    code, body = rig.api.save_gcode(did, 1, {"layer": "top", "text": GCODE + "x"})
    assert code == 400 and "50 MB" in body["error"]


@pytest.mark.parametrize("did,n", [("../x", 1), ("nope-1234", 1), ("OK", 5), ("OK", "1;"), ("OK", True)])
def test_save_gcode_needs_a_real_revision(rig, did, n):
    real = new_design(rig)
    assert rig.api.save_gcode(real if did == "OK" else did, n, {"layer": "top", "text": GCODE})[0] == 404


# --- start / pause / resume / stop ------------------------------------------------------------------------------
def test_start_sends_exactly_sdcard_print_file(rig):
    did, f = with_gcode(rig)
    code, body = rig.api.start({"file": f})
    assert code == 200 and body == {"started": f}
    assert rig.scripts == ['SDCARD_PRINT_FILE FILENAME="plot/%s"' % f]


@pytest.mark.parametrize("name", [
    "../x.gcode", "a/b.gcode", "plot/x-1234-r1-top.gcode", 'x-1234-r1-top".gcode', "x-1234-r1-top.gcode\nG28",
    "x-1234-r1-top.gcode\n", "x-1234-r1-top.gcode\" G28", "x-1234-r1-top.gcode'", "x-1234-r1-top.gcode ", "",
    None, 7, ["x"], "x-1234-r1-top.gco", "X-1234-r1-top.gcode", "x-1234-r1-side.gcode", "x-1234-r-top.gcode",
    "..\\x-1234-r1-top.gcode", "x-1234-r1-top.gcode\x00",
])
def test_start_refuses_bad_names_before_klipper(rig, name):
    code, body = rig.api.start({"file": name})
    assert code == 400 and rig.scripts == []


def test_start_refuses_missing_or_foreign_files(rig):
    assert rig.api.start({"file": "gone-1234-r1-top.gcode"})[0] == 404
    os.makedirs(rig.gdir, exist_ok=True)
    with open(os.path.join(rig.gdir, "evil-1234-r1-top.gcode"), "w") as f:
        f.write("G28\n")  # put there by something else: not a plot file
    assert rig.api.start({"file": "evil-1234-r1-top.gcode"})[0] == 400
    assert rig.scripts == []


@pytest.mark.parametrize("change,needle", [
    (lambda r: r.status["save_variables"]["variables"].update(plot_pen=0), "Pen not mounted"),
    (lambda r: r.status["save_variables"].update(variables={}), "Pen not mounted"),       # unset = 0
    (lambda r: setattr(r, "connected", False), "Klipper"),
    (lambda r: r.status["webhooks"].update(state="startup"), "Klipper"),
    (lambda r: r.running("benchy.gcode"), "printing"),
    (lambda r: r.running("plot/other-1234-r1-top.gcode", "paused"), "printing"),
    (lambda r: r.status["idle_timeout"].update(state="Printing"), "busy"),
    (lambda r: r.status["pause_resume"].update(is_paused=True), "paused"),
    (lambda r: setattr(r, "octoprint_busy", True), "OctoPrint"),
])
def test_start_409_unless_ready_idle_and_pen_mounted(rig, change, needle):
    did, f = with_gcode(rig)
    change(rig)
    code, body = rig.api.start({"file": f})
    assert code == 409 and needle in body["error"] and rig.scripts == []


def test_start_reports_klipper_error(rig):
    did, f = with_gcode(rig)
    rig.klippy_result = (False, "File not found")
    code, body = rig.api.start({"file": f})
    assert code == 502 and body["error"] == "File not found"


@pytest.mark.parametrize("action,state,script", [("pause", "printing", "PAUSE"), ("resume", "paused", "RESUME"),
                                                 ("stop", "printing", "CANCEL_PRINT"), ("stop", "paused", "CANCEL_PRINT")])
def test_pause_resume_stop_on_a_running_plot(rig, action, state, script):
    rig.running("plot/x-1234-r1-top.gcode", state)
    code, body = rig.api.control(action)
    assert code == 200 and rig.scripts == [script]


@pytest.mark.parametrize("action,filename,state", [
    ("pause", "", "standby"), ("resume", "plot/x-1234-r1-top.gcode", "printing"),
    ("pause", "plot/x-1234-r1-top.gcode", "paused"), ("stop", "plot/x-1234-r1-top.gcode", "complete"),
    ("stop", "benchy.gcode", "printing"), ("pause", "benchy.gcode", "printing"), ("resume", "benchy.gcode", "paused"),
])
def test_pause_resume_stop_refused_without_a_plot(rig, action, filename, state):
    rig.running(filename, state)
    assert rig.api.control(action)[0] == 409 and rig.scripts == []


def test_control_unknown_action(rig):
    assert rig.api.control("G28")[0] == 404 and rig.scripts == []


# --- pen flag ---------------------------------------------------------------------------------------------------
def test_pen_flag(rig):
    assert rig.api.pen({"mounted": True}) == (200, {"mounted": True})
    assert rig.api.pen({"mounted": False}) == (200, {"mounted": False})
    assert rig.scripts == ["PLOT_PEN VALUE=1", "PLOT_PEN VALUE=0"]
    for bad in ({"mounted": "yes"}, {"mounted": 1}, {}, ["x"]):
        assert rig.api.pen(bad)[0] == 400
    assert len(rig.scripts) == 2


def test_pen_off_refused_while_plotting(rig):
    rig.running("plot/x-1234-r1-top.gcode")
    assert rig.api.pen({"mounted": False})[0] == 409 and rig.scripts == []


@pytest.mark.parametrize("busy", [lambda r: r.running("benchy.gcode"), lambda r: r.running("benchy.gcode", "paused"),
                                  lambda r: setattr(r, "octoprint_busy", True)])
def test_pen_on_refused_during_a_print(rig, busy):
    busy(rig)
    assert rig.api.pen({"mounted": True})[0] == 409 and rig.scripts == []


def test_pen_flag_needs_klipper(rig):
    rig.connected = False
    assert rig.api.pen({"mounted": True})[0] == 409 and rig.scripts == []


# --- history -----------------------------------------------------------------------------------------------------
def test_history_and_pen_metres(rig):
    did = new_design(rig)
    code, body = rig.api.add_history(did, {"revision": 1, "layer": "top", "seconds": 600, "passes": 2,
                                           "pen_mm": 12500, "stroke_png_b64": PNG_B64})
    assert code == 200
    hid = body["id"]
    d = rig.api.get(did)[1]
    assert d["history"][0]["pen_mm"] == 12500 and "stroke_png_b64" not in d["history"][0]
    assert os.path.exists(os.path.join(rig.api.store.root, did, "history", hid + ".png"))
    assert rig.api.history_image(did, hid)[1] == PNG
    assert rig.api.settings_get()[1]["settings"]["penUsedM"] == 12.5
    assert rig.api.set_result(did, hid, {"result": "bridged", "note": "pad 3"})[0] == 200
    assert rig.api.get(did)[1]["history"][0]["result"] == "bridged"
    assert rig.api.set_result(did, hid, {"result": "great"})[0] == 400
    assert rig.api.set_result(did, "deadbeef", {"result": "clean"})[0] == 404
    assert rig.api.set_result(did, "../x", {"result": "clean"})[0] == 404


@pytest.mark.parametrize("bad", [
    {"revision": 9, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 1},
    {"revision": 1, "layer": "side", "seconds": 1, "passes": 1, "pen_mm": 1},
    {"revision": 1, "layer": "top", "seconds": -1, "passes": 1, "pen_mm": 1},
    {"revision": 1, "layer": "top", "seconds": 1, "passes": 4, "pen_mm": 1},
    {"revision": 1, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": "1"},
    {"revision": 1, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 1, "result": "nice"},
    {"revision": 1, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 1, "note": "x" * 2001},
    {"revision": 1, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 1, "stroke_png_b64": "AAAA"},
])
def test_history_refusals_leave_nothing(rig, bad):
    did = new_design(rig)
    assert rig.api.add_history(did, bad)[0] == 400
    assert rig.api.get(did)[1]["history"] == [] and rig.api.settings_get()[1]["settings"]["penUsedM"] == 0


# --- settings ------------------------------------------------------------------------------------------------------
def test_settings_get_post(rig):
    code, body = rig.api.settings_get()
    assert body["settings"] == body["defaults"] and body["limits"]["tip"] == {"min": 0.1, "max": 2.0}
    code, body = rig.api.settings_post({"settings": {"tip": 0.5, "penOffset": [28, 0]}})
    assert code == 200 and body["settings"]["tip"] == 0.5 and rig.saved["penOffset"] == [28, 0]
    code, body = rig.api.settings_post({"settings": {"drawSpeed": 81}})
    assert code == 400 and "drawSpeed" in body["error"] and rig.saved["tip"] == 0.5
    # the pen metres change only by drawing or New pen
    rig.api.settings_post({"settings": {"penUsedM": 99}})
    assert rig.api.settings_get()[1]["settings"]["penUsedM"] == 0
    assert rig.api.settings_post(["x"])[0] == 400


def test_bad_stored_settings_fall_back_per_key(rig):
    rig.saved = {"tip": 99, "drawSpeed": 30, "junk": 1}
    s = rig.api.settings_get()[1]["settings"]
    assert s["tip"] == 0.4 and s["drawSpeed"] == 30 and "junk" not in s


def test_old_default_plate_reads_as_the_largest_safe_area(rig):
    rig.saved = {"plate": [70, 100], "tip": 0.5}
    assert rig.api.settings_get()[1]["settings"]["plate"] is None
    rig.saved = {"plate": [150, 120]}                     # a size somebody chose stays
    assert rig.api.settings_get()[1]["settings"]["plate"] == [150, 120]


def test_new_pen_resets_metres(rig):
    did = new_design(rig)
    rig.api.add_history(did, {"revision": 1, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 3000})
    assert rig.api.new_pen() == (200, {"penUsedM": 0})
    assert rig.api.settings_get()[1]["settings"]["penUsedM"] == 0


# --- helpers -------------------------------------------------------------------------------------------------------
def test_plot_running():
    assert plot_api.plot_running({"print_stats": {"state": "printing", "filename": "plot/a.gcode"}})
    assert plot_api.plot_running({"print_stats": {"state": "paused", "filename": "plot/a.gcode"}})
    assert not plot_api.plot_running({"print_stats": {"state": "complete", "filename": "plot/a.gcode"}})
    assert not plot_api.plot_running({"print_stats": {"state": "printing", "filename": "benchy.gcode"}})
    assert not plot_api.plot_running({})


def test_display_name():
    assert plot_api.display_name("Gerber_PCB_Motor driver_2026-10-22.zip") == "Motor driver"
    assert plot_api.display_name("C:\\x\\Gerber_PCB_555 timer_2026-10-21.zip") == "555 timer"
    assert plot_api.display_name("board.GTL") == "board"
    assert plot_api.display_name(".zip") == "Untitled board"


def test_zip_layers_read_only_headers():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("a.GBL", "G04 EasyEDA v6, 2026-02-03 04:05:06*\n")
        z.writestr("x.GM1", "")
        z.writestr("d.TXT", "M48\n")
        z.writestr("readme.txt", "hello")
    meta = plot_api.read_meta([("b.zip", buf.getvalue())])
    assert meta["layers"] == ["bottom", "drill", "outline"] and meta["generated"] == "2026-02-03 04:05:06"


# --- fix round 1 ------------------------------------------------------------------------------------------------
def _put(rig, name):
    os.makedirs(rig.gdir, exist_ok=True)
    with open(os.path.join(rig.gdir, name), "w") as f:
        f.write(GCODE)


def _design_with_id(rig, did):
    """A design whose id is chosen, so one id can be a prefix of another's G-code name."""
    root = rig.api.store.root
    os.makedirs(os.path.join(root, did, "r1"), exist_ok=True)
    with open(os.path.join(root, did, "design.json"), "w") as f:
        json.dump({"id": did, "name": did, "original": "", "notes": "", "settings": {}, "created": 1,
                   "revisions": [{"n": 1, "files": []}], "history": []}, f)


def test_gcode_owner_parses_the_whole_name():
    assert plot_api.gcode_owner("foo-80fe-r1-top.gcode") == ("foo-80fe", 1)
    assert plot_api.gcode_owner("foo-80fe-r1-top-302f-r1-top.gcode") == ("foo-80fe-r1-top-302f", 1)
    assert plot_api.gcode_owner("foo-80fe-r12-bottom.gcode") == ("foo-80fe", 12)
    assert plot_api.gcode_owner("foo-80fe-r1-top.gcode\n") is None and plot_api.gcode_owner("x.gcode") is None


def test_delete_revision_keeps_another_designs_gcode_with_a_prefix_name(rig):
    _design_with_id(rig, "foo-80fe")
    _design_with_id(rig, "foo-80fe-r1-top-302f")
    mine, theirs = "foo-80fe-r1-top.gcode", "foo-80fe-r1-top-302f-r1-top.gcode"
    _put(rig, mine)
    _put(rig, theirs)
    assert rig.api.delete_revision("foo-80fe", 1)[0] == 200
    assert os.listdir(rig.gdir) == [theirs]
    _put(rig, mine)
    assert rig.api.delete("foo-80fe")[0] == 200
    assert os.listdir(rig.gdir) == [theirs]


def test_no_false_409_when_another_design_with_a_prefix_name_plots(rig):
    _design_with_id(rig, "foo-80fe")
    _design_with_id(rig, "foo-80fe-r1-top-302f")
    rig.running("plot/foo-80fe-r1-top-302f-r1-top.gcode")
    assert rig.api.save_gcode("foo-80fe", 1, {"layer": "top", "text": GCODE})[0] == 200
    assert rig.api.delete_revision("foo-80fe", 1)[0] == 200
    assert rig.api.delete("foo-80fe")[0] == 200
    assert rig.api.delete("foo-80fe-r1-top-302f")[0] == 409  # its own plot still blocks it


@pytest.mark.parametrize("rev", [True, False, 1.0, "1"])
def test_history_revision_must_be_a_whole_number(rig, rev):
    did = new_design(rig)
    assert rig.api.add_history(did, {"revision": rev, "layer": "top", "seconds": 1, "passes": 1, "pen_mm": 1})[0] == 400
    assert rig.api.get(did)[1]["history"] == []


# --- a finished plot left selected in OctoPrint (it polls M27 every second while an SD file is selected) ---------------
class FakePrinter:
    def __init__(self, path, origin="sdcard"):
        self.job = {"file": {"name": path, "path": path, "origin": origin}} if path else {"file": {"name": None, "path": None, "origin": None}}
        self.unselected = 0

    def get_current_job(self):
        return self.job

    def unselect_file(self):
        self.unselected += 1
        self.job = {"file": {"name": None, "path": None, "origin": None}}


def _ps(state, filename):
    return {"print_stats": {"state": state, "filename": filename}}


@pytest.mark.parametrize("state", ["complete", "cancelled", "error", "standby"])
def test_finished_plot_file_is_unselected(state):
    pr = FakePrinter("plot/d-r1-top.gcode")
    assert plot_api.release_finished_plot(pr, _ps(state, "plot/d-r1-top.gcode"), True, False) is True
    assert pr.unselected == 1
    # nothing selected any more: a second push does nothing
    assert plot_api.release_finished_plot(pr, _ps(state, "plot/d-r1-top.gcode"), True, False) is False
    assert pr.unselected == 1


def test_plot_file_kept_while_it_runs_or_is_paused():
    for state in ("printing", "paused"):
        pr = FakePrinter("plot/d-r1-top.gcode")
        assert plot_api.release_finished_plot(pr, _ps(state, "plot/d-r1-top.gcode"), True, False) is False
        assert pr.unselected == 0


def test_plot_file_kept_while_octoprint_is_busy():
    pr = FakePrinter("plot/d-r1-top.gcode")
    assert plot_api.release_finished_plot(pr, _ps("complete", "plot/d-r1-top.gcode"), True, True) is False
    assert pr.unselected == 0


def test_plot_file_kept_while_klipper_is_unknown():
    pr = FakePrinter("plot/d-r1-top.gcode")
    assert plot_api.release_finished_plot(pr, {}, False, False) is False
    assert pr.unselected == 0


def test_other_selections_are_left_alone():
    for path, origin in (("benchy.gcode", "local"), ("plot/d-r1-top.gcode", "local"), ("other.gcode", "sdcard"), (None, None)):
        pr = FakePrinter(path, origin) if path else FakePrinter(None)
        assert plot_api.release_finished_plot(pr, _ps("complete", "plot/d-r1-top.gcode"), True, False) is False
        assert pr.unselected == 0


def test_selection_of_an_older_plot_while_another_runs_is_released():
    pr = FakePrinter("/plot/old-r1-top.gcode")
    assert plot_api.release_finished_plot(pr, _ps("printing", "plot/new-r2-top.gcode"), True, False) is True


def test_printer_errors_are_swallowed():
    class Broken(FakePrinter):
        def get_current_job(self):
            raise RuntimeError("no printer")
    assert plot_api.release_finished_plot(Broken("x"), _ps("complete", "plot/x"), True, False) is False


def test_m27_replies_are_quiet():
    import re
    import importlib.util
    src = open(os.path.join(os.path.dirname(__file__), "..", "kobra_ui", "__init__.py")).read()
    m = re.search(r'^QUIET_RECEIVED = (re\.compile\(.*\))$', src, re.M)
    quiet = eval(m.group(1), {"re": re})
    for line in ("Not SD printing.", "SD printing byte 139848/760796", "ok T:20.0 /0.0", "T:20 B:20"):
        assert quiet.match(line), line
    for line in ("!! Pen mounted: take it off first", "// Klipper state: Ready", "SD card ok"):
        assert not quiet.match(line), line


# --- a 3D print started while the pen is mounted: cancelled at once (spec §5.3) --------------------------------------
class CancelPrinter:
    def __init__(self):
        self.cancelled = 0

    def cancel_print(self, *a, **k):
        self.cancelled += 1


def _pen(v):
    return {"save_variables": {"variables": {"plot_pen": v}}}


def test_print_with_pen_mounted_is_cancelled():
    pr = CancelPrinter()
    n = plot_api.refuse_print_with_pen(pr, {"path": "benchy.gcode", "origin": "local"}, _pen(1))
    assert pr.cancelled == 1
    assert n["title"] == "Print cancelled: the pen is mounted" and "take it off" in n["text"].lower()


def test_print_without_pen_or_plot_file_goes_on():
    for payload, status in (({"path": "benchy.gcode", "origin": "local"}, _pen(0)), ({"path": "benchy.gcode"}, {}),
                            ({"path": "plot/d-r1-top.gcode", "origin": "sdcard"}, _pen(1)), ({"path": "/plot/d-r1-top.gcode"}, _pen(1))):
        pr = CancelPrinter()
        assert plot_api.refuse_print_with_pen(pr, payload, status) is None
        assert pr.cancelled == 0


def test_print_with_pen_cancel_error_still_reports():
    class Broken(CancelPrinter):
        def cancel_print(self, *a, **k):
            raise RuntimeError("not printing")
    assert plot_api.refuse_print_with_pen(Broken(), {"name": "x.gcode"}, _pen(1))["title"].startswith("Print cancelled")


# --- pen art ----------------------------------------------------------------------------------------------------

SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0 L10 10" stroke="#f00" fill="none"/></svg>'
ART_PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 64


@pytest.mark.parametrize("name,data,kind", [("spiro.svg", SVG, "art-lines"), ("sunset.png", ART_PNG, "art-traced"), ("logo.SVG", SVG, "art-traced")])
def test_art_upload_creates_an_art_design(rig, name, data, kind):
    code, body = rig.api.upload([(name, data)], {"as": "new", "meta": json.dumps({"kind": kind})})
    assert code == 200, body
    code, d = rig.api.get(body["design"])
    meta = d["revisions"][-1]
    assert meta["kind"] == kind and meta["layers"] == ["art"]


@pytest.mark.parametrize("files,form", [
    ([("a.svg", SVG), ("b.png", ART_PNG)], {"as": "new"}),                                      # one picture per design
    ([("a.svg", SVG)], {"as": "new", "meta": json.dumps({"kind": "art-photo"})}),
    ([("a.svg", SVG)], {"as": "new", "meta": json.dumps({"kind": "pcb"})}),                 # a picture is never a board
])
def test_art_upload_refusals(rig, files, form):
    code, body = rig.api.upload(files, form)
    assert code == 400, body


def test_art_gcode_is_saved_per_pen(rig):
    code, body = rig.api.upload([("spiro.svg", SVG)], {"as": "new", "meta": json.dumps({"kind": "art-lines"})})
    did = body["design"]
    for k in (1, 2, 16):
        code, out = rig.api.save_gcode(did, 1, {"layer": "p%d" % k, "text": "; KOBRA_PLOT v1\n_PLOT_START\n_PLOT_PEN_DONE\n"})
        assert code == 200 and out["file"] == "%s-r1-p%d.gcode" % (did, k), out
    for bad in ("p0", "p17", "p01", "pen1"):
        code, out = rig.api.save_gcode(did, 1, {"layer": bad, "text": "; KOBRA_PLOT v1\n"})
        assert code == 400, bad
    assert plot_api.gcode_owner("%s-r1-p3.gcode" % did) == (did, 1)


def test_art_history_keeps_its_pens_and_leaves_the_pcb_pen_counter_alone(rig):
    code, body = rig.api.upload([("spiro.svg", SVG)], {"as": "new", "meta": json.dumps({"kind": "art-lines"})})
    did = body["design"]
    pens = [{"id": "red", "name": "Red", "mm": 1200.5, "skipped": False}, {"id": "black", "name": "Black", "mm": 0, "skipped": True}]
    code, out = rig.api.add_history(did, {"revision": 1, "layer": "art", "seconds": 600, "passes": 1, "pen_mm": 1200.5, "pens": pens})
    assert code == 200, out
    h = rig.api.get(did)[1]["history"][-1]
    assert h["layer"] == "art" and h["pens"] == pens
    assert rig.api.settings_get()[1]["settings"]["penUsedM"] == 0
    for bad in ([{"id": "red"}], [{"id": "red", "name": "Red", "mm": -1, "skipped": False}], "red"):
        code, out = rig.api.add_history(did, {"revision": 1, "layer": "art", "seconds": 1, "passes": 1, "pen_mm": 0, "pens": bad})
        assert code == 400, bad


# --- pen studio (spec 2026-12-06 §5, §6) -------------------------------------------------------------------------

SHEET = b'<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="190mm" viewBox="0 0 180 190"><path d="M12 12 L40 12" fill="none" stroke="#1a237e"/></svg>'


def pen_meta(kind="pen-note", **pengpt):
    p = {"mode": "write" if kind == "pen-note" else "draw", "text": "hi", "hand": "sam"}
    p.update(pengpt)
    return json.dumps({"kind": kind, "size_mm": [180, 190], "pengpt": p})


def sheets(n):
    return [("sheet-%02d.svg" % (i + 1), SHEET) for i in range(n)]


def test_pen_note_upload_creates_sheets(rig):
    code, body = rig.api.upload(sheets(3), {"as": "new", "name": "Letter", "meta": pen_meta()})
    assert code == 200, body
    rev = rig.api.get(body["design"])[1]["revisions"][-1]
    assert rev["kind"] == "pen-note" and rev["layers"] == ["art"]
    assert rev["files"] == ["sheet-01.svg", "sheet-02.svg", "sheet-03.svg"]
    assert rev["pengpt"]["hand"] == "sam" and rev["pengpt"]["text"] == "hi"


@pytest.mark.parametrize("files,meta,needle", [
    (sheets(21), pen_meta(), "20"),
    (sheets(2) + [("sheet-03.png", ART_PNG)], pen_meta(), "sheet-NN.svg"),
    ([("notes.svg", SHEET)], pen_meta(), "sheet-NN.svg"),
    (sheets(1), pen_meta(text="x" * 65537), "64 KB"),
    (sheets(1), pen_meta(colour="red"), "colour"),
    (sheets(1), pen_meta(mode="sing"), "mode"),
    (sheets(1), pen_meta(neat=float("nan")), "neat"),
])
def test_pen_note_refusals(rig, files, meta, needle):
    code, body = rig.api.upload(files, {"as": "new", "meta": meta})
    assert code == 400, body
    assert needle in body["error"], body


def test_pen_drawing_upload_one_svg(rig):
    meta = pen_meta("pen-drawing", prompt="a cat", seed=3, sizeMm=120)
    code, body = rig.api.upload([("drawing.svg", SHEET)], {"as": "new", "meta": meta})
    assert code == 200, body
    rev = rig.api.get(body["design"])[1]["revisions"][-1]
    assert rev["kind"] == "pen-drawing" and rev["files"] == ["drawing.svg"] and rev["pengpt"]["prompt"] == "a cat"
    code, body = rig.api.upload([("drawing.svg", SHEET), ("sheet-01.svg", SHEET)], {"as": "new", "meta": meta})
    assert code == 400, body
    code, body = rig.api.upload([("cat.svg", SHEET)], {"as": "new", "meta": meta})
    assert code == 400, body


def test_pen_revision_without_pengpt_is_refused(rig):
    code, body = rig.api.upload(sheets(1), {"as": "new", "meta": json.dumps({"kind": "pen-note"})})
    assert code == 400 and "pengpt" in body["error"], body


def test_sheet_gcode_names(rig):
    code, body = rig.api.upload(sheets(3), {"as": "new", "meta": pen_meta()})
    did = body["design"]
    for k in (1, 3, 20):
        code, out = rig.api.save_gcode(did, 1, {"layer": "s%d" % k, "text": GCODE})
        assert code == 200 and out["file"] == "%s-r1-s%d.gcode" % (did, k), out
    for bad in ("s0", "s21", "s01", "sheet1"):
        code, out = rig.api.save_gcode(did, 1, {"layer": bad, "text": GCODE})
        assert code == 400, bad
    assert plot_api.gcode_owner("%s-r1-s3.gcode" % did) == (did, 1)
    code, out = rig.api.start({"file": "%s-r1-s3.gcode" % did})
    assert code == 200, out
    assert rig.scripts[-1] == 'SDCARD_PRINT_FILE FILENAME="plot/%s-r1-s3.gcode"' % did


def test_a_twenty_sheet_note_is_recorded_in_the_history(rig):
    # review finding: one history entry lists every sheet; a note has up to 20 sheets, pen art up to 16 pens
    code, body = rig.api.upload(sheets(20), {"as": "new", "name": "Long", "meta": pen_meta()})
    assert code == 200, body
    did = body["design"]
    pens = [{"id": "s%d" % (i + 1), "name": "Sheet %d" % (i + 1), "mm": 100.0, "skipped": False} for i in range(20)]
    code, out = rig.api.add_history(did, {"revision": 1, "layer": "art", "seconds": 60, "passes": 1, "pen_mm": 2000.0, "pens": pens})
    assert code == 200, out
    assert len(rig.api.get(did)[1]["history"][-1]["pens"]) == 20
    code, out = rig.api.add_history(did, {"revision": 1, "layer": "art", "seconds": 60, "passes": 1, "pen_mm": 0,
                                          "pens": pens + [{"id": "s21", "name": "Sheet 21", "mm": 0, "skipped": True}]})
    assert code == 400, out
