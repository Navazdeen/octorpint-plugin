# Pen studio phase 2: "My hand", notes written in your own handwriting, fitted locally on the Rock 5C

Date: 2026-12-06. Status: for the user's review. Plugin version for this work starts at 3.8.0.
Builds on the pen studio (`2026-12-06-pen-studio-design.md`): the same Write studio, PenGPT engine, notes and run path.

## Intent

The pen studio writes notes in PenGPT's stock hands ("sam" and the others). The user wants notes written in **their own
handwriting**, and the same for anyone else at home who fills in a sheet. What they asked for:
- **Fully local, zero API cost.** No Claude or other cloud call.
- **A fixed text the person copies by hand.** We know every word in advance, so nothing has to be read or recognised.
- **The work runs on the Rock 5C.** The Cubie stays a file server.
- **The new service is registered in Home Assistant** like every other home-lab service ("all services have to be
  registered in Home Assistant for management").

No model gets trained. PenGPT adds a hand by fitting one **style vector** (one row of the hand model's writer embedding)
to traced samples of the person's writing, with the model frozen. That is about 30 optimiser steps. The result is a
small file that the browser engine already accepts in place of a hand name.

## Goals

- A **template sheet** to fill in. It has about 16 printed prompt words, each above an empty box with corner ticks, plus
  four corner markers. You can plot it on the Kobra or print it on paper.
- **Add a hand** in the Write studio:
  1. get the template;
  2. photograph the filled-in sheet and upload it, with a name;
  3. watch the progress, word by word;
  4. see a test line written in the new hand;
  5. save it.
- Saved hands appear with the stock hands in the hand chips and the "More hands" list. They can be renamed and
  deleted.
- A **pen-hand service** on the Rock 5C does the fitting. It is registered in HA the same way as rkllama: an Install that
  really updates, a status sensor, an "is it up" sensor and a Services card.

## Non-goals

- **Pictures from a photo, and an animated replay of saved designs.** These were the other half of the original phase 2
  ask. They are an independent piece of work, phase 2b, with their own spec. The Write studio already shows the
  strokes appearing as they are written.
- Training or fine-tuning the hand model. Training from scratch is impossible anyway, because PenGPT's datasets are not
  released.
- Reading free handwriting from any photo (PenGPT's `hand.py` path). It needs a recogniser, and the recogniser is
  Claude.
- Multi-page templates, and fitting from more than one photo. Both can come later if one sheet is not enough.

## Anti-goals (a failure even if it works)

- **Any network call off the LAN at fit time.** The weights download once, at install.
- **Anything heavy on the Cubie.** It only passes the photo through and stores the small hand files.
- **Hurting rkllama on the shared board.** The fitter runs one job at a time and niced. It uses at most 4 of the 8 cores
  and frees its model memory when idle. rkllama's memory and NPU are untouched.
- **Changes to the plotting safety path.** Writing a note in your own hand produces an ordinary `pen-note`.
- **A service that HA can't see or update.** This includes an Install that only pretends to work.
- **LAN addresses, tokens or the user's name in this public repo.** Use placeholders.

## Approaches

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | PenGPT `hand.py` as is: any photo, Claude reads the words | Works on any writing; needs an API key and costs per fit | rejected: the user wants zero API cost |
| B | Free paragraph on plain paper, words matched to the known text by order | Easiest for the writer; one joined pair or one wide gap shifts every word after it onto the wrong text | rejected: fragile |
| C | **Template sheet with a box per word** | The writer stays inside boxes; every crop's text is known exactly, with no segmentation | **chosen** |

**Where the fitting runs:**
- **Rock 5C: chosen by the user.** Its spare capacity after the 2026-12-06 cleanup is about 7 GB of RAM, 36 GB of disk
  and 8 cores.
- **The browser:** ruled out. The stroke tracer, InkSight, is 0.7 GB in PyTorch.
- **The Cubie:** ruled out. It has 1 GB of RAM.

## Facts the builder needs (PenGPT, release `models-2026-11-16`, Apache-2.0)

- **Tracing.** `inference/tracing.py` holds `InkSight(path, device)`, which loads `weights.npz` and `spm.model` and runs on
  torch CPU.
  - `trace(images, texts, prompt=TEXT)` takes PIL crops and returns `(strokes, read)` per crop.
    - `TEXT = "Derender the ink: {text}"` traces a crop **given its known word**.
    - `strokes` are lists of `[x, y]` points in the crop's pixel coordinates.
    - `read` is InkSight's own guess at the word.
  - Crops are padded to 224 × 224 internally.
  - `hand.py` also makes `clean` and `mono` (skeleton) variants of each crop, traces each one, and keeps the best.
- **The Claude step.** In `hand.py`, `Transcriber` is the only use of Claude. It returns `(text, legibility 1–10)` for
  each crop.
  - It is used for two things: the TEXT prompt, and the filter `legibility ≥ 6, 2–12 ASCII letters, no space, some
    lowercase`.
  - **With known words it is replaced, not ported.** The text comes from the template. A trace is accepted when
    InkSight's own `read` is close to the known word: normalised Levenshtein ≤ 0.34, the threshold used by `pick()`.
- **Standardising.** `standardize()` scales strokes to an x-height of 0.123, with the baseline at 0 and y pointing down,
  then resamples them by arc length at 0.01 spacing.
- **Fitting.** `fit_style(pen, texts, points, steps=30, lr=0.3)` returns `(style, temperature)`.
  - `points` is one (N, 3) array of `(x, y, pen_down)` per word.
  - It optimises one embedding row against the frozen model (torch), starting from writer 0. The temperature is matched
    to the entropy the ink actually shows.
  - Output: `np.r_[style, temperature]`.
  - It needs **at least 3** good words and uses the best **8**.
- **Writing with a vector.** In the browser worker, `style(writer)` returns `writer` itself when it isn't a string, so a
  `Float32Array` of the embedding width works as the writer. `pen.py` writes with a fitted style at `top_k = 5` and the
  fitted temperature. The studio must pass the same values (`engine.write` gains `topK`).
- **Same model on both sides.** The fit runs against **the exact weights the browser writes with**: the hand part of
  the studio's `pengpt.npz`, dequantised (`q × scale`) into the torch `PenTransformer`.
  - It doesn't use the float `hand.npz`, so the fitted style matches the model that uses it.
  - The service downloads `pengpt.npz` (or only its hand part) and checks it against the plugin's recorded SHA-256.
  - A parity check comes first in the build: the torch forward pass on the dequantised weights must match the browser
    worker's next-token probabilities for a fixed vector and prefix. A failure stops the build until it is explained.

## Design

### 1. Template sheet

- The template is made in the browser by `pen/template.js` as an SVG at **153 × 190 mm**, a fixed size for each
  template version.
  - 153 mm is this printer's real usable width: the pen offset leaves 156 mm reachable, minus the workbench's 3 mm
    margin. The studio's `SHEET = [180, 190]` is only a ceiling that `plotArtRoom()` lowers to that width.
  - On a printer with less room, "Plot the template" is refused with the usual off-plate message, and printing it is
    the way.
  - It prints at 100 % on A4. Because the service locates the sheet by its markers, a print at a slightly different
    scale still works.
- **Corner markers.** The four corners carry ArUco 4×4 markers, 12 mm, ids 0–3, hatched at 0.4 mm so a pen fills
  them.
- **A template id** in a fifth marker (id 10 + version) says which word list the sheet uses. That lets the word list
  change later without breaking old photos.
- **Boxes.** Sixteen boxes in 2 columns × 8 rows, each about 62 × 16 mm, marked by 3 mm corner ticks only, so no ruled
  lines end up in the crops. The prompt word is printed in small capitals **above** each box, outside the crop.
- **Words** (template v1). Each word is 2–12 lowercase letters. Together they cover every letter, and the common joins
  th, he, in, er, an, ou, ing, tion, and both d and t ascenders. The builder fixes the list and keeps it in one place,
  shared by the browser and the service.
- **Instructions** printed at the foot of the sheet: "Write each word in its box, in your normal hand, dark pen. Photograph
  the whole sheet, flat and in good light."
- **In the studio:**
  - "Plot the template" saves the sheet as an ordinary `pen-drawing` design and opens it on the workbench.
  - "Download to print" saves the SVG, which prints at its real mm size.

### 2. The pen-hand service (Rock 5C)

- **Where the code lives.** It is new code in this repo under `services/pen_hand/`, a Python package with its own
  `pyproject.toml` and version, so it ships with the studio that uses it.
- **Vendored code.** It vendors `tracing.py`, the needed parts of `hand.py` and the `PenTransformer` from `pengpt.py` at
  a pinned commit. The Apache-2.0 notice goes in `services/pen_hand/LICENSES.md`.
- **How it is installed:**
  - It gets its own venv in `~/pen-hand`: torch for CPU, numpy, scipy, scikit-image, Pillow, sentencepiece, and
    opencv-python-headless for the markers.
  - It runs as the systemd unit `pen-hand.service`, with `Nice=10`, `CPUQuota=400%` and
    `Environment=OMP_NUM_THREADS=4`.
  - It listens on port 8765 on the LAN.
- **Weights.** The hand weights (see "Same model on both sides") and `inksight-weights.npz`/`inksight-spm.model` are
  downloaded once, at install, from the pinned
  release and checked against SHA-256 values recorded in the code. They live in `~/pen-hand/models`.
- **Memory.** The models are loaded on the first fit and unloaded after 10 minutes idle, so an idle service holds
  little memory.
- **Auth.** Every request except `/health` carries `Authorization: Bearer <token>`. The token is a shared secret in
  `~/pen-hand/token` on the board and in the plugin's settings. It is never logged.
- **API:**
  - `GET /health` returns `{version, models: "ready"|"missing", loaded, busy, last: {at, ok, words_used, reason}}`.
    It needs no auth; HA reads it.
  - `POST /fit` takes the photo (multipart, ≤ 15 MB, JPEG, PNG or HEIC) and returns `{job}`. It answers 409 while
    another job runs.
  - `GET /fit/<job>` returns `{state: queued|running|done|failed, step, words: [{word, state: ok|empty|rejected, read}],
    reason?, result?: {style: [...], temperature, words_used, template}}`.
    - Jobs are kept for 1 hour, in memory only.
    - **The service keeps no photos or hands:** the photo is deleted when its job ends.
- **Pipeline (one job):**
  1. Decode the photo, apply its EXIF rotation, convert to grey.
  2. Find the four corner markers and the template id, and warp the sheet to template millimetres at 10 px/mm.
  3. Crop each box inside its ticks.
  4. Mark a box with almost no ink as `empty`.
  5. For each inked box, trace the raw, clean and mono variants with TEXT and the known word. Keep the best trace whose
     `read` matches the word, otherwise mark it `rejected`.
  6. `standardize()` the kept traces.
  7. If fewer than 3 words are good, fail with a reason; otherwise run `fit_style` on the best 8.
  8. Return the style vector (`float32`, as a list) and the temperature.

  Expected time: under 2 minutes on the board's CPU. `step` reports progress for the UI.
- **Failure reasons** (shown to the user as written):
  - "Couldn't find the sheet's four corner marks. Photograph the whole sheet, flat."
  - "This isn't a pen-hand template."
  - "Only N words could be traced (3 needed). Write darker and inside the boxes, and take a sharper photo."
  - "The hand service is busy with another sheet. Try again in a minute."

### 3. Home Assistant registration

Registration follows the rkllama pattern exactly. The board-side files are also committed to the private `rock5c`
backup repo.
- **Board:**
  - Add `pen-hand` to `ha-lab`'s allow-list.
  - Add `~/.local/lib/ha-lab/update-pen-hand.sh`. It is modelled on `update-rkllama.sh`: it pulls this repo at the
    newest `pen-hand-v*` tag, reinstalls `services/pen_hand` into its venv without touching other dependencies,
    restarts the service, waits for `/health` to report the new version, and rolls back to the previous tag on any
    failure. It prints `from=`, `to=` and `reason=`.
  - Extend `/etc/sudoers.d/ha-lab` to allow `systemctl restart pen-hand.service`.
- **HA package `home_lab.yaml`** (home_assistant repo) gets:
  - `shell_command.lab_start_pen_hand`;
  - `sensor.lab_pen_hand_update_status`;
  - `sensor.lab_pen_hand_version`, read from `/health`;
  - `sensor.lab_pen_hand_latest`, the newest `pen-hand-v*` tag on GitHub;
  - `update.lab_pen_hand`;
  - `binary_sensor.lab_pen_hand_up`.

  The package file in HA's config gets a matching update.
- **home3d `web/infra.json`:** a "Pen hand" card on the Services view (host `rock-5c`, `ph-signature` icon) showing the
  version and Install, models ready, and the last fit.

### 4. Plugin (Cubie)

- **Settings** (Plot settings, admin only): the hand service URL (placeholder `http://<rock5c>:8765`) and its token. The
  token is stored like other plugin secrets and never sent to the browser.
- **Routes** (CONTROL permission, as for the other plot routes; the Cubie only relays):
  - `POST /plugin/kobra_ui/pen/hands/fit` relays the photo to `/fit` and returns the job.
  - `GET /plugin/kobra_ui/pen/hands/fit/<job>` relays the job status.
  - `POST /plugin/kobra_ui/pen/hands` saves a finished job's result under a name.
  - `GET /plugin/kobra_ui/pen/hands` lists the hands as `[{id, name, made, words_used}]`.
  - `GET /plugin/kobra_ui/pen/hands/<id>` returns one hand with its style and temperature.
  - `PATCH` (rename) and `DELETE` work on `/plugin/kobra_ui/pen/hands/<id>`.
  - `GET /plugin/kobra_ui/pen/hands/status` reports the service's health, for the studio's "service offline" state.
- **Storage:** `~/.octoprint/data/kobra_ui/pen_hands/<id>.json` = `{id, name, style, temperature, made, words_used,
  template, service_version}`.
  - The id is a slug of the name plus 4 hex characters.
  - The limits are at most 12 hands and a name of at most 40 characters.
  - The style length is checked against the hand model's embedding width.

### 5. Studio

- **Hand chips and "More hands"** list the user's hands first, marked with `fa-user-pen`, then the stock hands.
  - Choosing one loads its style once and passes `{writer: Float32Array, temperature, topK: 5}` to the engine.
  - **Neat ↔ loose** starts at the fitted temperature and can still be moved.
- **Add a hand** (`fa-plus`, `im-pop`) opens a panel with three steps:
  1. **Get the template:** Plot it, or Download to print.
  2. **Upload:** a photo plus a name (default "My hand"); the button is `fa-camera`.
  3. **Fitting:** the 16 words as chips (pending, traced, empty, rejected) and a progress line. When the fit is done,
     the hand writes "The quick brown fox jumps over the lazy dog" live in the panel. Then **Save hand** or **Try
     another photo**.
- **Manage hands:** rename and delete from the More hands list. Deleting asks for confirmation once.
- **Hands in a note's settings.** `meta.pengpt.hand` holds `"user:<id>"` for the user's own hands.
  - "Edit in the studio" on a note whose hand has since been deleted falls back to "sam".
  - It says so: "The hand 'X' was deleted; this note now uses 'sam'".
- **Service offline:** "The hand service on the Rock 5C isn't answering" appears in place of the upload step, and
  the saved hands still work. Writing never needs the service; it runs in the browser.
- Icons are Font Awesome with the project's motion classes, never emoji.

## Deployment and rollout

- **First install.** `services/pen_hand/install.sh` creates the venv, installs, fetches and checks the weights,
  creates the token, and installs the unit. It is run once on the board. `update-pen-hand.sh` only updates an existing
  install.
- **Release.** A `pen-hand-v<version>` tag on this repo marks each service release. HA's "latest" sensor and the
  updater both read it.
- **Rollout order:**
  1. Install the service on the board and check `/health`.
  2. Add the `ha-lab` allow-list entry, the updater and sudoers.
  3. Add the HA package entities.
  4. Add the home3d card.
  5. Deploy the plugin (3.8.0), and set its service URL and token.

  The board and HA files are also committed to the `rock5c` and `home_assistant` repos.
- **Live systems: the builder rolls out and verifies (decided by the user).**
  - The builder runs the install on the board, adds the HA entities to the live config and reloads it, publishes the
    home3d card, and pushes the release tag.
  - Done means: `/health` answers, HA's Install works once end to end, the card shows, and the studio fits a hand.
  - No printer deploy while the printer is busy.

## Testing

- **pytest (service):**
  - marker detection and warp on a synthetic photo (the template SVG rendered, rotated 7°, put in perspective, blurred);
  - crops landing inside the boxes;
  - empty-box detection;
  - the read-match accept rule;
  - the "fewer than 3 words" failure;
  - the job lifecycle (409 while busy, photo deleted afterwards, 1 h expiry);
  - token checks;
  - `/health` needing no auth;
  - idle unload.
- **Golden test (service).** A real filled-in template photo fits with at least 8 words used. It is marked slow and runs
  on the board.
  - The photo is someone's handwriting, so it stays **out of this public repo**. It lives on the board at
    `~/pen-hand/golden/` and in the private `rock5c` repo, and the test skips when the photo is absent.
  - It needs the template finished and filled in by the user, so the service counts as done only after that step.
  - The public tests use the synthetic photo with handwriting-like strokes drawn into the boxes.
- **Parity, the first task:** the torch model on the dequantised weights and the browser worker under node give the
  same next-token probabilities (to a tolerance the builder measures) for a fixed vector and prefix. The same seed
  then writes "minimum" with closely matching strokes.
- **pytest (plugin):** relay routes with a faked service, storage limits, validation, rename and delete, the token never
  in any response, and the offline state.
- **node:** the template SVG (markers, boxes, word list, 153 × 190, read back by the plotter's parser) and the hand chips'
  order. The engine adapter passes the vector, temperature and topK.
- **live (faked service):** add a hand through all three steps, write a 2-line note in it, save, then edit it after the
  hand is deleted.
- **On the board with the user:**
  - fill in a template, fit, write a short note and plot it;
  - press Install in HA once;
  - check that rkllama answers while a fit runs.

## Decided by the user

- Template text instead of Claude: fully local, zero API cost.
- The fitting runs on the Rock 5C.
- Every service is registered in Home Assistant.
- The builder rolls the service out to the board, HA and home3d, and verifies it there.

## My calls (the builder may revisit them, with a reason)

- The template is one 153 × 190 sheet of 16 words with ArUco markers.
- The service code lives in this repo, versioned with `pen-hand-v*` tags.
- The Cubie relays requests, and the board keeps no photos.
- Hands are stored on the Cubie; notes refer to them by id.
- Port 8765, `Nice=10`, 4 threads, unload after 10 minutes idle.
- Picture-from-photo and replay animation are split off as phase 2b.
- The fit uses the browser's dequantised hand weights rather than the float `hand.npz`.
- The golden handwriting photo is kept out of the public repo.

## Left to the builder

- The exact template word list and box geometry.
- The HTTP framework (stdlib or a small one).
- How progress steps are named.
- The parity tolerance.
- Whether HEIC support is worth `pillow-heif` on aarch64.
