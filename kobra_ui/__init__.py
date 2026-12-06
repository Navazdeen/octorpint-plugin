"""Kobra UI - a full-screen console for the Kobra 2 Neo on OctoPrint + Klipper.

Live Klipper state comes straight from Klipper's API socket; console traffic
is captured from OctoPrint's serial hooks; config files are read and saved
here (with a backup of every previous version).
"""

import copy
import datetime
import json
import os
import re
import shutil
import socket
import tempfile
import threading
import time

import flask
import octoprint.plugin
import tornado.gen
import tornado.web
from octoprint.access.permissions import Permissions

from . import cfgedit
from . import macros as kmacros
from . import plot_api
from . import plot_store
from . import notify
from . import objects as kobjects
from . import pengpt_store
from . import pen_hands
from . import rules as krules
from . import rules_api
from .rule_engine import RuleEngine
from . import temp_history
from . import tuning
from .deck_store import Conflict, DeckStore
from .tune_state import TuneState

KLIPPY_SOCKET = os.path.expanduser("~/printer_data/comms/klippy.sock")
KLIPPY_LOG = os.path.expanduser("~/printer_data/logs/klippy.log")
CONFIG_DIR = os.path.expanduser("~/printer_data/config")
HISTORY_DIR = os.path.join(CONFIG_DIR, ".kui_history")
UPLOADS_DIR = os.path.expanduser("~/.octoprint/uploads")
PLOT_GCODE_DIR = os.path.expanduser("~/printer_data/gcodes/plot")  # Klipper's virtual SD: SDCARD_PRINT_FILE plot/<file>
OCTOPRINT_BUSY = ("PRINTING", "PAUSED", "PAUSING", "RESUMING", "CANCELLING", "FINISHING", "STARTING")
_LAYER_CACHE = {}
SAVE_CONFIG_MARK = "#*#"
MAX_CONFIG_BYTES = 1024 * 1024
CONSOLE_LINES = 300
QUEUE_TIMEOUT = 30  # restart / probe-abort scripts from the queue thread
QUEUE_BACKOFF = 60  # seconds before the queue retries after a failed action
RULES_SCRIPT_WAIT = 10  # a rule's macro: then "queued (Klipper is busy)"; the notification behind it goes out
RUN_TIMEOUT = 30 * 60  # longest a button command may run (heat soak + mesh fits easily)

SUBSCRIBE_OBJECTS = {
    "webhooks": ["state", "state_message"],
    "idle_timeout": ["state"],
    "print_stats": ["info", "state", "filename", "print_duration", "total_duration", "message", "filament_used"],
    "virtual_sdcard": ["progress", "file_path", "is_active"],
    "pause_resume": ["is_paused"],
    "gcode_macro PAUSE": ["reason", "m600", "extruder_temp"],
    "gcode_macro SET_PRINT_STATS_INFO": ["pause_next_layer", "pause_at_layer"],
    "bed_mesh": ["profile_name", "probed_matrix", "mesh_min", "mesh_max", "profiles"],
    "save_variables": ["variables"],
    "toolhead": ["homed_axes", "max_accel", "square_corner_velocity"],
    "gcode_move": ["homing_origin", "gcode_position", "speed_factor", "extrude_factor"],
    "fan": ["speed"],
    "temperature_sensor mcu_temp": ["temperature"],
    "configfile": ["settings", "save_config_pending", "save_config_pending_items"],
    "extruder": ["pressure_advance", "smooth_time", "temperature", "target"],
    "manual_probe": ["is_active", "z_position", "z_position_lower", "z_position_upper"],
    "heater_bed": ["temperature", "target"],
    "exclude_object": ["objects", "excluded_objects", "current_object"],
    "mcu": ["last_stats"],
}
# kept for the plugin (temperature history) but never pushed to the browser: they change every second
QUIET_OBJECTS = ("mcu",)

# serial chatter that is not worth showing in the console
QUIET_RECEIVED = re.compile(r"^\s*(ok\s*)?(T:|B:|T0:|wait\b)|^\s*$|^\s*(Not SD printing\.?|SD printing byte \d+/\d+)\s*$")
# polling and OctoPrint's connection handshake
QUIET_SENT = {"M105", "M27", "M155", "M114", "M110", "M115", "M21", "M20"}


def _merge(dst, src):
    for key, value in src.items():
        if isinstance(value, dict) and isinstance(dst.get(key), dict):
            _merge(dst[key], value)
        else:
            dst[key] = value


class KlippyWatcher(threading.Thread):
    """objects/subscribe on Klipper's socket, reconnecting after restarts.

    on_update(delta) gets only the objects that changed, so the browser is not
    sent the whole config file every half second."""

    def __init__(self, logger, on_update):
        super().__init__(daemon=True, name="kobra_ui-klippy")
        self._logger = logger
        self._on_update = on_update
        self._lock = threading.Lock()
        self.status = {}
        self.connected = False
        self.ready_since = None
        self.started = None  # Klipper's start time from klippy.log (None = unknown), read once per connection
        self.info = {}
        self.commands = []

    def snapshot(self):
        with self._lock:
            return {"connected": self.connected, "status": json.loads(json.dumps(self.status)),
                    "ready_since": self.ready_since, "started": self.started, "info": dict(self.info), "commands": list(self.commands)}

    def peek(self, *objects):
        """Copies of a few status objects, without serialising the whole status (config included) like snapshot()."""
        with self._lock:
            return {o: copy.deepcopy(self.status.get(o)) for o in objects if o in self.status}

    def run(self):
        while True:
            try:
                self._session()
            except Exception as exc:  # klippy restarting, not ready yet, socket gone
                self._logger.debug("klippy watcher: %s", exc)
            with self._lock:
                self.connected = False
                self.ready_since = None
                self.started = None
            self._on_update({"connected": False, "ready_since": None})
            time.sleep(2)

    def _session(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(30)
        sock.connect(KLIPPY_SOCKET)
        reader = _Reader(sock)
        info = reader.call("info", {})
        if info.get("state") != "ready":
            raise RuntimeError("klippy %s" % info.get("state"))
        mcu = reader.call("objects/query", {"objects": {"mcu": ["mcu_version", "mcu_constants"]}})
        help_ = reader.call("gcode/help", {})
        status = reader.call("objects/subscribe", {"objects": SUBSCRIBE_OBJECTS, "response_template": {}})["status"]
        constants = (mcu.get("status", {}).get("mcu", {}) or {}).get("mcu_constants", {}) or {}
        with self._lock:
            self.status = status
            self.connected = True
            self.started = _klippy_started()
            self.ready_since = self.started or time.time()
            self.info = {"version": info.get("software_version", ""), "hostname": info.get("hostname", ""),
                         "mcu": constants.get("MCU", ""),
                         "mcu_version": (mcu.get("status", {}).get("mcu", {}) or {}).get("mcu_version", "")}
            self.commands = sorted(help_.keys())
        self._on_update(self.snapshot())
        pending, last = {}, 0.0
        while True:
            msg = reader.next()
            if msg is None:
                continue
            if "params" in msg and "status" in msg["params"]:
                with self._lock:
                    _merge(self.status, msg["params"]["status"])
                _merge(pending, {o: v for o, v in msg["params"]["status"].items() if o not in QUIET_OBJECTS})
            now = time.monotonic()
            if pending and now - last >= 0.5:
                last = now
                self._on_update({"delta": pending})
                pending = {}


class _Reader:
    def __init__(self, sock):
        self.sock = sock
        self.buf = b""
        self.next_id = 1
        self.queue = []

    def call(self, method, params):
        rid = self.next_id
        self.next_id += 1
        self.sock.sendall(json.dumps({"id": rid, "method": method, "params": params}).encode() + b"\x03")
        while True:
            msg = self._read()
            if msg is None:
                continue
            if msg.get("id") == rid:
                if "error" in msg:
                    raise RuntimeError(msg["error"].get("message", method + " failed"))
                return msg["result"]
            self.queue.append(msg)

    def next(self):
        if self.queue:
            return self.queue.pop(0)
        return self._read()

    def _read(self):
        while b"\x03" not in self.buf:
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                return None
            if not chunk:
                raise ConnectionError("klippy closed the socket")
            self.buf += chunk
        raw, self.buf = self.buf.split(b"\x03", 1)
        return json.loads(raw)


class _StreamProxy(tornado.web.RequestHandler):
    """Relays the camera's MJPEG stream; the camera connection closes as soon as the viewer goes away."""

    def initialize(self, access_validation=None, source=None, logger=None):
        self._access = access_validation
        self._source = source
        self._logger = logger
        self._upstream = None

    def on_connection_close(self):
        if self._upstream is not None:
            self._upstream.close()

    async def get(self):
        from urllib.parse import urlsplit
        from tornado.iostream import StreamClosedError
        from tornado.tcpclient import TCPClient

        if self._access is not None:
            self._access(self.request)
        url = urlsplit(self._source())
        started, sent, first = time.time(), 0, None
        who = self.request.remote_ip
        if self._logger:
            self._logger.info("Webcam proxy: viewer %s connected (%s)", who, self.request.headers.get("User-Agent", "")[:60])
        target = (url.path or "/") + ("?" + url.query if url.query else "")
        try:
            self._upstream = await TCPClient().connect(url.hostname, url.port or 80, timeout=5)
            await self._upstream.write(("GET %s HTTP/1.0\r\nHost: %s\r\n\r\n" % (target, url.netloc)).encode("latin-1"))
            head = (await self._upstream.read_until(b"\r\n\r\n", max_bytes=16384)).decode("latin-1")
        except Exception as exc:
            if self._upstream is not None:
                self._upstream.close()
            self.set_status(502)
            self.finish("The camera stream at %s isn't answering (%s)." % (url.geturl(), exc))
            return
        status = head.split("\r\n", 1)[0]
        if " 200 " not in status + " ":
            self._upstream.close()
            self.set_status(502)
            self.finish("The camera answered: %s" % status)
            return
        for line in head.split("\r\n")[1:]:
            if line.lower().startswith("content-type:"):
                self.set_header("Content-Type", line.split(":", 1)[1].strip())
        self.set_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.set_header("Pragma", "no-cache")
        end = "camera closed"
        try:
            while True:
                chunk = await self._upstream.read_bytes(65536, partial=True)
                self.write(chunk)
                await self.flush()
                sent += len(chunk)
                if first is None:
                    first = time.time() - started
                    if self._logger:
                        self._logger.info("Webcam proxy: first %d bytes to %s after %.2fs", sent, who, first)
        except StreamClosedError:
            end = "viewer left" if self.request.connection.stream is None or self.request.connection.stream.closed() else "camera closed"
        finally:
            self._upstream.close()
            if self._logger:
                self._logger.info("Webcam proxy: %s ended after %.1fs, %d KB sent (%s)", who, time.time() - started, sent // 1024, end)


class _SnapshotProxy(tornado.web.RequestHandler):
    """One complete JPEG per request. Unlike the endless stream, it passes through security software and proxies
    that hold a response back until it is complete."""

    def initialize(self, access_validation=None, source=None, logger=None):
        self._access = access_validation
        self._source = source

    async def get(self):
        from urllib.parse import urlsplit
        from tornado.tcpclient import TCPClient

        if self._access is not None:
            self._access(self.request)
        url = urlsplit(self._source())
        target = (url.path or "/") + ("?" + url.query if url.query else "")
        stream = None
        try:
            stream = await TCPClient().connect(url.hostname, url.port or 80, timeout=5)
            await stream.write(("GET %s HTTP/1.0\r\nHost: %s\r\n\r\n" % (target, url.netloc)).encode("latin-1"))
            raw = await tornado.gen.with_timeout(time.time() + 5, stream.read_until_close())
        except Exception as exc:
            self.set_status(502)
            self.finish("The camera snapshot at %s isn't answering (%s)." % (url.geturl(), exc))
            return
        finally:
            if stream is not None:
                stream.close()
        head, _, body = raw.partition(b"\r\n\r\n")
        if b" 200 " not in head.split(b"\r\n", 1)[0] + b" " or body[:2] != b"\xff\xd8":
            self.set_status(502)
            self.finish("The camera didn't return a picture.")
            return
        self.set_header("Content-Type", "image/jpeg")
        self.set_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.set_header("Content-Length", str(len(body)))
        self.finish(body)


class KobraUiPlugin(octoprint.plugin.StartupPlugin,
                    octoprint.plugin.ShutdownPlugin,
                    octoprint.plugin.EventHandlerPlugin,
                    octoprint.plugin.SettingsPlugin,
                    octoprint.plugin.TemplatePlugin,
                    octoprint.plugin.AssetPlugin,
                    octoprint.plugin.SimpleApiPlugin,
                    octoprint.plugin.BlueprintPlugin):

    def __init__(self):
        self._watcher = None
        self._console = []
        self._console_pending = []
        self._console_lock = threading.Lock()
        self._awaiting_ok = 0
        self._macros = []
        self._macros_lock = threading.Lock()
        self._deck = None
        self._tune = None
        self._tune_lock = threading.RLock()  # guards every read and write of self._tune
        self._queue_action_lock = threading.Lock()  # one restart/save action at a time
        self._queue_backoff = 0.0
        self._probe_reset = False
        self._plot = None
        self._rules = None
        self._rule_engine = None
        self._rules_lock = threading.Lock()  # the engine is fed from the watcher, events and the tick
        self._temps = temp_history.TempHistory()

    # --- startup ----------------------------------------------------------
    def on_after_startup(self):
        self._deck = DeckStore(self.get_plugin_data_folder(), self._logger)
        self._tune = TuneState(self.get_plugin_data_folder())
        data = self.get_plugin_data_folder()
        self._pengpt = pengpt_store.PengptStore(os.path.join(data, "pengpt"), _http_fetch)
        self._hands = pen_hands.HandsApi(pen_hands.HandStore(os.path.join(data, "pen_hands")),
                                         lambda: self._settings.get(["penHand"]) or {}, self._pen_hand_settings_save)
        self._plot = plot_api.PlotApi(plot_store.PlotStore(os.path.join(data, "plot")), PLOT_GCODE_DIR,
                                      os.path.join(data, "plot_staging"), self._plot_settings_load,
                                      self._plot_settings_save, self._klippy_script, self._plot_state)
        self._start_rules(data)
        self._watcher = KlippyWatcher(self._logger, self._push_klipper)
        self._watcher.start()
        threading.Thread(target=self._restart_queue, daemon=True, name="kobra_ui-restart").start()
        threading.Thread(target=self._console_flusher, daemon=True, name="kobra_ui-console").start()
        threading.Thread(target=self._usage_flusher, daemon=True, name="kobra_ui-usage").start()
        threading.Thread(target=self._temps_sampler, daemon=True, name="kobra_ui-temps").start()

    # --- temperature history (spec: 2026-10-23-printing-hero-design) -------------------------------------------
    def _temps_sampler(self):
        resent = None
        while True:
            time.sleep(temp_history.INTERVAL)
            try:
                if not (self._watcher and self._watcher.connected):
                    resent = None
                    continue
                st = self._watcher.peek("extruder", "heater_bed", "mcu", "print_stats")
                ps = st.get("print_stats") or {}
                printing = ps.get("state") in ("printing", "paused") and not (ps.get("filename") or "").startswith("plot/")
                try:
                    load = os.getloadavg()[0]
                except OSError:
                    load = None
                sample, resent = temp_history.sample_from(st, time.time(), resent, temp_history.cpu_temp(), load)
                self._temps.add(sample, printing)
                self._plugin_manager.send_plugin_message(self._identifier, {"temps": sample})
            except Exception:
                self._logger.exception("Temperature sample failed")

    # --- rules (spec: 2026-10-22-rules-design) -----------------------------------------------------------------
    def _start_rules(self, data):
        s = self._rules_settings_load()
        if not s.get("topic"):
            s["topic"] = notify.new_topic()
            s["click_url"] = s.get("click_url") or "http://%s:5000/" % socket.gethostname()
            self._rules_settings_save(s)
        self._rules = rules_api.RulesApi(krules.RuleStore(os.path.join(data, "rules.json")), self._macro_list,
                                         self._rules_settings_load, self._rules_settings_save,
                                         self._rules_script, logger=self._logger)
        self._rules.on_change = lambda d: self._plugin_manager.send_plugin_message(self._identifier, {"rules_last": d})
        self._rules.on_test = lambda job, result: self._plugin_manager.send_plugin_message(
            self._identifier, {"rules_test": {"job": job, "result": result}})
        self._rules.plotting = self._plot_running
        self._rules.worker.start()
        self._rule_engine = RuleEngine(self._rules.rules, self._macro_list)
        threading.Thread(target=self._rules_ticker, daemon=True, name="kobra_ui-rules").start()

    def _rules_script(self, script):
        """A rule's macro: wait up to RULES_SCRIPT_WAIT s, so a busy Klipper (START_PRINT heating) doesn't hold the
        notifications queued behind it; Klipper still runs the command when it gets to it: (None, msg) then."""
        ok, err = self._klippy_script(script, RULES_SCRIPT_WAIT)
        if not ok and (err or "").startswith("No answer from Klipper"):
            return None, err
        return ok, err

    def _plot_running(self):
        ps = ((self._watcher.snapshot().get("status") or {}).get("print_stats") or {}) if self._watcher else {}
        return ps.get("state") in ("printing", "paused") and (ps.get("filename") or "").startswith("plot/")

    def _macro_list(self):
        with self._macros_lock:
            return list(self._macros)

    def _rules_settings_load(self):
        return dict(self._settings.get(["rules"], merged=True) or {})

    def _rules_settings_save(self, values):
        self._settings.set(["rules"], values)
        self._settings.save()

    def _rules_run(self, call):
        if not self._rule_engine:
            return
        try:
            with self._rules_lock:
                fired = call()
            for f in fired:
                self._rules.worker.submit(f)
        except Exception:
            self._logger.exception("A rule check failed")

    def _rules_ticker(self):
        while True:
            time.sleep(30)
            self._rules_run(lambda: self._rule_engine.tick())

    def _usage_flusher(self):
        while True:  # run counts are written lazily; this makes sure a quiet period still saves them
            time.sleep(30)
            if self._deck:
                self._deck.flush_usage(force=True)

    def on_shutdown(self):
        if self._deck:
            self._deck.flush_usage(force=True)

    def _push_klipper(self, payload):
        if "status" in payload or "print_stats" in (payload.get("delta") or {}):
            self._release_plot_file()
        # refresh the macro list first, so a browser reacting to this push already reads the new one
        for part in ("status", "delta"):
            settings = ((payload.get(part) or {}).get("configfile") or {}).get("settings")
            if settings:
                self._refresh_macros(settings)
        if self._watcher:
            snap = self._watcher.snapshot()
            self._rules_run(lambda: self._rule_engine.feed(snap.get("status") or {}, bool(snap.get("connected"))))
        self._plugin_manager.send_plugin_message(self._identifier, {"klipper": payload})

    # a finished plot stays selected in OctoPrint (origin sdcard) and makes it poll M27 every second: let it go
    def _release_plot_file(self):
        if not self._watcher:
            return
        snap = self._watcher.snapshot()
        if plot_api.release_finished_plot(self._printer, snap.get("status") or {}, bool(snap.get("connected")), self._octoprint_busy()):
            self._logger.info("Unselected the finished plot file, so OctoPrint stops polling the SD card")

    def on_event(self, event, payload):
        if event in ("PrintDone", "PrintFailed", "PrintCancelled"):
            self._rules_run(lambda: self._rule_engine.event(event, payload or {}))
            # Klipper appends every EXCLUDE_OBJECT_DEFINE and only clears them on a virtual-SD file reset, which never
            # happens when OctoPrint streams the job: without this a re-started file lists each object twice.
            # Safe here: exclusion applies as Klipper reads each line, and OctoPrint ends the job only after the last ok.
            if os.path.exists(KLIPPY_SOCKET):
                threading.Thread(target=self._klippy_script, args=("EXCLUDE_OBJECT_DEFINE RESET=1", 10),
                                 daemon=True, name="kobra_ui-objreset").start()
        if event == "PrintStarted" and self._watcher:
            notice = plot_api.refuse_print_with_pen(self._printer, payload, self._watcher.snapshot().get("status") or {})
            if notice:
                self._logger.warning("Cancelled %s: the pen is mounted (plot_pen 1)", (payload or {}).get("path"))
                self._add_console("err", notice["title"] + ". " + notice["text"])
                self._plugin_manager.send_plugin_message(self._identifier, {"notice": notice})
        if event in ("Connected", "FileSelected", "PrinterStateChanged", "PrintDone", "PrintCancelled", "PrintFailed"):
            self._release_plot_file()

    def _refresh_macros(self, settings):
        """Rebuild the deck's macro list; Klipper re-sends configfile after every restart."""
        try:
            parsed = kmacros.parse_macros(settings)
        except Exception:
            self._logger.exception("Couldn't read the macros from Klipper's config")
            return
        with self._macros_lock:
            changed = parsed != self._macros  # any change: names, parameters, defaults, hints
            self._macros = parsed
        if changed:
            self._plugin_manager.send_plugin_message(self._identifier, {"macros_changed": True})

    # --- console capture --------------------------------------------------
    def _add_console(self, kind, text):
        entry = {"t": time.time(), "k": kind, "x": text}
        with self._console_lock:
            self._console.append(entry)
            del self._console[:-CONSOLE_LINES]
            self._console_pending.append(entry)

    def _console_flusher(self):
        while True:
            time.sleep(0.4)
            with self._console_lock:
                batch, self._console_pending = self._console_pending, []
            if batch:
                self._plugin_manager.send_plugin_message(self._identifier, {"console": batch})

    def on_script(self, comm, script_type, script_name, *args, **kwargs):
        return kobjects.script_hook(script_type, script_name)

    def on_gcode_sent(self, comm, phase, cmd, cmd_type, gcode, *args, **kwargs):
        tags = kwargs.get("tags") or set()
        if "source:file" in tags or (gcode or "").upper() in QUIET_SENT or (cmd or "").strip().upper() in QUIET_SENT:
            return
        self._awaiting_ok += 1
        self._add_console("send", cmd)

    def on_gcode_received(self, comm, line, *args, **kwargs):
        text = line.rstrip()
        if text.startswith("ok"):
            if self._awaiting_ok > 0:
                self._awaiting_ok -= 1
                self._add_console("ok", "ok")
            return line
        if QUIET_RECEIVED.match(text):
            return line
        if text.startswith("!!"):
            self._add_console("err", text[2:].strip())
        elif text.startswith("//"):
            self._add_console("info", text[2:].strip())
        else:
            self._add_console("info", text.strip())
        return line

    # --- api: initial state ------------------------------------------------
    def is_api_protected(self):
        return True

    def get_api_commands(self):
        return {"estop": [], "run": ["script"], "run_macro": ["macro"]}

    def on_api_command(self, command, data):
        if command == "estop":
            # straight to Klipper: does not wait behind queued serial lines
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(3)
            try:
                sock.connect(KLIPPY_SOCKET)
                sock.sendall(json.dumps({"id": 1, "method": "emergency_stop", "params": {}}).encode() + b"\x03")
            finally:
                sock.close()
            self._logger.warning("Emergency stop requested from the Kobra UI")
            return flask.jsonify({"sent": True})
        if command == "run_macro":
            return self._run_macro(data)
        if command == "run":
            # A button's G-code goes straight to Klipper so the UI learns when it finished and why it failed
            # (gcode/script answers only once the script is done, with Klipper's own error text). It runs in
            # a thread and the result is pushed, so a 3-minute mesh probe never holds an HTTP worker.
            if not Permissions.CONTROL.can():
                return flask.abort(403)
            script = str(data.get("script") or "").strip()
            rid = str(data.get("id") or "")[:40]
            if not script or len(script) > 2000:
                return flask.abort(400)
            if not os.path.exists(KLIPPY_SOCKET):
                return flask.make_response(flask.jsonify({"error": "Klipper's API socket is missing"}), 503)
            self._add_console("send", script)
            threading.Thread(target=self._run_script, args=(rid, script), daemon=True, name="kobra_ui-run").start()
            return flask.jsonify({"accepted": True, "id": rid})

    def _run_macro(self, data):
        if not Permissions.CONTROL.can():
            return flask.abort(403)
        with self._macros_lock:
            known = list(self._macros)
        try:
            script = kmacros.build_script(known, data.get("macro"), data.get("params") or {})
        except ValueError as exc:
            return flask.make_response(flask.jsonify({"error": str(exc)}), 400)
        rid = str(data.get("id") or "")[:40]
        self._add_console("send", script)
        threading.Thread(target=self._run_script, args=(rid, script), daemon=True, name="kobra_ui-run").start()
        if self._deck:
            self._deck.bump_usage(str(data.get("preset") and "preset:" + str(data["preset"]) or script.split(" ", 1)[0]))
        return flask.jsonify({"accepted": True, "id": rid})

    def _run_script(self, rid, script):
        started = time.time()
        ok, error = self._klippy_script(script, RUN_TIMEOUT)
        result = {"id": rid, "ok": ok, "error": error, "secs": round(time.time() - started, 1)}
        if error:
            self._add_console("err", error)
        self._plugin_manager.send_plugin_message(self._identifier, {"run": result})

    def _klippy_script(self, script, timeout):
        """Send one gcode/script to Klipper's API socket and wait for its answer: (ok, error)."""
        started = time.time()
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(1.0)
        try:
            sock.connect(KLIPPY_SOCKET)
            reader = _Reader(sock)
            rid_sock = reader.next_id
            reader.next_id += 1
            sock.sendall(json.dumps({"id": rid_sock, "method": "gcode/script", "params": {"script": script}}).encode() + b"\x03")
            while time.time() - started < timeout:
                msg = reader.next()
                if msg is None or msg.get("id") != rid_sock:
                    continue
                if "error" in msg:
                    return False, (msg["error"] or {}).get("message") or "Klipper rejected the command"
                return True, None
            return False, "No answer from Klipper after %s" % (("%d minutes" % (timeout // 60)) if timeout >= 60 else "%d seconds" % timeout)
        except (OSError, ConnectionError, ValueError) as exc:
            if script.strip() in ("FIRMWARE_RESTART", "RESTART", "SAVE_CONFIG") and isinstance(exc, ConnectionError):
                return True, None  # Klipper drops the socket while it restarts
            return False, "Klipper's API socket closed (%s)" % exc
        finally:
            sock.close()

    def on_api_get(self, request):
        with self._console_lock:
            console = list(self._console)
        klipper = self._watcher.snapshot() if self._watcher else {"connected": False, "status": {}}
        try:
            load = os.getloadavg()[0]
        except OSError:
            load = None
        return flask.jsonify({"klipper": klipper, "console": console, "load": load, "configs": _list_configs()})

    # --- config files -------------------------------------------------------
    def is_blueprint_csrf_protected(self):
        return True

    def is_blueprint_protected(self):
        return True

    # --- macro deck ------------------------------------------------------------
    @octoprint.plugin.BlueprintPlugin.route("/macros", methods=["GET"])
    def macros_get(self):
        if not Permissions.CONTROL.can():
            flask.abort(403)
        with self._macros_lock:
            known = list(self._macros)
        ready = bool(self._watcher and self._watcher.snapshot().get("status", {}).get("webhooks", {}).get("state") == "ready")
        return flask.jsonify({"macros": known, "deck": self._deck.load(known), "klipper_ready": ready})

    @octoprint.plugin.BlueprintPlugin.route("/deck", methods=["POST"])
    def deck_save(self):
        if not Permissions.SETTINGS.can():
            flask.abort(403)
        body = flask.request.get_json(silent=True) or {}
        try:
            return flask.jsonify(self._deck.save(body.get("deck") or {}, int(body.get("base_version", -1))))
        except Conflict as exc:
            return flask.make_response(flask.jsonify({"current": exc.current}), 409)
        except (ValueError, TypeError) as exc:
            return flask.make_response(flask.jsonify({"error": str(exc)}), 400)

    @octoprint.plugin.BlueprintPlugin.route("/diag", methods=["POST"])
    def diag_post(self):
        """Browser-side diagnostics (webcam states, magnifier timing) appended to diag.log for troubleshooting."""
        if not Permissions.CONTROL.can():
            flask.abort(403)
        events = (flask.request.get_json(silent=True) or {}).get("events") or []
        path = os.path.join(self.get_plugin_data_folder(), "diag.log")
        lines = []
        for ev in events[:200]:
            lines.append(json.dumps(ev, default=str)[:2000])
        try:
            old = []
            if os.path.exists(path):
                with open(path) as f:
                    old = f.read().splitlines()[-1800:]
            with open(path, "w") as f:
                f.write("\n".join(old + lines) + "\n")
        except OSError:
            pass
        return flask.jsonify({"ok": True})

    @octoprint.plugin.BlueprintPlugin.route("/config/outline", methods=["GET"])
    def config_outline(self):
        files = {}
        for item in _list_configs():
            if item.get("folder"):
                continue
            try:
                with open(os.path.join(CONFIG_DIR, item["name"]), encoding="utf-8") as f:
                    files[item["name"]] = f.read()
            except OSError:
                continue
        return flask.jsonify(kmacros.config_outline(files))

    @octoprint.plugin.BlueprintPlugin.route("/config", methods=["GET"])
    def config_list(self):
        return flask.jsonify({"files": _list_configs()})

    @octoprint.plugin.BlueprintPlugin.route("/config/<name>", methods=["GET"])
    def config_get(self, name):
        path = _config_path(name)
        if not path or not os.path.isfile(path):
            flask.abort(404)
        with open(path, encoding="utf-8") as f:
            return flask.jsonify({"name": name, "content": f.read(), "mtime": os.path.getmtime(path)})

    @octoprint.plugin.BlueprintPlugin.route("/config/<name>", methods=["POST"])
    def config_save(self, name):
        if not Permissions.ADMIN.can():
            flask.abort(403)
        path = _config_path(name)
        if not path or not os.path.isfile(path):
            flask.abort(404)
        data = flask.request.get_json(silent=True) or {}
        content = data.get("content")
        if not isinstance(content, str) or len(content.encode("utf-8")) > MAX_CONFIG_BYTES:
            flask.abort(400)
        with open(path, encoding="utf-8") as f:
            old = f.read()
        # the SAVE_CONFIG block belongs to Klipper: keep what is on disk
        keep = _save_config_block(old)
        body = "\n".join(l for l in content.split("\n") if not l.startswith(SAVE_CONFIG_MARK)).rstrip("\n")
        if keep:
            body = re.sub(r"\n#\*# <-+ SAVE_CONFIG -+>.*$", "", body, flags=re.S).rstrip("\n")
            new = body + "\n\n" + keep
        else:
            new = body + "\n"
        if new != old:
            self._write_printer_cfg(new, name)
        if data.get("restart"):
            self._printer.commands("RESTART")
        return flask.jsonify({"saved": new != old, "content": new, "mtime": os.path.getmtime(path)})

    def _write_printer_cfg(self, new, name="printer.cfg"):
        """Copy the current file to .kui_history, then replace it atomically."""
        path = os.path.join(CONFIG_DIR, name)
        hist = os.path.join(HISTORY_DIR, name)
        os.makedirs(hist, exist_ok=True)
        shutil.copy2(path, os.path.join(hist, datetime.datetime.now().strftime("%Y%m%d-%H%M%S") + ".cfg"))
        tmp = path + ".kui-tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(new)
        os.replace(tmp, path)

    # --- live tuning --------------------------------------------------------------
    def _push_tune(self, extra=None):
        with self._tune_lock:
            state = self._tune.public()
        self._plugin_manager.send_plugin_message(self._identifier, {"tune": dict(state, **(extra or {}))})

    def _queue_snapshot(self):
        snap = self._watcher.snapshot() if self._watcher else {"status": {}}
        busy = self._octoprint_busy()
        with self._tune_lock:
            return tuning.queue_state(snap.get("status", {}), self._tune, time.time(),
                                      bool(snap.get("connected")), busy)

    def _octoprint_busy(self):
        try:
            return self._printer.get_state_id() in OCTOPRINT_BUSY
        except Exception:
            return True  # can't tell: treat as busy

    def _run_queue_action(self, action, forced=False):
        """SAVE_CONFIG or RESTART now; on success clear what the Tune view caused. Returns ok.

        The state is rebuilt under the action lock; nothing is sent if the decision changed meanwhile.
        `forced` (the "now" button) ignores `held`."""
        with self._queue_action_lock:
            s = self._queue_snapshot()
            if forced:
                s["held"] = False
            if tuning.restart_action(s) != action:
                return False
            with self._tune_lock:
                before = dict(self._tune.saved)
                pending_before = self._tune.pending_gen
            ok, error = self._klippy_script("SAVE_CONFIG" if action == "save_config" else "RESTART", QUEUE_TIMEOUT)
            if not ok:
                self._logger.warning("kobra_ui restart queue: %s failed: %s", action, error)
                self._queue_backoff = time.time() + QUEUE_BACKOFF
                self._push_tune({"error": error})
                return False
            with self._tune_lock:
                # a /tune/save that landed while we waited is not in this restart: keep it
                for k, v in before.items():
                    if self._tune.saved.get(k) == v:
                        del self._tune.saved[k]
                self._tune.file_changed = bool(self._tune.saved)
                if self._tune.pending_gen == pending_before:  # no /tune/pending during the call
                    self._tune.pending_ours = False
                self._tune.save()
            self._push_tune({"restarted": action})
            return True

    def _clear_stale_flags(self, s, now):
        """Drop pending_ours / file_changed that a restart from elsewhere already took care of. Returns True if any."""
        snap = self._watcher.snapshot() if self._watcher else {}
        with self._tune_lock:  # times and flags read under the lock: a save or /tune/pending landing now is never cleared
            if not (self._tune.pending_ours or self._tune.file_changed):
                return False
            clear_pending, clear_file = tuning.stale_flags(s, now, self._tune.last_pending_at, self._tune.last_save_at,
                                                           snap.get("started"))
            if not (clear_pending or clear_file):
                return False
            if clear_pending:
                self._tune.pending_ours = False
            if clear_file:
                self._tune.file_changed = False
                self._tune.saved = {}
            self._tune.save()
        self._logger.info("kobra_ui restart queue: Klipper restarted elsewhere; cleared%s%s",
                          " pending_ours" if clear_pending else "", " file_changed" if clear_file else "")
        self._push_tune()
        return True

    def _restart_queue(self):
        """Every 2 s: abort a paper test left open, else SAVE_CONFIG / RESTART when it is safe.

        After a failed action the same pass is not retried for QUEUE_BACKOFF seconds."""
        probe_since = None
        while True:
            time.sleep(2)
            try:
                if not self._tune:
                    continue
                s = self._queue_snapshot()
                now = time.time()
                if self._probe_reset:  # a wizard was just opened: any probe seen now is a new one
                    self._probe_reset = False
                    probe_since = None
                if not s["probing"]:
                    probe_since = None
                elif probe_since is None:
                    probe_since = now
                elif tuning.probe_timed_out(probe_since, now):
                    probe_since = None
                    ok, error = self._klippy_script("ABORT\nTURN_OFF_HEATERS", QUEUE_TIMEOUT)
                    self._push_tune({"error": "Paper test left open for 10 minutes: probe aborted and heaters off"
                                     if ok else "Paper test left open for 10 minutes and the abort failed: %s" % error})
                    continue
                if self._clear_stale_flags(s, now):
                    continue
                action = tuning.restart_action(s)
                if action != "none" and now >= self._queue_backoff:
                    self._run_queue_action(action)
            except Exception:
                self._logger.exception("kobra_ui restart queue pass failed")

    def _tune_edit(self, changes, wizard):
        """(old, new, diff) for a change set against printer.cfg; ValueError when refused."""
        if not isinstance(changes, dict):
            raise ValueError("changes must be an object of setting: value")
        checked = tuning.check_changes(changes, wizard)
        path = os.path.join(CONFIG_DIR, "printer.cfg")
        try:
            with open(path, encoding="utf-8") as f:
                old = f.read()
        except OSError as exc:
            raise ValueError("Couldn't read printer.cfg (%s)" % exc)
        new = cfgedit.set_options(old, checked)
        return old, new, cfgedit.unified_diff(old, new)

    @octoprint.plugin.BlueprintPlugin.route("/tune/state", methods=["GET"])
    def tune_state(self):
        if not Permissions.CONTROL.can():
            flask.abort(403)
        with self._tune_lock:
            state = self._tune.public()
        return flask.jsonify({"knobs": tuning.KNOBS, "rotation": tuning.ROTATION, "state": state})

    @octoprint.plugin.BlueprintPlugin.route("/tune/preview", methods=["GET"])
    def tune_preview(self):
        if not Permissions.CONTROL.can():
            flask.abort(403)
        try:
            changes = json.loads(flask.request.args.get("changes", ""))
            _, _, diff = self._tune_edit(changes, flask.request.args.get("wizard"))
        except (ValueError, TypeError) as exc:
            return flask.make_response(flask.jsonify({"error": str(exc)}), 400)
        return flask.jsonify({"diff": diff})

    @octoprint.plugin.BlueprintPlugin.route("/tune/save", methods=["POST"])
    def tune_save(self):
        if not Permissions.SETTINGS.can():
            flask.abort(403)
        body = flask.request.get_json(silent=True)
        if not isinstance(body, dict):
            return flask.make_response(flask.jsonify({"error": "Send a JSON object like {\"changes\": {...}}"}), 400)
        snap = self._watcher.snapshot() if self._watcher else {"status": {}}
        if (snap.get("status", {}).get("webhooks") or {}).get("state") != "ready":
            return flask.make_response(flask.jsonify({"error": "Klipper is not ready. Wait for it to finish starting, then save again."}), 409)
        with self._tune_lock:
            try:
                changes = body.get("changes")
                old, new, diff = self._tune_edit(changes, body.get("wizard"))
            except (ValueError, TypeError) as exc:
                return flask.make_response(flask.jsonify({"error": str(exc)}), 400)
            if new == old:
                return flask.jsonify({"saved": False, "diff": ""})
            self._write_printer_cfg(new)
            self._tune.file_changed = True
            self._tune.last_save_at = time.time()
            self._tune.saved.update({k: float(v) for k, v in changes.items()})
            self._tune.save()
        self._push_tune()
        return flask.jsonify({"saved": True, "diff": diff})

    @octoprint.plugin.BlueprintPlugin.route("/tune/queue", methods=["POST"])
    def tune_queue(self):
        if not Permissions.SETTINGS.can():
            flask.abort(403)
        body = flask.request.get_json(silent=True)
        action = body.get("action") if isinstance(body, dict) else None
        if action in ("hold", "release", "release_lease"):
            # hold waits for a restart already in flight, so once it answers no queued action is running.
            # {hold, ttl}: a client's lease that ends by itself; plain hold / release: the chip's manual Hold.
            ttl = body.get("ttl")
            with self._queue_action_lock, self._tune_lock:
                try:
                    self._tune.held, self._tune.held_until = tuning.hold_update(
                        self._tune.held, self._tune.held_until, action, ttl, time.time())
                except ValueError as exc:
                    return flask.make_response(flask.jsonify({"error": str(exc)}), 400)
                self._tune.save()
                out = {"held": self._tune.held, "held_until": self._tune.held_until}
            self._push_tune()
            return flask.jsonify(out)
        if action != "now":
            return flask.make_response(flask.jsonify({"error": "action must be hold, release, release_lease or now"}), 400)
        s = dict(self._queue_snapshot(), held=False)
        reason = tuning.blocked_reason(s)
        if reason:
            return flask.make_response(flask.jsonify({"error": reason}), 409)
        todo = tuning.restart_action(s)
        with self._tune_lock:
            self._tune.held = False
            self._tune.save()
        threading.Thread(target=self._run_queue_action, args=(todo, True), daemon=True, name="kobra_ui-restart-now").start()
        return flask.jsonify({"action": todo})

    @octoprint.plugin.BlueprintPlugin.route("/tune/wizard", methods=["POST"])
    def tune_wizard(self):
        if not Permissions.CONTROL.can():
            flask.abort(403)
        body = flask.request.get_json(silent=True)
        if not isinstance(body, dict) or not tuning.wizard_token_ok(body.get("token")):
            return flask.make_response(flask.jsonify({"error": "token: 1-40 letters, digits, - or _"}), 400)
        active = bool(body.get("active"))
        with self._tune_lock:
            if active and tuning.wizard_conflict(self._tune.wizards, body["token"], time.time()):
                return flask.make_response(flask.jsonify({"error": WIZARD_ELSEWHERE}), 409)
            self._tune.wizards, newly = tuning.wizard_set(self._tune.wizards, body["token"], active, time.time())
            if newly:
                self._probe_reset = True  # this wizard was just opened (its 60 s repeats don't count)
            on = tuning.wizard_active(self._tune.wizards, time.time())
        self._push_tune()
        return flask.jsonify({"wizard": on})

    @octoprint.plugin.BlueprintPlugin.route("/tune/pending", methods=["POST"])
    def tune_pending(self):
        if not Permissions.CONTROL.can():
            flask.abort(403)
        with self._tune_lock:
            self._tune.pending_ours = True
            self._tune.pending_gen += 1
            self._tune.last_pending_at = time.time()
            self._tune.save()
        self._push_tune()
        return flask.jsonify({"pending_ours": True})

    # --- plot (spec §4, §5): CONTROL to read and run, SETTINGS to change settings and delete --------------------
    def get_settings_defaults(self):
        return {"plot": copy.deepcopy(plot_store.PLOT_DEFAULTS),
                "rules": dict(notify.DEFAULTS),
                "penHand": {"url": "", "token": ""}}

    def get_settings_restricted_paths(self):
        return {"never": [["rules", "token"], ["penHand", "token"]]}

    def on_settings_save(self, data):
        data = dict(data or {})
        data.pop("plot", None)  # plot settings change only through /plot/settings, which checks the ranges
        data.pop("rules", None)  # ntfy settings change only through /rules/notify, which checks them
        data.pop("penHand", None)  # the hand service's address and token change only through /pen/hands/settings
        return octoprint.plugin.SettingsPlugin.on_settings_save(self, data)

    def _plot_settings_load(self):
        return self._settings.get(["plot"]) or {}

    def _plot_settings_save(self, values):
        self._settings.set(["plot"], values)
        self._settings.save()

    def _plot_state(self):
        snap = self._watcher.snapshot() if self._watcher else {"connected": False, "status": {}}
        return {"connected": bool(snap.get("connected")), "status": snap.get("status") or {},
                "octoprint_busy": self._octoprint_busy()}

    @staticmethod
    def _need(permission):
        if not permission.can():
            flask.abort(403)

    @staticmethod
    def _reply(result):
        if len(result) == 3:
            code, data, mime = result
            resp = flask.make_response(data, code)
            resp.headers["Content-Type"] = mime
            resp.headers["Cache-Control"] = "no-store"
            if mime != "image/png":
                resp.headers["Content-Disposition"] = "attachment"
            return resp
        code, body = result
        return flask.make_response(flask.jsonify(body), code)

    @staticmethod
    def _json():
        return flask.request.get_json(silent=True)

    # --- the user's own hands (spec 2026-12-06-pen-hand §4): CONTROL to fit, save and use; SETTINGS for the service ---
    def _pen_hand_settings_save(self, values):
        self._settings.set(["penHand"], values)
        self._settings.save()

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/status", methods=["GET"])
    def pen_hands_status(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.status())

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/settings", methods=["GET"])
    def pen_hands_settings_get(self):
        self._need(Permissions.SETTINGS)
        return self._reply(self._hands.settings_get())

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/settings", methods=["POST"])
    def pen_hands_settings_save(self):
        self._need(Permissions.SETTINGS)
        return self._reply(self._hands.settings_save(self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/fit", methods=["POST"])
    def pen_hands_fit(self):
        self._need(Permissions.CONTROL)
        try:   # flask.request.form, not .values: query args must never supply a file path
            photo, name = pen_hands.read_upload(flask.request.form, tempfile.gettempdir())
        except pen_hands.Refused as e:
            return self._reply((e.code, {"error": str(e)}))
        return self._reply(self._hands.fit(photo, name))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/fit/<job>", methods=["GET"])
    def pen_hands_job(self, job):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.job(job))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands", methods=["GET"])
    def pen_hands_list(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.list())

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands", methods=["POST"])
    def pen_hands_save(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.save(self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/<hid>", methods=["GET"])
    def pen_hands_get(self, hid):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.get(hid))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/<hid>", methods=["PATCH"])
    def pen_hands_rename(self, hid):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.rename(hid, self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/pen/hands/<hid>", methods=["DELETE"])
    def pen_hands_delete(self, hid):
        self._need(Permissions.CONTROL)
        return self._reply(self._hands.delete(hid))

    # --- rules routes: CONTROL to read, SETTINGS to change, test or see the topic -------------------------------
    def _rules_need(self, name):
        self._need(Permissions.SETTINGS if rules_api.PERMISSIONS[name] == "SETTINGS" else Permissions.CONTROL)

    @octoprint.plugin.BlueprintPlugin.route("/rules", methods=["GET"])
    def rules_list(self):
        self._rules_need("list")
        return self._reply(self._rules.list(Permissions.SETTINGS.can()))

    @octoprint.plugin.BlueprintPlugin.route("/rules", methods=["POST"])
    def rules_save(self):
        self._rules_need("save")
        return self._reply(self._rules.save(self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/rules/<rid>", methods=["DELETE"])
    def rules_delete(self, rid):
        self._rules_need("delete")
        return self._reply(self._rules.delete(rid))

    @octoprint.plugin.BlueprintPlugin.route("/rules/<rid>/test", methods=["POST"])
    def rules_test(self, rid):
        self._rules_need("test")
        return self._reply(self._rules.test(rid, bool((self._json() or {}).get("run_macros"))))

    @octoprint.plugin.BlueprintPlugin.route("/rules/notify", methods=["GET"])
    def rules_notify_get(self):
        self._rules_need("notify_get")
        return self._reply(self._rules.notify_get())

    @octoprint.plugin.BlueprintPlugin.route("/rules/notify", methods=["POST"])
    def rules_notify_save(self):
        self._rules_need("notify_save")
        return self._reply(self._rules.notify_save(self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/rules/notify/test", methods=["POST"])
    def rules_notify_test(self):
        self._rules_need("notify_test")
        return self._reply(self._rules.notify_test(self._json() or {}))

    @octoprint.plugin.BlueprintPlugin.route("/rules/notify/topic", methods=["POST"])
    def rules_notify_topic(self):
        self._rules_need("notify_topic")
        return self._reply(self._rules.notify_topic())

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs", methods=["GET"])
    def plot_list(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.list())

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>", methods=["GET"])
    def plot_get(self, did):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.get(did))

    @octoprint.plugin.BlueprintPlugin.route("/plot/upload", methods=["POST"])
    def plot_upload(self):
        """multipart: one field per file, file0 .. file19 (OctoPrint keeps only the last part of a repeated name, so
        files[] carries one file), plus as / design / token / name / meta."""
        self._need(Permissions.CONTROL)
        values = flask.request.form  # not .values: query args must never supply a file path
        files, upload_dir = [], os.path.realpath(tempfile.gettempdir())
        fields = sorted({k[:-5] for k in values.keys() if re.fullmatch(r"(files\[\]|file\d{1,2})\.path", k)},
                        key=lambda f: -1 if f == "files[]" else int(f[4:]))
        for field in fields:
            path = os.path.realpath(values.get(field + ".path", ""))
            # OctoPrint's upload handler wrote it there; clients can't send *.path fields themselves
            if os.path.dirname(path) != upload_dir or not os.path.basename(path).startswith("octoprint-file-upload-"):
                return self._reply((400, {"error": "Upload the files as a normal form upload."}))
            try:
                if os.path.getsize(path) > plot_api.UPLOAD_MAX:
                    return self._reply((400, {"error": "An upload can be up to %d MB." % (plot_api.UPLOAD_MAX // 1048576)}))
                with open(path, "rb") as f:
                    files.append((values.get(field + ".name") or field, f.read()))
            except OSError:
                return self._reply((400, {"error": "The uploaded file went missing. Upload it again."}))
        form = {k: values.get(k) for k in ("as", "design", "token", "name", "meta") if values.get(k) is not None}
        return self._reply(self._plot.upload(files, form))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>", methods=["POST"])
    def plot_update(self, did):
        body = self._json()
        self._need(Permissions.SETTINGS if plot_api.PlotApi.update_needs_settings(body) else Permissions.CONTROL)
        return self._reply(self._plot.update(did, body))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/duplicate", methods=["POST"])
    def plot_duplicate(self, did):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.duplicate(did))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>", methods=["DELETE"])
    def plot_delete(self, did):
        self._need(Permissions.SETTINGS)
        return self._reply(self._plot.delete(did))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/revisions/<n>", methods=["DELETE"])
    def plot_delete_revision(self, did, n):
        self._need(Permissions.SETTINGS)
        return self._reply(self._plot.delete_revision(did, n))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/revisions/<n>/files/<name>", methods=["GET"])
    def plot_file(self, did, n, name):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.file(did, n, name))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/revisions/<n>/preview.png", methods=["GET"])
    def plot_preview(self, did, n):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.preview(did, n))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/revisions/<n>/preview", methods=["POST"])
    def plot_preview_save(self, did, n):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.save_preview(did, n, self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/revisions/<n>/gcode", methods=["POST"])
    def plot_gcode(self, did, n):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.save_gcode(did, n, self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/start", methods=["POST"])
    def plot_start(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.start(self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/pause", methods=["POST"])
    def plot_pause(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.control("pause"))

    @octoprint.plugin.BlueprintPlugin.route("/plot/resume", methods=["POST"])
    def plot_resume(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.control("resume"))

    @octoprint.plugin.BlueprintPlugin.route("/plot/stop", methods=["POST"])
    def plot_stop(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.control("stop"))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/history", methods=["POST"])
    def plot_history_add(self, did):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.add_history(did, self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/history/<hid>", methods=["POST"])
    def plot_history_result(self, did, hid):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.set_result(did, hid, self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/designs/<did>/history/<hid>.png", methods=["GET"])
    def plot_history_image(self, did, hid):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.history_image(did, hid))

    @octoprint.plugin.BlueprintPlugin.route("/plot/settings", methods=["GET"])
    def plot_settings_get(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.settings_get())

    @octoprint.plugin.BlueprintPlugin.route("/plot/settings", methods=["POST"])
    def plot_settings_post(self):
        self._need(Permissions.SETTINGS)
        return self._reply(self._plot.settings_post(self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/pen", methods=["POST"])
    def plot_pen(self):
        self._need(Permissions.CONTROL)
        return self._reply(self._plot.pen(self._json()))

    @octoprint.plugin.BlueprintPlugin.route("/plot/pen/new", methods=["POST"])
    def plot_pen_new(self):
        self._need(Permissions.SETTINGS)
        return self._reply(self._plot.new_pen())

    # --- pen studio: PenGPT weights (spec 2026-12-06-pen-studio §1) ---------------------------------------------------
    @octoprint.plugin.BlueprintPlugin.route("/pengpt/status", methods=["GET"])
    def pengpt_status(self):
        self._need(Permissions.CONTROL)
        return flask.jsonify(self._pengpt.status())

    @octoprint.plugin.BlueprintPlugin.route("/pengpt/download", methods=["POST"])
    def pengpt_download(self):
        self._need(Permissions.CONTROL)
        return flask.jsonify(self._pengpt.start_download())

    @octoprint.plugin.BlueprintPlugin.route("/pengpt/pengpt.npz", methods=["GET"])
    def pengpt_file(self):
        self._need(Permissions.CONTROL)
        path = self._pengpt.path()
        if not path:
            return self._reply((404, {"error": "The pen models aren't on the printer yet. Get them in the studio first."}))
        size = os.path.getsize(path)
        code, start, end = pengpt_store.parse_range(flask.request.headers.get("Range"), size)
        if code == 416:
            resp = flask.make_response("", 416)
            resp.headers["Content-Range"] = "bytes */%d" % size
            return resp

        def body():
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(262144, left))
                    if not chunk:
                        break
                    left -= len(chunk)
                    yield chunk
        resp = flask.Response(body(), status=code, mimetype="application/octet-stream", direct_passthrough=True)
        resp.headers["Content-Length"] = str(end - start + 1)
        resp.headers["Accept-Ranges"] = "bytes"
        resp.headers["Cache-Control"] = "max-age=31536000, immutable"
        if code == 206:
            resp.headers["Content-Range"] = "bytes %d-%d/%d" % (start, end, size)
        return resp

    def plot_body_sizes(self, current_max_body_sizes, *args, **kwargs):
        """OctoPrint caps request bodies at 100 KB; uploads, G-code and pictures need more."""
        mb = 1024 * 1024
        return [("POST", r"/plot/upload", plot_api.UPLOAD_MAX + 2 * mb),
                ("POST", r"/plot/designs/[^/]+/revisions/[^/]+/gcode", plot_api.GCODE_MAX * 2 + 4 * mb),
                ("POST", r"/plot/designs/[^/]+/revisions/[^/]+/preview", 4 * mb),
                ("POST", r"/plot/designs/[^/]+/history", 4 * mb),
                ("POST", r"/pen/hands/fit", pen_hands.MAX_PHOTO + 2 * mb)]     # a photo of the hand template sheet

    @octoprint.plugin.BlueprintPlugin.route("/config/<name>/history", methods=["GET"])
    def config_history(self, name):
        if not _config_path(name):
            flask.abort(404)
        return flask.jsonify({"versions": [{k: v[k] for k in ("id", "time", "source")} for v in _history(name)]})

    @octoprint.plugin.BlueprintPlugin.route("/config/<name>/history/<vid>", methods=["GET"])
    def config_version(self, name, vid):
        for v in _history(name):
            if v["id"] == vid:
                with open(v["path"], encoding="utf-8") as f:
                    return flask.jsonify({"id": vid, "content": f.read()})
        flask.abort(404)

    @octoprint.plugin.BlueprintPlugin.route("/temps", methods=["GET"])
    def temps_get(self):
        """Temperature history: ?range=10m|1h|print (spec: 2026-10-23-printing-hero-design)."""
        if not Permissions.STATUS.can():
            flask.abort(403)
        rng = flask.request.args.get("range", "10m")
        try:
            cols = self._temps.series(rng)
        except KeyError:
            return flask.make_response(flask.jsonify({"error": "range must be 10m, 1h or print"}), 400)
        return flask.jsonify({"range": rng, "interval": temp_history.INTERVAL, "printing": self._temps.printing, "series": cols})

    @octoprint.plugin.BlueprintPlugin.route("/layers", methods=["GET"])
    def file_layers(self):
        """Layer count and heights of an uploaded G-code file, and whether it carries layer tracking."""
        rel = flask.request.args.get("path", "")
        base = os.path.realpath(UPLOADS_DIR)
        path = os.path.realpath(os.path.join(base, rel))
        if not rel or not path.startswith(base + os.sep) or not os.path.isfile(path):
            flask.abort(404)
        key = (path, os.path.getmtime(path))
        if key not in _LAYER_CACHE:
            _LAYER_CACHE.clear()
            _LAYER_CACHE[key] = _scan_layers(path)
        return flask.jsonify(_LAYER_CACHE[key])

    # --- ui -----------------------------------------------------------------
    # --- webcam proxy ------------------------------------------------------------
    def http_routes(self, server_routes, *args, **kwargs):
        """/plugin/kobra_ui/stream: the MJPEG stream served from OctoPrint's own address.

        Browsers then read the camera same-origin: no cross-origin request to another port, no separate
        connection pool for :8080, and it also works through the Tailscale https name."""
        from octoprint.server import app
        from octoprint.server.util.flask import permission_validator
        from octoprint.server.util.tornado import access_validation_factory
        access = access_validation_factory(app, permission_validator, Permissions.WEBCAM)
        return [(r"/stream", _StreamProxy, {"access_validation": access, "source": self._stream_source, "logger": self._logger}),
                (r"/snapshot", _SnapshotProxy, {"access_validation": access, "source": self._snapshot_source, "logger": self._logger})]

    def _stream_source(self):
        return self._camera_url("stream", "http://127.0.0.1:8080/?action=stream")

    def _snapshot_source(self):
        return self._camera_url("snapshot", "http://127.0.0.1:8080/?action=snapshot")

    def _camera_url(self, key, fallback):
        """The configured camera URL, pointed at 127.0.0.1 when the camera runs on this machine."""
        from urllib.parse import urlsplit, urlunsplit
        from octoprint.settings import settings
        url = settings().get(["plugins", "classicwebcam", key]) or fallback
        parts = urlsplit(url)
        local = {"localhost", "127.0.0.1", socket.gethostname().lower()}
        host = (parts.hostname or "").lower()
        if not parts.scheme or host in local or host.split(".")[0] in local:
            netloc = "127.0.0.1" + (":%d" % parts.port if parts.port else "")
            url = urlunsplit(("http", netloc, parts.path or "/", parts.query, ""))
        return url

    def is_template_autoescaped(self):
        return True

    def get_assets(self):
        return {"js": ["js/kobra_deck.js", "js/kobra_tune.js", "js/kobra_wizards.js", "js/plot/gerber.js",
                       "js/plot/paths.js", "js/plot/gcode.js", "js/plot/art.js", "js/plot/art_build.js", "js/kobra_plot.js",
                       "js/kobra_plot_bench.js", "js/kobra_plot_draw.js", "js/pen/engine.js", "js/pen/pdftext.js", "js/pen/layout.js",
                       "js/pen/svg.js", "js/pen/template.js", "js/kobra_pen_studio.js", "vendor/qrcode.js", "js/kobra_rules.js", "js/kobra_hero.js", "js/kobra_objects.js", "js/kobra_ui.js"], "css": ["css/kobra_ui.css"]}

    def get_template_vars(self):
        # plugin_kobra_ui_version in the template: cache-buster for files the page loads itself (vendor/plotlibs.js)
        return {"version": self._plugin_version}

    def get_template_configs(self):
        return [{"type": "generic", "template": "kobra_ui_app.jinja2", "custom_bindings": True}]


WIZARD_ELSEWHERE = ("A calibration is open on another screen. Finish or cancel it there; "
                    "one left open on a closed screen lapses within 10 minutes.")


def _klippy_started():
    """Wall-clock time of Klipper's last start, from the 'Start printer at … (<epoch> …)' log line."""
    try:
        with open(KLIPPY_LOG, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 2 * 1024 * 1024))
            tail = f.read().decode("utf-8", "replace")
        hits = re.findall(r"^Start printer at .*?\((\d+(?:\.\d+)?) ", tail, flags=re.M)
        return float(hits[-1]) if hits else None
    except OSError:
        return None


def _scan_layers(path):
    """Orca/Prusa style: ';LAYER_CHANGE' then ';Z:<height>'. Falls back to the header's layer count."""
    zs, tracking, pending, total_hint = [], False, False, None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            c = line[:1]
            if c == ";":
                if line.startswith(";LAYER_CHANGE"):
                    pending = True
                elif pending and line.startswith(";Z:"):
                    try:
                        zs.append(round(float(line[3:].strip()), 3))
                    except ValueError:
                        pass
                    pending = False
                elif line.startswith("; total layers count") and total_hint is None:
                    try:
                        total_hint = int(line.split("=", 1)[1])
                    except (IndexError, ValueError):
                        pass
            elif c == "S" and line.startswith("SET_PRINT_STATS_INFO CURRENT_LAYER"):
                tracking = True
    return {"total": len(zs) or (total_hint or 0), "z": zs, "tracking": tracking}


def _config_path(name):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+\.(cfg|conf)", name or ""):
        return None
    return os.path.join(CONFIG_DIR, name)


def _save_config_block(text):
    m = re.search(r"^#\*# <-+ SAVE_CONFIG -+>.*$", text, flags=re.S | re.M)
    return m.group(0).rstrip("\n") + "\n" if m else ""


def _list_configs():
    out = []
    for n in sorted(os.listdir(CONFIG_DIR)):
        p = os.path.join(CONFIG_DIR, n)
        if os.path.isfile(p) and re.fullmatch(r"[A-Za-z0-9_.-]+\.(cfg|conf)", n) and not re.fullmatch(r"printer-\d{8}_\d{6}\.cfg", n):
            item = {"name": n, "size": os.path.getsize(p), "mtime": os.path.getmtime(p)}
            if n == "macros.cfg":
                with open(p, encoding="utf-8") as f:
                    item["macros"] = len(re.findall(r"^\[gcode_macro ", f.read(), flags=re.M))
            out.append(item)
    archive = os.path.join(CONFIG_DIR, "archive")
    if os.path.isdir(archive):
        out.append({"name": "archive", "folder": True, "count": len(os.listdir(archive))})
    return out


def _history(name):
    versions = []
    hist = os.path.join(HISTORY_DIR, name)
    if os.path.isdir(hist):
        for f in os.listdir(hist):
            m = re.fullmatch(r"(\d{8}-\d{6})\.cfg", f)
            if m:
                ts = datetime.datetime.strptime(m.group(1), "%Y%m%d-%H%M%S").timestamp()
                versions.append({"id": "kui-" + m.group(1), "time": ts, "source": "Before an edit here", "path": os.path.join(hist, f)})
    if name == "printer.cfg":
        for d in (CONFIG_DIR, os.path.join(CONFIG_DIR, "archive")):
            if not os.path.isdir(d):
                continue
            for f in os.listdir(d):
                m = re.fullmatch(r"printer-(\d{8}_\d{6})\.cfg", f)
                if m:
                    ts = datetime.datetime.strptime(m.group(1), "%Y%m%d_%H%M%S").timestamp()
                    versions.append({"id": "kl-" + m.group(1), "time": ts, "source": "Before SAVE_CONFIG", "path": os.path.join(d, f)})
    versions.sort(key=lambda v: -v["time"])
    return versions


def _http_fetch(url, on_chunk):
    """pengpt_store's fetch: follows GitHub's redirect to its CDN, 1 MB reads, 60 s per read."""
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "kobra_ui"})
    with urllib.request.urlopen(req, timeout=60) as r:
        total = int(r.headers.get("Content-Length") or 0)
        while True:
            chunk = r.read(1048576)
            if not chunk:
                break
            on_chunk(chunk, total)


__plugin_name__ = "Kobra UI"
__plugin_version__ = "3.8.5"
__plugin_description__ = "Full-screen console for the Kobra 2 Neo on OctoPrint + Klipper"
__plugin_pythoncompat__ = ">=3.9,<4"
__plugin_implementation__ = KobraUiPlugin()
__plugin_hooks__ = {
    "octoprint.comm.protocol.scripts": __plugin_implementation__.on_script,
    "octoprint.comm.protocol.gcode.sent": __plugin_implementation__.on_gcode_sent,
    "octoprint.comm.protocol.gcode.received": __plugin_implementation__.on_gcode_received,
    "octoprint.server.http.routes": __plugin_implementation__.http_routes,
    "octoprint.server.http.bodysize": __plugin_implementation__.plot_body_sizes,
}
