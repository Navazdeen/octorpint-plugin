# pen-hand

Fits a PenGPT handwriting style from a photo of a filled-in template sheet, fully locally. Runs on the Rock 5C for the Kobra UI
pen studio ("My hand", spec `docs/superpowers/specs/2026-12-06-pen-hand-design.md`).

## Development

```sh
cd services/pen_hand
python3 -m venv .venv
.venv/bin/pip install --index-url https://download.pytorch.org/whl/cpu torch
.venv/bin/pip install -e '.[dev]'
mkdir -p models   # pengpt.npz, inksight-weights.npz, inksight-spm.model from PenGPT release models-2026-11-16 (git-ignored)
.venv/bin/python -m pytest -q tests
```

Tests that need the weights skip without them; `PEN_HAND_MODELS` points elsewhere.

Parity with the browser engine (the fit must suit the model the studio writes with): regenerate the fixture with
`PENGPT_NPZ=services/pen_hand/models/pengpt.npz node tests/pen/parity_dump.mjs` from the repo root, then run the tests.
