"""Plot library: <root>/<design-id>/design.json, rN/ per revision, history/ images. Pure Python, no OctoPrint."""

import copy
import json
import os
import re
import secrets
import shutil
import tempfile
import threading
import time

NAME_MAX = 80
NOTES_MAX = 2000
FILES_MAX = 20
REVISION_BYTES_MAX = 20 * 1024 * 1024
RESULTS = ("clean", "touched", "bridged", "pinholes", "stopped")
RESERVED = ("meta.json", "preview.png")
ID_RE = re.compile(r"^[a-z0-9-]{1,40}-[a-z0-9]{4}$")
IMAGE_RE = re.compile(r"^(r[0-9]+/preview|history/[a-z0-9]+)\.png$")


class InUse(Exception):
    """A revision is referenced by history and can't be deleted."""


class NotFound(KeyError):
    pass


# --- name matching (mirrors KobraPlotGerber.projectFromName, plus revision suffixes) -------------
_REV_SUFFIX = re.compile(r"(?:[-_ ]+(?:v|rev|r)\d+|\s*\(\d+\))$", re.I)
_DATE_SUFFIX = re.compile(r"_\d{4}-\d{2}-\d{2}$")


def _normalise(name, strip_ext=True):
    s = re.split(r"[\\/]", str(name or ""))[-1]
    if strip_ext:
        s = re.sub(r"\.[^.]+$", "", s)
    s = re.sub(r"^Gerber_PCB_", "", s, flags=re.I)
    s = re.sub(r"^Gerber_", "", s, flags=re.I)
    s = _DATE_SUFFIX.sub("", s).strip()
    while True:
        t = _DATE_SUFFIX.sub("", _REV_SUFFIX.sub("", s)).strip()
        if t == s:
            break
        s = t
    return s.casefold()


def match_design(designs, project, filename):
    """Id of the design this upload most likely revises, or None."""
    keys = set()
    if project:
        keys.add(_normalise(project, False))
    if filename:
        keys.add(_normalise(filename))
    keys.discard("")
    if not keys:
        return None
    for d in designs:
        names = {_normalise(d.get("name"), False), _normalise(d.get("original"))}
        for r in d.get("revisions") or []:
            if r.get("project"):
                names.add(_normalise(r["project"], False))
        if keys & (names - {""}):
            return d.get("id")
    return None


def _slug(name):
    s = re.sub(r"[^a-z0-9]+", "-", name.casefold()).strip("-")[:35].strip("-")
    return s or "design"


def _check_name(name):
    name = (name or "").strip()
    if not name or len(name) > NAME_MAX:
        raise ValueError("The name must be 1 to %d characters." % NAME_MAX)
    return name


class PlotStore:
    def __init__(self, root):
        self.root = root
        self.lock = threading.RLock()

    # --- paths / io ----------------------------------------------------------
    def _dir(self, did):
        if not isinstance(did, str) or not ID_RE.match(did):
            raise NotFound(did)
        return os.path.join(self.root, did)

    def _atomic(self, path, data):
        folder = os.path.dirname(path)
        os.makedirs(folder, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=folder, prefix=".tmp-")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)

    def _load(self, did):
        path = os.path.join(self._dir(did), "design.json")
        for p in (path, path + ".bak"):
            try:
                with open(p) as f:
                    d = json.load(f)
                if isinstance(d, dict) and "revisions" in d:
                    return d
            except (OSError, ValueError):
                continue
        raise NotFound(did)

    def _save(self, d):
        path = os.path.join(self._dir(d["id"]), "design.json")
        if os.path.exists(path):
            try:
                with open(path, "rb") as f:
                    raw = f.read()
                json.loads(raw)
                self._atomic(path + ".bak", raw)  # last good copy
            except (OSError, ValueError):
                pass
        self._atomic(path, json.dumps(d, indent=1, sort_keys=True).encode())

    # --- reading -------------------------------------------------------------
    def get(self, did):
        with self.lock:
            return self._load(did)

    def list(self):
        out = []
        with self.lock:
            names = sorted(os.listdir(self.root)) if os.path.isdir(self.root) else []
            for did in names:
                try:
                    d = self._load(did)
                except NotFound:
                    continue
                hist = d.get("history") or []
                revs = d.get("revisions") or []
                last_rev = revs[-1] if revs else {}
                last = max(hist, key=lambda h: h.get("created", 0)) if hist else None
                out.append({
                    "id": d["id"], "name": d["name"], "original": d.get("original", ""),
                    "size_mm": last_rev.get("size_mm"), "layers": last_rev.get("layers", []),
                    "last_drawn": last["created"] if last else None,
                    "drawn_count": len(hist),
                    "last_result": last.get("result") if last else None,
                    "created": d.get("created"),
                })
        return out

    # --- designs -------------------------------------------------------------
    def create(self, name, original):
        name = _check_name(name)
        with self.lock:
            while True:
                did = "%s-%s" % (_slug(name), secrets.token_hex(2))
                if not os.path.exists(os.path.join(self.root, did)):
                    break
            self._save({"id": did, "name": name, "original": str(original or "")[:200], "notes": "",
                        "settings": {}, "created": time.time(), "revisions": [], "history": []})
        return did

    def _edit(self, did, fn):
        with self.lock:
            d = self._load(did)
            fn(d)
            self._save(d)

    def rename(self, did, name):
        name = _check_name(name)
        self._edit(did, lambda d: d.__setitem__("name", name))

    def set_notes(self, did, text):
        text = str(text or "")
        if len(text) > NOTES_MAX:
            raise ValueError("Notes can be up to %d characters." % NOTES_MAX)
        self._edit(did, lambda d: d.__setitem__("notes", text))

    def set_settings(self, did, overrides):
        if not isinstance(overrides, dict):
            raise ValueError("Settings must be an object.")
        self._edit(did, lambda d: d.__setitem__("settings", copy.deepcopy(overrides)))

    def duplicate(self, did):
        with self.lock:
            src = self._load(did)
            new = self.create(("%s copy" % src["name"])[:NAME_MAX], src.get("original", ""))
            d = self._load(new)
            d["notes"] = src.get("notes", "")
            d["settings"] = copy.deepcopy(src.get("settings", {}))
            d["revisions"] = copy.deepcopy(src["revisions"])
            for r in d["revisions"]:
                shutil.copytree(os.path.join(self._dir(did), "r%d" % r["n"]), os.path.join(self._dir(new), "r%d" % r["n"]))
            self._save(d)
            return new

    def delete(self, did):
        with self.lock:
            self._load(did)
            shutil.rmtree(self._dir(did))

    # --- revisions -----------------------------------------------------------
    def add_revision(self, did, files, meta):
        if not files or len(files) > FILES_MAX:
            raise ValueError("A revision holds 1 to %d files." % FILES_MAX)
        clean = {}
        for name, data in files.items():
            base = re.split(r"[\\/]", str(name))[-1]
            if not base or base.startswith(".") or base in RESERVED:
                raise ValueError("Can't store a file named '%s'." % name)
            clean[base] = bytes(data)
        if len(clean) != len(files):
            raise ValueError("Two files have the same name.")
        if sum(len(v) for v in clean.values()) > REVISION_BYTES_MAX:
            raise ValueError("A revision can be up to 20 MB.")
        meta = dict(meta or {})
        with self.lock:
            d = self._load(did)
            n = max([r["n"] for r in d["revisions"]] + [0]) + 1
            folder = os.path.join(self._dir(did), "r%d" % n)
            for name, data in clean.items():
                self._atomic(os.path.join(folder, name), data)
            self._atomic(os.path.join(folder, "meta.json"), json.dumps(meta, indent=1, sort_keys=True).encode())
            d["revisions"].append({"n": n, "project": meta.get("project"), "generated": meta.get("generated"),
                                   "size_mm": meta.get("size_mm"), "layers": meta.get("layers", []),
                                   "files": sorted(clean), "created": time.time()})
            self._save(d)
            return n

    def delete_revision(self, did, n):
        with self.lock:
            d = self._load(did)
            if not any(r["n"] == n for r in d["revisions"]):
                raise NotFound(n)
            if any(h.get("revision") == n for h in d["history"]):
                raise InUse("r%d is in the drawing history, so it stays." % n)
            d["revisions"] = [r for r in d["revisions"] if r["n"] != n]
            self._save(d)
            shutil.rmtree(os.path.join(self._dir(did), "r%d" % n), ignore_errors=True)

    # --- history -------------------------------------------------------------
    def save_image(self, did, rel, png):
        if not isinstance(rel, str) or not IMAGE_RE.match(rel):
            raise ValueError("Images go in rN/preview.png or history/<id>.png.")
        with self.lock:
            d = self._load(did)
            if rel.startswith("history/"):
                if not any(h["id"] == rel[8:-4] for h in d["history"]):
                    raise NotFound(rel)
            elif not any(r["n"] == int(rel[1:rel.index("/")]) for r in d["revisions"]):
                raise NotFound(rel)
            self._atomic(os.path.join(self._dir(did), rel), bytes(png))

    def add_history(self, did, entry):
        entry = dict(entry or {})
        with self.lock:
            d = self._load(did)
            if entry.get("revision") not in [r["n"] for r in d["revisions"]]:
                raise ValueError("That revision doesn't exist.")
            if entry.get("result") is not None and entry["result"] not in RESULTS:
                raise ValueError("Result must be one of %s." % ", ".join(RESULTS))
            hid = secrets.token_hex(4)
            entry["id"] = hid
            entry.setdefault("created", time.time())
            d["history"].append(entry)
            self._save(d)
            return hid

    def set_result(self, did, hid, result, note):
        if result not in RESULTS:
            raise ValueError("Result must be one of %s." % ", ".join(RESULTS))
        note = str(note or "")
        if len(note) > NOTES_MAX:
            raise ValueError("Notes can be up to %d characters." % NOTES_MAX)

        def fn(d):
            for h in d["history"]:
                if h["id"] == hid:
                    h["result"], h["note"] = result, note
                    return
            raise NotFound(hid)
        self._edit(did, fn)
