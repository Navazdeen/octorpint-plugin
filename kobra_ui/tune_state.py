"""tune_state.json in the plugin's data folder: what the Tune view changed, kept across OctoPrint restarts."""

import json
import os
import time

try:
    from . import tuning
except ImportError:  # loaded on its own by the tests
    import tuning

FILE = "tune_state.json"


class TuneState:
    def __init__(self, folder):
        self.path = os.path.join(folder, FILE)
        self.file_changed = False   # printer.cfg was edited by a tune save, restart still due
        self.pending_ours = False   # Klipper holds SAVE_CONFIG items the Tune view caused
        self.held = False           # the user asked the restart queue to wait
        self.wizards = {}           # wizard token -> time its flag lapses (not persisted: heartbeats renew it within 60 s)
        self.pending_gen = 0        # bumped by each /tune/pending (not persisted)
        self.saved = {}             # key -> value saved to the file, waiting for restart
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            self.file_changed = bool(data.get("file_changed"))
            self.pending_ours = bool(data.get("pending_ours"))
            self.held = bool(data.get("held"))
            saved = data.get("saved")
            self.saved = saved if isinstance(saved, dict) else {}
        except (OSError, ValueError, AttributeError):
            pass

    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"file_changed": self.file_changed, "pending_ours": self.pending_ours,
                       "held": self.held, "saved": self.saved}, f)
        os.replace(tmp, self.path)

    def public(self):
        return {"file_changed": self.file_changed, "pending_ours": self.pending_ours, "held": self.held,
                "wizard": tuning.wizard_active(self.wizards, time.time()), "saved": dict(self.saved)}
