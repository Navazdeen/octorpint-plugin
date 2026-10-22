"""Live check of phone notifications (rules spec §3): one real ntfy send with a webcam snapshot to a THROWAWAY topic.

Run from ~/kobra-printer/tools/ (it imports testprint for the OctoPrint address and key; testprint is never run).
The user's saved topic is never used or changed, no rule is enabled, and no macro runs: nothing moves or heats.
"""
import json
import secrets
import sys
import time
import urllib.request

sys.path.insert(0, ".")
import testprint as t  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (" - " + detail if detail else ""), flush=True)


def api(method, path, body=None):
    req = urllib.request.Request(t.BASE + path, method=method, headers={"X-Api-Key": t.KEY, "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def main():
    code, before = api("GET", "/plugin/kobra_ui/rules")
    check("rules route answers", code == 200, str(code))
    check("starter rules present and all off", len(before["rules"]) >= 5 and not any(r["enabled"] for r in before["rules"] if r.get("starter")))
    saved_topic = before["notify"].get("topic")
    check("a saved topic exists (generated at first start)", bool(saved_topic))
    blocked = {"PARK", "CLEAN_NOZZLE", "G28", "MESH_CALIBRATE", "PID_HOTEND", "PID_BED", "LOAD_FILAMENT", "START_PRINT", "PLOT_PEN",
               "SET_PAUSE_NEXT_LAYER", "SET_PAUSE_AT_LAYER", "SET_PRINT_STATS_INFO"}
    names = {m["name"] for m in before["macros"]}
    check("picker leaves out macros that move, home, calibrate or start prints", not (names & blocked), ", ".join(sorted(names & blocked)))
    check("picker keeps COOLDOWN and SET_PRESSURE_ADVANCE", {"COOLDOWN", "SET_PRESSURE_ADVANCE"} <= names)

    code, body = api("POST", "/plugin/kobra_ui/rules/notify/test", {"topic": "bad/topic"})
    check("a bad topic is refused", code == 400, body.get("error", ""))

    topic = "kobra-livecheck-" + secrets.token_hex(6)
    since = int(time.time()) - 5
    t0 = time.time()
    code, body = api("POST", "/plugin/kobra_ui/rules/notify/test", {"snapshot": True, "topic": topic})
    check("test send answers at once with a job (the send runs off OctoPrint's web thread)", code == 202 and body.get("job") and time.time() - t0 < 3, json.dumps(body))
    time.sleep(12)
    with urllib.request.urlopen("https://ntfy.sh/%s/json?poll=1&since=%d" % (topic, since), timeout=20) as r:
        msgs = [json.loads(line) for line in r.read().decode().splitlines() if line.strip()]
    msgs = [m for m in msgs if m.get("event") == "message"]
    check("ntfy has the message", len(msgs) == 1 and msgs[0].get("title") == "Test from Kobra", json.dumps(msgs)[:300])
    if msgs and msgs[0].get("attachment"):
        check("snapshot attached", bool(msgs[0]["attachment"].get("url")))
    else:
        print("NOTE webcam snapshot unavailable, text sent alone:", msgs[0].get("message") if msgs else None)

    code, after = api("GET", "/plugin/kobra_ui/rules")
    check("saved topic unchanged", after["notify"].get("topic") == saved_topic)
    check("no rule was enabled or changed", json.dumps([(r["id"], r["enabled"], r["actions"]) for r in after["rules"]]) ==
          json.dumps([(r["id"], r["enabled"], r["actions"]) for r in before["rules"]]))
    print("%d/%d PASS" % (sum(RESULTS), len(RESULTS)))
    sys.exit(0 if all(RESULTS) else 1)


if __name__ == "__main__":
    main()
