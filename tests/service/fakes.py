"""Shared fakes and helpers for service tests."""

from __future__ import annotations

import json
import threading
import time
import urllib.parse
from typing import Any, Callable

from gnome_time_tracker.github import (
    AuthError,
    DeviceFlowError,
    GitHubError,
    HttpResponse,
)


class FakeTransport:
    """Route-based fake HTTP transport for GitHubClient tests."""

    def __init__(self) -> None:
        self.routes: list[tuple[str, Callable[[str], bool], Callable[..., tuple[int, Any]]]] = []
        self.calls: list[dict[str, Any]] = []

    def add(self, method: str, matcher: str, response: Any) -> None:
        """Add a route. ``response`` is (status, payload), bytes, or a callable."""
        m = method.upper()

        def predicate(url: str) -> bool:
            return matcher in url

        if callable(response):
            handler = response
        else:
            def handler(_method, _url, _headers, _data, _response=response):
                if isinstance(_response, tuple):
                    return _response
                if isinstance(_response, (bytes, str)):
                    return 200, _response
                return 200, _response
        self.routes.append((m, predicate, handler))

    def add_exact(self, method: str, url: str, response: Any) -> None:
        m = method.upper()

        def predicate(candidate: str) -> bool:
            return candidate == url

        if callable(response):
            handler = response
        else:
            def handler(_method, _url, _headers, _data, _response=response):
                if isinstance(_response, tuple):
                    return _response
                if isinstance(_response, (bytes, str)):
                    return 200, _response
                return 200, _response
        self.routes.append((m, predicate, handler))

    def request(self, method: str, url: str, *, headers=None, data=None, timeout=20.0) -> HttpResponse:
        headers = dict(headers or {})
        self.calls.append({"method": method, "url": url, "headers": headers, "data": data})
        for route_method, predicate, handler in self.routes:
            if route_method == method.upper() and predicate(url):
                result = handler(method, url, headers, data)
                if isinstance(result, HttpResponse):
                    return result
                status, payload = result
                if isinstance(payload, bytes):
                    body = payload
                elif isinstance(payload, str):
                    body = payload.encode("utf-8")
                else:
                    body = json.dumps(payload).encode("utf-8")
                return HttpResponse(status=status, headers={}, body=body)
        return HttpResponse(status=404, headers={}, body=b'{"message":"Not Found"}')


def form_data(data: bytes | None) -> dict[str, str]:
    if not data:
        return {}
    parsed = urllib.parse.parse_qs(data.decode("utf-8"))
    return {key: values[-1] for key, values in parsed.items()}


def wait_until(predicate: Callable[[], bool], timeout: float = 5.0, interval: float = 0.02) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


class FakeCloudClient:
    """In-memory stand-in for GitHubClient used by CloudSync tests."""

    def __init__(self, token_store: Any) -> None:
        self.token_store = token_store
        self.tokens: dict[str, Any] | None = None
        self.lock = threading.RLock()
        self.flow_interval = 0.05
        self.device_flow_requests: list[str] = []
        self.poll_results: list[Any] = []
        self.poll_calls = 0
        self.user_login = "octocat"
        self.create_result: dict[str, Any] | None = {
            "owner": "octocat",
            "name": "gnome-time-tracker-data",
            "full_name": "octocat/gnome-time-tracker-data",
            "branch": "main",
        }
        self.create_error: Exception | None = None
        self.remote_docs: list[dict[str, Any]] = []
        self.pushed: list[dict[str, Any]] = []
        self.push_error: Exception | None = None
        self.pull_error: Exception | None = None
        self.pull_count = 0
        self.create_calls: list[tuple[str, str, str]] = []
        self.clear_error: Exception | None = None

    # token handling
    def load_tokens(self):
        with self.lock:
            loaded = self.token_store.load()
            self.tokens = dict(loaded) if loaded else None
            return dict(self.tokens) if self.tokens else None

    def credentials_usable(self) -> bool:
        return bool(self.tokens and self.tokens.get("access_token"))

    def set_tokens(self, tokens):
        self.tokens = dict(tokens) if tokens else None

    def clear_tokens(self):
        with self.lock:
            if self.clear_error:
                raise self.clear_error
            self.tokens = None
            self.token_store.clear()

    # device flow
    def start_device_flow(self, client_id: str):
        with self.lock:
            self.device_flow_requests.append(client_id)
        return {
            "device_code": "device-code-1",
            "user_code": "ABCD-1234",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": self.flow_interval,
        }

    def poll_device_flow(self, client_id: str, device_code: str):
        with self.lock:
            self.poll_calls += 1
            result = self.poll_results.pop(0) if self.poll_results else None
        if result is None:
            raise DeviceFlowError("authorization_pending", "Waiting for approval.")
        if isinstance(result, Exception):
            raise result
        self.tokens = dict(result)
        self.token_store.save(self.tokens)
        return dict(self.tokens)

    def get_user(self, client_id: str):
        return {"login": self.user_login}

    def create_or_connect_repo(self, client_id: str, login: str, repo_name: str):
        with self.lock:
            self.create_calls.append((client_id, login, repo_name))
            if self.create_error:
                raise self.create_error
            assert self.create_result is not None
            result = dict(self.create_result)
        result["name"] = repo_name
        result["full_name"] = f"{result['owner']}/{repo_name}"
        return result

    def pull_remote_docs(self, client_id: str, repo: dict[str, Any], skip_device_id: str):
        with self.lock:
            self.pull_count += 1
            if self.pull_error:
                raise self.pull_error
            return [json.loads(json.dumps(doc)) for doc in self.remote_docs]

    def push_backup(self, client_id: str, repo: dict[str, Any], device_id: str, doc: dict[str, Any]):
        with self.lock:
            if self.push_error:
                raise self.push_error
            stored = json.loads(json.dumps(doc))
            self.pushed.append(stored)
            return {"commit": {"sha": "fake"}}
