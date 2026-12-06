"""Tracing the template's known words and fitting the style (spec 2026-12-06-pen-hand §2, steps 5–8; plan Task 4).

Most tests swap the models for fakes at the seam fit_photo uses (trace_words, fit); test_real_fit_on_synthetic runs InkSight
and fit_style for real and is marked slow (needs PEN_HAND_MODELS)."""
import os
import time

import numpy as np
import pytest

import synth
from pen_hand import fit
from pen_hand.sheet import FitError

WORDS = [b["word"] for b in synth.template()["boxes"]]


def word_points(seed=0):
    rng = np.random.default_rng(seed)
    xs = np.linspace(0, 0.5, 40)
    return [np.c_[xs, 0.05 * np.sin(xs * 20 + seed) + rng.normal(0, 0.002, 40)]]   # one stroke, in crop pixels


class FakeModels:
    embed = 208

    def __init__(self, good=None, reads=None):
        self.good = set(WORDS if good is None else good)
        self.reads = reads or {}
        self.traced, self.fitted = [], None

    def trace_words(self, items):
        out = []
        for word, crop in items:
            self.traced.append(word)
            read = self.reads.get(word, word)
            ok = word in self.good and read == word
            out.append({"strokes": word_points(len(self.traced)) if ok else None, "read": read,
                        "score": 0.5 + 0.01 * WORDS.index(word)})
        return out

    def fit(self, texts, points):
        self.fitted = (texts, points)
        return np.full(self.embed, 0.1, np.float32), 0.42


def run(models, photo=None):
    steps = []
    res = fit.fit_photo(photo or synth.photo(), models, lambda step, words: steps.append((step, [dict(w) for w in words])))
    return res, steps


def test_wrong_read_is_rejected():
    m = FakeModels(reads={"lazy": "lucy"})
    res, steps = run(m)
    final = {w["word"]: w for w in steps[-1][1]}
    assert final["lazy"]["state"] == "rejected" and final["lazy"]["read"] == "lucy"
    assert "lazy" not in m.fitted[0]


def test_empty_boxes_are_skipped_without_tracing():
    m = FakeModels()
    res, steps = run(m, synth.photo(empty=("dogs", "and")))
    assert "dogs" not in m.traced and "and" not in m.traced
    final = {w["word"]: w["state"] for w in steps[-1][1]}
    assert final["dogs"] == "empty" and final["and"] == "empty"


def test_best_eight_used():
    good = WORDS[:12]
    m = FakeModels(good=good)
    res, _ = run(m)
    assert len(m.fitted[0]) == 8 and res["words_used"] == 8
    assert m.fitted[0] == sorted(good, key=lambda w: -WORDS.index(w))[:8]     # the highest scores first
    assert all(p.ndim == 2 and p.shape[1] == 3 for p in m.fitted[1])           # (x, y, pen) per word


def test_fewer_than_three_fails():
    m = FakeModels(good=WORDS[:2])
    with pytest.raises(FitError, match=r"^Only 2 words could be traced \(3 needed\). Write darker and inside the boxes, and take a sharper photo.$"):
        run(m)


def test_progress_reports_every_word():
    m = FakeModels()
    _, steps = run(m)
    names = [s for s, _ in steps]
    assert names[0] == "finding the sheet" and "tracing" in names and names[-1] == "fitting"
    assert [w["word"] for w in steps[-1][1]] == WORDS
    assert all(w["state"] in ("ok", "empty", "rejected") for w in steps[-1][1])
    first_trace = next(ws for s, ws in steps if s == "tracing")
    assert all(w["state"] in ("pending", "empty") for w in first_trace)


def test_result_shape():
    res, _ = run(FakeModels())
    assert len(res["style"]) == FakeModels.embed and all(isinstance(v, float) for v in res["style"])
    assert 0.05 <= res["temperature"] <= 1.5
    assert res["template"] == 1 and res["words_used"] == 8


def test_points_are_standardised():
    m = FakeModels()
    run(m)
    for p in m.fitted[1]:
        assert p[0, 0] == pytest.approx(0, abs=1e-6)          # each word starts at x = 0
        assert set(np.unique(p[:, 2])) <= {0.0, 1.0}
        assert p[-1, 2] == 0                                  # pen up after the last stroke


MODELS = os.environ.get("PEN_HAND_MODELS", os.path.join(os.path.dirname(__file__), "..", "models"))


@pytest.mark.slow
@pytest.mark.skipif(not os.path.exists(os.path.join(MODELS, "inksight-weights.npz")), reason="no InkSight weights")
def test_real_fit_on_synthetic():
    models = fit.Models(MODELS)
    t0 = time.time()
    res, steps = run(models)
    took = time.time() - t0
    print("\nreal fit: %.1f s, %d words used, temperature %.2f, states %s" % (
        took, res["words_used"], res["temperature"], {w["word"]: (w["state"], w["read"]) for w in steps[-1][1]}))
    assert res["words_used"] >= 3
    assert len(res["style"]) == models.embed
    assert 0.05 <= res["temperature"] <= 1.5


def test_a_trace_needs_inksights_own_read_close_to_the_word():
    """Spec §2: accepted only when InkSight's own read is close to the known word (normalised Levenshtein <= 0.34).
    An empty read (a scribble, a blot) proves nothing, so the box is rejected even if the strokes look fine."""
    from pen_hand.fit import read_matches
    assert read_matches("garden", "garden")
    assert read_matches("Garden.", "garden")          # case and punctuation don't count
    assert read_matches("gorden", "garden")           # 1 of 6 letters off
    assert not read_matches("", "garden")
    assert not read_matches("the", "garden")
    assert not read_matches("lucy", "lazy")           # 2 of 4 off


def test_unload_hands_the_freed_memory_back_to_the_system(monkeypatch, tmp_path):
    """Found on the board: 11 min after a fit the models were unloaded but the service still held 1.9 GB, because
    glibc keeps freed heap. Unload must trim it (spec: memory freed after 10 min idle)."""
    from pen_hand import fit
    calls = []
    monkeypatch.setattr(fit, "trim_heap", lambda: calls.append(1) or True)
    fit.Models(str(tmp_path)).unload()
    assert calls == [1]


def test_trim_heap_works_on_this_libc():
    from pen_hand import fit
    assert fit.trim_heap() in (True, False)                     # never raises, even without glibc
