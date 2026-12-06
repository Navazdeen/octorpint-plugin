"""Exclude-object housekeeping. No OctoPrint here, so pytest drives it; kobra_ui/__init__.py registers the hook.

Klipper's exclude_object clears its objects and excluded_objects only on a virtual-SD file reset, which never happens when
OctoPrint streams a job: each run would append its EXCLUDE_OBJECT_DEFINEs again (objects listed twice) and an object
cancelled in one run would stay excluded in the next. The slicer defines the objects before START_PRINT, so the reset
can't live in that macro; it is sent in OctoPrint's beforePrintStarted script, ahead of the file's first line in the
same stream. Plot files start on Klipper's virtual SD, which resets by itself."""

RESET = "EXCLUDE_OBJECT_DEFINE RESET=1"


def script_hook(script_type, script_name):
    """octoprint.comm.protocol.scripts: (prefix lines, suffix lines) for beforePrintStarted, else None."""
    if script_type == "gcode" and script_name == "beforePrintStarted":
        return [RESET], None
    return None
