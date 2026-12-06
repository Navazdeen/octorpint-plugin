"""PenGPT weights on the Cubie (pen studio spec §1): downloaded once from the pinned release, checked against the pinned
SHA-256, served with Range. Nothing here reaches the network: `fetch` is faked."""
import hashlib
import os

import pengpt_store as pgs
from pengpt_store import PengptStore, parse_range

GOOD = b"pengpt weights " * 1000


def fake_fetch(chunks, fail_after=None):
    def fetch(url, on_chunk):
        assert url == pgs.PENGPT_URL
        for i, c in enumerate(chunks):
            if fail_after is not None and i == fail_after:
                raise OSError("connection reset")
            on_chunk(c, sum(len(x) for x in chunks))
    return fetch


def pin(monkeypatch, data):
    monkeypatch.setattr(pgs, "PENGPT_SHA256", hashlib.sha256(data).hexdigest())
    monkeypatch.setattr(pgs, "PENGPT_BYTES", len(data))


def test_status_missing_then_ready(tmp_path, monkeypatch):
    pin(monkeypatch, GOOD)
    s = PengptStore(str(tmp_path / "pengpt"), fake_fetch([GOOD[:5000], GOOD[5000:]]))
    assert s.status()["state"] == "missing"
    assert s.path() is None
    s.start_download()
    s.join(5)
    st = s.status()
    assert st["state"] == "ready" and st["got"] == len(GOOD) and st["total"] == len(GOOD)
    assert s.path().endswith("pengpt.npz") and open(s.path(), "rb").read() == GOOD


def test_ready_survives_a_new_store(tmp_path, monkeypatch):
    pin(monkeypatch, GOOD)
    root = str(tmp_path / "pengpt")
    s = PengptStore(root, fake_fetch([GOOD]))
    s.start_download()
    s.join(5)
    assert PengptStore(root, fake_fetch([])).status()["state"] == "ready"


def test_hash_mismatch_deletes_and_fails(tmp_path, monkeypatch):
    pin(monkeypatch, GOOD)
    root = str(tmp_path / "pengpt")
    s = PengptStore(root, fake_fetch([b"x" * len(GOOD)]))
    s.start_download()
    s.join(5)
    st = s.status()
    assert st["state"] == "failed" and "checksum" in st["error"]
    assert s.path() is None
    assert os.listdir(root) == []


def test_partial_download_is_never_served(tmp_path, monkeypatch):
    pin(monkeypatch, GOOD)
    root = str(tmp_path / "pengpt")
    s = PengptStore(root, fake_fetch([GOOD[:5000], GOOD[5000:]], fail_after=1))
    s.start_download()
    s.join(5)
    st = s.status()
    assert st["state"] == "failed" and st["error"]
    assert s.path() is None
    assert os.listdir(root) == []


def test_retry_after_failure_starts_from_scratch(tmp_path, monkeypatch):
    pin(monkeypatch, GOOD)
    root = str(tmp_path / "pengpt")
    s = PengptStore(root, fake_fetch([GOOD[:5000], GOOD[5000:]], fail_after=1))
    s.start_download()
    s.join(5)
    s._fetch = fake_fetch([GOOD[:5000], GOOD[5000:]])
    s.start_download()
    s.join(5)
    assert s.status()["state"] == "ready" and open(s.path(), "rb").read() == GOOD


def test_parse_range():
    assert parse_range(None, 100) == (200, 0, 99)
    assert parse_range("", 100) == (200, 0, 99)
    assert parse_range("bytes=10-19", 100) == (206, 10, 19)
    assert parse_range("bytes=90-", 100) == (206, 90, 99)
    assert parse_range("bytes=-5", 100) == (206, 95, 99)
    assert parse_range("bytes=90-500", 100) == (206, 90, 99)
    assert parse_range("bytes=100-", 100)[0] == 416
    assert parse_range("bytes=20-10", 100)[0] == 416
    assert parse_range("items=0-1", 100)[0] == 416
    assert parse_range("bytes=0-1,5-6", 100)[0] == 416


def test_a_download_cut_short_says_so_not_checksum(tmp_path, monkeypatch):
    # http.client returns b"" when the connection closes early, so the fetch ends without an error (review minor)
    pin(monkeypatch, GOOD)
    root = str(tmp_path / "pengpt")

    def short(url, on_chunk):
        on_chunk(GOOD[:5000], len(GOOD))
    s = PengptStore(root, short)
    s.start_download()
    s.join(5)
    st = s.status()
    assert st["state"] == "failed" and "stopped early" in st["error"] and "checksum" not in st["error"]
    assert st["error"].count("Try again") == 1
    assert os.listdir(root) == []


def test_status_names_the_pinned_checksum(tmp_path, monkeypatch):
    # the browser keeps the weights for a year: their URL carries the pin, so a new pin is a new URL (review minor)
    pin(monkeypatch, GOOD)
    assert PengptStore(str(tmp_path / "p"), fake_fetch([])).status()["sha256"] == hashlib.sha256(GOOD).hexdigest()
