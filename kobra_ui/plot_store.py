"""Plot library: <root>/<design-id>/design.json, rN/ per revision, history/ images. Pure Python, no OctoPrint.

Keep one PlotStore per root (the per-instance RLock serialises requests)."""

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
IMAGE_MAX = 2 * 1024 * 1024
FILENAME_MAX = 255
FILES_MAX = 20
REVISION_BYTES_MAX = 20 * 1024 * 1024
RESULTS = ("clean", "touched", "bridged", "pinholes", "stopped")
RESERVED = ("meta.json", "preview.png")
ID_RE = re.compile(r"^[a-z0-9-]{1,40}-[a-z0-9]{4}\Z")
IMAGE_RE = re.compile(r"^(r[0-9]+/preview|history/[a-z0-9]+)\.png\Z")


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
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise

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
                    "revision": last_rev.get("n"), "revisions": len(revs),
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
            name = ("%s copy" % src["name"])[:NAME_MAX]
            while True:
                new = "%s-%s" % (_slug(name), secrets.token_hex(2))
                if not os.path.exists(os.path.join(self.root, new)):
                    break
            os.makedirs(self.root, exist_ok=True)
            tmp = tempfile.mkdtemp(dir=self.root, prefix=".tmp-dup-")
            try:
                d = copy.deepcopy(src)
                d.update({"id": new, "name": name, "created": time.time(), "history": []})
                for r in d["revisions"]:
                    shutil.copytree(os.path.join(self._dir(did), "r%d" % r["n"]), os.path.join(tmp, "r%d" % r["n"]))
                self._atomic(os.path.join(tmp, "design.json"), json.dumps(d, indent=1, sort_keys=True).encode())
                os.replace(tmp, os.path.join(self.root, new))
            except BaseException:
                shutil.rmtree(tmp, ignore_errors=True)
                raise
            return new

    def delete(self, did):
        with self.lock:
            self._load(did)
            shutil.rmtree(self._dir(did))

    # --- revisions -----------------------------------------------------------
    @staticmethod
    def _clean_filename(name):
        base = re.split(r"[\\/]", str(name))[-1]
        if (not base or base.startswith(".") or base in RESERVED or re.search(r"[\x00-\x1f\x7f]", base)
                or len(base.encode("utf-8", "surrogatepass")) > FILENAME_MAX):
            raise ValueError("Can't store a file named '%s'." % str(name)[:60].encode("ascii", "replace").decode())
        return base

    def add_revision(self, did, files, meta):
        if not files or len(files) > FILES_MAX:
            raise ValueError("A revision holds 1 to %d files." % FILES_MAX)
        clean = {}
        for name, data in files.items():
            clean[self._clean_filename(name)] = bytes(data)
        if len(clean) != len(files):
            raise ValueError("Two files have the same name.")
        if sum(len(v) for v in clean.values()) > REVISION_BYTES_MAX:
            raise ValueError("A revision can be up to 20 MB.")
        meta = dict(meta or {})
        json.dumps(meta)
        with self.lock:
            d = self._load(did)
            n = max([r["n"] for r in d["revisions"]] + [0]) + 1
            base = self._dir(did)
            final = os.path.join(base, "r%d" % n)
            tmp = tempfile.mkdtemp(dir=base, prefix=".tmp-rev-")
            try:
                for name, data in clean.items():
                    with open(os.path.join(tmp, name), "wb") as f:
                        f.write(data)
                with open(os.path.join(tmp, "meta.json"), "wb") as f:
                    f.write(json.dumps(meta, indent=1, sort_keys=True).encode())
                shutil.rmtree(final, ignore_errors=True)  # stale folder from an old crash
                os.replace(tmp, final)
                d["revisions"].append({"n": n, "project": meta.get("project"), "generated": meta.get("generated"),
                                       "size_mm": meta.get("size_mm"), "layers": meta.get("layers", []), "kind": meta.get("kind", "pcb"),
                                       "files": sorted(clean), "created": time.time()})
                if meta.get("pengpt") is not None:
                    d["revisions"][-1]["pengpt"] = meta["pengpt"]
                self._save(d)
            except BaseException:
                shutil.rmtree(tmp, ignore_errors=True)
                shutil.rmtree(final, ignore_errors=True)
                raise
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
        if len(png) > IMAGE_MAX:
            raise ValueError("Images can be up to 2 MB.")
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
            for k in ("created", "seconds", "pen_mm"):
                v = entry.get(k)
                if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
                    raise ValueError("%s must be a number." % k)
            if len(str(entry.get("note") or "")) > NOTES_MAX:
                raise ValueError("Notes can be up to %d characters." % NOTES_MAX)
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


# --- plot settings (spec §2.3) ---------------------------------------------------------------------------------
# Units: mm, mm/s, ms, fractions (overlap 0.25 = 25 %), metres for pen life. Keys match the browser's job/plan opts.
PLOT_DEFAULTS = {
    "tip": 0.4, "overlap": 0.25, "penOffset": None,          # penOffset [dx, dy] comes from calibration
    "drawSpeed": 20, "travelSpeed": 120, "press": 0.5, "lift": 2.0, "dwellMs": 80, "zSpeed": 8,
    "passes": 2, "fill": "hatch", "holeMin": 0.6, "plate": None, "mirror": True,   # plate None: the largest safe area (browser)
    "penUsedM": 0, "penLifeM": 100,
    # pen art (spec 2026-10-23-pen-art §2): the pen box and the Lines step's defaults
    "pens": [{"id": "black", "name": "Black", "color": "#1c1c1f", "tip": 0.4, "on": True}],
    "artStyle": "hatch", "artMinShape": 1.5, "artDark": 0.6, "artLight": 3.2, "artFills": "outline", "artMargin": 8,
    "artPenMap": {}, "artCrop": [0, 0, 1, 1], "artScale": 100, "artPos": None,    # crop: fractions [left, top, right, bottom]
}
PENS_MAX = 16
HISTORY_PENS_MAX = 20             # a history entry lists each pen (pen art, up to 16) or each sheet (a pen studio note, up to 20)
_PEN_ID = re.compile(r"^[a-z0-9_-]{1,24}\Z")
_HEX = re.compile(r"^#[0-9a-fA-F]{6}\Z")
# The spec gives no range for overlap, holes, plate and pen life: these are ours (spacing stays > 0, the plate
# fits the 220 mm bed, a pen lasts up to 10 km).
OLD_PLATE_DEFAULT = [70, 100]  # before 2026-10-23 every stored setting carried it: read as "largest safe area"
PLOT_LIMITS = {
    "tip": {"min": 0.1, "max": 2.0}, "overlap": {"min": 0, "max": 0.75},
    "penOffset": {"min": -60, "max": 60, "pair": True, "nullable": True},
    "drawSpeed": {"min": 2, "max": 80}, "travelSpeed": {"min": 20, "max": 250}, "press": {"min": 0, "max": 1.5},
    "lift": {"min": 0.5, "max": 10}, "dwellMs": {"min": 0, "max": 1000}, "zSpeed": {"min": 1, "max": 15},
    "passes": {"min": 1, "max": 3, "integer": True}, "fill": {"choices": ["hatch", "rings"]},
    "holeMin": {"min": 0, "max": 3}, "plate": {"min": 10, "max": 220, "pair": True, "nullable": True}, "mirror": {"bool": True},
    "penUsedM": {"min": 0, "max": 100000}, "penLifeM": {"min": 1, "max": 10000},
    "pens": {"pens": True}, "artStyle": {"choices": ["hatch", "cross", "outline"]}, "artMinShape": {"min": 0.5, "max": 4},
    "artDark": {"min": 0.1, "max": 2}, "artLight": {"min": 1.2, "max": 5}, "artFills": {"choices": ["outline", "hatch", "skip"]},
    "artMargin": {"min": 0, "max": 30}, "artPenMap": {"penmap": True}, "artCrop": {"crop": True},
    "artScale": {"min": 10, "max": 100}, "artPos": {"min": -50, "max": 260, "pair": True, "nullable": True},
}
# what a design may override (fill and placement); rotate and origin exist only as overrides
OVERRIDE_KEYS = ("passes", "fill", "holeMin", "plate", "mirror", "rotate", "origin",
                 "artStyle", "artMinShape", "artDark", "artLight", "artFills", "artMargin", "artPenMap", "artCrop", "artScale", "artPos")
_OVERRIDE_LIMITS = dict(PLOT_LIMITS, rotate={"choices": [0, 90, 180, 270]},
                        origin={"min": -20, "max": 260, "pair": True})


def _num(key, v, lim):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or v in (float("inf"), float("-inf")):
        raise ValueError("%s must be a number." % key)
    if lim.get("integer") and int(v) != v:
        raise ValueError("%s must be a whole number." % key)
    if not lim["min"] <= v <= lim["max"]:
        raise ValueError("%s must be between %s and %s." % (key, lim["min"], lim["max"]))
    return int(v) if lim.get("integer") else v


def _pens(v):
    if not isinstance(v, list) or not 1 <= len(v) <= PENS_MAX:
        raise ValueError("pens must be a list of 1 to %d pens." % PENS_MAX)
    out, seen = [], set()
    for p in v:
        if not isinstance(p, dict) or set(p) != {"id", "name", "color", "tip", "on"}:
            raise ValueError("Each pen needs id, name, color, tip and on.")
        if not isinstance(p["id"], str) or not _PEN_ID.match(p["id"]) or p["id"] in seen:
            raise ValueError("Pen ids are short, unique and use a-z, 0-9, - and _.")
        name = p["name"].strip() if isinstance(p["name"], str) else ""
        if not 1 <= len(name) <= 32:
            raise ValueError("A pen's name is 1 to 32 characters.")
        if not isinstance(p["color"], str) or not _HEX.match(p["color"]):
            raise ValueError("A pen's colour is #rrggbb.")
        if not isinstance(p["on"], bool):
            raise ValueError("A pen's on is true or false.")
        seen.add(p["id"])
        out.append({"id": p["id"], "name": name, "color": p["color"].lower(), "tip": _num("tip", p["tip"], PLOT_LIMITS["tip"]),
                    "on": p["on"]})
    return out


def _penmap(v):
    if not isinstance(v, dict) or len(v) > 64:
        raise ValueError("artPenMap maps up to 64 #rrggbb colours to pen ids.")
    out = {}
    for c, pid in v.items():
        if not isinstance(c, str) or not _HEX.match(c) or not isinstance(pid, str) or not _PEN_ID.match(pid):
            raise ValueError("artPenMap maps #rrggbb colours to pen ids.")
        out[c.lower()] = pid
    return out


def _check(key, v, lim):
    if lim.get("pens"):
        return _pens(v)
    if lim.get("penmap"):
        return _penmap(v)
    if lim.get("crop"):
        if not isinstance(v, (list, tuple)) or len(v) != 4:
            raise ValueError("artCrop is [left, top, right, bottom], fractions of the picture.")
        c = [_num(key, x, {"min": 0, "max": 1}) for x in v]
        if c[2] - c[0] < 0.05 or c[3] - c[1] < 0.05:
            raise ValueError("artCrop must keep at least 5 % of the picture each way.")
        return c
    if "choices" in lim:
        if isinstance(v, bool) or v not in lim["choices"]:
            raise ValueError("%s must be one of %s." % (key, ", ".join(str(c) for c in lim["choices"])))
        return v
    if lim.get("bool"):
        if not isinstance(v, bool):
            raise ValueError("%s must be true or false." % key)
        return v
    if lim.get("pair"):
        if v is None and lim.get("nullable"):
            return None
        if not isinstance(v, (list, tuple)) or len(v) != 2:
            raise ValueError("%s must be two numbers [x, y]." % key)
        return [_num(key, x, lim) for x in v]
    return _num(key, v, lim)


def plot_settings_validate(d):
    """Defaults merged with `d`, every value checked against spec §2.3; ValueError names the first bad key."""
    if not isinstance(d, dict):
        raise ValueError("Settings must be an object.")
    out = copy.deepcopy(PLOT_DEFAULTS)
    for key, v in d.items():
        if key not in PLOT_LIMITS:
            raise ValueError("%s is not a plot setting." % key)
        out[key] = _check(key, v, PLOT_LIMITS[key])
    return out


def plot_overrides_validate(d):
    """A design's overrides: only fill and placement keys, checked like the global settings."""
    if not isinstance(d, dict):
        raise ValueError("Settings must be an object.")
    out = {}
    for key, v in d.items():
        if key not in OVERRIDE_KEYS:
            raise ValueError("%s can't be set per design (only %s)." % (key, ", ".join(OVERRIDE_KEYS)))
        out[key] = _check(key, v, _OVERRIDE_LIMITS[key])
    return out
