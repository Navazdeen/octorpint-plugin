import http.server
import logging
import re
import threading
import time

import pytest

import notify
from notify import ActionWorker, NotifyError, fill, new_topic, send, validate_settings
from rule_engine import Fired
from rules import RuleError


class Fake(object):
    """A local stand-in for ntfy: records each request, answers with `code` after `delay` seconds."""

    def __init__(self, code=200, delay=0.0):
        self.code, self.delay, self.requests = code, delay, []
        fake = self

        class H(http.server.BaseHTTPRequestHandler):
            def _any(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n)
                fake.requests.append({"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body})
                time.sleep(fake.delay)
                self.send_response(fake.code)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")
            do_POST = do_PUT = do_GET = _any

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def settings(self, **kw):
        s = {"server": self.url, "topic": "kobra-abc", "token": "", "click_url": ""}
        s.update(kw)
        return s


@pytest.fixture
def fake():
    f = Fake()
    yield f
    f.server.shutdown()


def test_new_topic_shape():
    assert re.fullmatch(r"kobra-[a-z0-9]{20}", new_topic())


@pytest.mark.parametrize("bad", [{"server": "ftp://x"}, {"topic": "a/b"}, {"topic": ""}, {"topic": "x" * 65}, {"click_url": "javascript:alert(1)"}, {"token": "x" * 201}])
def test_validate_settings_refuses(bad):
    s = {"server": "https://ntfy.sh", "topic": "kobra-abc", "token": "", "click_url": ""}
    s.update(bad)
    with pytest.raises(RuleError):
        validate_settings(s)


def test_fill_keeps_unknown_placeholders():
    assert fill("{file} at {progress}, {nope}", {"file": "a.gcode", "progress": "4 %"}) == "a.gcode at 4 %, {nope}"


def test_text_post_headers(fake):
    assert send(fake.settings(click_url="http://octoprint-kobra:5000/"), "Done", "a.gcode", "normal", "white_check_mark") == "sent"
    r = fake.requests[0]
    assert r["method"] == "POST" and r["path"] == "/kobra-abc" and r["body"] == b"a.gcode"
    assert r["headers"]["Title"] == "Done" and r["headers"]["Priority"] == "3" and r["headers"]["Tags"] == "white_check_mark"
    assert r["headers"]["Click"] == "http://octoprint-kobra:5000/" and "Authorization" not in r["headers"]
    send(fake.settings(token="tk_secret"), "T", "m", "high", "warning")
    assert fake.requests[1]["headers"]["Authorization"] == "Bearer tk_secret" and fake.requests[1]["headers"]["Priority"] == "5"


def test_snapshot_put_with_message_header(fake):
    send(fake.settings(), "Layer 2", "a.gcode: layer 2", "low", "printer", image=b"\xff\xd8jpeg")
    r = fake.requests[0]
    assert r["method"] == "PUT" and r["body"] == b"\xff\xd8jpeg"
    assert r["headers"]["Filename"] == "snapshot.jpg" and r["headers"]["Message"] == "a.gcode: layer 2" and r["headers"]["Priority"] == "2"


def test_header_values_strip_control_chars(fake):
    send(fake.settings(), "a\r\nX-Evil: 1", "b", "normal", "printer", image=b"x")
    h = fake.requests[0]["headers"]
    assert "X-Evil" not in h and "\n" not in h["Title"] and "\r" not in h["Title"]


def test_non_latin1_title_is_rfc2047_encoded(fake):
    send(fake.settings(), "Print done ✅ Gehäuse", "Gehäuse_°C.gcode ✅", "normal", "printer", image=b"x")
    h = fake.requests[0]["headers"]
    assert h["Title"].startswith("=?utf-8?") and h["Message"].startswith("=?utf-8?")
    import email.header
    title = "".join(p.decode(c or "ascii") if isinstance(p, bytes) else p for p, c in email.header.decode_header(h["Title"]))
    assert title == "Print done ✅ Gehäuse"


def test_http_error_raises_plain_message():
    f = Fake(code=429)
    try:
        with pytest.raises(NotifyError) as e:
            send(f.settings(), "t", "m", "normal", "printer")
        assert str(e.value) == "ntfy answered 429: too many requests"
    finally:
        f.server.shutdown()


def test_unreachable_server():
    with pytest.raises(NotifyError) as e:
        send({"server": "http://127.0.0.1:9", "topic": "kobra-abc", "token": "", "click_url": ""}, "t", "m", "normal", "printer")
    assert str(e.value).startswith("couldn't reach 127.0.0.1:9")


def test_snapshot_size_cap_and_failure():
    class R(object):
        def __init__(self, n):
            self.n = n

        def read(self, k):
            return b"x" * min(self.n, k)

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False
    assert notify.snapshot(opener=lambda url, timeout: R(100)) == b"x" * 100
    assert notify.snapshot(opener=lambda url, timeout: R(3 * 1024 * 1024)) is None

    def boom(url, timeout):
        raise OSError("refused")
    assert notify.snapshot(opener=boom) is None


class Rig(object):
    def __init__(self, settings, snap=b"jpg", clock=None):
        self.last, self.scripts = {}, []
        self.done = threading.Event()
        self.clock = clock or (lambda: 5000.0)

        def set_last(rid, at, result):
            self.last[rid] = result
            self.done.set()

        def run_script(s):
            self.scripts.append(s)
            return True, ""
        self.worker = ActionWorker(lambda: settings, run_script, set_last, logging.getLogger("t"), clock=self.clock, snapper=lambda: snap)


def fired(actions, skipped=(), rid="r-1", event="print_done"):
    return Fired(rid, actions, {"file": "a.gcode", "duration": "5 min", "event": event, "result": "complete"}, list(skipped))


def nt(snapshot=False):
    return {"type": "notify", "title": "Done {file}", "message": "{file} in {duration}", "priority": "normal", "snapshot": snapshot}


def test_macro_action_builds_script_and_records(fake):
    rig = Rig(fake.settings())
    rig.worker.run(fired([{"type": "macro", "name": "SET_PRESSURE_ADVANCE", "params": "ADVANCE=0.05"}, {"type": "macro", "name": "COOLDOWN", "params": ""}, nt()]))
    assert rig.scripts == ["SET_PRESSURE_ADVANCE ADVANCE=0.05", "COOLDOWN"]
    assert rig.last["r-1"] == "ran SET_PRESSURE_ADVANCE, ran COOLDOWN, sent"
    assert fake.requests[0]["headers"]["Title"] == "Done a.gcode" and fake.requests[0]["headers"]["Tags"] == "white_check_mark"


def test_skipped_actions_never_run(fake):
    rig = Rig(fake.settings())
    rig.worker.run(fired([{"type": "macro", "name": "COOLDOWN", "params": ""}, {"type": "heaters_off"}], skipped=[(0, "a plot is running")]))
    assert rig.scripts == ["TURN_OFF_HEATERS"]
    assert rig.last["r-1"] == "skipped: a plot is running, turned heaters off"


def test_snapshot_failure_sends_text_with_note(fake):
    rig = Rig(fake.settings(), snap=None)
    rig.worker.run(fired([nt(snapshot=True)]))
    assert fake.requests[0]["method"] == "POST" and fake.requests[0]["body"] == b"a.gcode in 5 min (no snapshot)"
    assert rig.last["r-1"] == "sent (no snapshot)"


def test_worker_never_blocks_and_records_failure():
    f = Fake(code=429, delay=0.5)
    try:
        rig = Rig(f.settings())
        rig.worker.start()
        t0 = time.time()
        rig.worker.submit(fired([nt()]))
        assert time.time() - t0 < 0.05
        assert rig.done.wait(5)
        assert rig.last["r-1"] == "failed: ntfy answered 429: too many requests"
        rig.worker.stop()
    finally:
        f.server.shutdown()


def test_queue_full_recorded():
    rig = Rig({"server": "http://127.0.0.1:9", "topic": "kobra-abc", "token": "", "click_url": ""})
    for _ in range(50):
        rig.worker.submit(fired([nt()], rid="r-q"))
    rig.worker.submit(fired([nt()], rid="r-over"))
    assert rig.last["r-over"] == "queue full"


def test_rate_limit_20_per_hour(fake):
    now = [5000.0]
    rig = Rig(fake.settings(), clock=lambda: now[0])
    for _ in range(20):
        rig.worker.run(fired([nt()]))
    rig.worker.run(fired([nt()]))
    assert rig.last["r-1"] == "rate limited" and len(fake.requests) == 20
    now[0] += 3601
    rig.worker.run(fired([nt()]))
    assert rig.last["r-1"] == "sent"


def test_token_never_logged(fake, caplog):
    caplog.set_level(logging.DEBUG)
    rig = Rig(fake.settings(token="tk_secret123"))
    rig.worker.run(fired([nt()]))
    f = Fake(code=500)
    try:
        rig2 = Rig(f.settings(token="tk_secret123"))
        rig2.worker.run(fired([nt()]))
    finally:
        f.server.shutdown()
    assert "tk_secret123" not in caplog.text


def _decoded(v):
    import email.header
    return "".join(p.decode(c or "ascii") if isinstance(p, bytes) else p for p, c in email.header.decode_header(v))


def test_latin1_only_text_is_encoded_too(fake):   # final review I3: "Gehäuse °C" would reach ntfy as raw Latin-1 bytes
    send(fake.settings(), "Gehäuse fertig", "Gehäuse_°C.gcode", "normal", "printer", image=b"x")
    h = fake.requests[0]["headers"]
    assert h["Title"].startswith("=?utf-8?") and _decoded(h["Title"]) == "Gehäuse fertig"
    assert _decoded(h["Message"]) == "Gehäuse_°C.gcode"


def test_long_non_ascii_header_is_one_line(fake):
    send(fake.settings(), "ä" * 300, "°" * 500, "normal", "printer", image=b"x")
    h = fake.requests[0]["headers"]
    assert "\n" not in h["Title"] and _decoded(h["Title"]) == "ä" * 300 and _decoded(h["Message"]) == "°" * 500


def test_busy_klipper_is_not_a_failure(fake):   # final review I4: START_PRINT holds Klipper's queue for minutes
    rig = Rig(fake.settings())
    rig.worker._run_script = lambda s: (None, "no answer yet")
    rig.worker.run(fired([{"type": "macro", "name": "SET_PRESSURE_ADVANCE", "params": "ADVANCE=0.05"}, nt()]))
    assert rig.last["r-1"] == "queued SET_PRESSURE_ADVANCE (Klipper is busy), sent"


def test_broken_http_answer_is_a_plain_failure():   # final review: BadStatusLine / IncompleteRead left `last` stale
    import http.client

    def opener(req, timeout):
        raise http.client.BadStatusLine("garbage")
    with pytest.raises(NotifyError) as e:
        send({"server": "https://ntfy.sh", "topic": "kobra-abc", "token": "", "click_url": ""}, "t", "m", "normal", "printer", opener=opener)
    assert str(e.value) == "ntfy sent an answer that couldn't be read"
