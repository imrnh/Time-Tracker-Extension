from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

from gnome_time_tracker.constants import BUS_NAME, INTERFACE, OBJECT_PATH  # noqa: E402


def _session_bus_available() -> bool:
    try:
        Gio.bus_get_sync(Gio.BusType.SESSION, None)
        return True
    except Exception:
        return False


@unittest.skipUnless(_session_bus_available(), "No D-Bus session bus (run under dbus-run-session)")
class DbusIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(__file__).resolve().parents[2]
        code = (
            "import sys\n"
            "from gnome_time_tracker.service import TimeTrackerService\n"
            "from gnome_time_tracker.tokens import MemoryTokenStore\n"
            "service = TimeTrackerService(\n"
            "    sys.argv[1], token_store=MemoryTokenStore(), enable_extension=False, start_worker=False\n"
            ")\n"
            "sys.exit(service.run())\n"
        )
        env = os.environ.copy()
        env["PYTHONPATH"] = str(root / "service") + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
        )
        self.proc = subprocess.Popen(
            [sys.executable, "-c", code, self.tmp.name],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._stop_proc)
        self.conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.assertTrue(self._wait_for_name(timeout=6.0), "service did not acquire its bus name")

    def _stop_proc(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        try:
            self.proc.stdout.close()
            self.proc.stderr.close()
        except Exception:
            pass

    def _name_has_owner(self) -> bool:
        reply = self.conn.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            GLib.Variant("(s)", (BUS_NAME,)),
            None,
            Gio.DBusCallFlags.NONE,
            1000,
            None,
        )
        return bool(reply.unpack()[0])

    def _wait_for_name(self, timeout: float) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                return False
            try:
                if self._name_has_owner():
                    return True
            except GLib.Error:
                pass
            time.sleep(0.05)
        return False

    def _call(self, method: str, signature: str | None = None, values: tuple = ()):
        params = GLib.Variant(signature, values) if signature else None
        reply = self.conn.call_sync(
            BUS_NAME,
            OBJECT_PATH,
            INTERFACE,
            method,
            params,
            None,
            Gio.DBusCallFlags.NONE,
            4000,
            None,
        )
        return json.loads(reply.unpack()[0])

    def _pump_for_signal(self, timeout: float = 2.0) -> bool:
        context = GLib.MainContext.default()
        deadline = time.time() + timeout
        while time.time() < deadline:
            while context.iteration(False):
                pass
            if self._signals:
                return True
            time.sleep(0.01)
        return bool(self._signals)

    def test_methods_signals_and_errors_over_session_bus(self):
        self._signals: list[str] = []
        sub_id = self.conn.signal_subscribe(
            BUS_NAME,
            INTERFACE,
            "StateChanged",
            OBJECT_PATH,
            None,
            Gio.DBusSignalFlags.NONE,
            lambda *args: self._signals.append("changed"),
        )
        self.addCleanup(self.conn.signal_unsubscribe, sub_id)

        snap = self._call("GetSnapshot")
        self.assertEqual(snap["version"], 1)
        self.assertEqual(snap["sync"]["label"], "Not connected")
        self.assertEqual(snap["projects"], [])

        result = self._call("AddProject", "(s)", ("Bus Project",))
        self.assertTrue(result["ok"])
        self.assertEqual(result["snapshot"]["projects"][0]["name"], "Bus Project")
        self.assertTrue(self._pump_for_signal(), "StateChanged signal was not received")

        project_id = result["snapshot"]["projects"][0]["id"]
        result = self._call("AddTaskType", "(ss)", (project_id, "Bus Type"))
        self.assertTrue(result["ok"])
        task_type_id = result["snapshot"]["projects"][0]["task_types"][0]["id"]

        result = self._call("StartTimer", "(sssd)", ("Bus Task", project_id, task_type_id, 0.0))
        self.assertTrue(result["ok"])
        self.assertEqual(result["snapshot"]["active"]["task_name"], "Bus Task")
        result = self._call("StopTimer")
        self.assertTrue(result["ok"])
        self.assertIsNone(result["snapshot"]["active"])

        entries = self._call("GetEntries", "(s)", (project_id,))
        self.assertTrue(entries["ok"])
        self.assertEqual(len(entries["entries"]), 1)
        self.assertEqual(entries["entries"][0]["task_name"], "Bus Task")

        report = self._call("GetDashboard", "(si)", ("day", 0))
        self.assertTrue(report["ok"])
        self.assertEqual(report["report"]["total_seconds"], 1)

        # Validation errors come back as JSON, not D-Bus failures.
        duplicate = self._call("AddProject", "(s)", ("bus project",))
        self.assertFalse(duplicate["ok"])
        self.assertIn("already exists", duplicate["error"])
        bad_period = self._call("GetDashboard", "(si)", ("nope", 0))
        self.assertFalse(bad_period["ok"])
        missing = self._call("GetEntries", "(s)", ("does-not-exist",))
        self.assertTrue(missing["ok"])
        self.assertEqual(missing["entries"], [])

        login = self._call("StartGitHubLogin", "(s)", ("client-id-xyz",))
        self.assertTrue(login["ok"])
        self.assertTrue(self._pump_for_signal())
        self.assertEqual(self._call("GetSnapshot")["github"]["client_id"], "client-id-xyz")

    def test_clean_sigterm_shutdown(self):
        self.assertEqual(self._call("GetSnapshot")["version"], 1)
        self.proc.terminate()
        returncode = self.proc.wait(timeout=5)
        self.assertEqual(returncode, 0, self.proc.stderr.read() if self.proc.stderr else "")


FAKE_SHELL_CODE = r"""
import gi
gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib

XML = '''<node><interface name="org.gnome.Shell.Extensions">
  <method name="EnableExtension">
    <arg type="s" direction="in"/>
    <arg type="b" direction="out"/>
  </method>
</interface></node>'''
info = Gio.DBusNodeInfo.new_for_xml(XML).lookup_interface("org.gnome.Shell.Extensions")
loop = GLib.MainLoop()

def on_call(conn, sender, path, iface, method, params, invocation):
    uuid = params.unpack()[0]
    print("ENABLED " + uuid, flush=True)
    invocation.return_value(GLib.Variant("(b)", (True,)))

conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
conn.register_object("/org/gnome/Shell/Extensions", info, on_call, None, None)
Gio.bus_own_name_on_connection(conn, "org.gnome.Shell.Extensions", Gio.BusNameOwnerFlags.NONE, None, None)
loop.run()
"""


@unittest.skipUnless(_session_bus_available(), "No D-Bus session bus (run under dbus-run-session)")
class ExtensionAutoEnableTests(unittest.TestCase):
    """Verify the one-time EnableExtension call against a fake GNOME Shell service."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(__file__).resolve().parents[2]
        self.procs = []
        self.fake = subprocess.Popen(
            [sys.executable, "-c", FAKE_SHELL_CODE],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.procs.append(self.fake)
        self.addCleanup(self._cleanup)

        self.conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        deadline = time.time() + 4.0
        while time.time() < deadline:
            reply = self.conn.call_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                "NameHasOwner", GLib.Variant("(s)", ("org.gnome.Shell.Extensions",)),
                None, Gio.DBusCallFlags.NONE, 1000, None,
            )
            if reply.unpack()[0]:
                break
            time.sleep(0.05)
        else:
            self.fail("fake GNOME Shell extension service did not own its bus name")

    def _cleanup(self):
        for proc in reversed(self.procs):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=4)
            for stream in (proc.stdout, proc.stderr):
                try:
                    stream.close()
                except Exception:
                    pass

    def _start_service(self):
        env = os.environ.copy()
        env["PYTHONPATH"] = str(self.root / "service") + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
        )
        code = (
            "import sys\n"
            "from gnome_time_tracker.service import TimeTrackerService\n"
            "from gnome_time_tracker.tokens import MemoryTokenStore\n"
            "service = TimeTrackerService(sys.argv[1], token_store=MemoryTokenStore())\n"
            "sys.exit(service.run())\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", code, self.tmp.name],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.procs.append(proc)
        return proc

    def _read_line(self, stream, timeout: float) -> str:
        ready, _, _ = select.select([stream], [], [], timeout)
        if not ready:
            return ""
        return stream.readline().strip()

    def _stop(self, proc):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=4)

    def _flag_set(self) -> bool:
        path = Path(self.tmp.name) / "data.json"
        try:
            with open(path, "r", encoding="utf-8") as handle:
                return bool(json.load(handle).get("extension_enabled_attempted"))
        except (OSError, ValueError):
            return False

    def test_enable_extension_once_and_remember(self):
        first = self._start_service()
        deadline = time.time() + 8.0
        while time.time() < deadline and not self._flag_set():
            if first.poll() is not None:
                self.fail(f"service exited early: {first.stderr.read()}")
            time.sleep(0.1)
        self.assertTrue(self._flag_set(), "extension enable flag was not stored")
        line = self._read_line(self.fake.stdout, 2.0)
        self.assertEqual(line, "ENABLED gnome-shell-time-tracker@local")
        self._stop(first)

        # A second start must not call EnableExtension again.
        second = self._start_service()
        time.sleep(3.2)
        self.assertIsNone(second.poll(), "service exited unexpectedly")
        self.assertEqual(self._read_line(self.fake.stdout, 0.3), "")
        self.assertTrue(self._flag_set())


if __name__ == "__main__":
    unittest.main()
