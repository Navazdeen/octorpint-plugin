"""Temperature history for the printing hero (spec: 2026-10-23-printing-hero-design, section 1).

A sample is {t, n, nt, b, bt, cpu, load, rtx}: time, nozzle and bed actual/target, host CPU degrees, load average and
MCU bytes resent since the previous sample. Any value but t may be None. One sample every 2 s: the last hour is kept
in a ring, and the current (or last) print in its own series that is merged pairwise to stay at MAX_POINTS.
"""

import collections
import threading

FIELDS = ("t", "n", "nt", "b", "bt", "cpu", "load", "rtx")
INTERVAL = 2.0
RING_SECONDS = 3600
MAX_POINTS = 600
RANGES = {"10m": 600, "1h": 3600}


def _mean(vals, weights):
    pairs = [(v, w) for v, w in zip(vals, weights) if v is not None]
    return round(sum(v * w for v, w in pairs) / sum(w for _, w in pairs), 2) if pairs else None


def merge(group):
    """One sample standing for a run of samples: temperatures averaged (weighted by how many samples each one already
    stands for, so repeated merging doesn't drift), load at its peak, resent bytes added up."""
    weights = [s.get("_w", 1) for s in group]
    out = {"_w": sum(weights)}
    for f in FIELDS:
        vals = [s.get(f) for s in group]
        present = [v for v in vals if v is not None]
        if f == "load":
            out[f] = max(present) if present else None
        elif f == "rtx":
            out[f] = sum(present) if present else None
        else:
            out[f] = _mean(vals, weights)
    out["t"] = round(out["t"], 1) if out["t"] is not None else None
    return out


def bucket(samples, limit=MAX_POINTS):
    """At most `limit` samples, each standing for an equal run of the originals."""
    if len(samples) <= limit:
        return list(samples)
    size = -(-len(samples) // limit)  # ceil
    return [merge(samples[i:i + size]) for i in range(0, len(samples), size)]


def columns(samples):
    return {f: [s.get(f) for s in samples] for f in FIELDS}


class TempHistory:
    def __init__(self, interval=INTERVAL):
        self.interval = interval
        self._lock = threading.Lock()
        self._ring = collections.deque(maxlen=int(RING_SECONDS / interval))
        self._print = []      # the print so far, each point standing for `_stride` samples
        self._pending = []    # raw samples not yet `_stride` long
        self._stride = 1
        self._printing = False

    @property
    def printing(self):
        return self._printing

    def add(self, sample, printing):
        """Record one sample; `printing` is whether a print runs or is paused now (a new print starts a new series)."""
        s = {f: sample.get(f) for f in FIELDS}
        with self._lock:
            self._ring.append(s)
            if printing and not self._printing:
                self._print, self._pending, self._stride = [], [], 1
            self._printing = bool(printing)
            if printing:
                self._pending.append(s)
                if len(self._pending) >= self._stride:
                    self._print.append(merge(self._pending) if self._stride > 1 else s)
                    self._pending = []
                if len(self._print) >= MAX_POINTS:  # pairwise, so every point keeps standing for the same span
                    self._print = [merge(self._print[i:i + 2]) for i in range(0, len(self._print), 2)]
                    self._stride *= 2

    def series(self, rng):
        """Columns for '10m', '1h' or 'print' (the running print, else the last one); KeyError for anything else."""
        with self._lock:
            if rng == "print":
                samples = self._print + ([merge(self._pending)] if self._pending else [])
            else:
                span = RANGES[rng]
                ring = list(self._ring)
                if ring and ring[-1]["t"] is not None:
                    ring = [s for s in ring if s["t"] is not None and s["t"] > ring[-1]["t"] - span]
                samples = bucket(ring)
        return columns(samples)


def cpu_temp(read=None):
    """Hottest CPU thermal zone in degrees C (None if the board has none)."""
    import glob
    import os
    best = None
    for zone in sorted(glob.glob("/sys/class/thermal/thermal_zone*")):
        try:
            with open(os.path.join(zone, "type")) as f:
                kind = f.read().strip()
            if "cpu" not in kind.lower() and kind not in ("soc-thermal", "x86_pkg_temp"):
                continue
            with open(os.path.join(zone, "temp")) as f:
                v = int(f.read().strip()) / 1000.0
            best = v if best is None else max(best, v)
        except (OSError, ValueError):
            continue
    return round(best, 1) if best is not None else None


def sample_from(status, now, prev_resent, cpu, load):
    """(sample, resent): a sample from Klipper's status; resent is the MCU's running byte count for the next call."""
    def val(obj, key):
        v = (status.get(obj) or {}).get(key)
        return round(float(v), 2) if isinstance(v, (int, float)) else None
    resent = ((status.get("mcu") or {}).get("last_stats") or {}).get("bytes_retransmit")
    rtx = None
    if isinstance(resent, (int, float)) and isinstance(prev_resent, (int, float)):
        rtx = max(0, resent - prev_resent)  # a Klipper restart resets the counter: never negative
    return ({"t": round(now, 1), "n": val("extruder", "temperature"), "nt": val("extruder", "target"),
             "b": val("heater_bed", "temperature"), "bt": val("heater_bed", "target"),
             "cpu": cpu, "load": round(load, 2) if load is not None else None, "rtx": rtx},
            resent if isinstance(resent, (int, float)) else None)
