"""The user's own hands for the pen studio (spec 2026-12-06-pen-hand §4).

A hand is a PenGPT style vector fitted by the pen-hand service on the Rock 5C from a photo of the template sheet. The
plugin only relays the photo and the job to that service, and keeps the finished hands, one JSON file each:
<data>/pen_hands/<id>.json = {id, name, style, temperature, made, words_used, template, service_version}.
The service's token stays here: it is never sent to the browser and never logged.
"""
import binascii
import json
import math
import os
import re
import tempfile
import threading
import time
import uuid

EMBED = 208                       # the hand model's style width (pengpt.npz; pen_hand.model.embed_width)
MAX_HANDS, MAX_NAME = 12, 40
MAX_PHOTO = 15 * 1024 * 1024
OFFLINE = "The hand service on the Rock 5C isn't answering"
NOT_SET = "Set the hand service's address in Plot settings."
BAD_TOKEN = "The hand service refused the plugin's token. Check it in Plot settings."
_ID = re.compile(r"^[a-z0-9-]{1,48}-[0-9a-f]{4}$")
_JOB = re.compile(r"^[0-9a-f]{1,32}$")


class Refused(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code


def _name(name):
    if not isinstance(name, str) or not name.strip():
        raise Refused(400, "Give the hand a name.")
    name = " ".join(name.split())
    if len(name) > MAX_NAME:
        raise Refused(400, "A hand's name can be up to %d characters." % MAX_NAME)
    return name


def _slug(name):
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-")
    return s or "hand"


def _check_result(r):
    if not isinstance(r, dict):
        raise Refused(400, "That isn't a fitted hand.")
    style, t = r.get("style"), r.get("temperature")
    if (not isinstance(style, list) or len(style) != EMBED or
            not all(not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v) for v in style)):
        raise Refused(400, "The fitted style doesn't match the studio's hand model (%d numbers expected)." % EMBED)
    if isinstance(t, bool) or not isinstance(t, (int, float)) or not math.isfinite(t) or not 0 < t <= 2:
        raise Refused(400, "The fitted temperature is out of range.")
    words = r.get("words_used")
    return {"style": [float(v) for v in style], "temperature": float(t),
            "words_used": int(words) if isinstance(words, int) and not isinstance(words, bool) else None,
            "template": r.get("template") if isinstance(r.get("template"), int) else None}


def read_upload(form, upload_dir):
    """The photo from OctoPrint's upload handler, which writes a multipart file to its temp dir and gives the route
    photo.path / photo.name (never request.files). Only a file it wrote there is read. -> (bytes, filename)"""
    path = os.path.realpath(form.get("photo.path") or "")
    if (not form.get("photo.path") or os.path.dirname(path) != os.path.realpath(upload_dir)
            or not os.path.basename(path).startswith("octoprint-file-upload-") or not os.path.isfile(path)):
        raise Refused(400, "Choose a photo of the filled-in sheet.")
    if os.path.getsize(path) > MAX_PHOTO:
        raise Refused(413, "The photo is too big (15 MB at most).")
    with open(path, "rb") as f:
        return f.read(), form.get("photo.name") or "photo.jpg"


class HandStore(object):
    def __init__(self, root):
        self.root = root
        self.lock = threading.Lock()
        os.makedirs(root, exist_ok=True)

    def _path(self, hid):
        if not isinstance(hid, str) or not _ID.match(hid):
            raise Refused(404, "No such hand.")
        return os.path.join(self.root, hid + ".json")

    def _read(self, hid):
        try:
            with open(self._path(hid)) as f:
                return json.load(f)
        except (OSError, ValueError):
            raise Refused(404, "No such hand.")

    def _write(self, item):
        fd, tmp = tempfile.mkstemp(dir=self.root, suffix=".tmp")
        with os.fdopen(fd, "w") as f:
            json.dump(item, f)
        os.replace(tmp, self._path(item["id"]))

    def _all(self):
        out = []
        for n in sorted(os.listdir(self.root)):
            if n.endswith(".json") and _ID.match(n[:-5]):
                try:
                    out.append(self._read(n[:-5]))
                except Refused:
                    pass
        return sorted(out, key=lambda h: h.get("made") or "")

    def list(self):
        return [{"id": h["id"], "name": h["name"], "made": h["made"], "words_used": h.get("words_used")} for h in self._all()]

    def get(self, hid):
        return self._read(hid)

    def save(self, name, result, service_version):
        name, r = _name(name), _check_result(result)
        with self.lock:
            if len(self._all()) >= MAX_HANDS:
                raise Refused(400, "You can keep up to %d hands. Delete one first." % MAX_HANDS)
            while True:
                hid = "%s-%s" % (_slug(name), binascii.hexlify(os.urandom(2)).decode())
                if not os.path.exists(self._path(hid)):
                    break
            item = dict(r, id=hid, name=name, made=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        service_version=str(service_version or ""))
            self._write(item)
        return item

    def rename(self, hid, name):
        name = _name(name)
        with self.lock:
            item = self._read(hid)
            item["name"] = name
            self._write(item)
        return item

    def delete(self, hid):
        with self.lock:
            path = self._path(hid)
            if not os.path.exists(path):
                raise Refused(404, "No such hand.")
            os.remove(path)


def _urllib_http(method, url, headers, body, timeout):
    import urllib.error
    import urllib.request
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


class Relay(object):
    """Calls the pen-hand service. Any network failure becomes Refused(503, OFFLINE); its errors pass through as-is."""

    def __init__(self, url, token, http=_urllib_http):
        if not url:
            raise Refused(503, NOT_SET)
        self.url, self.token, self.http = url.rstrip("/"), token, http

    def _call(self, method, path, timeout, body=None, headers=None, auth=True):
        h = dict(headers or {})
        if auth:
            h["Authorization"] = "Bearer " + (self.token or "")
        try:
            code, data = self.http(method, self.url + path, h, body, timeout)
        except Exception:                        # connection refused, timeout, DNS...: never echo it (it may hold the URL)
            raise Refused(503, OFFLINE)
        if code == 401:
            raise Refused(502, BAD_TOKEN)
        try:
            obj = json.loads(data or b"{}")
        except ValueError:
            raise Refused(502, "The hand service answered with something unexpected.")
        return code, obj if isinstance(obj, dict) else {"error": "The hand service answered with something unexpected."}

    def health(self):
        return self._call("GET", "/health", 5, auth=False)

    def fit(self, photo, filename):
        b = uuid.uuid4().hex
        fn = re.sub(r'[^A-Za-z0-9._-]', "_", filename or "photo.jpg")[:80]
        body = (('--%s\r\nContent-Disposition: form-data; name="photo"; filename="%s"\r\n'
                 'Content-Type: application/octet-stream\r\n\r\n' % (b, fn)).encode() + photo + ("\r\n--%s--\r\n" % b).encode())
        return self._call("POST", "/fit", 60, body, {"Content-Type": "multipart/form-data; boundary=" + b})

    def job(self, jid):
        return self._call("GET", "/fit/" + jid, 5)


class HandsApi(object):
    """What the /pen/hands routes do; each method returns (code, body)."""

    def __init__(self, store, settings_get, settings_save, http=_urllib_http):
        self.store, self.settings_load, self.settings_store, self.http = store, settings_get, settings_save, http

    def _relay(self):
        s = self.settings_load() or {}
        return Relay(s.get("url") or "", s.get("token") or "", self.http)

    @staticmethod
    def _run(fn):
        try:
            return fn()
        except Refused as e:
            return e.code, {"error": str(e)}

    def status(self):
        s = self.settings_load() or {}
        if not s.get("url"):
            return 200, {"configured": False, "up": False, "reason": NOT_SET}
        try:
            code, h = self._relay().health()
        except Refused as e:
            return 200, {"configured": True, "up": False, "reason": str(e)}
        return 200, {"configured": True, "up": code == 200, "health": h} if code == 200 else \
            (200, {"configured": True, "up": False, "reason": OFFLINE})

    def fit(self, photo, filename):
        if not photo:
            return 400, {"error": "Choose a photo of the filled-in sheet."}
        if len(photo) > MAX_PHOTO:
            return 413, {"error": "The photo is too big (15 MB at most)."}
        return self._run(lambda: self._relay().fit(photo, filename))

    def job(self, jid):
        if not isinstance(jid, str) or not _JOB.match(jid):
            return 404, {"error": "No such job (it may have expired)."}
        return self._run(lambda: self._relay().job(jid))

    def save(self, body):
        body = body if isinstance(body, dict) else {}

        def go():
            relay = self._relay()
            jid = body.get("job")
            if not isinstance(jid, str) or not _JOB.match(jid):
                raise Refused(404, "No such job (it may have expired).")
            code, job = relay.job(jid)
            if code != 200:
                raise Refused(code, job.get("error") or "No such job (it may have expired).")
            if job.get("state") != "done":
                raise Refused(409, "That fit hasn't finished.")
            version = ""
            try:
                hc, h = relay.health()
                version = h.get("version", "") if hc == 200 else ""
            except Refused:
                pass
            item = self.store.save(body.get("name"), job.get("result"), version)
            return 200, {k: item[k] for k in ("id", "name", "made", "words_used")}
        return self._run(go)

    def list(self):
        return 200, {"hands": self.store.list()}

    def get(self, hid):
        return self._run(lambda: (200, self.store.get(hid)))

    def rename(self, hid, body):
        body = body if isinstance(body, dict) else {}
        return self._run(lambda: (200, {k: v for k, v in self.store.rename(hid, body.get("name")).items() if k != "style"}))

    def delete(self, hid):
        def go():
            self.store.delete(hid)
            return 200, {"deleted": hid}
        return self._run(go)

    def settings_get(self):
        s = self.settings_load() or {}
        return 200, {"url": s.get("url") or "", "has_token": bool(s.get("token"))}

    def settings_save(self, body):
        body = body if isinstance(body, dict) else {}
        url = body.get("url")
        if not isinstance(url, str) or (url and not re.match(r"^https?://[^\s/?#]+(:\d+)?/?$", url.strip())):
            return 400, {"error": "The hand service's address looks like http://<rock5c>:8765."}
        token = body.get("token")
        if token is not None and (not isinstance(token, str) or len(token) > 200 or any(c.isspace() for c in token.strip())):
            return 400, {"error": "That token doesn't look right."}
        cur = self.settings_load() or {}
        new = {"url": url.strip().rstrip("/"), "token": token.strip() if token else (cur.get("token") or "")}
        self.settings_store(new)
        return 200, {"url": new["url"], "has_token": bool(new["token"])}
