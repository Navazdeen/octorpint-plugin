# coding=utf-8
"""ntfy notifications, the webcam snapshot, and the worker that runs fired rules' actions (spec §2-§3).

Stdlib only. Nothing here runs on OctoPrint's threads: the plugin hands fired rules to ActionWorker.submit(), which
returns at once; one daemon thread sends and runs them. The ntfy token never reaches a log line.
"""
from __future__ import absolute_import

import base64
import collections
import http.client
import queue
import random
import re
import string
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from .rules import RuleError
except ImportError:  # run as a top-level module by the tests
    from rules import RuleError

SNAPSHOT_URL = "http://127.0.0.1:8080/?action=snapshot"
SNAPSHOT_MAX = 2 * 1024 * 1024
NTFY_TIMEOUT = 10
SNAPSHOT_TIMEOUT = 5
QUEUE_MAX = 50
RATE_MAX, RATE_WINDOW = 20, 3600
PRIORITY = {"low": "2", "normal": "3", "high": "5"}
DEFAULTS = {"server": "https://ntfy.sh", "topic": "", "token": "", "click_url": ""}
TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}\Z")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]+")
_PLACEHOLDER = re.compile(r"\{(\w+)\}")


class NotifyError(Exception):
    pass


def new_topic():
    rng = random.SystemRandom()
    return "kobra-" + "".join(rng.choice(string.ascii_lowercase + string.digits) for _ in range(20))


def _http_url(v, what, allow_empty=False):
    if allow_empty and v == "":
        return ""
    p = urllib.parse.urlparse(v or "")
    if p.scheme not in ("http", "https") or not p.netloc or len(v) > 300:
        raise RuleError("%s must be an http:// or https:// address." % what)
    return v


def validate_settings(d):
    d = d or {}
    topic = (d.get("topic") or "").strip()
    if not TOPIC_RE.match(topic):
        raise RuleError("The topic can use letters, digits, - and _, up to 64 characters.")
    token = (d.get("token") or "").strip()
    if len(token) > 200 or _CONTROL.search(token):
        raise RuleError("The access token looks wrong: paste it again from ntfy.")
    return {"server": _http_url((d.get("server") or "").strip().rstrip("/"), "The server"), "topic": topic, "token": token,
            "click_url": _http_url((d.get("click_url") or "").strip(), "The address a notification opens", allow_empty=True)}


def fill(template, ctx):
    return _PLACEHOLDER.sub(lambda m: str(ctx[m.group(1)]) if m.group(1) in ctx else m.group(0), template or "")


def _header(v):
    """A header value: control characters removed; any non-ASCII text as one RFC 2047 UTF-8 word (ntfy decodes it;
    raw Latin-1 bytes would show as garbage)."""
    v = _CONTROL.sub(" ", v or "").strip()
    if v.isascii():
        return v
    return "=?utf-8?b?" + base64.b64encode(v.encode("utf-8")).decode("ascii") + "?="


def tags_for(ctx):
    event = ctx.get("event")
    if event == "klipper_down":
        return "rotating_light"
    if event == "paused" or (event == "print_done" and ctx.get("result") in ("error", "cancelled")):
        return "warning"
    if event == "print_done":
        return "white_check_mark"
    return "printer"


def send(settings, title, message, priority, tags, image=None, opener=urllib.request.urlopen):
    url = settings["server"].rstrip("/") + "/" + urllib.parse.quote(settings["topic"])
    headers = {"Title": _header(title), "Priority": PRIORITY.get(priority, "3"), "Tags": _header(tags)}
    if settings.get("click_url"):
        headers["Click"] = _header(settings["click_url"])
    if settings.get("token"):
        headers["Authorization"] = "Bearer " + _header(settings["token"])
    if image is not None:
        headers.update({"Filename": "snapshot.jpg", "Message": _header(message)})
        req = urllib.request.Request(url, data=image, headers=headers, method="PUT")
    else:
        req = urllib.request.Request(url, data=(message or "").encode("utf-8"), headers=headers, method="POST")
    try:
        with opener(req, timeout=NTFY_TIMEOUT) as r:
            r.read(1024)
    except urllib.error.HTTPError as e:
        raise NotifyError("ntfy answered %d: %s" % (e.code, (e.reason or "error").lower()))
    except http.client.HTTPException:
        raise NotifyError("ntfy sent an answer that couldn't be read")
    except (urllib.error.URLError, OSError, ValueError) as e:
        reason = getattr(e, "reason", e)
        raise NotifyError("couldn't reach %s: %s" % (urllib.parse.urlparse(url).netloc, reason))
    return "sent"


def snapshot(url=SNAPSHOT_URL, opener=urllib.request.urlopen):
    try:
        with opener(url, timeout=SNAPSHOT_TIMEOUT) as r:
            data = r.read(SNAPSHOT_MAX + 1)
    except Exception:
        return None
    if not data or len(data) > SNAPSHOT_MAX:
        return None
    return data


class ActionWorker(object):
    """Runs fired rules' actions on one daemon thread; records each rule's result with set_last(id, at, text)."""

    def __init__(self, settings_provider, run_script, set_last, logger, clock=time.time, sender=send, snapper=snapshot):
        self._settings = settings_provider
        self._run_script = run_script
        self._set_last = set_last
        self._log = logger
        self._clock = clock
        self._send = sender
        self._snap = snapper
        self._queue = queue.Queue(QUEUE_MAX)
        self._sent = collections.deque()
        self._thread = None

    def start(self):
        if self._thread is None:
            self._thread = threading.Thread(target=self._loop, name="kobra-rules", daemon=True)
            self._thread.start()

    def stop(self):
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass

    def submit(self, fired):
        try:
            self._queue.put_nowait(fired)
        except queue.Full:
            self._set_last(fired.rule_id, self._clock(), "queue full")
            self._log.warning("Rule %s dropped: the action queue is full", fired.rule_id)

    def _loop(self):
        while True:
            fired = self._queue.get()
            if fired is None:
                return
            try:
                self.run(fired)
            except Exception:
                self._log.exception("Rule %s failed", fired.rule_id)

    def _rate_ok(self):
        now = self._clock()
        while self._sent and now - self._sent[0] >= RATE_WINDOW:
            self._sent.popleft()
        if len(self._sent) >= RATE_MAX:
            return False
        self._sent.append(now)
        return True

    def notify(self, settings, action, ctx):
        """Send one notify action; returns the result text."""
        if not self._rate_ok():
            return "rate limited"
        title, message = fill(action.get("title"), ctx), fill(action.get("message"), ctx)
        image = self._snap() if action.get("snapshot") else None
        note = ""
        if action.get("snapshot") and image is None:
            message, note = message + " (no snapshot)", " (no snapshot)"
        try:
            self._send(settings, title, message, action.get("priority", "normal"), tags_for(ctx), image=image)
            return "sent" + note
        except NotifyError as e:
            return "failed: %s" % e

    def run(self, fired, record=True):
        skipped = dict(fired.skipped or [])
        results = []
        for i, a in enumerate(fired.actions or []):
            if i in skipped:
                results.append("skipped: " + skipped[i])
            elif a.get("type") == "notify":
                try:
                    settings = self._settings()
                except Exception:
                    settings = None
                results.append(self.notify(settings, a, fired.ctx) if settings and settings.get("topic") else "failed: phone notifications aren't set up")
            elif a.get("type") == "macro":
                script = a["name"] + (" " + a["params"] if a.get("params") else "")
                ok, err = self._run_script(script)   # ok None: sent, but Klipper hasn't answered yet (busy)
                results.append("ran " + a["name"] if ok else "queued %s (Klipper is busy)" % a["name"] if ok is None else "failed: %s" % (err or a["name"]))
            elif a.get("type") == "heaters_off":
                ok, err = self._run_script("TURN_OFF_HEATERS")
                results.append("turned heaters off" if ok else "failed: %s" % (err or "TURN_OFF_HEATERS"))
        text = ", ".join(results)
        if record:
            self._set_last(fired.rule_id, self._clock(), text)
        self._log.info("Rule %s: %s", fired.rule_id, text)
        return text
