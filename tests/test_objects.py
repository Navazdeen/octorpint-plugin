"""Klipper keeps exclude_object state (objects and excluded_objects) until a virtual-SD file reset, which never happens
when OctoPrint streams the job: every run appends its EXCLUDE_OBJECT_DEFINEs again and a cancelled object stays excluded
for the next run. The reset rides in OctoPrint's beforePrintStarted script, in the same stream, before the file's defines."""

import objects


def test_before_print_started_resets_exclude_object():
    assert objects.script_hook("gcode", "beforePrintStarted") == (["EXCLUDE_OBJECT_DEFINE RESET=1"], None)


def test_other_scripts_untouched():
    for name in ("afterPrintDone", "afterPrintCancelled", "afterPrintPaused", "beforePrintResumed", "afterPrinterConnected"):
        assert objects.script_hook("gcode", name) is None


def test_non_gcode_script_types_untouched():
    assert objects.script_hook("other", "beforePrintStarted") is None
