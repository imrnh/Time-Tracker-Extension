"""Background cloud worker: GitHub sign-in, repo setup, backup pull/merge/push."""

from __future__ import annotations

import copy
import logging
import re
import threading
import time
from collections import deque
from typing import Any, Callable

from .constants import DEFAULT_VERIFICATION_URI
from .github import (
    AuthError,
    DeviceFlowError,
    GitHubClient,
    GitHubError,
)
from .store import Store

log = logging.getLogger(__name__)

BACKOFF_INITIAL = 15.0
BACKOFF_MAX = 300.0
WORKER_POLL_SECONDS = 0.1
REPO_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")


class CloudSync:
    """Single worker thread for all GitHub network operations."""

    def __init__(
        self,
        store: Store,
        client: GitHubClient,
        *,
        notify_callback: Callable[[], None] | None = None,
        default_client_id: str = "",
    ) -> None:
        self.store = store
        self.client = client
        self._notify = notify_callback or (lambda: None)
        self._default_client_id = default_client_id or ""
        self._cond = threading.Condition(threading.RLock())
        self._actions: deque[tuple[Any, ...]] = deque()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

        self._connected = False
        self._login_status = "idle"
        self._login_error = ""
        self._user_code = ""
        self._verification_uri = DEFAULT_VERIFICATION_URI
        self._login_generation = 0
        self._device_code = ""
        self._flow_client_id = ""
        self._poll_interval = 5.0
        self._next_poll = 0.0
        self._flow_expires = 0.0

        self._repo_setup_status = "idle"
        self._repo_setup_error = ""
        self._syncing = False
        self._pull_needed = False
        self._retry_at = 0.0
        self._backoff = BACKOFF_INITIAL
        self._epoch = 0

        self._initialize_credentials()

    # ------------------------------------------------------------------ setup
    def _initialize_credentials(self) -> None:
        try:
            tokens = self.client.load_tokens()
        except AuthError as exc:
            self._connected = False
            self._login_status = "error"
            self._login_error = str(exc)
            tokens = None
        if tokens:
            if self.client.credentials_usable():
                self._connected = True
                self._login_status = "connected"
            else:
                self._connected = False
                self._login_status = "error"
                self._login_error = "GitHub sign-in has expired. Connect GitHub again."
        with self.store.lock:
            repo = self.store.state["github"].get("repo")
        if self._connected and repo:
            self._pull_needed = True

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._worker_loop,
            name="gnome-time-tracker-cloud",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        with self._cond:
            self._cond.notify_all()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=2.0)

    def wake(self) -> None:
        with self._cond:
            self._cond.notify_all()

    # ------------------------------------------------------------------ D-Bus-facing operations
    def start_login(self, client_id: str) -> dict[str, Any]:
        cid = client_id.strip() if isinstance(client_id, str) else ""
        if not cid:
            return {"ok": False, "error": "Enter the GitHub App Client ID first."}
        if len(cid) > 200:
            return {"ok": False, "error": "The GitHub App Client ID is not valid."}
        with self._cond:
            if self._connected:
                return {"ok": False, "error": "GitHub is already connected. Disconnect first to sign in again."}
        with self.store.lock:
            self.store.state["github"]["client_id"] = cid
            self.store.save()
        with self._cond:
            self._client_id_in_use = cid
            self._login_generation += 1
            gen = self._login_generation
            self._connected = False
            self._login_status = "starting"
            self._login_error = ""
            self._user_code = ""
            self._verification_uri = DEFAULT_VERIFICATION_URI
            self._device_code = ""
            self._flow_client_id = cid
            self._next_poll = 0.0
            self._flow_expires = 0.0
            self._actions.append(("login_start", cid, gen))
            self._cond.notify_all()
        return {"ok": True}

    def cancel_login(self) -> dict[str, Any]:
        with self._cond:
            self._login_generation += 1
            if self._connected:
                self._login_status = "connected"
            else:
                self._login_status = "idle"
            self._login_error = ""
            self._user_code = ""
            self._device_code = ""
            self._flow_client_id = ""
            self._next_poll = 0.0
            self._cond.notify_all()
        return {"ok": True}

    def create_or_connect_repo(self, repo_name: str) -> dict[str, Any]:
        name = repo_name.strip() if isinstance(repo_name, str) else ""
        if not name:
            return {"ok": False, "error": "Enter a repository name."}
        if len(name) > 100 or not REPO_NAME_RE.match(name) or name in (".", ".."):
            return {
                "ok": False,
                "error": "Repository names can use letters, numbers, dots, hyphens, and underscores.",
            }
        with self._cond:
            if not self._connected:
                return {"ok": False, "error": "Connect GitHub first."}
            if self._repo_setup_status == "working":
                return {"ok": False, "error": "A repository setup is already in progress."}
            self._repo_setup_status = "working"
            self._repo_setup_error = ""
            self._actions.append(("repo", name, self._epoch))
            self._cond.notify_all()
        return {"ok": True}

    def sync_now(self) -> dict[str, Any]:
        with self.store.lock:
            repo = self.store.state["github"].get("repo")
        with self._cond:
            if not self._connected or not repo:
                return {"ok": False, "error": "Connect GitHub and a backup repository first."}
            self._pull_needed = True
            self._retry_at = 0.0
            self._backoff = BACKOFF_INITIAL
            self._cond.notify_all()
        return {"ok": True}

    def disconnect(self) -> dict[str, Any]:
        with self._cond:
            self._epoch += 1
            self._login_generation += 1
            self._actions.clear()
        try:
            self.client.clear_tokens()
        except AuthError as exc:
            return {"ok": False, "error": str(exc)}
        with self._cond:
            self._connected = False
            self._login_status = "idle"
            self._login_error = ""
            self._user_code = ""
            self._device_code = ""
            self._flow_client_id = ""
            self._next_poll = 0.0
            self._repo_setup_status = "idle"
            self._repo_setup_error = ""
            self._pull_needed = False
            self._retry_at = 0.0
            self._backoff = BACKOFF_INITIAL
            self._cond.notify_all()
        with self.store.lock:
            self.store.state["github"]["login"] = ""
            self.store.state["github"]["repo"] = None
            self.store.state["last_sync_error"] = ""
            self.store.save()
        return {"ok": True}

    # ------------------------------------------------------------------ snapshot helpers
    def github_snapshot(self) -> dict[str, Any]:
        with self.store.lock:
            gh = self.store.state["github"]
            client_id = gh.get("client_id") or ""
            login = gh.get("login") or ""
            repo = copy.deepcopy(gh.get("repo"))
        with self._cond:
            connected = bool(self._connected)
            return {
                "connected": connected,
                "login": login,
                "login_status": self._login_status if not connected else "connected",
                "user_code": self._user_code,
                "verification_uri": self._verification_uri,
                "login_error": self._login_error,
                "repo": repo,
                "repo_setup_status": self._repo_setup_status,
                "repo_setup_error": self._repo_setup_error,
                "client_id": client_id,
                "default_client_id": self._default_client_id,
            }

    def sync_flags(self) -> dict[str, bool]:
        with self._cond:
            return {"syncing": self._syncing, "pull_needed": self._pull_needed}

    # ------------------------------------------------------------------ worker loop
    def _next_job(self) -> tuple[Any, ...] | None:
        now = time.time()
        with self._cond:
            if self._actions:
                return self._actions.popleft()
            if self._login_status == "awaiting" and self._device_code and now >= self._next_poll:
                return (
                    "login_poll",
                    self._login_generation,
                    self._device_code,
                    self._flow_client_id,
                )

        with self.store.lock:
            gh = self.store.state["github"]
            repo = copy.deepcopy(gh.get("repo"))
            pending = bool(self.store.state.get("sync_pending"))
        with self._cond:
            connected = self._connected
            syncing = self._syncing
            pull_needed = self._pull_needed
            retry_at = self._retry_at
            epoch = self._epoch
        if (
            connected
            and repo
            and not syncing
            and (pending or pull_needed)
            and time.time() >= retry_at
        ):
            return ("sync", epoch)
        return None

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            job = self._next_job()
            if job is None:
                with self._cond:
                    if self._stop_event.is_set():
                        break
                    self._cond.wait(timeout=WORKER_POLL_SECONDS)
                continue
            try:
                kind = job[0]
                if kind == "login_start":
                    self._worker_login_start(job[1], job[2])
                elif kind == "login_poll":
                    self._worker_login_poll(job[1], job[2], job[3])
                elif kind == "repo":
                    self._worker_repo(job[1], job[2])
                elif kind == "sync":
                    self._worker_sync(job[1])
            except Exception:  # pragma: no cover - last resort safety net
                log.exception("Unexpected cloud worker error")

    def _notify_change(self) -> None:
        try:
            self._notify()
        except Exception:  # pragma: no cover - UI callback must not kill worker
            log.exception("Cloud change callback failed")

    # ------------------------------------------------------------------ login
    def _worker_login_start(self, client_id: str, generation: int) -> None:
        try:
            flow = self.client.start_device_flow(client_id)
        except Exception as exc:
            with self._cond:
                if generation == self._login_generation and self._login_status == "starting":
                    self._login_status = "error"
                    self._login_error = str(exc) or "Could not start GitHub sign-in."
                    self._connected = False
            self._notify_change()
            return
        now = time.time()
        with self._cond:
            if generation != self._login_generation or self._login_status != "starting":
                return
            self._device_code = flow["device_code"]
            self._user_code = flow["user_code"]
            self._verification_uri = flow["verification_uri"]
            self._poll_interval = float(flow["interval"])
            self._next_poll = now + self._poll_interval
            self._flow_expires = now + float(flow["expires_in"])
            self._flow_client_id = client_id
            self._login_status = "awaiting"
            self._login_error = ""
        self._notify_change()

    def _worker_login_poll(self, generation: int, device_code: str, client_id: str) -> None:
        with self._cond:
            if generation != self._login_generation or self._login_status != "awaiting":
                return
            interval = self._poll_interval
        now = time.time()
        with self._cond:
            if now > self._flow_expires:
                self._fail_login_locked(generation, "The sign-in code expired. Start again.")
                expired = True
            else:
                expired = False
        if expired:
            self._notify_change()
            return

        try:
            self.client.poll_device_flow(client_id, device_code)
        except DeviceFlowError as exc:
            with self._cond:
                if generation != self._login_generation or self._login_status != "awaiting":
                    return
                if exc.code == "authorization_pending":
                    self._next_poll = time.time() + interval
                    return
                if exc.code == "slow_down":
                    self._poll_interval = interval + 5.0
                    self._next_poll = time.time() + self._poll_interval
                    return
                self._fail_login_locked(generation, str(exc))
            self._notify_change()
            return
        except AuthError as exc:
            # Token could not be stored (for example keyring failure).
            with self._cond:
                self._fail_login_locked(generation, str(exc))
            self._notify_change()
            return
        except Exception as exc:
            # Transient network failure during polling: retry until the code expires.
            with self._cond:
                if generation != self._login_generation or self._login_status != "awaiting":
                    return
                if time.time() > self._flow_expires:
                    self._fail_login_locked(generation, str(exc) or "GitHub sign-in failed.")
                    failed = True
                else:
                    self._next_poll = time.time() + max(interval, 5.0)
                    failed = False
            if failed:
                self._notify_change()
            return

        # Poll succeeded and tokens were stored by the client.
        try:
            user = self.client.get_user(client_id)
            login = str(user.get("login") or "")
            if not login:
                raise GitHubError("GitHub returned an empty user name.")
        except Exception as exc:
            try:
                self.client.clear_tokens()
            except Exception:
                pass
            with self._cond:
                self._fail_login_locked(generation, str(exc) or "Could not load the GitHub profile.")
            self._notify_change()
            return

        with self._cond:
            still_current = generation == self._login_generation and self._login_status == "awaiting"
        if not still_current:
            # Cancelled while the token request was in flight.
            try:
                self.client.clear_tokens()
            except Exception:
                pass
            return

        with self.store.lock:
            self.store.state["github"]["login"] = login
            self.store.save()
            repo = self.store.state["github"].get("repo")
        with self._cond:
            self._connected = True
            self._login_status = "connected"
            self._login_error = ""
            self._user_code = ""
            self._device_code = ""
            self._flow_client_id = ""
            self._next_poll = 0.0
            self._retry_at = 0.0
            self._backoff = BACKOFF_INITIAL
            if repo:
                self._pull_needed = True
            self._cond.notify_all()
        self._notify_change()

    def _fail_login_locked(self, generation: int, message: str) -> None:
        if generation != self._login_generation:
            return
        self._connected = False
        self._login_status = "error"
        self._login_error = message
        self._user_code = ""
        self._device_code = ""
        self._flow_client_id = ""
        self._next_poll = 0.0

    # ------------------------------------------------------------------ repository setup
    def _worker_repo(self, repo_name: str, epoch: int) -> None:
        with self._cond:
            if epoch != self._epoch:
                return
            connected = self._connected
        if not connected:
            with self._cond:
                if epoch == self._epoch:
                    self._repo_setup_status = "error"
                    self._repo_setup_error = "Connect GitHub first."
            self._notify_change()
            return
        with self.store.lock:
            client_id = self.store.state["github"].get("client_id") or ""
            login = self.store.state["github"].get("login") or ""
        try:
            if not login:
                login = str(self.client.get_user(client_id).get("login") or "")
                if not login:
                    raise GitHubError("GitHub returned an empty user name.")
                with self.store.lock:
                    self.store.state["github"]["login"] = login
                    self.store.save()
            repo = self.client.create_or_connect_repo(client_id, login, repo_name)
            stored_repo = {
                "owner": repo["owner"],
                "name": repo["name"],
                "full_name": repo["full_name"],
                "branch": repo.get("branch") or "main",
            }
        except AuthError as exc:
            message = str(exc) or "GitHub sign-in failed."
            with self._cond:
                if epoch == self._epoch:
                    self._connected = False
                    self._login_status = "error"
                    self._login_error = message
                    self._repo_setup_status = "error"
                    self._repo_setup_error = message
            self._notify_change()
            return
        except Exception as exc:
            with self._cond:
                if epoch == self._epoch:
                    self._repo_setup_status = "error"
                    self._repo_setup_error = str(exc) or "Could not set up the backup repository."
            self._notify_change()
            return

        with self._cond:
            if epoch != self._epoch:
                return
        with self.store.lock:
            self.store.set_repo(stored_repo)
        with self._cond:
            self._repo_setup_status = "idle"
            self._repo_setup_error = ""
            self._pull_needed = True
            self._retry_at = 0.0
            self._backoff = BACKOFF_INITIAL
            self._cond.notify_all()
        self._notify_change()

    # ------------------------------------------------------------------ backup sync
    def _worker_sync(self, epoch: int) -> None:
        with self._cond:
            if self._syncing or epoch != self._epoch:
                return
            if not self._connected:
                return
            self._syncing = True

        job_error: Exception | None = None
        auth_error: AuthError | None = None
        try:
            with self.store.lock:
                gh = self.store.state["github"]
                client_id = gh.get("client_id") or ""
                repo = copy.deepcopy(gh.get("repo"))
                device_id = self.store.state["device_id"]
            if not repo:
                return
            if not client_id:
                raise AuthError("GitHub App Client ID is missing. Connect GitHub again.")

            docs = self.client.pull_remote_docs(client_id, repo, device_id)

            with self._cond:
                if epoch != self._epoch:
                    return
            with self.store.lock:
                merged = self.store.merge_backup_docs(docs)
                pending = bool(self.store.state.get("sync_pending"))
                if merged:
                    log.info("Merged changes from other devices (%d document(s)).", len(docs))
                if pending:
                    doc = self.store.export_backup()
                    pushed_version = self.store.data_version
                else:
                    doc = None
                    pushed_version = None

            pushed = False
            if doc is not None:
                self.client.push_backup(client_id, repo, device_id, doc)
                pushed = True

            now = time.time()
            with self._cond:
                if epoch != self._epoch:
                    return
            with self.store.lock:
                self.store.mark_sync_success(pushed_version, pushed=pushed, now=now)

            with self._cond:
                if epoch == self._epoch:
                    self._pull_needed = False
                    self._retry_at = 0.0
                    self._backoff = BACKOFF_INITIAL
                    self._cond.notify_all()
        except AuthError as exc:
            auth_error = exc
        except Exception as exc:
            job_error = exc
        finally:
            with self._cond:
                self._syncing = False
                if epoch == self._epoch:
                    if auth_error is not None:
                        message = str(auth_error) or "GitHub sign-in failed."
                        self._connected = False
                        self._login_status = "error"
                        self._login_error = message
                        self._retry_at = 0.0
                    elif job_error is not None:
                        self._retry_at = time.time() + self._backoff
                        self._backoff = min(self._backoff * 2.0, BACKOFF_MAX)
                discard_tokens = epoch != self._epoch and self._login_status == "idle" and not self._connected
            if discard_tokens:
                # Disconnect raced with a refresh in this sync. Remove any
                # credentials the client may have written after disconnect.
                try:
                    self.client.clear_tokens()
                except Exception:
                    pass
            if auth_error is not None:
                message = str(auth_error) or "GitHub sign-in failed."
                with self.store.lock:
                    self.store.mark_sync_error(message)
            elif job_error is not None:
                message = str(job_error) or "Backup failed."
                log.warning("Backup sync failed: %s", message)
                with self.store.lock:
                    self.store.mark_sync_error(message)
            self._notify_change()
