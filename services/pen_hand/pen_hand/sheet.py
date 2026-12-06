"""Finding the template sheet in a photo and cutting out its boxes (spec 2026-12-06-pen-hand §2, steps 1–4).

The sheet carries ArUco DICT_4X4_50 markers: ids 0–3 in its corners and a template-id marker (10 + version). Every corner of
every marker found is matched to where the template puts it, and the photo is warped to template millimetres at PX_PER_MM.
"""
import io
import json
import os

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

PX_PER_MM = 10
INSET_MM = 1.5          # crops stay this far inside a box's corner ticks
MAX_SIDE = 3000         # photos are scaled down to this before looking for markers
HERE = os.path.dirname(os.path.abspath(__file__))

NOT_FOUND = "Couldn't find the sheet's four corner marks. Photograph the whole sheet, flat."
NOT_TEMPLATE = "This isn't a pen-hand template."
NOT_PHOTO = "This file isn't a photo."


class FitError(Exception):
    """A reason a fit can't go on, worded for the person who took the photo."""


def _templates():
    out = {}
    for name in sorted(os.listdir(HERE)):
        if name.startswith("template_v") and name.endswith(".json"):
            with open(os.path.join(HERE, name)) as f:
                t = json.load(f)
            out[t["markers"]["template"]["id"]] = t
    return out


TEMPLATES = _templates()


def load_photo(data):
    """Photo bytes (JPEG, PNG, HEIC when pillow-heif is installed) -> grey uint8 array, turned upright by its EXIF tag."""
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except (UnidentifiedImageError, OSError, ValueError):
        raise FitError(NOT_PHOTO)
    img = ImageOps.exif_transpose(img).convert("L")
    img.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    return np.asarray(img)


def _marker_corners(t, mid):
    """A marker's four corners on the template (mm), in ArUco's order: top-left, top-right, bottom-right, bottom-left."""
    m = next(m for m in t["markers"]["corners"] + [t["markers"]["template"]] if m["id"] == mid)
    s = t["markerMm"]
    return np.float32([[m["x"], m["y"]], [m["x"] + s, m["y"]], [m["x"] + s, m["y"] + s], [m["x"], m["y"] + s]])


def find_sheet(gray):
    """-> (the sheet warped to template mm at PX_PER_MM, its template). Raises FitError."""
    detector = cv2.aruco.ArucoDetector(cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50), cv2.aruco.DetectorParameters())
    corners, ids, _ = detector.detectMarkers(gray)
    found = {} if ids is None else {int(i): c.reshape(4, 2) for i, c in zip(ids.ravel(), corners)}
    t = next((TEMPLATES[i] for i in found if i in TEMPLATES), None)
    if not all(i in found for i in (0, 1, 2, 3)):
        raise FitError(NOT_FOUND)
    if t is None:
        raise FitError(NOT_TEMPLATE)
    use = [0, 1, 2, 3, t["markers"]["template"]["id"]]
    src = np.concatenate([found[i] for i in use]).astype(np.float32)
    dst = np.concatenate([_marker_corners(t, i) for i in use]) * PX_PER_MM
    H, _ = cv2.findHomography(src, dst, cv2.RANSAC, 3.0)
    if H is None:
        raise FitError(NOT_FOUND)
    w, h = t["sheetMm"]
    return cv2.warpPerspective(gray, H, (int(w * PX_PER_MM), int(h * PX_PER_MM)), flags=cv2.INTER_LINEAR, borderValue=255), t


def crops(warped, t):
    """-> [(word, crop as an RGB PIL image, ink: the fraction of dark pixels)] for every box, in reading order."""
    out = []
    for b in t["boxes"]:
        x0, y0 = int((b["x"] + INSET_MM) * PX_PER_MM), int((b["y"] + INSET_MM) * PX_PER_MM)
        x1, y1 = int((b["x"] + b["w"] - INSET_MM) * PX_PER_MM), int((b["y"] + b["h"] - INSET_MM) * PX_PER_MM)
        c = warped[y0:y1, x0:x1]
        paper = float(np.percentile(c, 90)) if c.size else 255.0
        dark = c < 0.6 * paper
        ink = float(dark.mean()) if c.size else 0.0
        out.append((b["word"], Image.fromarray(tight(c, dark)).convert("RGB"), ink))
    return out


def tight(c, dark, pad=0.3, min_pad_mm=1.0):
    """The writing in a box plus a margin (pad x its height, at least min_pad_mm): InkSight scales each crop to 224 px, and a
    word in the corner of a whole box would come out a few pixels tall. Specks (rows or columns with a single dark pixel)
    don't count. A box without ink is returned whole."""
    rows, cols = np.flatnonzero(dark.sum(1) > 1), np.flatnonzero(dark.sum(0) > 1)
    if not len(rows) or not len(cols):
        return c
    p = int(max(pad * (rows[-1] - rows[0] + 1), min_pad_mm * PX_PER_MM))
    return c[max(0, rows[0] - p):rows[-1] + p + 1, max(0, cols[0] - p):cols[-1] + p + 1]
