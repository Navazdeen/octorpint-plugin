import math

import pytest

from plot_store import PLOT_LIMITS, plot_overrides_validate, plot_settings_validate

SPEC_DEFAULTS = {  # spec §2.3
    "tip": 0.4, "overlap": 0.25, "penOffset": None,
    "drawSpeed": 20, "travelSpeed": 120, "press": 0.5, "lift": 2.0, "dwellMs": 80, "zSpeed": 8,
    "passes": 2, "fill": "hatch", "holeMin": 0.6, "plate": None, "mirror": True,
    "penUsedM": 0, "penLifeM": 100,
    # pen art (spec 2026-10-23-pen-art §2)
    "pens": [{"id": "black", "name": "Black", "color": "#1c1c1f", "tip": 0.4, "on": True}],
    "artStyle": "hatch", "artMinShape": 1.5, "artDark": 0.6, "artLight": 3.2, "artFills": "outline", "artMargin": 8,
    "artPenMap": {}, "artCrop": [0, 0, 1, 1], "artScale": 100, "artPos": None,
}

# spec §2.3 ranges (overlap, holeMin, plate and pen life have none in the spec: ours, see PLOT_LIMITS)
SPEC_RANGES = {"tip": (0.1, 2.0), "drawSpeed": (2, 80), "travelSpeed": (20, 250), "press": (0, 1.5),
               "lift": (0.5, 10), "dwellMs": (0, 1000), "zSpeed": (1, 15)}


def test_defaults_equal_spec():
    assert plot_settings_validate({}) == SPEC_DEFAULTS


def test_spec_ranges_are_the_limits():
    for key, (lo, hi) in SPEC_RANGES.items():
        assert (PLOT_LIMITS[key]["min"], PLOT_LIMITS[key]["max"]) == (lo, hi), key
    assert PLOT_LIMITS["passes"] == {"min": 1, "max": 3, "integer": True}
    assert PLOT_LIMITS["penOffset"]["min"] == -60 and PLOT_LIMITS["penOffset"]["max"] == 60
    assert PLOT_LIMITS["fill"]["choices"] == ["hatch", "rings"]


@pytest.mark.parametrize("key", sorted(k for k, v in PLOT_LIMITS.items() if "min" in v and k not in ("penOffset", "plate", "artPos")))
def test_each_range_refused_just_outside(key):
    lo, hi = PLOT_LIMITS[key]["min"], PLOT_LIMITS[key]["max"]
    eps = 1 if PLOT_LIMITS[key].get("integer") else 0.001
    assert plot_settings_validate({key: lo})[key] == lo
    assert plot_settings_validate({key: hi})[key] == hi
    for bad in (lo - eps, hi + eps):
        with pytest.raises(ValueError) as e:
            plot_settings_validate({key: bad})
        assert key in str(e.value)


@pytest.mark.parametrize("key,bad", [
    ("penOffset", [60.001, 0]), ("penOffset", [0, -60.001]), ("penOffset", [1]), ("penOffset", "28,0"),
    ("plate", [PLOT_LIMITS["plate"]["min"] - 0.001, 100]), ("plate", [70, PLOT_LIMITS["plate"]["max"] + 0.001]),
    ("passes", 1.5), ("passes", True), ("tip", True), ("tip", "0.4"), ("tip", math.nan), ("tip", math.inf),
    ("fill", "dots"), ("mirror", "yes"), ("mirror", 1), ("nope", 1),
])
def test_bad_values_refused(key, bad):
    with pytest.raises(ValueError):
        plot_settings_validate({key: bad})


def test_pairs_and_partial_merge():
    s = plot_settings_validate({"penOffset": [28, -1.5], "plate": [100, 160], "fill": "rings", "mirror": False})
    assert s["penOffset"] == [28, -1.5] and s["plate"] == [100, 160] and s["fill"] == "rings" and s["mirror"] is False
    assert s["tip"] == 0.4
    assert plot_settings_validate({"penOffset": [-60, 60]})["penOffset"] == [-60, 60]
    assert plot_settings_validate({"penOffset": None})["penOffset"] is None
    with pytest.raises(ValueError):
        plot_settings_validate(["tip"])


def test_design_overrides_only_fill_and_placement():
    assert plot_overrides_validate({"passes": 3, "fill": "rings", "rotate": 90, "origin": [10, 20.5]}) == \
        {"passes": 3, "fill": "rings", "rotate": 90, "origin": [10, 20.5]}
    assert plot_overrides_validate({}) == {}
    for bad in ({"tip": 0.5}, {"drawSpeed": 30}, {"rotate": 45}, {"passes": 4}, {"origin": [1]}, {"penUsedM": 1}):
        with pytest.raises(ValueError):
            plot_overrides_validate(bad)


def test_plate_can_be_left_to_the_largest_safe_area():
    assert plot_settings_validate({"plate": None})["plate"] is None
    assert plot_settings_validate({})["plate"] is None


# --- pen art --------------------------------------------------------------------------------------------------

def test_pen_box_is_checked():
    pens = [{"id": "red", "name": "Red 0.4", "color": "#D7263D", "tip": 0.4, "on": True},
            {"id": "y", "name": "Yellow", "color": "#f2c230", "tip": 0.3, "on": False}]
    out = plot_settings_validate({"pens": pens})["pens"]
    assert out[0]["color"] == "#d7263d" and out[1]["on"] is False
    for bad in ([], [dict(pens[0], color="red")], [dict(pens[0], tip=3)], [pens[0], pens[0]], [dict(pens[0], name="")],
                [dict(pens[0], name="x" * 33)], [dict(pens[0], on="yes")], [dict(pens[0], id="a b")],
                [dict(pens[0], id="p%d" % i) for i in range(17)], "black"):
        with pytest.raises(ValueError):
            plot_settings_validate({"pens": bad})


def test_art_settings_and_overrides():
    assert plot_overrides_validate({"artStyle": "cross", "artPenMap": {"#2a9d8f": "green"}}) == {"artStyle": "cross", "artPenMap": {"#2a9d8f": "green"}}
    for bad in ({"artStyle": "solid"}, {"artMinShape": 9}, {"artPenMap": {"teal": "green"}}, {"artPenMap": {"#2a9d8f": ""}},
                {"artFills": "fill"}, {"artMargin": -1}):
        with pytest.raises(ValueError):
            plot_overrides_validate(bad)


def test_art_crop_scale_and_position():
    ok = {"artCrop": [0.1, 0, 0.9, 0.5], "artScale": 50, "artPos": [20, 30]}
    assert plot_overrides_validate(ok) == ok
    assert plot_overrides_validate({"artPos": None}) == {"artPos": None}
    for bad in ({"artCrop": [0.5, 0, 0.5, 1]}, {"artCrop": [0, 0, 1]}, {"artCrop": [-0.1, 0, 1, 1]}, {"artCrop": [0, 0.8, 1, 0.6]},
                {"artScale": 5}, {"artScale": 101}, {"artPos": [400, 0]}):
        with pytest.raises(ValueError):
            plot_overrides_validate(bad)
