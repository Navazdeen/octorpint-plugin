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
        self.held = False           # the user asked the restart queue to wait (the chip's Hold: no end)
        self.held_until = None      # a client's lease on the queue (save sequence): epoch it ends by itself
        self.wizards = {}           # wizard token -> time its flag lapses (not persisted: heartbeats renew it within 60 s)
        self.pending_gen = 0        # bumped by each /tune/pending (not persisted)
        self.saved = {}             # key -> value saved to the file, waiting for restart
        self.last_save_at = None    # epoch of the last tune save (a Klipper start after it means the file is loaded)
        self.last_pending_at = 0.0  # epoch of the last /tune/pending (not persisted)
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            self.file_changed = bool(data.get("file_changed"))
            self.pending_ours = bool(data.get("pending_ours"))
            self.held = bool(data.get("held"))
            hu = data.get("held_until")
            self.held_until = float(hu) if isinstance(hu, (int, float)) and not isinstance(hu, bool) else None
            saved = data.get("saved")
            self.saved = saved if isinstance(saved, dict) else {}
            at = data.get("last_save_at")
            if isinstance(at, (int, float)) and not isinstance(at, bool):
                self.last_save_at = float(at)
            elif self.file_changed:
                self.last_save_at = time.time()   # a file from before this field: only a Klipper start from now on counts
        except (OSError, ValueError, AttributeError):
            pass

    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"file_changed": self.file_changed, "pending_ours": self.pending_ours,
                       "held": self.held, "held_until": self.held_until, "saved": self.saved,
                       "last_save_at": self.last_save_at}, f)
        os.replace(tmp, self.path)

    def public(self):
        now = time.time()
        return {"file_changed": self.file_changed, "pending_ours": self.pending_ours, "held": self.held,
                "lease": self.held_until is not None and now < self.held_until,
                "wizard": tuning.wizard_active(self.wizards, now), "saved": dict(self.saved)}
