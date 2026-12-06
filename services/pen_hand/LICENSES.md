# Third-party code in pen-hand

## pen_hand/vendor/ — PenGPT (https://github.com/greydanus/pengpt), Apache-2.0

Copied unchanged from commit `1f53c20` ("Small cleanups in strokes, inference, and interp"), the same commit as the studio's
`kobra_ui/static/vendor/pengpt/pen_worker.js`. Full license text: `pen_hand/vendor/LICENSE`.

| File | From | git blob |
|---|---|---|
| `pengpt.py` | `pengpt.py` | `ac2463a715af3810b8e1831f945d1cda1c861e9a` |
| `strokes.py` | `strokes.py` | `6d6902343ef6e28af185935f60cdc8c22ab65659` |
| `pen.py` | `inference/pen.py` | `9a3e1292f61d00a8fee2527976699af35377fc77` |
| `tracing.py` | `inference/tracing.py` | `d3f8059b0831f3967d492aa0c703a5e24bd2c559` |
| `hand.py` | `inference/hand.py` | `5f9f2412c5e418d3f8d3c17d77fcc34e7293a63b` |

pen-hand calls InkSight (`tracing.InkSight`), `tracing.standardize` and `hand.fit_style`. It never calls `tracing.Transcriber`
(the Claude reader): the template sheet says which word is in each box.

## Model weights (downloaded at install, not in git)

From PenGPT release `models-2026-11-16`: `pengpt.npz` (the studio's file; its `hand/` part is the hand model) and InkSight's
`inksight-weights.npz` and `inksight-spm.model` (Apache-2.0).
