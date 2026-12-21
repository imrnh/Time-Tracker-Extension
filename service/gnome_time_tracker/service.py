"""D-Bus service wrapper for the GNOME Time Tracker."""

from __future__ import annotations

import json
import logging
import os
import signal
import threading
from typing import Any

import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

from .cloud import CloudSync
from .constants import (
    BUS_NAME,
    DATA_DIR_ENV,
    DEFAULT_GITHUB_CLIENT_ID_FILE,
    EXTENSION_UUID,
    GITHUB_CLIENT_ID_ENV,
    INTERFACE,
    OBJECT_PATH,
)
from .github import GitHubClient
from .store import Store, StoreError
from .tokens import default_token_store

log = logging.getLogger(__name__)

SHELL_EXT_BUS = "org.gnome.Shell.Extensions"
SHELL_EXT_PATH = "/org/gnome/Shell/Extensions"
SHELL_EXT_IFACE = "org.gnome.Shell.Extensions"
ENABLE_RETRY_SECONDS = 2
# Keep trying for two minutes: at login the service can start before
# GNOME Shell has finished loading its extension service.
ENABLE_MAX_ATTEMPTS = 60

INTROSPECTION_XML = f"""
<node>
  <interface name="{INTERFACE}">
    <method name="GetSnapshot">
      <arg type="s" direction="out"/>
    </method>
    <method name="GetEntries">
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="GetDashboard">
      <arg type="s" name="period" direction="in"/>
      <arg type="i" name="offset" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="StartTimer">
      <arg type="s" name="task_name" direction="in"/>
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" name="task_type_id" direction="in"/>
      <arg type="d" name="start_ts" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="StopTimer">
      <arg type="s" direction="out"/>
    </method>
    <method name="AddManualEntry">
      <arg type="s" name="task_name" direction="in"/>
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" name="task_type_id" direction="in"/>
      <arg type="d" name="start_ts" direction="in"/>
      <arg type="d" name="end_ts" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="UpdateEntry">
      <arg type="s" name="entry_id" direction="in"/>
      <arg type="s" name="task_name" direction="in"/>
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" name="task_type_id" direction="in"/>
      <arg type="d" name="start_ts" direction="in"/>
      <arg type="d" name="end_ts" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="DeleteEntry">
      <arg type="s" name="entry_id" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="AddProject">
      <arg type="s" name="name" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="RenameProject">
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" name="name" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="DeleteProject">
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="AddTaskType">
      <arg type="s" name="project_id" direction="in"/>
      <arg type="s" name="name" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="RenameTaskType">
      <arg type="s" name="task_type_id" direction="in"/>
      <arg type="s" name="name" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="DeleteTaskType">
      <arg type="s" name="task_type_id" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="StartGitHubLogin">
      <arg type="s" name="client_id" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="CancelGitHubLogin">
      <arg type="s" direction="out"/>
    </method>
    <method name="CreateOrConnectRepo">
      <arg type="s" name="repo_name" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="SyncNow">
      <arg type="s" direction="out"/>
    </method>
    <method name="DisconnectGitHub">
      <arg type="s" direction="out"/>
    </method>
    <signal name="StateChanged"/>
  </interface>
</node>
"""


def read_default_client_id() -> str:
    env_value = os.environ.get(GITHUB_CLIENT_ID_ENV, "").strip()
    if env_value:
        return env_value
    try:
        with open(DEFAULT_GITHUB_CLIENT_ID_FILE, "r", encoding="utf-8") as handle:
            first = handle.readline().strip()
            return first[:200]
    except OSError:
        return ""


def _loads_ok(result: dict[str, Any]) -> str:
    return json.dumps(result, ensure_ascii=False)


class TimeTrackerService:
    """Owns the store, cloud worker, snapshot building, and D-Bus dispatch."""

    def __init__(
        self,
        data_dir: str | None = None,
        *,
        tz=None,
        clock=None,
        token_store: Any | None = None,
        client: GitHubClient | None = None,
        enable_extension: bool = True,
        start_worker: bool = True,
        default_client_id: str | None = None,
    ) -> None:
        self.store = Store(data_dir, tz=tz, clock=clock)
        if client is None:
            store_for_tokens = token_store if token_store is not None else default_token_store()
            client = GitHubClient(token_store=store_for_tokens)
        self.default_client_id = (
            read_default_client_id() if default_client_id is None else default_client_id
        )
        self.cloud = CloudSync(
            self.store,
            client,
            notify_callback=self._schedule_emit,
            default_client_id=self.default_client_id,
        )
        self.enable_extension = enable_extension
        self._connection = None
        self._reg_id = 0
        self._owner_id = 0
        self._loop = None
        self._stopped = False
        self._emit_lock = threading.Lock()
        self._emit_scheduled = False
        self._ext_attempts = 0
        self._ext_timeout_id = 0
        self._ext_reply_pending = False
        if start_worker:
            self.cloud.start()

    # ------------------------------------------------------------------ snapshot
    def snapshot(self) -> dict[str, Any]:
        with self.store.lock:
            active = self.store.get_active()
            projects = self.store.active_projects_nested()
            pending = bool(self.store.state.get("sync_pending"))
            last_error = str(self.store.state.get("last_sync_error") or "")
        github = self.cloud.github_snapshot()
        flags = self.cloud.sync_flags()
        repo = github.get("repo")
        if not github.get("connected") or not repo:
            sync = {
                "state": "not_connected",
                "label": "Not connected",
                "detail": last_error,
            }
        elif pending or flags.get("syncing") or flags.get("pull_needed") or last_error:
            sync = {"state": "pending", "label": "Sync pending", "detail": last_error}
        else:
            sync = {"state": "synced", "label": "Synced", "detail": ""}
        return {
            "version": 1,
            "now": self.store.now(),
            "active": active,
            "projects": projects,
            "sync": sync,
            "github": github,
            "settings": {},
        }

    # ------------------------------------------------------------------ dispatch
    def dispatch(self, method: str, args: list[Any] | tuple[Any, ...]) -> str:
        args = list(args or [])
        try:
            if method == "GetSnapshot":
                return _loads_ok(self.snapshot())
            if method == "GetEntries":
                pid = args[0] if args and isinstance(args[0], str) else ""
                return _loads_ok({"ok": True, "entries": self.store.get_entries(pid)})
            if method == "GetDashboard":
                period = str(args[0])
                offset = int(args[1])
                report = self.store.compute_report(period, offset)
                return _loads_ok({"ok": True, "report": report})
            if method == "StartTimer":
                self.store.start_timer(args[0], args[1], args[2], args[3])
                return self._mutation_ok()
            if method == "StopTimer":
                self.store.stop_timer()
                return self._mutation_ok()
            if method == "AddManualEntry":
                self.store.add_manual_entry(args[0], args[1], args[2], args[3], args[4])
                return self._mutation_ok()
            if method == "UpdateEntry":
                self.store.update_entry(args[0], args[1], args[2], args[3], args[4], args[5])
                return self._mutation_ok()
            if method == "DeleteEntry":
                self.store.delete_entry(args[0])
                return self._mutation_ok()
            if method == "AddProject":
                self.store.add_project(args[0])
                return self._mutation_ok()
            if method == "RenameProject":
                self.store.rename_project(args[0], args[1])
                return self._mutation_ok()
            if method == "DeleteProject":
                self.store.delete_project(args[0])
                return self._mutation_ok()
            if method == "AddTaskType":
                self.store.add_task_type(args[0], args[1])
                return self._mutation_ok()
            if method == "RenameTaskType":
                self.store.rename_task_type(args[0], args[1])
                return self._mutation_ok()
            if method == "DeleteTaskType":
                self.store.delete_task_type(args[0])
                return self._mutation_ok()
            if method == "StartGitHubLogin":
                result = self.cloud.start_login(args[0])
                if result.get("ok"):
                    self._schedule_emit()
                return _loads_ok(result)
            if method == "CancelGitHubLogin":
                result = self.cloud.cancel_login()
                self._schedule_emit()
                return _loads_ok(result)
            if method == "CreateOrConnectRepo":
                result = self.cloud.create_or_connect_repo(args[0])
                if result.get("ok"):
                    self._schedule_emit()
                return _loads_ok(result)
            if method == "SyncNow":
                result = self.cloud.sync_now()
                if result.get("ok"):
                    self._schedule_emit()
                return _loads_ok(result)
            if method == "DisconnectGitHub":
                result = self.cloud.disconnect()
                if result.get("ok"):
                    self._schedule_emit()
                return _loads_ok(result)
            return _loads_ok({"ok": False, "error": f"Unknown method: {method}"})
        except StoreError as exc:
            return _loads_ok({"ok": False, "error": str(exc)})
        except (IndexError, TypeError, ValueError) as exc:
            log.info("Invalid arguments for %s: %s", method, exc)
            return _loads_ok({"ok": False, "error": f"Invalid arguments for {method}."})
        except Exception as exc:
            log.exception("Unhandled error in %s", method)
            return _loads_ok({"ok": False, "error": f"Could not complete {method}: {exc}"})

    def _mutation_ok(self) -> str:
        self.cloud.wake()
        self._schedule_emit()
        return _loads_ok({"ok": True, "snapshot": self.snapshot()})

    # ------------------------------------------------------------------ signals
    def _schedule_emit(self) -> None:
        with self._emit_lock:
            if self._emit_scheduled:
                return
            self._emit_scheduled = True
        try:
            GLib.idle_add(self._idle_emit)
        except Exception:  # pragma: no cover - GLib unavailable
            with self._emit_lock:
                self._emit_scheduled = False

    def _idle_emit(self) -> bool:
        with self._emit_lock:
            self._emit_scheduled = False
        connection = self._connection
        if connection is None or self._stopped:
            return False
        try:
            connection.emit_signal(None, OBJECT_PATH, INTERFACE, "StateChanged", None)
        except Exception:  # pragma: no cover - D-Bus connection closed
            log.debug("Could not emit StateChanged", exc_info=True)
        return False

    # ------------------------------------------------------------------ D-Bus plumbing
    def _on_method_call(
        self,
        connection,
        sender,
        object_path,
        interface_name,
        method_name,
        parameters,
        invocation,
    ) -> None:
        try:
            args = list(parameters.unpack()) if parameters is not None else []
        except Exception:
            args = []
        try:
            output = self.dispatch(method_name, args)
        except Exception as exc:  # pragma: no cover - dispatch catches everything
            log.exception("D-Bus dispatch failed")
            output = _loads_ok({"ok": False, "error": f"Internal error: {exc}"})
        try:
            invocation.return_value(GLib.Variant("(s)", (output,)))
        except Exception:  # pragma: no cover
            log.exception("Could not return D-Bus result")

    def _on_bus_acquired(self, connection, name: str) -> None:
        self._connection = connection
        try:
            node = Gio.DBusNodeInfo.new_for_xml(INTROSPECTION_XML)
            interface_info = node.lookup_interface(INTERFACE)
            self._reg_id = connection.register_object(
                OBJECT_PATH, interface_info, self._on_method_call, None, None
            )
        except Exception:
            log.exception("Could not register the D-Bus object")
            self._connection = None
            if self._loop:
                self._loop.quit()
            return
        self._start_extension_enable_attempts()

    def _on_name_acquired(self, connection, name: str) -> None:
        log.info("D-Bus name acquired: %s", name)

    def _on_name_lost(self, connection, name: str) -> None:
        if self._stopped:
            return
        log.warning("D-Bus name lost or unavailable: %s", name)
        if self._loop:
            self._loop.quit()

    def _start_extension_enable_attempts(self) -> None:
        if not self.enable_extension or self._stopped:
            return
        with self.store.lock:
            already = bool(self.store.state.get("extension_enabled_attempted"))
        if already:
            return
        self._ext_attempts = 0
        self._ext_timeout_id = GLib.timeout_add_seconds(
            ENABLE_RETRY_SECONDS, self._try_enable_extension
        )

    def _try_enable_extension(self) -> bool:
        self._ext_timeout_id = 0
        if self._stopped or self._connection is None:
            return False
        if self._ext_attempts >= ENABLE_MAX_ATTEMPTS:
            log.warning(
                "Could not enable GNOME Shell extension %s after %d attempts",
                EXTENSION_UUID,
                self._ext_attempts,
            )
            return False
        self._ext_attempts += 1
        self._ext_reply_pending = True
        try:
            self._connection.call(
                SHELL_EXT_BUS,
                SHELL_EXT_PATH,
                SHELL_EXT_IFACE,
                "EnableExtension",
                GLib.Variant("(s)", (EXTENSION_UUID,)),
                None,
                Gio.DBusCallFlags.NONE,
                2500,
                None,
                self._on_enable_extension_reply,
            )
        except Exception:
            self._ext_reply_pending = False
        if self._ext_attempts < ENABLE_MAX_ATTEMPTS:
            self._ext_timeout_id = GLib.timeout_add_seconds(
                ENABLE_RETRY_SECONDS, self._try_enable_extension
            )
        return False

    def _on_enable_extension_reply(self, connection, result) -> None:
        self._ext_reply_pending = False
        try:
            reply = connection.call_finish(result)
            ok = bool(reply.unpack()[0])
        except GLib.Error as exc:
            log.debug("EnableExtension attempt failed: %s", exc.message)
            return
        except Exception:
            log.debug("EnableExtension returned an unexpected reply", exc_info=True)
            return
        if ok and not self._stopped:
            with self.store.lock:
                if not self.store.state.get("extension_enabled_attempted"):
                    log.info("Enabled GNOME Shell extension %s", EXTENSION_UUID)
                    self.store.set_extension_enabled_attempted()
            self._ext_attempts = ENABLE_MAX_ATTEMPTS
            if self._ext_timeout_id:
                try:
                    GLib.source_remove(self._ext_timeout_id)
                except Exception:
                    pass
                self._ext_timeout_id = 0

    # ------------------------------------------------------------------ lifecycle
    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        if self._ext_timeout_id:
            try:
                GLib.source_remove(self._ext_timeout_id)
            except Exception:
                pass
            self._ext_timeout_id = 0
        self.cloud.stop()
        connection = self._connection
        if connection is not None and self._reg_id:
            try:
                connection.unregister_object(self._reg_id)
            except Exception:
                pass
            self._reg_id = 0
        self._connection = None
        if self._owner_id:
            try:
                Gio.bus_unown_name(self._owner_id)
            except Exception:
                pass
            self._owner_id = 0

    def run(self) -> int:
        """Own the bus name and run the GLib main loop until stopped."""
        loop = GLib.MainLoop()
        self._loop = loop

        def on_signal(*_args) -> bool:
            # GLib may call this callback with or without the signal number.
            if self._loop:
                self._loop.quit()
            self.stop()
            return False

        for sig in (signal.SIGINT, signal.SIGTERM):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, int(sig), on_signal)

        self._owner_id = Gio.bus_own_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            self._on_bus_acquired,
            self._on_name_acquired,
            self._on_name_lost,
        )
        try:
            loop.run()
        finally:
            self.stop()
            self._loop = None
        return 0

