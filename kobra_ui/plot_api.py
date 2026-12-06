"""Request handling behind /plugin/kobra_ui/plot/* (spec §4, §5). No Flask or OctoPrint here, so pytest drives it
with Klipper mocked; kobra_ui/__init__.py checks permissions and turns the results into responses.

Every method returns (status, body) with body a dict for JSON, or (status, bytes, mimetype) for raw files.
Paths built from request input are checked twice: the name against a strict pattern, then the resolved path
against its root."""

import base64
import binascii
import copy
import io
import json
import math
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
import zipfile

try:
    from . import plot_store as ps
except ImportError:  # loaded on its own by the tests
    import plot_store as ps

GCODE_MAX = 50 * 1024 * 1024
GCODE_PREFIX = "; KOBRA_PLOT v1\n"
UPLOAD_MAX = ps.REVISION_BYTES_MAX
STAGE_TTL = 3600  # seconds an upload waits for the user's choice
STAGE_KEEP = 10
LAYERS = ("top", "bottom")
KLIPPY_TIMEOUT = 60
TOKEN_RE = re.compile(r"^[0-9a-f]{16}\Z")
HID_RE = re.compile(r"^[0-9a-f]{8}\Z")
GCODE_RE = re.compile(r"^(?P<id>[a-z0-9-]{1,40}-[a-z0-9]{4})-r(?P<n>[1-9][0-9]{0,3})-(?P<layer>top|bottom|p(?:[1-9]|1[0-6])|s(?:[1-9]|1[0-9]|20))\.gcode\Z")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_HEADER_DATE = re.compile(r"G04 EasyEDA[^,*]*,\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")
_LAYER_EXT = {"gtl": "top", "gbl": "bottom", "drl": "drill", "gko": "outline", "gm1": "outline",
              "png": "art", "jpg": "art", "jpeg": "art", "webp": "art", "svg": "art"}
_LAYER_ORDER = ("top", "bottom", "drill", "outline", "art")
ART_KINDS = ("art-traced", "art-lines")       # set by the browser's sniff (pen art spec §1)
_PEN_LAYER = re.compile(r"^p(?:[1-9]|1[0-6])\Z")
_SHEET_LAYER = re.compile(r"^s(?:[1-9]|1[0-9]|20)\Z")    # pen-note sheets (pen studio spec §6)
PEN_KINDS = ("pen-note", "pen-drawing")      # made in the pen studio (spec 2026-12-06 §5)
_SHEET_NAME = re.compile(r"^sheet-(?:0[1-9]|1[0-9]|20)\.svg\Z")
PENGPT_TEXT_MAX = 65536
_PENGPT_STR = ("hand", "handName", "pen", "prompt", "caption", "source")
_PENGPT_NUM = ("neat", "xHeightMm", "lineMm", "marginMm", "seed", "literal", "dense", "sizeMm")


class Refused(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code


def _err(code, message):
    return code, {"error": message}


def plot_running(status):
    """Decision 5: Klipper prints (or holds paused) a file under plot/."""
    p = (status or {}).get("print_stats") or {}
    return p.get("state") in ("printing", "paused") and str(p.get("filename") or "").startswith("plot/")


def release_finished_plot(printer, status, connected, octoprint_busy):
    """OctoPrint keeps a plot file selected (origin sdcard) after the plot ends, and polls M27 every second for as long as
    an SD file is selected ("Not SD printing." forever). Unselect it once Klipper says that file isn't running any more.
    Only a plot/ file, only while Klipper is connected and OctoPrint isn't printing. Returns True when it unselected."""
    if not connected or octoprint_busy:
        return False
    try:
        f = (printer.get_current_job() or {}).get("file") or {}
        path, origin = str(f.get("path") or "").lstrip("/"), f.get("origin")
        if origin != "sdcard" or not path.startswith("plot/"):
            return False
        p = (status or {}).get("print_stats") or {}
        if p.get("state") in ("printing", "paused") and str(p.get("filename") or "").lstrip("/") == path:
            return False
        printer.unselect_file()
        return True
    except Exception:
        return False


def refuse_print_with_pen(printer, payload, status):
    """OctoPrint started a 3D print while the pen is mounted (plot_pen 1). The macros refuse G28 and heating, but OctoPrint
    keeps streaming the file, so its moves would drag the pen or end in an M112: cancel it at once. Plot files go on.
    Returns the notice for the browser, or None."""
    p = payload or {}
    path = str(p.get("path") or p.get("name") or "").lstrip("/")
    if path.startswith("plot/") or pen_flag(status or {}) != 1:
        return None
    try:
        printer.cancel_print()
    except Exception:
        pass
    return {"title": "Print cancelled: the pen is mounted", "kind": "bad",
            "text": "Take it off first: confirm that in the Plot tab (step 3), then start the print again."}


def gcode_owner(name):
    """(design id, revision) of a plot file name, or None. The whole name is parsed, so one design's id being a
    prefix of another's file name ('foo-80fe' vs 'foo-80fe-r1-top-302f-r1-top.gcode') never mixes them up."""
    m = GCODE_RE.match(name) if isinstance(name, str) else None
    return (m.group("id"), int(m.group("n"))) if m else None


def display_name(filename):
    """'Gerber_PCB_Motor driver_2026-10-22.zip' -> 'Motor driver' (Decision 1: the zip names the project)."""
    s = re.split(r"[\\/]", str(filename or ""))[-1]
    s = re.sub(r"\.[^.]*$", "", s)
    s = re.sub(r"^Gerber_PCB_", "", s, flags=re.I)
    s = re.sub(r"^Gerber_", "", s, flags=re.I)
    while True:
        t = re.sub(r"_\d{4}-\d{2}-\d{2}$", "", s).strip()
        if t == s:
            break
        s = t
    return s[:ps.NAME_MAX].strip() or "Untitled board"


def _layer_of(name, head):
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext == "txt":
        return "drill" if head.lstrip().startswith(b"M48") else None
    return _LAYER_EXT.get(ext)


def read_meta(files):
    """Layers by extension and EasyEDA's generation date, from loose files or inside a zip (headers only)."""
    layers, generated = set(), None

    def look(name, head):
        nonlocal generated
        layer = _layer_of(name, head)
        if layer:
            layers.add(layer)
        if generated is None and layer in ("top", "bottom", "outline"):
            m = _HEADER_DATE.search(head.decode("latin-1"))
            if m:
                generated = m.group(1)

    for name, data in files:
        if name.lower().endswith(".zip"):
            try:
                with zipfile.ZipFile(io.BytesIO(data)) as z:
                    for info in z.infolist()[:500]:
                        if info.is_dir():
                            continue
                        with z.open(info) as f:
                            look(info.filename.rsplit("/", 1)[-1], f.read(4096))
            except (zipfile.BadZipFile, OSError, NotImplementedError, RuntimeError, EOFError):
                raise Refused(400, "%s can't be read as a zip. Export the Gerbers again and upload the zip as it is."
                              % _safe(name))
        else:
            look(name, data[:4096])
    return {"layers": [l for l in _LAYER_ORDER if l in layers], "generated": generated}


def pengpt_validate(d):
    """meta.pengpt: the studio settings a pen design was made with, so "Edit in the studio" can read them back."""
    if not isinstance(d, dict):
        raise Refused(400, "pengpt must be an object of studio settings.")
    out = {}
    for k, v in d.items():
        if k == "mode":
            if v not in ("write", "draw"):
                raise Refused(400, "pengpt mode must be write or draw.")
        elif k == "text":
            if not isinstance(v, str) or len(v.encode("utf-8")) > PENGPT_TEXT_MAX:
                raise Refused(400, "The text can be up to 64 KB.")
        elif k in _PENGPT_STR:
            if not isinstance(v, str) or len(v) > 200:
                raise Refused(400, "pengpt %s must be text of up to 200 characters." % k)
        elif k in _PENGPT_NUM:
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise Refused(400, "pengpt %s must be a number." % k)
        elif k == "sheetMm":
            if (not isinstance(v, list) or len(v) != 2 or
                    not all(not isinstance(x, bool) and isinstance(x, (int, float)) and 0 < x <= 1000 for x in v)):
                raise Refused(400, "pengpt sheetMm must be [width, height] in mm.")
        else:
            raise Refused(400, "pengpt has an unknown setting: %s." % _safe(k))
        out[k] = v
    if "mode" not in out:
        raise Refused(400, "pengpt mode must be write or draw.")
    return out


def _check_pen_files(kind, names):
    if kind == "pen-note":
        if not 1 <= len(names) <= 20 or not all(_SHEET_NAME.match(n) for n in names):
            raise Refused(400, "A handwritten note is 1 to 20 files named sheet-NN.svg.")
    elif len(names) != 1 or names[0] != "drawing.svg":
        raise Refused(400, "A drawing is one file named drawing.svg.")


def _safe(name):
    return str(name)[:60].encode("ascii", "replace").decode()


def _png(b64):
    if not isinstance(b64, str) or not b64:
        raise Refused(400, "Send the picture as a base64 PNG.")
    if b64.startswith("data:"):
        if not b64.startswith("data:image/png;base64,"):
            raise Refused(400, "Send the picture as a base64 PNG.")
        b64 = b64[len("data:image/png;base64,"):]
    if len(b64) > ps.IMAGE_MAX * 4 // 3 + 8:
        raise Refused(400, "Images can be up to 2 MB.")
    try:
        data = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        raise Refused(400, "The picture isn't valid base64.")
    if not data.startswith(PNG_MAGIC):
        raise Refused(400, "The picture must be a PNG.")
    return data


def _rev(n):
    if isinstance(n, bool):
        raise Refused(404, "No such revision.")
    try:
        n = int(n) if isinstance(n, int) or (isinstance(n, str) and re.fullmatch(r"[1-9][0-9]{0,3}", n)) else None
    except ValueError:
        n = None
    if n is None or not 1 <= n <= 9999:
        raise Refused(404, "No such revision.")
    return n


def _inside(root, path):
    root = os.path.realpath(root)
    real = os.path.realpath(path)
    if os.path.commonpath([root, real]) != root or real == root:
        raise Refused(404, "Not found.")
    return real


class PlotApi:
    def __init__(self, store, gcode_dir, staging_dir, settings_load, settings_save, klippy, state):
        """klippy(script, timeout) -> (ok, error); state() -> {connected, status, octoprint_busy};
        settings_load() -> stored dict (may be partial or stale), settings_save(dict)."""
        self.store = store
        self.gcode_dir = gcode_dir
        self.staging_dir = staging_dir
        self._settings_load = settings_load
        self._settings_save = settings_save
        self._klippy = klippy
        self._state = state
        self._lock = threading.RLock()  # settings read-modify-write, staging

    # wraps every public call: Refused -> error reply, store errors -> 400/404/409
    def _run(self, fn, *args):
        try:
            return fn(*args)
        except Refused as exc:
            return _err(exc.code, str(exc))
        except ps.InUse as exc:
            return _err(409, str(exc))
        except ps.NotFound:
            return _err(404, "Not found.")
        except ValueError as exc:
            return _err(400, str(exc))

    def _design(self, did):
        if not isinstance(did, str) or not ps.ID_RE.match(did):
            raise Refused(404, "No such design.")
        return self.store.get(did)  # NotFound -> 404

    def _revision(self, did, n):
        n = _rev(n)
        d = self._design(did)
        r = next((r for r in d["revisions"] if r["n"] == n), None)
        if r is None:
            raise Refused(404, "No such revision.")
        return d, r

    def _running_file(self):
        st = self._state().get("status") or {}
        return str((st.get("print_stats") or {}).get("filename") or "")[5:] if plot_running(st) else None

    def _refuse_if_plotting(self, did, n=None):
        owner = gcode_owner(self._running_file())
        if owner and owner[0] == did and (n is None or owner[1] == n):
            raise Refused(409, "That design is being drawn. Stop the plot first.")

    # --- library ------------------------------------------------------------------------------------------
    def list(self):
        return 200, {"designs": self.store.list()}

    def get(self, did):
        return self._run(lambda: (200, self._design(did)))

    @staticmethod
    def update_needs_settings(body):
        return isinstance(body, dict) and "settings" in body

    def update(self, did, body):
        def go():
            if not isinstance(body, dict):
                raise Refused(400, "Send a JSON object like {\"name\": ...}.")
            self._design(did)
            overrides = ps.plot_overrides_validate(body["settings"]) if "settings" in body else None
            if "name" in body:
                ps._check_name(body["name"] if isinstance(body["name"], str) else "")
            if "notes" in body and (not isinstance(body["notes"], str) or len(body["notes"]) > ps.NOTES_MAX):
                raise Refused(400, "Notes can be up to %d characters." % ps.NOTES_MAX)
            if "name" in body:
                self.store.rename(did, body["name"])
            if "notes" in body:
                self.store.set_notes(did, body["notes"])
            if overrides is not None:
                self.store.set_settings(did, overrides)
            return 200, self.store.get(did)
        return self._run(go)

    def duplicate(self, did):
        return self._run(lambda: (200, {"design": self.store.duplicate(self._design(did)["id"])}))

    def delete(self, did):
        def go():
            self._design(did)
            self._refuse_if_plotting(did)
            self.store.delete(did)
            self._drop_gcode(did)
            return 200, {"deleted": did}
        return self._run(go)

    def delete_revision(self, did, n):
        def go():
            d, r = self._revision(did, n)
            self._refuse_if_plotting(did, r["n"])
            self.store.delete_revision(did, r["n"])
            self._drop_gcode(did, r["n"])
            return 200, {"deleted": r["n"]}
        return self._run(go)

    def _drop_gcode(self, did, n=None):
        if not os.path.isdir(self.gcode_dir):
            return
        for name in os.listdir(self.gcode_dir):
            owner = gcode_owner(name)
            if owner and owner[0] == did and (n is None or owner[1] == n):
                try:
                    os.remove(_inside(self.gcode_dir, os.path.join(self.gcode_dir, name)))
                except (OSError, Refused):
                    pass

    # --- upload -------------------------------------------------------------------------------------------
    def _stage_sweep(self):
        if not os.path.isdir(self.staging_dir):
            return
        entries = []
        for t in os.listdir(self.staging_dir):
            p = os.path.join(self.staging_dir, t)
            try:
                age = time.time() - os.path.getmtime(p)
            except OSError:
                continue
            if not TOKEN_RE.match(t) or age > STAGE_TTL:
                shutil.rmtree(p, ignore_errors=True)
            else:
                entries.append((age, p))
        for _, p in sorted(entries)[STAGE_KEEP - 1:]:  # newest STAGE_KEEP - 1 stay; the new one makes STAGE_KEEP
            shutil.rmtree(p, ignore_errors=True)

    def _stage(self, files):
        token = secrets.token_hex(8)
        folder = os.path.join(self.staging_dir, token)
        os.makedirs(folder)
        names = []
        for i, (name, data) in enumerate(files):
            with open(os.path.join(folder, "f%d" % i), "wb") as f:
                f.write(data)
            names.append(name)
        with open(os.path.join(folder, "stage.json"), "w") as f:
            json.dump({"names": names}, f)
        return token

    def _unstage(self, token):
        if not isinstance(token, str) or not TOKEN_RE.match(token):
            raise Refused(400, "That upload has expired. Upload the files again.")
        folder = _inside(self.staging_dir, os.path.join(self.staging_dir, token))
        try:
            if time.time() - os.path.getmtime(folder) > STAGE_TTL:
                raise OSError("expired")
            with open(os.path.join(folder, "stage.json")) as f:
                names = json.load(f)["names"]
            files = []
            for i, name in enumerate(names):
                with open(os.path.join(folder, "f%d" % i), "rb") as f:
                    files.append((name, f.read()))
        except (OSError, ValueError, KeyError, TypeError):
            shutil.rmtree(folder, ignore_errors=True)
            raise Refused(400, "That upload has expired. Upload the files again.")
        return folder, files

    @staticmethod
    def _clean_files(files):
        if not files:
            raise Refused(400, "Choose a Gerber zip, the .GTL/.GBL/.DRL/.GKO files, a picture or an SVG.")
        if len(files) > ps.FILES_MAX:
            raise Refused(400, "Upload at most %d files at once." % ps.FILES_MAX)
        clean, seen = [], set()
        for name, data in files:
            base = ps.PlotStore._clean_filename(name)  # ValueError -> 400
            if base in seen:
                raise Refused(400, "Two files are named %s. Rename one and upload again." % _safe(base))
            seen.add(base)
            clean.append((base, bytes(data)))
        if sum(len(d) for _, d in clean) > UPLOAD_MAX:
            raise Refused(400, "An upload can be up to %d MB." % (UPLOAD_MAX // (1024 * 1024)))
        return clean

    @staticmethod
    def _form_meta(raw):
        if raw in (None, ""):
            return {}
        try:
            meta = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError:
            raise Refused(400, "meta must be JSON like {\"size_mm\": [30, 20]}.")
        if not isinstance(meta, dict):
            raise Refused(400, "meta must be JSON like {\"size_mm\": [30, 20]}.")
        out = {}
        kind = meta.get("kind")
        if kind is not None:
            if kind not in ("pcb",) + ART_KINDS + PEN_KINDS:
                raise Refused(400, "kind must be pcb, art-traced, art-lines, pen-note or pen-drawing.")
            out["kind"] = kind
        size = meta.get("size_mm")
        if size is not None:
            if (not isinstance(size, list) or len(size) != 2 or
                    not all(not isinstance(v, bool) and isinstance(v, (int, float)) and 0 < v <= 1000 for v in size)):
                raise Refused(400, "size_mm must be [width, height] in mm, each above 0 and up to 1000.")
            out["size_mm"] = size
        if "pengpt" in meta:
            out["pengpt"] = pengpt_validate(meta["pengpt"])
        return out

    def upload(self, files, form):
        """files: [(name, bytes)]; form: {as?, design?, token?, name?, meta?}."""
        def go():
            mode = form.get("as")
            if mode not in (None, "", "revision", "new"):
                raise Refused(400, "as must be revision or new.")
            meta_in = self._form_meta(form.get("meta"))
            folder = None
            with self._lock:
                self._stage_sweep()
                if form.get("token") not in (None, ""):
                    folder, staged = self._unstage(form.get("token"))
                    clean = self._clean_files(staged)
                else:
                    clean = self._clean_files(files)
                meta = read_meta(clean)
                art = "art" in meta["layers"]
                pen = meta_in.get("kind") in PEN_KINDS
                if pen:
                    _check_pen_files(meta_in["kind"], [n for n, _ in clean])
                    if "pengpt" not in meta_in:
                        raise Refused(400, "A pen studio design needs its pengpt settings.")
                elif "pengpt" in meta_in:
                    raise Refused(400, "pengpt is for pen studio designs only.")
                if art and not pen and len(clean) != 1:
                    raise Refused(400, "Add one picture or SVG at a time.")
                if art and not pen and meta_in.get("kind", "art-traced") not in ART_KINDS:
                    raise Refused(400, "A picture or SVG is pen art: kind must be art-traced or art-lines.")
                if not art and meta_in.get("kind", "pcb") != "pcb":
                    raise Refused(400, "Gerber files are a board: kind must be pcb.")
                if art:
                    meta_in.setdefault("kind", "art-traced")
                original = clean[0][0]
                for name, _ in clean:
                    if name.lower().endswith(".zip"):
                        original = name
                        break
                proposed = display_name(original)
                if not mode:
                    designs = []
                    for s in self.store.list():
                        try:
                            designs.append(self.store.get(s["id"]))
                        except ps.NotFound:
                            continue
                    match = ps.match_design(designs, None, original)
                    token = self._stage(clean)
                    return 200, {"proposal": {"design": match, "name": proposed}, "token": token}
                meta.update(meta_in, project=proposed, original=original)
                if mode == "revision":
                    if form.get("design") in (None, ""):
                        raise Refused(400, "Name the design this is a revision of.")
                    did = self._design(form.get("design"))["id"]
                    n = self.store.add_revision(did, dict(clean), meta)
                else:
                    name = form.get("name") or proposed
                    did = self.store.create(name if isinstance(name, str) else proposed, original)
                    try:
                        n = self.store.add_revision(did, dict(clean), meta)
                    except BaseException:
                        self.store.delete(did)
                        raise
                if folder:
                    shutil.rmtree(folder, ignore_errors=True)
                return 200, {"design": did, "revision": n}
        return self._run(go)

    # --- files back -----------------------------------------------------------------------------------------
    def file(self, did, n, name):
        def go():
            d, r = self._revision(did, n)
            if not isinstance(name, str) or name not in r.get("files", []) or name in ps.RESERVED:
                raise Refused(404, "No such file in that revision.")
            folder = os.path.join(self.store.root, d["id"], "r%d" % r["n"])
            path = _inside(folder, os.path.join(folder, name))
            if os.path.dirname(path) != os.path.realpath(folder):
                raise Refused(404, "No such file in that revision.")
            with open(path, "rb") as f:
                return 200, f.read(), "application/octet-stream"
        return self._run(go)

    def _image(self, did, rel):
        folder = os.path.join(self.store.root, did)
        path = _inside(folder, os.path.join(folder, rel))
        try:
            with open(path, "rb") as f:
                return 200, f.read(), "image/png"
        except OSError:
            raise Refused(404, "No picture yet.")

    def preview(self, did, n):
        def go():
            d, r = self._revision(did, n)
            return self._image(d["id"], "r%d/preview.png" % r["n"])
        return self._run(go)

    def save_preview(self, did, n, body):
        def go():
            d, r = self._revision(did, n)
            png = _png((body or {}).get("preview_png_b64") if isinstance(body, dict) else None)
            self.store.save_image(d["id"], "r%d/preview.png" % r["n"], png)
            return 200, {"saved": True}
        return self._run(go)

    def history_image(self, did, hid):
        def go():
            d = self._design(did)
            if not isinstance(hid, str) or not HID_RE.match(hid) or not any(h["id"] == hid for h in d["history"]):
                raise Refused(404, "No such drawing.")
            return self._image(d["id"], "history/%s.png" % hid)
        return self._run(go)

    # --- G-code -----------------------------------------------------------------------------------------------
    def save_gcode(self, did, n, body):
        def go():
            d, r = self._revision(did, n)
            if not isinstance(body, dict):
                raise Refused(400, "Send {layer, text}.")
            layer = body.get("layer")
            if not isinstance(layer, str) or (layer not in LAYERS and not _PEN_LAYER.match(layer) and not _SHEET_LAYER.match(layer)):
                raise Refused(400, "layer must be top, bottom, p1 to p16 (a pen) or s1 to s20 (a sheet).")
            text = body.get("text")
            if not isinstance(text, str) or not text.startswith(GCODE_PREFIX):
                raise Refused(400, "This isn't plot G-code: it must start with '; KOBRA_PLOT v1'. Generate it again.")
            data = text.encode("utf-8")
            if len(data) > GCODE_MAX:
                raise Refused(400, "The G-code is over 50 MB. Use fewer passes or a wider pen.")
            png = _png(body["preview_png_b64"]) if body.get("preview_png_b64") else None
            name = "%s-r%d-%s.gcode" % (d["id"], r["n"], layer)
            if not GCODE_RE.match(name):
                raise Refused(400, "Can't name the G-code file for this design.")
            self._refuse_if_plotting(d["id"], r["n"])
            os.makedirs(self.gcode_dir, exist_ok=True)
            path = _inside(self.gcode_dir, os.path.join(self.gcode_dir, name))
            fd, tmp = tempfile.mkstemp(dir=self.gcode_dir, prefix=".tmp-", suffix=".part")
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
            if png is not None:
                self.store.save_image(d["id"], "r%d/preview.png" % r["n"], png)
            return 200, {"file": name}
        return self._run(go)

    # --- running ---------------------------------------------------------------------------------------------
    def _klipper(self):
        s = self._state()
        st = s.get("status") or {}
        if not s.get("connected") or (st.get("webhooks") or {}).get("state") != "ready":
            raise Refused(409, "Klipper is not ready. Wait for it to finish starting, then try again.")
        return s, st

    def _send(self, script):
        ok, error = self._klippy(script, KLIPPY_TIMEOUT)
        if not ok:
            raise Refused(502, error or "Klipper rejected the command.")

    def start(self, body):
        def go():
            name = body.get("file") if isinstance(body, dict) else None
            if not isinstance(name, str) or not GCODE_RE.match(name):
                raise Refused(400, "file must be a plot file name like <design>-r1-top.gcode.")
            path = _inside(self.gcode_dir, os.path.join(self.gcode_dir, name))
            try:
                with open(path, "rb") as f:
                    head = f.read(len(GCODE_PREFIX))
            except OSError:
                raise Refused(404, "That plot file isn't there any more. Generate it again.")
            if head != GCODE_PREFIX.encode():
                raise Refused(400, "That file isn't plot G-code. Generate it again.")
            s, st = self._klipper()
            p = st.get("print_stats") or {}
            if p.get("state") in ("printing", "paused"):
                raise Refused(409, "The printer is printing. Wait for it to finish.")
            if (st.get("pause_resume") or {}).get("is_paused"):
                raise Refused(409, "A print is paused. Resume or cancel it first.")
            if (st.get("idle_timeout") or {}).get("state") == "Printing":
                raise Refused(409, "Klipper is busy running commands. Wait for it to finish.")
            if s.get("octoprint_busy"):
                raise Refused(409, "OctoPrint is printing. Wait for it to finish.")
            if pen_flag(st) != 1:
                raise Refused(409, "Pen not mounted: confirm it in the Plot tab first.")
            self._send('SDCARD_PRINT_FILE FILENAME="plot/%s"' % name)
            return 200, {"started": name}
        return self._run(go)

    def control(self, action):
        def go():
            if action not in ("pause", "resume", "stop"):
                raise Refused(404, "No such action.")
            s, st = self._klipper()
            state = (st.get("print_stats") or {}).get("state")
            if not plot_running(st):
                raise Refused(409, "No plot is running.")
            if action == "pause" and state != "printing":
                raise Refused(409, "The plot is already paused.")
            if action == "resume" and state != "paused":
                raise Refused(409, "The plot isn't paused.")
            self._send({"pause": "PAUSE", "resume": "RESUME", "stop": "CANCEL_PRINT"}[action])
            return 200, {"sent": action}
        return self._run(go)

    def pen(self, body):
        def go():
            mounted = body.get("mounted") if isinstance(body, dict) else None
            if not isinstance(mounted, bool):
                raise Refused(400, "Send {\"mounted\": true} or {\"mounted\": false}.")
            s, st = self._klipper()
            if not mounted and plot_running(st):
                raise Refused(409, "A plot is running. Stop it before taking the pen off.")
            printing = (st.get("print_stats") or {}).get("state") in ("printing", "paused")
            if mounted and ((printing and not plot_running(st)) or s.get("octoprint_busy")):
                raise Refused(409, "A print is running: the pen flag would stop its heaters. Wait for it to finish.")
            self._send("PLOT_PEN VALUE=%d" % (1 if mounted else 0))
            return 200, {"mounted": mounted}
        return self._run(go)

    # --- history ---------------------------------------------------------------------------------------------
    def add_history(self, did, body):
        def go():
            if not isinstance(body, dict):
                raise Refused(400, "Send the drawing as a JSON object.")
            self._design(did)
            art = body.get("layer") == "art"
            if body.get("layer") not in LAYERS and not art:
                raise Refused(400, "layer must be top, bottom or art.")
            pens = body.get("pens")
            if pens is not None:
                if not art or not isinstance(pens, list) or len(pens) > ps.HISTORY_PENS_MAX:
                    raise Refused(400, "pens is a list of up to %d pens, for pen art only." % ps.HISTORY_PENS_MAX)
                for p in pens:
                    if (not isinstance(p, dict) or set(p) != {"id", "name", "mm", "skipped"} or not isinstance(p["id"], str)
                            or not isinstance(p["name"], str) or len(p["id"]) > 24 or len(p["name"]) > 32
                            or isinstance(p["mm"], bool) or not isinstance(p["mm"], (int, float)) or not 0 <= p["mm"] < 1e9
                            or not isinstance(p["skipped"], bool)):
                        raise Refused(400, "Each pen is {id, name, mm, skipped}.")
            rev = body.get("revision")
            if isinstance(rev, bool) or not isinstance(rev, int):
                raise Refused(400, "revision must be a revision number like 1.")
            passes = body.get("passes")
            if isinstance(passes, bool) or passes not in (1, 2, 3):
                raise Refused(400, "passes must be 1, 2 or 3.")
            for k in ("seconds", "pen_mm"):
                v = body.get(k)
                if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v < 1e9:
                    raise Refused(400, "%s must be a number of 0 or more." % k)
            png = _png(body["stroke_png_b64"]) if body.get("stroke_png_b64") else None
            entry = {k: body.get(k) for k in ("revision", "layer", "seconds", "passes", "pen_mm", "result", "note", "pens")
                     if body.get(k) is not None}
            hid = self.store.add_history(did, entry)
            if png is not None:
                try:
                    self.store.save_image(did, "history/%s.png" % hid, png)
                except (ValueError, ps.NotFound):
                    pass  # the drawing is recorded; only its thumbnail is missing
            if art:
                return 200, {"id": hid}      # art pens are not the PCB pen: its counter stays as it is
            with self._lock:
                s = self._settings()
                s["penUsedM"] = min(ps.PLOT_LIMITS["penUsedM"]["max"], round(s["penUsedM"] + body["pen_mm"] / 1000.0, 3))
                self._settings_save(s)
            return 200, {"id": hid}
        return self._run(go)

    def set_result(self, did, hid, body):
        def go():
            self._design(did)
            if not isinstance(hid, str) or not HID_RE.match(hid):
                raise Refused(404, "No such drawing.")
            b = body if isinstance(body, dict) else {}
            self.store.set_result(did, hid, b.get("result"), b.get("note"))
            return 200, {"saved": True}
        return self._run(go)

    # --- settings ---------------------------------------------------------------------------------------------
    def _settings(self):
        """Stored settings, each bad or unknown key replaced by its default."""
        raw = self._settings_load() or {}
        if raw.get("plate") == ps.OLD_PLATE_DEFAULT:  # the old default, saved by merging, never chosen: the largest safe area
            raw = dict(raw, plate=None)
        out = copy.deepcopy(ps.PLOT_DEFAULTS)
        for key in ps.PLOT_LIMITS:
            if key in raw:
                try:
                    out[key] = ps._check(key, raw[key], ps.PLOT_LIMITS[key])
                except ValueError:
                    pass
        return out

    def settings_get(self):
        with self._lock:
            return 200, {"settings": self._settings(), "defaults": copy.deepcopy(ps.PLOT_DEFAULTS),
                         "limits": copy.deepcopy(ps.PLOT_LIMITS)}

    def settings_post(self, body):
        def go():
            changes = body.get("settings") if isinstance(body, dict) else None
            if not isinstance(changes, dict):
                raise Refused(400, "Send {\"settings\": {...}}.")
            changes = dict(changes)
            changes.pop("penUsedM", None)  # counted by drawing; reset with New pen
            with self._lock:
                current = self._settings()
                merged = ps.plot_settings_validate(dict(current, **changes))
                self._settings_save(merged)
            return 200, {"settings": merged}
        return self._run(go)

    def new_pen(self):
        with self._lock:
            s = self._settings()
            s["penUsedM"] = 0
            self._settings_save(s)
        return 200, {"penUsedM": 0}


def pen_flag(status):
    """save_variables.variables.plot_pen (0 when unset)."""
    v = (((status or {}).get("save_variables") or {}).get("variables") or {}).get("plot_pen", 0)
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0
