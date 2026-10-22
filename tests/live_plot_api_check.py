"""Task 7 checks against the live plugin: the /plot/* library, G-code store and start guard.

Never moves, heats, homes or plots: /plot/start is called only after this script has read plot_pen == 0 and an idle
printer (else it stops before start), so the plugin's pen guard must answer 409. pause/resume/stop and /plot/pen are
never called here (pytest covers them with Klipper mocked). Everything it creates is deleted at the end, and it checks
that the designs list and ~/printer_data/gcodes/plot are back to how they were.

usage: python3 live_plot_api_check.py <path to Gerber_PCB_555 timer_2026-10-21.zip>"""
import io
import json
import os
import secrets
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile

sys.path.insert(0, __file__.rsplit("/", 1)[0])
import testprint as t  # noqa: E402

R = []
P = "/plugin/kobra_ui/plot"
HOST = "octoprint-kobra"
made = []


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


def raw_get(path):
    req = urllib.request.Request(t.BASE + path, headers={"X-Api-Key": t.KEY})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def upload(files, fields):
    """multipart/form-data, one field per file (file0, file1 ...)."""
    boundary = "kui" + secrets.token_hex(12)
    parts = []
    for k, v in fields.items():
        parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (boundary, k, v)).encode())
    for i, (name, data) in enumerate(files):
        parts.append(('--%s\r\nContent-Disposition: form-data; name="file%d"; filename="%s"\r\n'
                      'Content-Type: application/octet-stream\r\n\r\n' % (boundary, i, name)).encode() + data + b"\r\n")
    body = b"".join(parts) + ("--%s--\r\n" % boundary).encode()
    req = urllib.request.Request(t.BASE + P + "/upload", method="POST", data=body,
                                 headers={"X-Api-Key": t.KEY, "Content-Type": "multipart/form-data; boundary=" + boundary})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw[:200]


def plot_dir():
    out = subprocess.run(["ssh", HOST, "ls -A ~/printer_data/gcodes/plot 2>/dev/null || true"],
                         capture_output=True, text=True, timeout=30)
    return sorted(out.stdout.split())


def safe_to_call_start():
    """(True, why) only when plot_pen is 0 and the printer is idle: then /plot/start must refuse with 409."""
    k = t.api("GET", "/api/plugin/kobra_ui")["klipper"]
    st = k.get("status", {})
    pen = ((st.get("save_variables") or {}).get("variables") or {}).get("plot_pen", 0)
    ps = (st.get("print_stats") or {}).get("state")
    idle = (st.get("idle_timeout") or {}).get("state")
    paused = (st.get("pause_resume") or {}).get("is_paused")
    job = t.api("GET", "/api/job").get("state", "")
    why = "plot_pen=%r print_stats=%r idle_timeout=%r paused=%r octoprint=%r" % (pen, ps, idle, paused, job)
    good = (k.get("connected") and (st.get("webhooks") or {}).get("state") == "ready" and str(pen) == "0"
            and ps in ("standby", "complete", "cancelled", "error") and idle != "Printing" and not paused
            and job.startswith("Operational"))
    return bool(good), why


def main(zip_path):
    with open(zip_path, "rb") as f:
        data = f.read()
    zip_name = os.path.basename(zip_path)
    code, r = call("GET", P + "/designs")
    ok("GET /plot/designs", code == 200 and isinstance(r.get("designs"), list), (code, str(r)[:120]))

    k = t.api("GET", "/api/plugin/kobra_ui")["klipper"]["status"]
    ok("subscribed: print_stats.filename, virtual_sdcard", "filename" in (k.get("print_stats") or {})
       and "progress" in (k.get("virtual_sdcard") or {}), (k.get("print_stats"), k.get("virtual_sdcard")))

    code, r = call("GET", P + "/settings")
    ok("GET /plot/settings has spec defaults", code == 200 and r["defaults"]["tip"] == 0.4
       and r["defaults"]["drawSpeed"] == 20 and r["limits"]["travelSpeed"] == {"min": 20, "max": 250}, (code, str(r)[:160]))
    code, r = call("POST", P + "/settings", {"settings": {"drawSpeed": 81}})
    ok("POST /plot/settings out of range -> 400", code == 400 and "drawSpeed" in r.get("error", ""), (code, r))

    code, r = upload([(zip_name, data)], {})
    ok("upload -> proposal 555 timer + token", code == 200 and r.get("proposal", {}).get("name") == "555 timer"
       and r.get("token"), (code, r))
    code, r = upload([], {"as": "new", "token": r.get("token", "")})
    ok("upload as new -> design r1", code == 200 and r.get("revision") == 1, (code, r))
    did = r.get("design")
    if not did:
        return
    made.append(did)

    code, r = call("POST", P + "/designs/" + did, {"name": "Live check 555", "notes": "made by live_plot_api_check"})
    ok("rename + notes", code == 200 and r.get("name") == "Live check 555", (code, str(r)[:120]))
    code, r = upload([(zip_name, data)], {"as": "revision", "design": did})
    ok("upload as revision -> r2", code == 200 and r == {"design": did, "revision": 2}, (code, r))
    code, r = call("GET", P + "/designs/" + did)
    revs = r.get("revisions", []) if code == 200 else []
    ok("design has 2 revisions with project and layers", [x["n"] for x in revs] == [1, 2]
       and revs[0].get("project") == "555 timer" and revs[0].get("layers") == ["top", "bottom", "drill", "outline"],
       (code, str(revs)[:200]))
    code, body = raw_get(P + "/designs/%s/revisions/1/files/%s" % (did, urllib.parse.quote(zip_name)))
    ok("file comes back byte-identical", code == 200 and body == data, (code, len(body)))
    code, body = raw_get(P + "/designs/%s/revisions/1/files/..%%2Fdesign.json" % did)
    ok("file traversal -> 404", code == 404, code)
    code, body = raw_get(P + "/designs/%s/revisions/1/files/meta.json" % did)
    ok("meta.json not served as a file -> 404", code == 404, code)

    code, r = call("POST", P + "/designs/%s/revisions/1/gcode" % did, {"layer": "top", "text": "G28\n"})
    ok("G-code without the KOBRA_PLOT header -> 400", code == 400, (code, r))
    code, r = call("POST", P + "/designs/%s/revisions/1/gcode" % did, {"layer": "top/../../x", "text": "; KOBRA_PLOT v1\n"})
    ok("G-code with a path in layer -> 400", code == 400, (code, r))
    code, r = call("POST", P + "/designs/%s/revisions/1/gcode" % did,
                   {"layer": "top", "text": "; KOBRA_PLOT v1\n; live check: header only, nothing to draw\n"})
    gfile = r.get("file") if code == 200 else None
    ok("tiny G-code stored", gfile == "%s-r1-top.gcode" % did, (code, r))
    ok("it is on the virtual SD", gfile in plot_dir(), plot_dir())

    # bodies above OctoPrint's default 100 KB cap: only the plugin's bodysize hook lets these through
    big = "; KOBRA_PLOT v1\n" + "".join("; live check padding line %07d, nothing to draw\n" % i for i in range(21000))
    code, r = call("POST", P + "/designs/%s/revisions/1/gcode" % did, {"layer": "bottom", "text": big})
    bfile = r.get("file") if code == 200 else None
    ok("%.1f MB G-code -> 200 (bodysize hook)" % (len(big) / 1e6), len(big) > 1000000 and bfile == "%s-r1-bottom.gcode" % did,
       (code, str(r)[:120]))
    ok("big G-code is on the virtual SD", bfile in plot_dir(), plot_dir())
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as src, zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as dst:
        for info in src.infolist():
            dst.writestr(info, src.read(info))
        dst.writestr("padding.bin", secrets.token_bytes(200 * 1024))
    padded = buf.getvalue()
    code, r = upload([(zip_name, padded)], {"as": "revision", "design": did})
    ok("%d KB padded zip upload -> r3 (bodysize hook)" % (len(padded) // 1024),
       code == 200 and r == {"design": did, "revision": 3} and len(padded) > 200 * 1024, (code, r))
    code, body = raw_get(P + "/designs/%s/revisions/3/files/%s" % (did, urllib.parse.quote(zip_name)))
    ok("padded zip comes back byte-identical", code == 200 and body == padded, (code, len(body)))

    code, r = call("GET", P + "/designs")
    ok("list shows the design", code == 200 and any(d["id"] == did and d["name"] == "Live check 555" for d in r["designs"]),
       (code, str(r)[:160]))

    # the start guard: only ever called when the printer is idle and the pen flag is 0
    good, why = safe_to_call_start()
    if not good:
        print("ABORT before /plot/start: " + why)
        ok("printer idle with plot_pen 0 (else start is not called)", False, why)
        return
    ok("printer idle with plot_pen 0", True, why)
    for bad in ("../x.gcode", gfile + "\nG28", gfile + '" G28', "plot/" + gfile):
        code, r = call("POST", P + "/start", {"file": bad})
        ok("start %r -> 400" % bad[:30], code == 400, (code, r))
    code, r = call("POST", P + "/start", {"file": gfile})
    ok("start with plot_pen 0 -> 409 Pen not mounted", code == 409 and "Pen not mounted" in r.get("error", ""), (code, r))
    if code == 200:
        print("!!! /plot/start answered 200: a plot was started. Stop it on the printer now.")


def cleanup(before_designs, before_files):
    for did in made:
        for n in (3, 2):
            call("DELETE", P + "/designs/%s/revisions/%d" % (did, n))
        code, r = call("DELETE", P + "/designs/" + did)
        ok("delete design", code == 200, (code, r))
    code, r = call("GET", P + "/designs")
    left = sorted(d["id"] for d in r.get("designs", []))
    ok("designs list back to how it was", code == 200 and left == before_designs, left)
    files = plot_dir()
    ok("gcodes/plot back to how it was", files == before_files and not any(f.startswith(tuple(made)) for f in files), files)
    print("designs left: %s; gcodes/plot: %s" % (left, files))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    _, r0 = call("GET", P + "/designs")
    designs0 = sorted(d["id"] for d in r0.get("designs", []))
    files0 = plot_dir()
    try:
        main(sys.argv[1])
    finally:
        cleanup(designs0, files0)
    print("\n".join(R))
    sys.exit(0 if R and all(x.startswith("PASS") for x in R) else 1)
