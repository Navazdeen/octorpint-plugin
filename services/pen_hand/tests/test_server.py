"""The pen-hand HTTP service (spec 2026-12-06-pen-hand §2 API; plan Task 5). A real server on an ephemeral port, with a fake
fit and fake models, and a fake clock for expiry and idle unload."""
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
import uuid

import pytest

import pen_hand
from pen_hand import jobs as J
from pen_hand import server as S
from pen_hand.sheet import FitError

TOKEN = "test-token-" + "x" * 20


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeModels:
    def __init__(self):
        self.loaded, self.unloads, self.used = True, 0, 0.0

    def ready(self):
        return True

    def unload(self):
        self.loaded = False
        self.unloads += 1


class FakeFit:
    """fit_photo stand-in: waits for release(), then returns or raises; records where the photo was while it ran."""

    def __init__(self):
        self.go, self.fail, self.seen = threading.Event(), None, []

    def __call__(self, data, models, progress):
        progress("tracing", [{"word": "the", "state": "pending", "read": ""}])
        self.seen.append(data)
        assert self.go.wait(5)
        if self.fail:
            raise FitError(self.fail)
        return {"style": [0.5] * 208, "temperature": 0.4, "words_used": 8, "template": 1}


@pytest.fixture
def svc(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (home / "token").write_text(TOKEN + "\n")
    clock, models, fake = Clock(), FakeModels(), FakeFit()
    jobs = J.Jobs(models, fake, str(home), clock=clock, idle_s=600, keep_s=3600)
    srv = S.make_server("127.0.0.1", 0, str(home), jobs)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % srv.server_address[1]
    yield type("Svc", (), {"base": base, "jobs": jobs, "fit": fake, "models": models, "clock": clock, "home": home})
    srv.shutdown()
    srv.server_close()


def call(base, path, method="GET", token=TOKEN, body=None, headers=None):
    h = dict(headers or {})
    if token:
        h["Authorization"] = "Bearer " + token
    req = urllib.request.Request(base + path, data=body, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def multipart(data, name="photo", filename="sheet.jpg"):
    b = uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\nContent-Type: image/jpeg\r\n\r\n" % (b, name, filename)).encode()
            + data + ("\r\n--%s--\r\n" % b).encode())
    return body, {"Content-Type": "multipart/form-data; boundary=" + b}


def post_fit(base, data=b"\xff\xd8 photo bytes", token=TOKEN):
    body, h = multipart(data)
    return call(base, "/fit", "POST", token, body, h)


def wait_state(base, job, states=("done", "failed")):
    for _ in range(200):
        code, j = call(base, "/fit/" + job)
        if j.get("state") in states:
            return j
        time.sleep(0.02)
    raise AssertionError("job never finished")


def test_health_needs_no_auth_and_reports_version_models_loaded_busy_and_last_fit(svc):
    code, h = call(svc.base, "/health", token=None)
    assert code == 200
    assert h == {"version": pen_hand.__version__, "models": "ready", "loaded": True, "busy": False, "last": None}
    code, j = post_fit(svc.base)
    svc.fit.go.set()
    wait_state(svc.base, j["job"])
    last = call(svc.base, "/health", token=None)[1]["last"]
    assert last["ok"] is True and last["words_used"] == 8 and last["at"] and last["reason"] is None
    svc.fit.go.clear()
    svc.fit.fail = "This isn't a pen-hand template."
    code, j = post_fit(svc.base)
    svc.fit.go.set()
    wait_state(svc.base, j["job"])
    last = call(svc.base, "/health", token=None)[1]["last"]
    assert last["ok"] is False and last["reason"] == "This isn't a pen-hand template."


def test_fit_without_token_is_401(svc):
    assert post_fit(svc.base, token=None)[0] == 401
    assert call(svc.base, "/fit/abc", token=None)[0] == 401


def test_wrong_token_is_401(svc):
    assert post_fit(svc.base, token="nope")[0] == 401


def test_second_fit_while_busy_is_409_with_the_busy_message(svc):
    code, j = post_fit(svc.base)
    assert code == 202
    code, body = post_fit(svc.base)
    assert code == 409 and body["error"] == "The hand service is busy with another sheet. Try again in a minute."
    assert call(svc.base, "/health", token=None)[1]["busy"] is True
    svc.fit.go.set()
    wait_state(svc.base, j["job"])


def test_job_runs_to_done_and_returns_style(svc):
    code, j = post_fit(svc.base, b"\xff\xd8 the photo")
    assert code == 202 and j["job"]
    code, running = call(svc.base, "/fit/" + j["job"])
    assert running["state"] in ("queued", "running") and running["words"][0]["word"] == "the"
    svc.fit.go.set()
    done = wait_state(svc.base, j["job"])
    assert done["state"] == "done" and len(done["result"]["style"]) == 208 and done["result"]["temperature"] == 0.4
    assert svc.fit.seen == [b"\xff\xd8 the photo"]


def test_failed_job_carries_the_reason(svc):
    svc.fit.fail = "Only 2 words could be traced (3 needed). Write darker and inside the boxes, and take a sharper photo."
    code, j = post_fit(svc.base)
    svc.fit.go.set()
    done = wait_state(svc.base, j["job"])
    assert done["state"] == "failed" and done["reason"].startswith("Only 2 words") and "result" not in done


def test_photo_over_15_mb_is_413(svc):
    code, body = post_fit(svc.base, b"\0" * (15 * 1024 * 1024 + 1))
    assert code == 413 and body["error"] == "The photo is too big (15 MB at most)."


def test_missing_photo_field_is_400(svc):
    body, h = multipart(b"x", name="other")
    assert call(svc.base, "/fit", "POST", TOKEN, body, h)[0] == 400


def test_photo_file_is_gone_after_the_job(svc):
    code, j = post_fit(svc.base)
    work = svc.home / "work"
    assert any(work.iterdir())                              # the photo sits on disk while its job runs
    svc.fit.go.set()
    wait_state(svc.base, j["job"])
    assert not any(work.iterdir())


def test_job_expires_after_an_hour(svc):
    code, j = post_fit(svc.base)
    svc.fit.go.set()
    wait_state(svc.base, j["job"])
    svc.clock.t += 3599
    svc.jobs.tick()
    assert call(svc.base, "/fit/" + j["job"])[0] == 200
    svc.clock.t += 2
    svc.jobs.tick()
    assert call(svc.base, "/fit/" + j["job"])[0] == 404


def test_idle_unload(svc):
    svc.models.used = svc.clock.t
    svc.clock.t += 599
    svc.jobs.tick()
    assert svc.models.loaded is True
    svc.clock.t += 2
    svc.jobs.tick()
    assert svc.models.loaded is False and svc.models.unloads == 1
    assert call(svc.base, "/health", token=None)[1]["loaded"] is False


def test_unknown_path_is_404(svc):
    assert call(svc.base, "/nope")[0] == 404


def test_token_never_in_logs(svc, caplog):
    caplog.set_level(logging.DEBUG)
    post_fit(svc.base)
    post_fit(svc.base, token="wrong-" + TOKEN)
    svc.fit.go.set()
    call(svc.base, "/health", token=None)
    assert TOKEN not in caplog.text


def test_token_file_created_private_when_missing(tmp_path):
    home = tmp_path / "h"
    home.mkdir()
    tok = S.load_token(str(home))
    assert len(tok) >= 32 and (home / "token").read_text().strip() == tok
    assert oct(os.stat(home / "token").st_mode & 0o777) == "0o600"
    assert S.load_token(str(home)) == tok
