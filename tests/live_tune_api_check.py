"""Task 3 checks against the live plugin: /tune/state and /tune/preview. Read-only: never calls /tune/save."""
import json
import sys
import urllib.error
import urllib.parse

sys.path.insert(0, __file__.rsplit("/", 1)[0])
import testprint as t  # noqa: E402

R = []


def ok(name, cond, detail=""):
    R.append(("PASS " if cond else "FAIL ") + name + (" - " + str(detail)[:200] if detail else ""))


def call(method, path, body=None):
    try:
        return 200, t.api(method, path, body)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw[:200]


def preview(changes):
    return call("GET", "/plugin/kobra_ui/tune/preview?changes=" + urllib.parse.quote(json.dumps(changes)))


code, r = call("GET", "/plugin/kobra_ui/tune/state")
ok("GET /tune/state has 7 knobs", code == 200 and len(r.get("knobs", [])) == 7, (code, str(r)[:120]))
ok("state has rotation and flags", code == 200 and "rotation" in r and set(r["state"]) == {"file_changed", "pending_ours", "held", "wizard", "saved"}, str(r.get("state")))
code, r = preview({"pa": 0.041})
ok("preview pa -> diff with +pressure_advance: 0.041", code == 200 and "+pressure_advance: 0.041" in r.get("diff", ""), (code, str(r)[:160]))
for ch in ({"pid_kp": 1}, {"speed": 100}, {"pa": 5}):
    code, r = preview(ch)
    ok("preview %s -> 400" % ch, code == 400 and "error" in r, (code, r))
print("\n".join(R))
sys.exit(0 if all(x.startswith("PASS") for x in R) else 1)
