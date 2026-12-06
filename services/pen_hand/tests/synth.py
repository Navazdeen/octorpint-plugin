"""Synthetic photos of a filled-in template sheet, for the tests (plan Task 3).

photo() rasterises tests/data/template_v1.svg (the sheet the studio makes), writes each box's word in a Hershey script font,
then places the sheet on a grey table with a rotation and a perspective tilt, blurs it and encodes a JPEG."""
import io
import json
import os
import re

import cv2
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
SVG = os.path.join(HERE, "data", "template_v1.svg")
TEMPLATE = os.path.join(HERE, "..", "pen_hand", "template_v1.json")


def template():
    with open(TEMPLATE) as f:
        return json.load(f)


def render(k=8, words=True, empty=(), erase_template=False, wrong=None):
    """The flat sheet at k px/mm, grey uint8. wrong: {word: other_text} writes other text in that word's box."""
    t = template()
    w, h = t["sheetMm"]
    img = np.full((h * k, w * k), 250, np.uint8)
    with open(SVG) as f:
        for d in re.findall(r'd="([^"]+)"', f.read()):
            pts = np.array([[float(a), float(b)] for a, b in re.findall(r"([-\d.]+) ([-\d.]+)", d)]) * k
            cv2.polylines(img, [pts.round().astype(np.int32)], False, 20, max(1, round(0.4 * k)), cv2.LINE_AA)
    if erase_template:
        m = t["markers"]["template"]
        img[int(m["y"] * k) - 2:int((m["y"] + t["markerMm"]) * k) + 2, int(m["x"] * k) - 2:int((m["x"] + t["markerMm"]) * k) + 2] = 250
    if words:
        for b in t["boxes"]:
            if b["word"] in empty:
                continue
            text = (wrong or {}).get(b["word"], b["word"])
            # like a person's writing: capitals about 5 mm tall, a 0.5 mm pen, the baseline 10 mm down the 14 mm box
            pen = max(1, round(0.5 * k))
            scale = cv2.getFontScaleFromHeight(cv2.FONT_HERSHEY_SCRIPT_SIMPLEX, int(5 * k), pen)
            cv2.putText(img, text, (int((b["x"] + 3) * k), int((b["y"] + 10) * k)), cv2.FONT_HERSHEY_SCRIPT_SIMPLEX, scale, 30, pen,
                        cv2.LINE_AA)
    return img


def photo(angle=7, perspective=0.08, blur=1.0, cut=None, exif_rotate=False, k=12, quality=88, **kw):
    sheet = render(k=k, **kw)
    h, w = sheet.shape
    W, H = int(w * 1.5), int(h * 1.4)
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    c, s = np.cos(np.radians(angle)), np.sin(np.radians(angle))
    centre = np.array([W / 2, H / 2])
    dst = []
    for i, (x, y) in enumerate(src - [w / 2, h / 2]):
        p = np.array([c * x - s * y, s * x + c * y]) * 0.9
        if i < 2:                                   # the top edge farther from the camera: narrower
            p[0] *= 1 - perspective
        dst.append(p + centre)
    M = cv2.getPerspectiveTransform(src, np.float32(dst))
    out = cv2.warpPerspective(sheet, M, (W, H), borderValue=95)
    noise = np.random.default_rng(0).normal(0, 3, out.shape)
    out = np.clip(out + noise, 0, 255).astype(np.uint8)
    if blur:
        out = cv2.GaussianBlur(out, (0, 0), blur)
    if cut == "right":
        out = out[:, : int(W * 0.62)]
    img = Image.fromarray(out).convert("RGB")
    exif = None
    if exif_rotate:                                 # stored turned a quarter, with the EXIF tag that says so (orientation 6)
        img = img.rotate(90, expand=True)
        exif = Image.Exif()
        exif[0x0112] = 6
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality, **({"exif": exif} if exif else {}))
    return buf.getvalue()
