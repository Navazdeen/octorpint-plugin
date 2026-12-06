"""The hand model the service fits against is the one the browser writes with (spec: "Same model on both sides").

Needs the real weights: PEN_HAND_MODELS (default services/pen_hand/models) holding pengpt.npz; skipped without them."""
import json
import os

import numpy as np
import pytest

from pen_hand import model

HERE = os.path.dirname(__file__)
MODELS = os.environ.get("PEN_HAND_MODELS", os.path.join(HERE, "..", "models"))
PENGPT = os.path.join(MODELS, "pengpt.npz")
PARITY = os.path.join(HERE, "..", "..", "..", "tests", "pen", "fixtures", "parity.json")
need = pytest.mark.skipif(not os.path.exists(PENGPT), reason="no pengpt.npz in PEN_HAND_MODELS")


@pytest.fixture(scope="module")
def pen(tmp_path_factory):
    out = str(tmp_path_factory.mktemp("m") / "hand.npz")
    model.extract_hand(PENGPT, out)
    return model.load_pen(out)


@need
def test_hand_part_equals_the_browsers(tmp_path):
    out = str(tmp_path / "hand.npz")
    model.extract_hand(PENGPT, out)
    z, b = np.load(out), np.load(PENGPT)
    assert sorted(z.files) == sorted(k[5:] for k in b.files if k.startswith("hand/"))
    assert all(np.array_equal(z[k], b["hand/" + k]) for k in z.files)


@need
def test_embed_width(pen):
    assert model.embed_width(pen) == pen.w["writer_emb.weight"].shape[1] > 0
    assert "sam" in pen.writers


@need
def test_dequantised_matches_scale(pen):
    z = np.load(pen.path)
    k = next(k for k in z.files if k + ".scale" in z.files)
    assert np.allclose(pen.w[k], z[k].astype(np.float32) * z[k + ".scale"], atol=1e-6)


@need
def test_torch_predicts_the_numpy_pens_greedy_word(pen):
    """fit_style's torch model and pen.py's numpy forward pass agree: teacher-forced on the numpy pen's greedy tokens for a
    word, the torch model's argmax at every step is the token the numpy pen chose."""
    style = pen.w["writer_emb.weight"][pen.writers.index("sam")]
    tokens = model.greedy_tokens(pen, "minimum", style)
    agree, _ = model.teacher_check(pen, "minimum", style, tokens)
    assert agree == 1.0, agree


@need
@pytest.mark.skipif(not os.path.exists(PARITY), reason="run tests/pen/parity_dump.mjs first")
def test_browser_worker_writes_the_same_strokes(pen):
    """The browser worker (tests/pen/parity_dump.mjs) and pen.py write the same word greedily with the same style vector."""
    with open(PARITY) as f:
        ref = json.load(f)
    for case in ref["cases"]:
        style = np.asarray(case["style"], np.float32)
        ours = model.write_points(pen, case["text"], style)
        theirs = np.asarray(case["points"], np.float32).reshape(-1, 3)
        assert ours.shape == theirs.shape, (case["text"], ours.shape, theirs.shape)
        assert np.abs(ours - theirs).max() < model.POINT_TOL, case["text"]
