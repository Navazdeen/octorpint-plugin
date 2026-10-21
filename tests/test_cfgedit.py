import os

import pytest

from cfgedit import set_options, unified_diff

with open(os.path.join(os.path.dirname(__file__), "fixtures", "printer.cfg")) as f:
    CFG = f.read()


def test_replace_keeps_trailing_comment():
    out = set_options("[extruder]\npressure_advance: 0.04  # tuned\n", {"extruder": {"pressure_advance": "0.045"}})
    assert out == "[extruder]\npressure_advance: 0.045  # tuned\n"


def test_replace_equals_style():
    assert "max_accel = 8000\n" in set_options("[printer]\nmax_accel = 10000\n", {"printer": {"max_accel": "8000"}})


def test_add_missing_after_last_option():
    out = set_options(CFG, {"printer": {"square_corner_velocity": "6"}})
    assert "max_z_accel: 800\nsquare_corner_velocity: 6\n" in out


def test_ignores_commented_and_other_sections():
    out = set_options(CFG, {"extruder": {"rotation_distance": "7.176"}})
    assert out.count("rotation_distance: 40") == 2 and "rotation_distance: 8\n" in out
    assert "rotation_distance: 7.176\n" in out and "#pid_kp: 14.42" in out


def test_save_config_block_untouched():
    out = set_options(CFG, {"extruder": {"pressure_advance": "0.05"}})
    assert out[out.index("#*# <"):] == CFG[CFG.index("#*# <"):]


def test_refuses_option_in_save_config_block():
    with pytest.raises(ValueError, match="SAVE_CONFIG"):
        set_options(CFG, {"extruder": {"pid_kp": "20"}})


def test_refuses_missing_section():
    with pytest.raises(ValueError, match="heater_chamber"):
        set_options(CFG, {"heater_chamber": {"x": "1"}})


def test_idempotent():
    once = set_options(CFG, {"extruder": {"pressure_advance": "0.05"}})
    assert set_options(once, {"extruder": {"pressure_advance": "0.05"}}) == once


def test_unified_diff_names_file():
    d = unified_diff("a: 1\n", "a: 2\n")
    assert d.startswith("--- printer.cfg") and "-a: 1" in d and "+a: 2" in d


def test_indented_comment_under_replaced_option_survives():
    out = set_options("[extruder]\npressure_advance: 0.04\n  # was 0.03, see notes\n", {"extruder": {"pressure_advance": "0.05"}})
    assert out == "[extruder]\npressure_advance: 0.05\n  # was 0.03, see notes\n"


def test_multiline_continuation_of_replaced_option_is_dropped():
    out = set_options("[s]\na: 1\n  2\n  3\nb: 4\n", {"s": {"a": "9"}})
    assert out == "[s]\na: 9\nb: 4\n"


def test_insert_goes_after_continuation_not_indented_comment():
    out = set_options("[s]\na: 1\n  2\n  # note\n\n", {"s": {"c": "5"}})
    assert out == "[s]\na: 1\n  2\nc: 5\n  # note\n\n"


def test_newline_in_value_raises():
    with pytest.raises(ValueError):
        set_options("[s]\na: 1\n", {"s": {"a": "1\nb: 2"}})
