"""The PenGPT hand model, taken from the studio's own pengpt.npz (spec: "Same model on both sides").

pengpt.npz is web/words.py's bundle: every array of hand.npz, sketch.npz and words.npz under "hand/", "sketch/", "words/".
extract_hand writes the "hand/" arrays back out as a hand.npz, which is byte-for-value the model the browser worker loads, and
the vendored pen.py (the numpy pen the worker is a port of) and hand.py's fit_style (torch) both read that file.
"""
import contextlib
import os
import sys

import numpy as np

VENDOR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor")
if VENDOR not in sys.path:
    sys.path.insert(0, VENDOR)

import pen as _pen  # noqa: E402  (vendored PenGPT inference/pen.py)

POINT_TOL = 1e-3   # parity: greedy points from pen.py vs the browser worker, in model units (x-height 0.123)


def extract_hand(pengpt_npz, out_npz):
    """Write the "hand/" arrays of pengpt.npz to out_npz (atomically)."""
    z = np.load(pengpt_npz)
    arrays = {k[len("hand/"):]: z[k] for k in z.files if k.startswith("hand/")}
    if not arrays:
        raise ValueError("%s has no hand model" % pengpt_npz)
    part = out_npz + ".part.npz"
    np.savez(part, **arrays)
    os.replace(part, out_npz)
    return out_npz


def load_pen(hand_npz):
    """The numpy pen (dequantised weights in .w, writers, tokenizer tables); .path remembers the file."""
    if not os.path.exists(hand_npz):
        raise FileNotFoundError(hand_npz)          # pen.fetch would download it: the service never fetches at fit time
    p = _pen.Pen(hand_npz)
    p.path = hand_npz
    return p


def embed_width(pen):
    return int(pen.w["writer_emb.weight"].shape[1])


def greedy_tokens(pen, text, style):
    """pen.py's greedy (temperature 0) tokens for one word, without the END token."""
    new, done = pen.raw(text, np.asarray(style, np.float32))
    return new[:-1] if done else new


def write_points(pen, text, style):
    """pen.py's greedy writing of `text` with a style vector: (N, 3) points (x, y, pen) in model units, words joined."""
    words = pen.write(text, np.asarray(style, np.float32), 0.0, None, 0)
    return np.concatenate([np.asarray(w, np.float32).reshape(-1, 3) for w in words])


def torch_model(pen):
    """hand.py fit_style's frozen torch PenTransformer for this pen, plus what feeding it needs (same construction)."""
    import torch
    import pengpt as P
    cfg = P.ModelConfig(n_layer=pen.n_layer, n_head=pen.n_head, n_embd=pen.hd * pen.n_head, pen_pos_bands=pen.bands, pen_rotary=pen.pen_rotary,
                        n_sources=len(pen.writers), vocab_size=pen.BOS + 1, block_size=pen.block_size,
                        context_vocab_size=len(pen.w["ctx_emb.weight"]), context_block_size=len(pen.w["ctx_pos_emb.weight"]))
    with contextlib.redirect_stdout(None):
        model = P.PenTransformer(cfg).eval().requires_grad_(False)
    model.load_state_dict({**{k.replace("writer_emb.", "source_emb."): torch.from_numpy(v) for k, v in pen.w.items()},
                           "pen_deltas": torch.from_numpy(pen.deltas)})
    data = P.DataConfig(grid=pen.grid, max_seq_length=pen.max_seq_length, max_text_length=pen.max_text_length, text_end=pen.text_end)
    st = P.ScribeTokenizer(grid=pen.grid, merges=pen.merges)
    ds = P.PenDataset([], [], [], st, P.Labels(data), data)
    return model, ds, st


def teacher_check(pen, text, style, tokens):
    """Feed pen.py's tokens for `text` to the torch model with `style` (as fit_style does) and return the fraction of steps
    where the torch argmax is the token pen.py chose (END included)."""
    import torch
    import pengpt as P
    model, ds, st = torch_model(pen)
    X, C, Y, _ = (t[None] for t in ds.make_item(np.asarray(tokens, np.int64), ds.encode_text(text)))
    n = int((X != st.PAD).sum(1).max())
    X, Y = X[:, :n], Y[:, :n]
    xy = model.pen_deltas[X].cumsum(1)
    rotary = P.pen_rotary_tables(torch.arange(n), xy, pen.hd) if pen.pen_rotary else P.rotary_tables(n, pen.hd, "cpu")
    x, (c, mask) = model.embed(X, xy), model.encode_context(C)
    v = torch.from_numpy(np.asarray(style, np.float32))
    logits = model.logits(x, torch.cat([P.rms_norm(v).expand(1, 1, -1), c[:, 1:]], 1), mask, rotary)
    keep = Y != P.IGNORE_INDEX
    return float((logits.argmax(-1)[keep] == Y[keep]).float().mean()), None
