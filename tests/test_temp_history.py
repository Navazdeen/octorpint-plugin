import temp_history as th


def s(t, n=200.0, **kw):
    d = {"t": t, "n": n, "nt": 220.0, "b": 60.0, "bt": 60.0, "cpu": 50.0, "load": 0.5, "rtx": 0}
    d.update(kw)
    return d


def test_ring_keeps_one_hour_and_drops_the_oldest():
    h = th.TempHistory()
    for i in range(2000):
        h.add(s(i * 2.0), False)
    cols = h.series("1h")
    assert len(cols["t"]) <= th.MAX_POINTS
    assert cols["t"][0] >= (2000 - 1800) * 2.0     # the first 200 samples fell out of the ring
    assert cols["t"][-1] >= 3990


def test_ten_minutes_is_the_tail_of_the_ring():
    h = th.TempHistory()
    for i in range(1000):
        h.add(s(i * 2.0), False)
    t = h.series("10m")["t"]
    assert len(t) == 300 and t[0] > 1998 - 600 and t[-1] == 1998


def test_print_series_starts_with_a_print_and_survives_after_it():
    h = th.TempHistory()
    h.add(s(0), False)
    for i in range(1, 6):
        h.add(s(i * 2.0), True)
    assert h.printing
    h.add(s(20), False)
    assert not h.printing
    assert h.series("print")["t"] == [2.0, 4.0, 6.0, 8.0, 10.0]   # the last print stays readable
    h.add(s(22), True)                                             # a new print starts a new series
    assert h.series("print")["t"] == [22]


def test_print_series_halves_to_stay_under_the_limit_and_keeps_its_span():
    h = th.TempHistory()
    for i in range(5000):
        h.add(s(i * 2.0, load=1.5 if i == 1234 else 0.5, rtx=1), True)
    c = h.series("print")
    assert len(c["t"]) <= th.MAX_POINTS
    assert c["t"][0] < 40 and c["t"][-1] > 9900     # each point stands for an equal run: the first one averages the first 16
    assert max(c["load"]) == 1.5          # a load spike survives the merging
    assert sum(c["rtx"]) == 5000          # resent bytes are added up, not averaged away


def test_missing_values_never_break_merging():
    m = th.merge([s(0, n=None, cpu=None, rtx=None), s(2, n=None, cpu=40.0, rtx=None)])
    assert m["n"] is None and m["cpu"] == 40.0 and m["rtx"] is None and m["t"] == 1.0


def test_bad_range_is_a_key_error():
    h = th.TempHistory()
    try:
        h.series("2h")
    except KeyError:
        return
    raise AssertionError("expected KeyError")


def test_empty_history_gives_empty_columns():
    c = th.TempHistory().series("print")
    assert set(c) == set(th.FIELDS) and all(v == [] for v in c.values())


def test_sample_from_klipper_status():
    st = {"extruder": {"temperature": 219.84, "target": 220.0}, "heater_bed": {"temperature": 60.1, "target": 60},
          "mcu": {"last_stats": {"bytes_retransmit": 40}}}
    smp, resent = th.sample_from(st, 100.04, None, 48.5, 0.613)
    assert smp == {"t": 100.0, "n": 219.84, "nt": 220.0, "b": 60.1, "bt": 60.0, "cpu": 48.5, "load": 0.61, "rtx": None}
    assert resent == 40
    st["mcu"]["last_stats"]["bytes_retransmit"] = 49
    assert th.sample_from(st, 102, resent, None, None)[0]["rtx"] == 9
    st["mcu"]["last_stats"]["bytes_retransmit"] = 3                 # Klipper restarted: counter reset
    assert th.sample_from(st, 104, 49, None, None)[0]["rtx"] == 0


def test_sample_from_empty_status():
    smp, resent = th.sample_from({}, 5, None, None, None)
    assert resent is None and smp["n"] is None and smp["b"] is None and smp["t"] == 5
