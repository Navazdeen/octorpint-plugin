"""Fit jobs: one at a time, kept in memory for an hour, the photo on disk only while its job runs (spec 2026-12-06-pen-hand §2)."""
import datetime
import os
import secrets
import threading
import time

import pen_hand
from .sheet import FitError

BUSY = "The hand service is busy with another sheet. Try again in a minute."
CRASHED = "The fit stopped unexpectedly. Try again."


class Busy(Exception):
    pass


class Jobs:
    def __init__(self, models, fit_photo, home, clock=time.monotonic, idle_s=600, keep_s=3600):
        self.models, self.fit_photo, self.clock, self.idle_s, self.keep_s = models, fit_photo, clock, idle_s, keep_s
        self.work = os.path.join(home, "work")
        os.makedirs(self.work, exist_ok=True)
        for name in os.listdir(self.work):              # photos left by a crash or a restart
            os.remove(os.path.join(self.work, name))
        self.lock = threading.Lock()
        self.jobs, self.running, self.last = {}, None, None

    def start(self, data):
        with self.lock:
            if self.running:
                raise Busy(BUSY)
            jid = secrets.token_hex(8)
            path = os.path.join(self.work, jid + ".photo")
            with open(path, "wb") as f:
                f.write(data)
            self.jobs[jid] = {"state": "queued", "step": "queued", "words": [], "finished": None}
            self.running = jid
        threading.Thread(target=self._run, args=(jid, path), daemon=True, name="fit-" + jid).start()
        return jid

    def _run(self, jid, path):
        job = self.jobs[jid]

        def progress(step, words):
            job.update(state="running", step=step, words=[dict(w) for w in words])
        try:
            with open(path, "rb") as f:
                data = f.read()
            job["state"] = "running"
            result = self.fit_photo(data, self.models, progress)
            job.update(state="done", step="done", result=result)
            last = {"ok": True, "words_used": result.get("words_used"), "reason": None}
        except FitError as e:
            job.update(state="failed", step="failed", reason=str(e))
            last = {"ok": False, "words_used": None, "reason": str(e)}
        except Exception:                                   # a bug or a model error: say so plainly, keep the service up
            job.update(state="failed", step="failed", reason=CRASHED)
            last = {"ok": False, "words_used": None, "reason": CRASHED}
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        with self.lock:
            job["finished"] = self.clock()
            self.last = dict(last, at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"))
            self.running = None

    def get(self, jid):
        j = self.jobs.get(jid)
        if j is None:
            return None
        out = {k: v for k, v in j.items() if k != "finished"}
        return out

    def tick(self):
        """Drop jobs finished over keep_s ago; unload the models after idle_s without a fit."""
        now = self.clock()
        with self.lock:
            for jid in [j for j, v in self.jobs.items() if v["finished"] is not None and now - v["finished"] > self.keep_s]:
                del self.jobs[jid]
            idle = self.running is None and now - max(self.models.used, self._last_finish()) > self.idle_s
        if idle and self.models.loaded:
            self.models.unload()

    def _last_finish(self):
        done = [v["finished"] for v in self.jobs.values() if v["finished"] is not None]
        return max(done) if done else float("-inf")

    def health(self):
        return {"version": pen_hand.__version__, "models": "ready" if self.models.ready() else "missing",
                "loaded": bool(self.models.loaded), "busy": self.running is not None, "last": self.last}
