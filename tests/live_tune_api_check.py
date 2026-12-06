"""Task 3 checks against the live plugin: /tune/state and /tune/preview. Never saves anything (the only /tune/save call sends a list body, refused with 400)."""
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
# Task 4: queue. Run only when idle and nothing pending (checked first).
code, r = call("GET", "/plugin/kobra_ui/tune/state")
st = r.get("state", {})
if st.get("file_changed") or st.get("pending_ours"):
    print("ABORT: something is pending, not calling queue/now:", st)
    sys.exit(2)
code, r = call("POST", "/plugin/kobra_ui/tune/queue", {"action": "now"})
ok("queue now -> 409 with reason", code == 409 and r.get("error") in ("Nothing is waiting for a restart", "Klipper is not ready", "The printer is printing"), (code, r))
code, r = call("POST", "/plugin/kobra_ui/tune/queue", {"action": "hold"})
ok("queue hold -> 200", code == 200, (code, r))
code, r = call("GET", "/plugin/kobra_ui/tune/state")
ok("state shows held", r.get("state", {}).get("held") is True, r.get("state"))
code, r = call("POST", "/plugin/kobra_ui/tune/queue", {"action": "release"})
ok("queue release -> 200", code == 200, (code, r))
code, r = call("GET", "/plugin/kobra_ui/tune/state")
ok("state shows released", r.get("state", {}).get("held") is False, r.get("state"))
code, r = call("POST", "/plugin/kobra_ui/tune/queue", {"action": "bogus"})
ok("queue bogus -> 400", code == 400, (code, r))
code, r = call("POST", "/plugin/kobra_ui/tune/wizard", {"active": True})
ok("wizard without token -> 400", code == 400, (code, r))
code, r = call("POST", "/plugin/kobra_ui/tune/wizard", {"active": True, "token": "apicheck"})
ok("wizard on -> state wizard true", code == 200 and call("GET", "/plugin/kobra_ui/tune/state")[1]["state"]["wizard"] is True, (code, r))
code, r = call("POST", "/plugin/kobra_ui/tune/wizard", {"active": False, "token": "apicheck"})
ok("wizard off -> state wizard false", code == 200 and call("GET", "/plugin/kobra_ui/tune/state")[1]["state"]["wizard"] is False, (code, r))
code, r = call("POST", "/plugin/kobra_ui/tune/save", ["x"])
ok("save with list body -> 400", code == 400, (code, r))
print("\n".join(R))
sys.exit(0 if all(x.startswith("PASS") for x in R) else 1)
