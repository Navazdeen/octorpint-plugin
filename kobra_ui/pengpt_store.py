"""PenGPT weights on the Cubie (pen studio spec §1). No Flask or OctoPrint here, so pytest drives it; kobra_ui/__init__.py
adds the routes and the real fetch.

The browser runs the models; the Cubie only downloads pengpt.npz once from the pinned release, checks it against the pinned
SHA-256 and serves it with Range (the engine asks for the bytes of one model at a time). The file is written to a .part
name and renamed only after the hash matches, so a half or wrong file is never served."""

import hashlib
import os
import re
import threading

PENGPT_URL = "https://github.com/greydanus/pengpt/releases/download/models-2026-11-16/pengpt.npz"
PENGPT_SHA256 = "d678fc79c86344f17cfa1419e3ec76ee151dfd7f153026188ec445d101bfd288"
PENGPT_BYTES = 81528834
NAME = "pengpt.npz"
_RANGE = re.compile(r"^bytes=(\d*)-(\d*)\Z")


def parse_range(header, size):
    """(200, 0, size-1) without a Range header; (206, start, end) for one satisfiable byte range; (416, 0, 0) otherwise."""
    if not header:
        return 200, 0, size - 1
    m = _RANGE.match(header.strip())
    if not m or (not m.group(1) and not m.group(2)):
        return 416, 0, 0
    if not m.group(1):                                   # bytes=-N: the last N bytes
        n = int(m.group(2))
        if n <= 0:
            return 416, 0, 0
        return 206, max(0, size - n), size - 1
    start = int(m.group(1))
    end = int(m.group(2)) if m.group(2) else size - 1
    if start >= size or end < start:
        return 416, 0, 0
    return 206, start, min(end, size - 1)


class PengptStore:
    def __init__(self, root, fetch):
        """fetch(url, on_chunk(bytes, total)) streams the file and raises on failure."""
        self.root = root
        self._fetch = fetch
        self._lock = threading.Lock()
        self._thread = None
        self._state = {"state": "missing", "got": 0, "total": PENGPT_BYTES, "error": None}
        if os.path.isfile(self._final()):
            self._state = {"state": "ready", "got": PENGPT_BYTES, "total": PENGPT_BYTES, "error": None}

    def _final(self):
        return os.path.join(self.root, NAME)

    def _part(self):
        return self._final() + ".part"

    def status(self):
        with self._lock:
            return dict(self._state, sha256=PENGPT_SHA256)

    def path(self):
        with self._lock:
            return self._final() if self._state["state"] == "ready" and os.path.isfile(self._final()) else None

    def start_download(self):
        with self._lock:
            if self._state["state"] in ("downloading", "ready"):
                return dict(self._state)
            self._state = {"state": "downloading", "got": 0, "total": PENGPT_BYTES, "error": None}
            self._thread = threading.Thread(target=self._run, daemon=True, name="kobra_ui-pengpt")
            self._thread.start()
            return dict(self._state)

    def join(self, timeout=None):
        t = self._thread
        if t:
            t.join(timeout)

    def _set(self, **kw):
        with self._lock:
            self._state.update(kw)

    def _run(self):
        os.makedirs(self.root, exist_ok=True)
        part, h = self._part(), hashlib.sha256()
        try:
            with open(part, "wb") as f:
                def on_chunk(data, total):
                    f.write(data)
                    h.update(data)
                    with self._lock:
                        self._state["got"] += len(data)
                        if total:
                            self._state["total"] = total
                self._fetch(PENGPT_URL, on_chunk)
            with self._lock:
                got, total = self._state["got"], self._state["total"]
            if total and got < total:   # the connection closed early: urllib ends the read without an error
                raise ValueError("The download stopped early (%.1f of %.1f MB). Try again." % (got / 1e6, total / 1e6))
            if h.hexdigest() != PENGPT_SHA256:
                raise ValueError("The download didn't match its checksum. Try again.")
            os.replace(part, self._final())
            self._set(state="ready", error=None)
        except Exception as exc:  # network, disk or checksum: never leave a file behind
            try:
                os.remove(part)
            except OSError:
                pass
            msg = str(exc) if isinstance(exc, ValueError) else "The download stopped (%s). Try again." % (str(exc)[:120] or "no answer")
            self._set(state="failed", error=msg)
