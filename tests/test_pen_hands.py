"""The user's own hands (spec 2026-12-06-pen-hand §4; plan Task 9): the store, the relay to the Rock 5C service, and the
API behind /plugin/kobra_ui/pen/hands*. HTTP to the service is faked."""
import json
import logging
import os

import pytest

import pen_hands
import plot_api
from pen_hands import EMBED, HandStore, HandsApi, Refused, Relay

TOKEN = "svc-token-" + "q" * 30


def result(n=EMBED, words=8, temperature=0.6):
    return {"style": [0.25] * n, "temperature": temperature, "words_used": words, "template": 1}


@pytest.fixture
def store(tmp_path):
    return HandStore(str(tmp_path / "pen_hands"))


def test_save_list_get_rename_delete(store):
    a = store.save("My hand", result(), "0.1.1")
    assert a["id"].startswith("my-hand-") and len(a["id"]) == len("my-hand-") + 4
    assert store.list() == [{"id": a["id"], "name": "My hand", "made": a["made"], "words_used": 8}]
    got = store.get(a["id"])
    assert got["style"] == [0.25] * EMBED and got["temperature"] == 0.6 and got["service_version"] == "0.1.1" and got["template"] == 1
    assert os.path.exists(os.path.join(store.root, a["id"] + ".json"))
    store.rename(a["id"], "Neat hand")
    assert store.get(a["id"])["name"] == "Neat hand" and store.list()[0]["name"] == "Neat hand"
    store.delete(a["id"])
    assert store.list() == []
    with pytest.raises(Refused) as e:
        store.get(a["id"])
    assert e.value.code == 404


def test_twelve_hands_limit(store):
    for i in range(12):
        store.save("Hand %d" % i, result(), "0.1.1")
    with pytest.raises(Refused, match="12 hands") as e:
        store.save("One more", result(), "0.1.1")
    assert e.value.code == 400


@pytest.mark.parametrize("name", ["", "   ", "x" * 41, 7, None])
def test_name_limits(store, name):
    with pytest.raises(Refused) as e:
        store.save(name, result(), "0.1.1")
    assert e.value.code == 400
    a = store.save("x" * 40, result(), "0.1.1")
    with pytest.raises(Refused):
        store.rename(a["id"], "y" * 41)


@pytest.mark.parametrize("bad", [result(n=EMBED - 1), result(n=EMBED + 1), dict(result(), style="nope"),
                                 dict(result(), style=[0.1] * (EMBED - 1) + [float("nan")]), dict(result(), temperature="hot"),
                                 dict(result(), temperature=0)])
def test_bad_style_length_refused(store, bad):
    with pytest.raises(Refused) as e:
        store.save("My hand", bad, "0.1.1")
    assert e.value.code == 400


def test_unknown_or_unsafe_id_refused(store):
    for hid in ("nope-0000", "../../etc/passwd", "a/b"):
        with pytest.raises(Refused) as e:
            store.get(hid)
        assert e.value.code == 404


class FakeHttp:
    def __init__(self):
        self.calls, self.replies, self.fail = [], {}, None

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "body": body, "timeout": timeout})
        if self.fail:
            raise self.fail
        path = url.split("8765", 1)[1]
        return self.replies.get((method, path), (404, b'{"error": "Not found."}'))


@pytest.fixture
def rig(tmp_path):
    http = FakeHttp()
    settings = {"url": "http://rock5c.example:8765", "token": TOKEN}
    saved = []
    api = HandsApi(HandStore(str(tmp_path / "pen_hands")), lambda: dict(settings), lambda s: (saved.append(s), settings.update(s)), http)
    return type("Rig", (), {"api": api, "http": http, "settings": settings, "saved": saved})


JOB = {"state": "running", "step": "tracing", "words": [{"word": "the", "state": "ok", "read": "the"}]}


def test_relay_passes_job_through(rig):
    rig.http.replies[("GET", "/fit/abc123")] = (200, json.dumps(JOB).encode())
    code, body = rig.api.job("abc123")
    assert code == 200 and body == JOB
    call = rig.http.calls[-1]
    assert call["headers"]["Authorization"] == "Bearer " + TOKEN and call["timeout"] == 5


def test_fit_uploads_the_photo_as_multipart(rig):
    rig.http.replies[("POST", "/fit")] = (202, b'{"job": "abc123"}')
    code, body = rig.api.fit(b"\xff\xd8photo", "sheet.jpg")
    assert (code, body) == (202, {"job": "abc123"})
    call = rig.http.calls[-1]
    assert call["timeout"] == 60 and call["headers"]["Content-Type"].startswith("multipart/form-data; boundary=")
    assert b'name="photo"' in call["body"] and b"\xff\xd8photo" in call["body"]


def test_fit_busy_and_refusals_pass_through(rig):
    rig.http.replies[("POST", "/fit")] = (409, b'{"error": "The hand service is busy with another sheet. Try again in a minute."}')
    assert rig.api.fit(b"x", "a.jpg") == (409, {"error": "The hand service is busy with another sheet. Try again in a minute."})


def test_fit_photo_too_big_is_refused_here(rig):
    code, body = rig.api.fit(b"\0" * (15 * 1024 * 1024 + 1), "big.jpg")
    assert code == 413 and rig.http.calls == []


def test_bad_job_id_never_reaches_the_service(rig):
    code, _ = rig.api.job("../health")
    assert code == 404 and rig.http.calls == []


def test_service_offline(rig):
    rig.http.fail = OSError("connection refused")
    assert rig.api.job("abc123") == (503, {"error": "The hand service on the Rock 5C isn't answering"})
    code, body = rig.api.status()
    assert code == 200 and body["up"] is False and body["reason"] == "The hand service on the Rock 5C isn't answering"


def test_status_when_up(rig):
    rig.http.replies[("GET", "/health")] = (200, b'{"version": "0.1.1", "models": "ready", "busy": false}')
    code, body = rig.api.status()
    assert code == 200 and body["up"] is True and body["configured"] is True and body["health"]["version"] == "0.1.1"
    assert rig.http.calls[-1]["timeout"] == 5


def test_status_when_not_configured(rig):
    rig.settings.update(url="", token="")
    code, body = rig.api.status()
    assert code == 200 and body == {"configured": False, "up": False, "reason": "Set the hand service's address in Plot settings."}
    assert rig.api.fit(b"x", "a.jpg")[0] == 503


def test_wrong_token_says_so(rig):
    rig.http.replies[("GET", "/fit/abc123")] = (401, b'{"error": "Not allowed."}')
    code, body = rig.api.job("abc123")
    assert code == 502 and "token" in body["error"]


def test_save_takes_the_result_from_the_finished_job(rig):
    rig.http.replies[("GET", "/fit/abc123")] = (200, json.dumps({"state": "done", "result": result()}).encode())
    rig.http.replies[("GET", "/health")] = (200, b'{"version": "0.1.1"}')
    code, item = rig.api.save({"job": "abc123", "name": "My hand"})
    assert code == 200 and item["name"] == "My hand" and "style" not in item
    code, got = rig.api.get(item["id"])
    assert got["service_version"] == "0.1.1" and len(got["style"]) == EMBED
    assert rig.api.list() == (200, {"hands": [{"id": item["id"], "name": "My hand", "made": item["made"], "words_used": 8}]})


def test_save_of_an_unfinished_job_is_refused(rig):
    rig.http.replies[("GET", "/fit/abc123")] = (200, json.dumps(JOB).encode())
    code, body = rig.api.save({"job": "abc123", "name": "My hand"})
    assert code == 409 and body["error"] == "That fit hasn't finished."


def test_rename_and_delete_routes(rig):
    rig.http.replies[("GET", "/fit/abc123")] = (200, json.dumps({"state": "done", "result": result()}).encode())
    rig.http.replies[("GET", "/health")] = (200, b'{"version": "0.1.1"}')
    _, item = rig.api.save({"job": "abc123", "name": "My hand"})
    assert rig.api.rename(item["id"], {"name": "Loose"})[0] == 200
    assert rig.api.get(item["id"])[1]["name"] == "Loose"
    assert rig.api.rename(item["id"], {"name": ""})[0] == 400
    assert rig.api.delete(item["id"]) == (200, {"deleted": item["id"]})
    assert rig.api.delete(item["id"])[0] == 404


def test_settings_save_checks_the_url_and_keeps_the_token_when_left_blank(rig):
    assert rig.api.settings_save({"url": "ftp://x", "token": "t"})[0] == 400
    assert rig.api.settings_save({"url": "http://rock5c.example:8765/"})[0] == 200
    assert rig.saved[-1] == {"url": "http://rock5c.example:8765", "token": TOKEN}
    assert rig.api.settings_save({"url": "http://rock5c.example:8765", "token": "new-token"})[0] == 200
    assert rig.saved[-1]["token"] == "new-token"


def test_token_never_in_any_response_or_log(rig, caplog):
    caplog.set_level(logging.DEBUG)
    rig.http.replies[("GET", "/health")] = (200, b'{"version": "0.1.1"}')
    rig.http.replies[("POST", "/fit")] = (202, b'{"job": "abc123"}')
    rig.http.replies[("GET", "/fit/abc123")] = (200, json.dumps({"state": "done", "result": result()}).encode())
    replies = [rig.api.status(), rig.api.settings_get(), rig.api.fit(b"x", "a.jpg"), rig.api.job("abc123"),
               rig.api.save({"job": "abc123", "name": "My hand"}), rig.api.list()]
    rig.http.fail = OSError("refused with " + TOKEN)
    replies += [rig.api.status(), rig.api.job("abc123")]
    blob = json.dumps(replies)
    assert TOKEN not in blob and TOKEN not in caplog.text
    assert rig.api.settings_get() == (200, {"url": "http://rock5c.example:8765", "has_token": True})


def test_settings_token_is_a_restricted_path():
    """Checked in the plugin's source: OctoPrint and Flask aren't installed where these tests run."""
    import ast
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "kobra_ui", "__init__.py")
    src = open(path).read()
    tree = ast.parse(src)
    funcs = {f.name: ast.get_source_segment(src, f) for f in ast.walk(tree) if isinstance(f, ast.FunctionDef)}
    assert '["penHand", "token"]' in funcs["get_settings_restricted_paths"]
    assert '"penHand": {"url": "", "token": ""}' in funcs["get_settings_defaults"]
    assert 'data.pop("penHand", None)' in funcs["on_settings_save"]
    assert '__plugin_version__ = "3.8.7"' in src


def test_pengpt_accepts_user_hand():
    assert plot_api.pengpt_validate({"mode": "write", "hand": "user:my-hand-1a2b"})["hand"] == "user:my-hand-1a2b"
    # the hand's name, so a note whose hand was deleted can say which one it was
    assert plot_api.pengpt_validate({"mode": "write", "hand": "user:my-hand-1a2b", "handName": "My hand"})["handName"] == "My hand"
    with pytest.raises(plot_api.Refused):
        plot_api.pengpt_validate({"mode": "write", "handName": "x" * 201})


def test_photo_route_allowed_past_octoprints_100kb_body_cap():
    """OctoPrint drops any bigger body with an empty 400 unless the bodysize hook names the route (found on the
    real printer: a 600 KB sheet photo never reached the plugin)."""
    import ast
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "kobra_ui", "__init__.py")
    src = open(path).read()
    fn = [f for f in ast.walk(ast.parse(src)) if isinstance(f, ast.FunctionDef) and f.name == "plot_body_sizes"][0]
    body = ast.get_source_segment(src, fn)
    assert '("POST", r"/pen/hands/fit", pen_hands.MAX_PHOTO + 2 * mb)' in body


def test_photo_is_read_from_octoprints_upload_file(tmp_path):
    """OctoPrint's upload handler writes a multipart file to its temp dir and gives the route photo.path / photo.name."""
    f = tmp_path / "octoprint-file-upload-abc123"
    f.write_bytes(b"\xff\xd8sheet")
    assert pen_hands.read_upload({"photo.path": str(f), "photo.name": "sheet.jpg"}, str(tmp_path)) == (b"\xff\xd8sheet", "sheet.jpg")


@pytest.mark.parametrize("form", [{}, {"photo.path": "/etc/passwd", "photo.name": "x.jpg"}, {"photo.path": "OTHER", "photo.name": "x.jpg"}])
def test_photo_upload_refuses_missing_or_foreign_paths(tmp_path, form):
    other = tmp_path / "not-an-upload"
    other.write_bytes(b"x")
    form = {k: (str(other) if v == "OTHER" else v) for k, v in form.items()}
    with pytest.raises(Refused) as e:
        pen_hands.read_upload(form, str(tmp_path))
    assert e.value.code == 400


def test_photo_upload_too_big(tmp_path):
    f = tmp_path / "octoprint-file-upload-big"
    f.write_bytes(b"\0" * (pen_hands.MAX_PHOTO + 1))
    with pytest.raises(Refused) as e:
        pen_hands.read_upload({"photo.path": str(f), "photo.name": "big.jpg"}, str(tmp_path))
    assert e.value.code == 413
