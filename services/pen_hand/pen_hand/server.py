"""The pen-hand HTTP service (spec 2026-12-06-pen-hand §2).

  GET  /health        no auth: {version, models: ready|missing, loaded, busy, last: {at, ok, words_used, reason} | null}
  POST /fit           multipart field "photo" (at most 15 MB) -> 202 {job}; 409 while another job runs
  GET  /fit/<job>     {state: queued|running|done|failed, step, words: [{word, state, read}], reason?, result?}

Everything but /health needs "Authorization: Bearer <token>", the token being <home>/token (made, mode 0600, if missing).
The token is never logged: requests are logged as method, path and status only.

    python -m pen_hand.server --home ~/pen-hand --port 8765
"""
import argparse
import email.parser
import email.policy
import hmac
import json
import logging
import os
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .jobs import Busy, Jobs

MAX_PHOTO = 15 * 1024 * 1024
TOO_BIG = "The photo is too big (15 MB at most)."
log = logging.getLogger("pen_hand")


def load_token(home):
    path = os.path.join(home, "token")
    try:
        with open(path) as f:
            tok = f.read().strip()
        if tok:
            return tok
    except FileNotFoundError:
        pass
    tok = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(tok + "\n")
    os.chmod(path, 0o600)
    return tok


def photo_from_multipart(content_type, body):
    msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(
        b"Content-Type: " + content_type.encode("latin-1") + b"\r\n\r\n" + body)
    if not msg.is_multipart():
        return None
    for part in msg.iter_parts():
        if part.get_param("name", header="content-disposition") == "photo":
            return part.get_payload(decode=True)
    return None


def make_handler(jobs, token):
    class Handler(BaseHTTPRequestHandler):
        server_version = "pen-hand"
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):                  # never headers: the token is in one
            pass

        def _send(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            log.info("%s %s %d", self.command, self.path.split("?")[0], code)

        def _authorised(self):
            got = self.headers.get("Authorization", "")
            ok = got.startswith("Bearer ") and hmac.compare_digest(got[7:].strip().encode(), token.encode())
            if not ok:
                self._send(401, {"error": "Not allowed."})
            return ok

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/health":
                return self._send(200, jobs.health())
            m = re.fullmatch(r"/fit/([0-9a-f]{1,32})", path)
            if not m and not path.startswith("/fit/"):
                return self._send(404, {"error": "Not found."})
            if not self._authorised():
                return
            j = jobs.get(m.group(1)) if m else None
            if j is None:
                return self._send(404, {"error": "No such job (it may have expired)."})
            self._send(200, j)

        def do_POST(self):
            if self.path.split("?")[0] != "/fit":
                return self._send(404, {"error": "Not found."})
            if not self._authorised():
                return
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_PHOTO + 64 * 1024:
                self.close_connection = True
                return self._send(413, {"error": TOO_BIG})
            body = self.rfile.read(n)
            data = photo_from_multipart(self.headers.get("Content-Type", ""), body)
            if not data:
                return self._send(400, {"error": "Send the photo as the form field \"photo\"."})
            if len(data) > MAX_PHOTO:
                return self._send(413, {"error": TOO_BIG})
            try:
                jid = jobs.start(data)
            except Busy as e:
                return self._send(409, {"error": str(e)})
            self._send(202, {"job": jid})

    return Handler


def make_server(host, port, home, jobs):
    return ThreadingHTTPServer((host, port), make_handler(jobs, load_token(home)))


def main():
    p = argparse.ArgumentParser(description="pen-hand: fits a handwriting style from a photo of the template sheet")
    p.add_argument("--home", default=os.path.expanduser("~/pen-hand"))
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--idle", type=int, default=600, help="seconds without a fit before the models are unloaded")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    from . import fit
    models = fit.Models(os.path.join(a.home, "models"))
    jobs = Jobs(models, fit.fit_photo, a.home, idle_s=a.idle)
    srv = make_server(a.host, a.port, a.home, jobs)

    def ticker():
        while True:
            threading.Event().wait(30)
            jobs.tick()
    threading.Thread(target=ticker, daemon=True).start()
    log.info("pen-hand %s on port %d, models %s", jobs.health()["version"], a.port, jobs.health()["models"])
    srv.serve_forever()


if __name__ == "__main__":
    main()
