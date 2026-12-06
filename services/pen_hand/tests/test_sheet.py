"""Finding the template sheet in a photo (spec 2026-12-06-pen-hand §2, plan Task 3)."""
import numpy as np
import pytest

import synth
from pen_hand import sheet
from pen_hand.sheet import FitError

T = synth.template()
PX = sheet.PX_PER_MM


def tick_error_mm(warped, b):
    """How far the box's top-left tick lies from where the template puts it, in mm (max of x and y)."""
    x0, y0 = int((b["x"] - 0.8) * PX), int((b["y"] - 0.8) * PX)        # below the printed word, which ends 1 mm above the box
    patch = warped[y0:y0 + int(4 * PX), x0:x0 + int(4 * PX)] < 128
    rows, cols = np.flatnonzero(patch.sum(1) > 1.5 * PX), np.flatnonzero(patch.sum(0) > 1.5 * PX)
    assert len(rows) and len(cols), "no tick near " + b["word"]
    return max(abs(y0 / PX + rows.mean() / PX - b["y"]), abs(x0 / PX + cols.mean() / PX - b["x"]))


def test_perspective_photo_warps():
    gray = sheet.load_photo(synth.photo(angle=7, perspective=0.08, blur=1.2))
    warped, t = sheet.find_sheet(gray)
    assert t["version"] == 1
    assert warped.shape == (int(190 * PX), int(153 * PX))
    errs = [tick_error_mm(warped, b) for b in t["boxes"]]
    assert max(errs) < 1.0, errs


def test_crops_in_reading_order_with_ink():
    warped, t = sheet.find_sheet(sheet.load_photo(synth.photo()))
    got = sheet.crops(warped, t)
    assert [w for w, _, _ in got] == [b["word"] for b in t["boxes"]]
    assert all(ink > 0.01 for _, _, ink in got)
    assert got[0][1].mode == "RGB"


def test_crops_are_tight_around_the_writing():
    """InkSight scales a crop to 224 px: a word in the corner of a whole 62 x 14 mm box comes out a few pixels tall and is
    misread. Each crop is the word's ink plus a margin, and holds all of the word's ink."""
    warped, t = sheet.find_sheet(sheet.load_photo(synth.photo()))
    for (word, crop, _), b in zip(sheet.crops(warped, t), t["boxes"]):
        box_w, box_h = (b["w"] - 2 * sheet.INSET_MM) * PX, (b["h"] - 2 * sheet.INSET_MM) * PX
        assert crop.width < 0.6 * box_w and crop.height < 0.9 * box_h, (word, crop.size)
        g = np.asarray(crop.convert("L"))
        edge = np.concatenate([g[0], g[-1], g[:, 0], g[:, -1]])
        assert edge.min() > 0.6 * np.percentile(g, 90), word         # no ink cut at the crop's edge


def test_empty_box_crop_is_the_whole_box():
    warped, t = sheet.find_sheet(sheet.load_photo(synth.photo(empty=("lazy",))))
    crop = dict((w, c) for w, c, _ in sheet.crops(warped, t))["lazy"]
    b = next(b for b in t["boxes"] if b["word"] == "lazy")
    assert crop.width == int((b["x"] + b["w"] - sheet.INSET_MM) * PX) - int((b["x"] + sheet.INSET_MM) * PX)


def test_missing_corner():
    with pytest.raises(FitError, match="Couldn't find the sheet's four corner marks. Photograph the whole sheet, flat."):
        sheet.find_sheet(sheet.load_photo(synth.photo(cut="right")))


def test_not_a_template():
    with pytest.raises(FitError, match="This isn't a pen-hand template."):
        sheet.find_sheet(sheet.load_photo(synth.photo(erase_template=True)))


def test_exif_rotated_photo():
    a = sheet.load_photo(synth.photo())
    b = sheet.load_photo(synth.photo(exif_rotate=True))
    assert a.shape == b.shape
    warped, _ = sheet.find_sheet(b)
    assert max(tick_error_mm(warped, x) for x in T["boxes"]) < 1.0


def test_empty_box_has_little_ink():
    warped, t = sheet.find_sheet(sheet.load_photo(synth.photo(empty=("lazy",))))
    ink = {w: i for w, _, i in sheet.crops(warped, t)}
    assert ink["lazy"] < 0.002, ink["lazy"]
    assert min(v for w, v in ink.items() if w != "lazy") > 0.01


def test_refuses_non_image_bytes():
    with pytest.raises(FitError, match="This file isn't a photo."):
        sheet.load_photo(b"%PDF-1.4 not a photo")
