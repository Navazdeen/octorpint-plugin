import json
import os

import pytest

from plot_store import PlotStore, match_design, InUse


def test_match_design_ignores_date_and_rev_suffixes():
    ds = [{"id": "motor-1a2b", "name": "Motor driver", "original": "Gerber_PCB_Motor driver_2026-10-12.zip", "revisions": []}]
    assert match_design(ds, None, "Gerber_PCB_Motor driver_2026-10-22.zip") == "motor-1a2b"
    assert match_design(ds, None, "motor driver-v3.zip") == "motor-1a2b"
    assert match_design(ds, None, "Motor driver_rev3.zip") == "motor-1a2b"
    assert match_design(ds, None, "Motor driver r4.zip") == "motor-1a2b"
    assert match_design(ds, None, "Motor driver (1).zip") == "motor-1a2b"
    assert match_design(ds, "MOTOR DRIVER", "x.zip") == "motor-1a2b"
    assert match_design(ds, None, "Gerber_PCB_Relay.zip") is None


def test_match_design_uses_revision_project():
    ds = [{"id": "a-1111", "name": "Renamed", "original": "x.zip", "revisions": [{"n": 1, "project": "Old name"}]}]
    assert match_design(ds, "Old name", "whatever.zip") == "a-1111"


def test_round_trip_and_revisions(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("Motor driver", "Gerber_PCB_Motor driver.zip")
    assert did.startswith("motor-driver-")
    assert s.add_revision(did, {"a.gtl": b"1", "a.gko": b"2"}, {"project": "Motor driver", "size_mm": [10, 20]}) == 1
    assert s.add_revision(did, {"a.gtl": b"3"}, {}) == 2
    d = s.get(did)
    assert [r["n"] for r in d["revisions"]] == [1, 2]
    assert (tmp_path / did / "r1" / "a.gtl").read_bytes() == b"1"
    assert json.load(open(tmp_path / did / "r1" / "meta.json"))["project"] == "Motor driver"
    s.save_image(did, "r1/preview.png", b"png")
    assert (tmp_path / did / "r1" / "preview.png").read_bytes() == b"png"
    s.rename(did, "New")
    s.set_notes(did, "hi")
    s.set_settings(did, {"speed": 20})
    d = s.get(did)
    assert (d["name"], d["notes"], d["settings"]) == ("New", "hi", {"speed": 20})


def test_revision_in_use_cannot_be_deleted(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.add_revision(did, {"a.gtl": b"1"}, {})
    s.add_revision(did, {"a.gtl": b"2"}, {})
    s.add_history(did, {"revision": 1, "layer": "top"})
    with pytest.raises(InUse):
        s.delete_revision(did, 1)
    assert (tmp_path / did / "r1" / "a.gtl").exists()
    s.delete_revision(did, 2)
    assert not (tmp_path / did / "r2").exists()
    assert s.add_revision(did, {"a.gtl": b"3"}, {}) == 2


def test_corrupt_design_json_falls_back(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.set_notes(did, "good")
    s.set_notes(did, "newer")
    (tmp_path / did / "design.json").write_text("{garbage")
    assert s.get(did)["notes"] == "good"
    s.set_notes(did, "after")  # a save after corruption keeps working
    assert s.get(did)["notes"] == "after"


def test_duplicate_copies_revisions_not_history(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.add_revision(did, {"a.gtl": b"1"}, {})
    s.add_history(did, {"revision": 1})
    s.set_settings(did, {"speed": 5})
    new = s.duplicate(did)
    d = s.get(new)
    assert new != did and d["name"] == "A copy"
    assert [r["n"] for r in d["revisions"]] == [1] and d["history"] == [] and d["settings"] == {"speed": 5}
    assert (tmp_path / new / "r1" / "a.gtl").read_bytes() == b"1"
    s.delete(did)
    assert [x["id"] for x in s.list()] == [new]


def test_limits(tmp_path):
    s = PlotStore(str(tmp_path))
    with pytest.raises(ValueError):
        s.create("x" * 81, "a.zip")
    did = s.create("x" * 80, "a.zip")
    with pytest.raises(ValueError):
        s.set_notes(did, "n" * 2001)
    with pytest.raises(ValueError):
        s.add_revision(did, {"f%d" % i: b"" for i in range(21)}, {})
    with pytest.raises(ValueError):
        s.add_revision(did, {"big": b"0" * (20 * 1024 * 1024 + 1)}, {})
    s.add_revision(did, {"a": b"1"}, {})
    hid = s.add_history(did, {"revision": 1})
    with pytest.raises(ValueError):
        s.set_result(did, hid, "great", "")
    with pytest.raises(ValueError):
        s.save_image(did, "../evil.png", b"")
    s.save_image(did, "history/%s.png" % hid, b"p")


def test_list_summary(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.add_revision(did, {"a.gtl": b"1"}, {"size_mm": [30, 40], "layers": ["top"]})
    assert s.list()[0]["drawn_count"] == 0 and s.list()[0]["last_result"] is None
    h1 = s.add_history(did, {"revision": 1, "created": 100})
    h2 = s.add_history(did, {"revision": 1, "created": 200})
    s.set_result(did, h1, "clean", "")
    s.set_result(did, h2, "bridged", "short")
    row = s.list()[0]
    assert row["drawn_count"] == 2 and row["last_result"] == "bridged" and row["last_drawn"] == 200
    assert row["size_mm"] == [30, 40] and row["layers"] == ["top"] and row["name"] == "A"
    # the latest revision number (the Library's thumbnail is that revision's preview.png) and how many there are
    assert row["revision"] == 1 and row["revisions"] == 1
    s.add_revision(did, {"a.gtl": b"2"}, {})
    assert s.list()[0]["revision"] == 2 and s.list()[0]["revisions"] == 2


def _only(tmp_path, names):
    assert sorted(os.listdir(tmp_path)) == sorted(names)


def test_bad_file_names_leave_nothing_behind(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    for bad in ("a\x00b.gtl", "x" * 300, "a\nb"):
        with pytest.raises((ValueError, OSError)):
            s.add_revision(did, {"ok.gtl": b"1", bad: b"2"}, {})
    assert os.listdir(tmp_path / did) == ["design.json"]
    assert s.add_revision(did, {"new.gtl": b"3"}, {}) == 1
    assert sorted(os.listdir(tmp_path / did / "r1")) == ["meta.json", "new.gtl"]


def test_failed_save_rolls_back_revision(tmp_path, monkeypatch):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    monkeypatch.setattr(s, "_save", lambda d: (_ for _ in ()).throw(OSError("disk")))
    with pytest.raises(OSError):
        s.add_revision(did, {"a.gtl": b"1"}, {})
    assert os.listdir(tmp_path / did) == ["design.json"]


def test_failing_duplicate_leaves_no_design(tmp_path, monkeypatch):
    import shutil
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.add_revision(did, {"a.gtl": b"1"}, {})
    monkeypatch.setattr(shutil, "copytree", lambda *a, **k: (_ for _ in ()).throw(OSError("disk")))
    with pytest.raises(OSError):
        s.duplicate(did)
    _only(tmp_path, [did])


def test_history_and_image_validation(tmp_path):
    s = PlotStore(str(tmp_path))
    did = s.create("A", "a.zip")
    s.add_revision(did, {"a.gtl": b"1"}, {})
    with pytest.raises(ValueError):
        s.save_image(did, "r1/preview.png", b"0" * (2 * 1024 * 1024 + 1))
    with pytest.raises(ValueError):
        s.add_history(did, {"revision": 1, "note": "n" * 2001})
    for k in ("created", "seconds", "pen_mm"):
        with pytest.raises(ValueError):
            s.add_history(did, {"revision": 1, k: "soon"})
    with pytest.raises(ValueError):
        s.save_image(did, "r1/preview.png\n", b"")
    s.add_history(did, {"revision": 1, "seconds": 12.5, "pen_mm": 3})
