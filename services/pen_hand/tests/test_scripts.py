"""The Rock 5C side: install, the systemd unit, the ha-lab updater and allow-list (spec 2026-12-06-pen-hand §3; plan Task 6).

The updater runs against stub git, curl, sudo and pip on PATH. The ha-lab test runs the board's own script from the private
rock5c backup repo ($ROCK5C_REPO, default ~/rock5c) and skips without it."""
import glob
import json
import os
import stat
import subprocess

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
SVC = os.path.dirname(HERE)
UPDATER = os.path.join(SVC, "ha-lab", "update-pen-hand.sh")
INSTALL = os.path.join(SVC, "install.sh")
UNIT = os.path.join(SVC, "systemd", "pen-hand.service")
ROCK5C = os.environ.get("ROCK5C_REPO", os.path.expanduser("~/rock5c"))
HA_LAB = next(iter(glob.glob(os.path.join(ROCK5C, "board", "home", "*", ".local", "bin", "ha-lab"))), "")


def test_scripts_parse():
    for path in (UPDATER, INSTALL):
        assert subprocess.run(["bash", "-n", path]).returncode == 0, path
        assert os.stat(path).st_mode & stat.S_IXUSR, path + " is executable"


def test_unit_limits():
    text = open(UNIT).read()
    for line in ("Nice=10", "CPUQuota=400%", "Environment=OMP_NUM_THREADS=4", "--port 8765", "Restart=on-failure", "User=@USER@"):
        assert line in text, line
    assert "/home/" not in text.replace("@HOME@", "") and "192.168" not in text


def stub(bindir, name, body):
    path = os.path.join(bindir, name)
    with open(path, "w") as f:
        f.write("#!/usr/bin/env bash\n" + body + "\n")
    os.chmod(path, 0o755)


def updater_env(tmp_path, serves_new_after_restart):
    """A fake install: src checked out at pen-hand-v0.1.0, newest tag pen-hand-v0.1.1; /health says what `state` holds."""
    home, bindir = tmp_path / "pen-hand", tmp_path / "bin"
    (home / "src").mkdir(parents=True)
    (home / "venv" / "bin").mkdir(parents=True)
    bindir.mkdir()
    state, calls = tmp_path / "version", tmp_path / "calls"
    state.write_text("0.1.0")
    stub(str(bindir), "git", 'echo "git $*" >> %s\ncase "$1" in\n  describe) echo pen-hand-v0.1.0;;\n  rev-parse) echo abc123;;\n'
         '  tag) printf "pen-hand-v0.1.1\\npen-hand-v0.1.0\\n";;\nesac\nexit 0' % calls)
    stub(str(bindir), "curl", 'printf \'{"version": "%%s", "models": "ready"}\' "$(cat %s)"' % state)
    stub(str(bindir), "sudo", 'echo "sudo $*" >> %s\n%s' % (calls, ('echo 0.1.1 > %s' % state) if serves_new_after_restart else ":"))
    stub(str(home / "venv" / "bin"), "pip", 'echo "pip $*" >> %s' % calls)
    env = dict(os.environ, PATH=str(bindir) + ":" + os.environ["PATH"], PEN_HAND_HOME=str(home), PEN_HAND_WAIT="2",
               PEN_HAND_URL="http://127.0.0.1:1")
    return env, calls


def run_updater(env):
    return subprocess.run(["bash", UPDATER], env=env, capture_output=True, text=True, timeout=60)


def test_updater_updates_to_the_newest_tag(tmp_path):
    env, calls = updater_env(tmp_path, serves_new_after_restart=True)
    r = run_updater(env)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "from=0.1.0" in r.stdout and "to=0.1.1" in r.stdout
    log = calls.read_text()
    assert "git checkout -q pen-hand-v0.1.1" in log
    assert "pip install -q --no-deps" in log
    assert "sudo systemctl restart pen-hand.service" in log


def test_updater_rolls_back_when_health_never_shows_the_new_version(tmp_path):
    env, calls = updater_env(tmp_path, serves_new_after_restart=False)
    r = run_updater(env)
    assert r.returncode == 1
    assert "reason=" in r.stdout and "rolled back to 0.1.0" in r.stdout
    checkouts = [l for l in calls.read_text().splitlines() if l.startswith("git checkout")]
    assert checkouts[-1] == "git checkout -q pen-hand-v0.1.0"


def test_updater_says_when_already_current(tmp_path):
    env, calls = updater_env(tmp_path, serves_new_after_restart=True)
    (tmp_path / "version").write_text("0.1.1")
    r = run_updater(env)
    assert r.returncode == 1 and "reason=already on 0.1.1" in r.stdout
    assert "checkout" not in calls.read_text()


@pytest.mark.skipif(not os.path.exists(HA_LAB), reason="no rock5c repo")
def test_ha_lab_accepts_start_and_status_pen_hand_and_still_refuses_others(tmp_path):
    lab, binx = tmp_path / "lab", tmp_path / "libexec"
    binx.mkdir()
    stub(str(binx), "update-pen-hand.sh", "echo from=0.1.0; echo to=0.1.1")
    env = dict(os.environ, HA_LAB_DIR=str(lab), HA_LAB_BIN=str(binx))

    def ha(cmd):
        r = subprocess.run(["bash", HA_LAB], env=dict(env, SSH_ORIGINAL_COMMAND=cmd), capture_output=True, text=True, timeout=20)
        return r.returncode, json.loads(r.stdout.strip().splitlines()[-1])

    code, st = ha("status pen-hand")
    assert code == 0 and st["state"] == "idle"
    code, st = ha("start pen-hand")
    assert code == 0 and st["state"] == "running"
    code, st = ha("status pen_hand")
    assert code == 2 and st["reason"] == "bad request"
    code, st = ha("start pen-hand; reboot")
    assert code == 2
