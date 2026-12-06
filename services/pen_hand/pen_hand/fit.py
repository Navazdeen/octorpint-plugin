"""Tracing the template's known words and fitting the style (spec 2026-12-06-pen-hand §2, pipeline steps 4–8).

PenGPT's hand.py asks Claude what each word says and how legible it is. Here the template says which word is in each box, so
that call is gone: each box is traced by InkSight twice without being told the word ("Recognize and derender."), then, if
that didn't pass, told the word ("Derender the ink: {text}"); PenGPT's own pick/judge keeps a trace only when it covers the
ink, stays on it and InkSight's reading is within 0.34 (normalised edit distance) of the word. The best eight go to
hand.fit_style against the studio's own hand model.
"""
import gc
import os
import threading
import time

import numpy as np

from . import model  # noqa: F401  (puts the vendored PenGPT on sys.path)
from .sheet import FitError, crops, find_sheet, load_photo

MIN_WORDS, MAX_WORDS = 3, 8
EMPTY_INK = 0.002                 # a box with less dark ink than this was left empty
TRACE_CHUNK = 4                   # words traced per InkSight call, so progress moves word by word
TOO_FEW = "Only {n} words could be traced (3 needed). Write darker and inside the boxes, and take a sharper photo."


def trim_heap():
    """Give freed heap back to the system: glibc keeps it after the models are dropped (seen on the board: 1.9 GB held
    11 min after a fit). -> True if trimmed, False where there's no glibc."""
    try:
        import ctypes
        return bool(ctypes.CDLL("libc.so.6").malloc_trim(0))
    except (OSError, AttributeError):
        return False


MAX_READ_ERROR = 0.34                          # spec §2: the threshold pick() uses


def read_matches(read, word):
    """InkSight's own read is close to the known word. An empty read proves nothing (vendor judge() lets it pass)."""
    from tracing import levenshtein, plain
    want = plain(word)
    return bool(plain(read or "")) and levenshtein(plain(read), want) / max(1, len(want)) <= MAX_READ_ERROR


class Models:
    """The hand model and InkSight, loaded on first use and dropped by unload(). `home` holds pengpt.npz (the studio's
    file) and InkSight's weights, as inksight/weights.npz + inksight/spm.model or inksight-weights.npz + inksight-spm.model."""

    def __init__(self, home):
        self.home = home
        self._pen = self._tracer = None
        self.lock = threading.RLock()
        self.used = time.monotonic()

    @property
    def loaded(self):
        return self._pen is not None or self._tracer is not None

    def ready(self):
        h = self.home
        ink = os.path.exists(os.path.join(h, "inksight", "weights.npz")) or os.path.exists(os.path.join(h, "inksight-weights.npz"))
        return (os.path.exists(os.path.join(h, "hand.npz")) or os.path.exists(os.path.join(h, "pengpt.npz"))) and ink

    def pen(self):
        with self.lock:
            if self._pen is None:
                path = os.path.join(self.home, "hand.npz")
                if not os.path.exists(path):
                    model.extract_hand(os.path.join(self.home, "pengpt.npz"), path)
                self._pen = model.load_pen(path)
            self.used = time.monotonic()
            return self._pen

    @property
    def embed(self):
        return model.embed_width(self.pen())

    def tracer(self):
        with self.lock:
            if self._tracer is None:
                from tracing import InkSight
                d = os.path.join(self.home, "inksight")
                if not os.path.exists(os.path.join(d, "weights.npz")):
                    os.makedirs(d, exist_ok=True)
                    for name in ("weights.npz", "spm.model"):
                        if not os.path.lexists(os.path.join(d, name)):
                            os.symlink(os.path.join("..", "inksight-" + name), os.path.join(d, name))
                self._tracer = InkSight(d, device="cpu")
            self.used = time.monotonic()
            return self._tracer

    def unload(self):
        with self.lock:
            self._pen = self._tracer = None
        gc.collect()
        trim_heap()

    def trace_words(self, items):
        """[(word, crop)] -> [{"strokes": [arrays in crop pixels] or None, "read": InkSight's reading, "score"}]."""
        from tracing import PLAIN, TEXT, levenshtein, pick, plain, shrink, trace_round, variants
        tracer = self.tracer()
        preps, out = [], []
        for word, crop in items:
            img, scale = shrink(crop.convert("RGB"))
            try:
                preps.append({"row": {"text": word}, "scale": scale, "variants": variants(img)})
            except ValueError:                                   # "no ink"
                preps.append(None)
        live = [i for i, p in enumerate(preps) if p]
        found = trace_round(tracer, [preps[i] for i in live], [("mono", PLAIN), ("raw", PLAIN)], 64) if live else []
        best = {i: pick((preps[i]["variants"]["clean"], items[i][0], f, None)) for i, f in zip(live, found)}
        reads = {i: [r for _, pr, _, r in f if r] for i, f in zip(live, found)}
        again = [i for i in live if not best[i].get("key", (False,))[0]]
        if again:
            for i, f in zip(again, trace_round(tracer, [preps[i] for i in again], [("clean", TEXT), ("mono", TEXT)], 64)):
                best[i] = pick((preps[i]["variants"]["clean"], items[i][0], f, best[i]))
        self.used = time.monotonic()
        for i, (word, _) in enumerate(items):
            b = best.get(i) or {}
            read = min(reads.get(i) or [""], key=lambda r: levenshtein(plain(r), plain(word)))
            ok = bool(b.get("key", (False,))[0]) and read_matches(read, word)
            out.append({"strokes": [np.asarray(s, float) / preps[i]["scale"] for s in b["strokes"]] if ok else None,
                        "read": read, "score": float(b["key"][1]) if ok else 0.0})
        return out

    def fit(self, texts, points):
        from hand import fit_style
        with self.lock:
            style, temperature = fit_style(self.pen(), texts, points)
        self.used = time.monotonic()
        return style, temperature


def _points(words):
    """Traced words (crop pixels) -> standardised (N, 3) (x, y, pen) arrays, as hand.py's trace_words makes them."""
    from tracing import standardize
    rows = standardize([{"text": w["word"], "strokes": w["strokes"], "frame": "me", "writer": "me", "style": "me", "source": "photo",
                         "license": "", "baseline": None} for w in words])
    return [np.concatenate([np.r_[np.c_[s, np.ones(len(s))], [[*s[-1], 0]]] for s in map(np.asarray, r["strokes"])]) for r in rows]


def fit_photo(data, models, progress=lambda step, words: None):
    """Photo bytes -> {style: [float], temperature, words_used, template}. Raises FitError with a reason for the person."""
    progress("finding the sheet", [])
    warped, t = find_sheet(load_photo(data))
    boxes = crops(warped, t)
    words = [{"word": w, "state": "pending" if ink >= EMPTY_INK else "empty", "read": ""} for w, _, ink in boxes]
    progress("tracing", words)
    todo = [i for i, w in enumerate(words) if w["state"] == "pending"]
    traced = {}
    for k in range(0, len(todo), TRACE_CHUNK):
        chunk = todo[k:k + TRACE_CHUNK]
        for i, r in zip(chunk, models.trace_words([(boxes[i][0], boxes[i][1]) for i in chunk])):
            words[i]["read"] = r["read"]
            words[i]["state"] = "ok" if r["strokes"] else "rejected"
            if r["strokes"]:
                traced[i] = r
        progress("tracing", words)
    good = sorted(traced, key=lambda i: -traced[i]["score"])[:MAX_WORDS]
    if len(good) < MIN_WORDS:
        raise FitError(TOO_FEW.format(n=len(traced)))
    progress("fitting", words)
    use = [{"word": words[i]["word"], "strokes": traced[i]["strokes"]} for i in good]
    style, temperature = models.fit([w["word"] for w in use], _points(use))
    style = np.asarray(style, np.float32)
    return {"style": [float(v) for v in style], "temperature": float(np.clip(temperature, 0.05, 1.5)),
            "words_used": len(use), "template": t["version"]}
