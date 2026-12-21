"""GitHub App device-flow authentication and backup transport."""

from __future__ import annotations

import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

from .constants import (
    BACKUP_PATH_PREFIX,
    DEFAULT_VERIFICATION_URI,
    GITHUB_API_BASE,
    GITHUB_API_VERSION,
    GITHUB_OAUTH_BASE,
)
from .tokens import TokenStoreError


class GitHubError(RuntimeError):
    """Base error for GitHub operations."""


class GitHubApiError(GitHubError):
    def __init__(self, message: str, status: int | None = None, payload: Any = None):
        super().__init__(message)
        self.status = status
        self.payload = payload


class AuthError(GitHubError):
    """Sign-in is missing, expired, or was rejected."""


class DeviceFlowError(GitHubError):
    """An error payload from the OAuth device endpoints."""

    def __init__(self, code: str, description: str = ""):
        message = description or code
        super().__init__(message)
        self.code = code or "unknown_error"


@dataclass
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class UrllibTransport:
    """Small HTTP transport with no redirect surprises for API calls."""

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        data: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                body = response.read()
                return HttpResponse(
                    status=int(response.status),
                    headers={k.lower(): v for k, v in response.headers.items()},
                    body=body,
                )
        except urllib.error.HTTPError as exc:
            try:
                body = exc.read()
            except Exception:
                body = b""
            return HttpResponse(
                status=int(exc.code),
                headers={k.lower(): v for k, v in (exc.headers or {}).items()},
                body=body,
            )


def _parse_payload(body: bytes) -> Any:
    if not body:
        return None
    text = body.decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except ValueError:
        parsed = urllib.parse.parse_qs(text)
        if parsed:
            return {key: values[-1] for key, values in parsed.items()}
        return text


def _tokens_from_payload(payload: dict[str, Any], now: float, previous_refresh: str = "", previous_refresh_expires: float = 0.0) -> dict[str, Any]:
    access = payload.get("access_token")
    if not isinstance(access, str) or not access:
        raise GitHubError("GitHub did not return an access token.")
    refresh = payload.get("refresh_token")
    if not isinstance(refresh, str) or not refresh:
        refresh = previous_refresh
    expires_in = payload.get("expires_in")
    refresh_expires_in = payload.get("refresh_token_expires_in")

    access_expires = 0.0
    if expires_in not in (None, ""):
        try:
            access_expires = now + float(expires_in)
        except (TypeError, ValueError):
            access_expires = 0.0
    # A rotated refresh token has a new lifetime. If GitHub does not supply a
    # new expiry, do not inherit the old token's expiry prematurely.
    refresh_rotated = bool(refresh and previous_refresh and refresh != previous_refresh)
    refresh_expires = 0.0 if refresh_rotated else previous_refresh_expires
    if refresh_expires_in not in (None, ""):
        try:
            refresh_expires = now + float(refresh_expires_in)
        except (TypeError, ValueError):
            pass
    return {
        "access_token": access,
        "refresh_token": refresh,
        # The contract calls this field expires_at. Keep the old name as an
        # alias so credentials written by earlier versions remain readable.
        "expires_at": access_expires,
        "access_expires_at": access_expires,
        "refresh_expires_at": refresh_expires if refresh else 0.0,
    }


class GitHubClient:
    """Thin GitHub REST + OAuth client.

    Only the cloud worker thread should call network methods. Token refresh is
    done transparently by :meth:`ensure_access_token` and on a 401 response.
    """

    def __init__(
        self,
        token_store: Any,
        transport: Any | None = None,
        *,
        api_base: str = GITHUB_API_BASE,
        oauth_base: str = GITHUB_OAUTH_BASE,
        clock=time.time,
    ) -> None:
        self.token_store = token_store
        self.transport = transport or UrllibTransport()
        self.api_base = api_base.rstrip("/")
        self.oauth_base = oauth_base.rstrip("/")
        self.clock = clock
        self.tokens: dict[str, Any] | None = None
        self._client_id_in_use = ""

    # ------------------------------------------------------------------ tokens
    def load_tokens(self) -> dict[str, Any] | None:
        try:
            loaded = self.token_store.load()
        except TokenStoreError as exc:
            raise AuthError(str(exc)) from exc
        if isinstance(loaded, dict) and loaded.get("access_token"):
            self.tokens = dict(loaded)
        else:
            self.tokens = None
        return self.tokens

    def set_tokens(self, tokens: dict[str, Any] | None) -> None:
        self.tokens = dict(tokens) if tokens else None

    def clear_tokens(self) -> None:
        self.tokens = None
        try:
            self.token_store.clear()
        except TokenStoreError as exc:
            raise AuthError(str(exc)) from exc

    def _save_tokens(self, tokens: dict[str, Any]) -> None:
        self.tokens = dict(tokens)
        try:
            self.token_store.save(self.tokens)
        except TokenStoreError as exc:
            raise AuthError(str(exc)) from exc

    def _refresh_token_usable(self) -> bool:
        if not self.tokens or not self.tokens.get("refresh_token"):
            return False
        expires = float(self.tokens.get("refresh_expires_at") or 0.0)
        return expires <= 0.0 or self.clock() < expires

    def _access_expires_at(self) -> float:
        if not self.tokens:
            return 0.0
        value = self.tokens.get("expires_at")
        if value is None:
            value = self.tokens.get("access_expires_at")
        try:
            return float(value or 0.0)
        except (TypeError, ValueError):
            return 0.0

    def credentials_usable(self) -> bool:
        """True when an access token is valid now or can be refreshed."""
        if not self.tokens or not self.tokens.get("access_token"):
            return False
        access_expires = self._access_expires_at()
        if access_expires <= 0.0 or self.clock() < access_expires - 30.0:
            return True
        return self._refresh_token_usable()

    def ensure_access_token(self, client_id: str, *, force_refresh: bool = False) -> str:
        if not self.tokens or not self.tokens.get("access_token"):
            raise AuthError("Not signed in to GitHub.")
        access_expires = self._access_expires_at()
        needs_refresh = force_refresh or (
            access_expires > 0.0 and self.clock() >= access_expires - 60.0
        )
        if not needs_refresh:
            return str(self.tokens["access_token"])
        if not self._refresh_token_usable():
            raise AuthError("GitHub sign-in has expired. Connect GitHub again.")
        if not client_id:
            client_id = self._client_id_in_use
        if not client_id:
            raise AuthError("GitHub App Client ID is missing. Connect GitHub again.")
        self.refresh_tokens(client_id)
        return str(self.tokens["access_token"])

    # ------------------------------------------------------------------ OAuth helpers
    def _oauth_post(self, path: str, fields: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.oauth_base}{path}"
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "gnome-time-tracker/0.1",
        }
        data = urllib.parse.urlencode(fields).encode("utf-8")
        try:
            response = self.transport.request("POST", url, headers=headers, data=data, timeout=20.0)
        except (OSError, TimeoutError) as exc:
            raise GitHubError("Cannot reach GitHub. Check your internet connection.") from exc
        except Exception as exc:
            raise GitHubError(f"Cannot reach GitHub: {exc}") from exc
        payload = _parse_payload(response.body)
        if response.status >= 400:
            if isinstance(payload, dict):
                desc = payload.get("error_description") or payload.get("error") or payload.get("message")
            else:
                desc = None
            raise GitHubError(desc or f"GitHub returned HTTP {response.status}.")
        if not isinstance(payload, dict):
            raise GitHubError("GitHub returned an unexpected response.")
        return payload

    def start_device_flow(self, client_id: str) -> dict[str, Any]:
        if not isinstance(client_id, str) or not client_id.strip():
            raise GitHubError("Enter the GitHub App Client ID first.")
        self._client_id_in_use = client_id.strip()
        payload = self._oauth_post("/login/device/code", {"client_id": self._client_id_in_use})
        if payload.get("error"):
            raise self._device_error(payload)
        try:
            device_code = str(payload["device_code"])
            user_code = str(payload["user_code"])
            verification_uri = str(payload.get("verification_uri") or DEFAULT_VERIFICATION_URI)
            expires_in = int(payload.get("expires_in", 900))
            interval = max(1, int(payload.get("interval", 5)))
        except (KeyError, TypeError, ValueError) as exc:
            raise GitHubError("GitHub returned an incomplete device code response.") from exc
        return {
            "device_code": device_code,
            "user_code": user_code,
            "verification_uri": verification_uri,
            "expires_in": expires_in,
            "interval": interval,
        }

    def _device_error(self, payload: dict[str, Any]) -> DeviceFlowError:
        code = str(payload.get("error") or "unknown_error")
        description = str(payload.get("error_description") or "")
        messages = {
            "authorization_pending": "Waiting for you to approve the sign-in in the browser.",
            "slow_down": "GitHub asked to slow down polling.",
            "expired_token": "The sign-in code expired. Start again.",
            "token_expired": "The sign-in code expired. Start again.",
            "access_denied": "GitHub sign-in was cancelled.",
            "device_flow_disabled": "Device flow is not enabled for this GitHub App. Enable it in the App settings.",
            "incorrect_client_credentials": "The GitHub App Client ID is not correct.",
            "unsupported_grant_type": "GitHub rejected the sign-in request.",
            "incorrect_device_code": "The sign-in code is not valid. Start again.",
            "bad_verification_code": "The sign-in code is not valid. Start again.",
            "unverified_user_email": "Verify your GitHub email before signing in.",
        }
        message = messages.get(code) or description or f"GitHub sign-in failed: {code}."
        err = DeviceFlowError(code, message)
        return err

    def poll_device_flow(self, client_id: str, device_code: str) -> dict[str, Any]:
        """Poll once. Raises DeviceFlowError('authorization_pending') until done."""
        self._client_id_in_use = client_id
        payload = self._oauth_post(
            "/login/oauth/access_token",
            {
                "client_id": client_id,
                "device_code": device_code,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            },
        )
        if payload.get("error") or not payload.get("access_token"):
            raise self._device_error(payload)
        tokens = _tokens_from_payload(payload, self.clock())
        self._save_tokens(tokens)
        return tokens

    def refresh_tokens(self, client_id: str) -> dict[str, Any]:
        if not self.tokens:
            raise AuthError("Not signed in to GitHub.")
        refresh_token = self.tokens.get("refresh_token")
        if not refresh_token or not self._refresh_token_usable():
            raise AuthError("GitHub sign-in has expired. Connect GitHub again.")
        payload = self._oauth_post(
            "/login/oauth/access_token",
            {
                "client_id": client_id,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            },
        )
        if payload.get("error") or not payload.get("access_token"):
            code = payload.get("error") or ""
            if code in ("bad_refresh_token", "expired_token", "access_denied", "invalid_grant"):
                raise AuthError("GitHub sign-in has expired. Connect GitHub again.")
            err = self._device_error(payload)
            raise AuthError(str(err)) from err
        tokens = _tokens_from_payload(
            payload,
            self.clock(),
            previous_refresh=refresh_token,
            previous_refresh_expires=float(self.tokens.get("refresh_expires_at") or 0.0),
        )
        self._save_tokens(tokens)
        return tokens

    # ------------------------------------------------------------------ API helpers
    def _api_request(
        self,
        method: str,
        path_or_url: str,
        *,
        client_id: str,
        json_body: dict[str, Any] | None = None,
        expected_status: tuple[int, ...] = (200,),
        absolute_url: str | None = None,
        retry_auth: bool = True,
    ) -> tuple[int, Any]:
        token = self.ensure_access_token(client_id)
        url = absolute_url or (path_or_url if path_or_url.startswith("http") else f"{self.api_base}{path_or_url}")
        headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": GITHUB_API_VERSION,
            "User-Agent": "gnome-time-tracker/0.1",
        }
        data = None
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        try:
            response = self.transport.request(method, url, headers=headers, data=data, timeout=25.0)
        except (OSError, TimeoutError) as exc:
            raise GitHubError("Cannot reach GitHub. Check your internet connection.") from exc
        except Exception as exc:
            raise GitHubError(f"Cannot reach GitHub: {exc}") from exc

        if response.status == 401 and retry_auth and self.tokens:
            # Try one refresh and one retry.
            self.ensure_access_token(client_id, force_refresh=True)
            return self._api_request(
                method,
                path_or_url,
                client_id=client_id,
                json_body=json_body,
                expected_status=expected_status,
                absolute_url=absolute_url,
                retry_auth=False,
            )

        payload = _parse_payload(response.body)
        if response.status not in expected_status:
            message = ""
            if isinstance(payload, dict):
                message = str(payload.get("message") or "")
                errors = payload.get("errors")
                if errors and not message:
                    message = str(errors)
            if response.status == 404:
                message = message or "Repository or file was not found."
            elif response.status == 403:
                message = message or "GitHub denied access. Check the App permissions and repository access."
            elif response.status == 422:
                message = message or "GitHub rejected the request."
            elif response.status == 401:
                message = "GitHub rejected the sign-in. Connect GitHub again."
            else:
                message = message or f"GitHub returned HTTP {response.status}."
            raise GitHubApiError(message, status=response.status, payload=payload)
        return response.status, payload

    def get_user(self, client_id: str) -> dict[str, Any]:
        _, payload = self._api_request("GET", "/user", client_id=client_id)
        if not isinstance(payload, dict) or not payload.get("login"):
            raise GitHubError("GitHub returned an unexpected user response.")
        return payload

    def create_or_connect_repo(self, client_id: str, login: str, repo_name: str) -> dict[str, Any]:
        try:
            _, payload = self._api_request(
                "POST",
                "/user/repos",
                client_id=client_id,
                json_body={
                    "name": repo_name,
                    "private": True,
                    "auto_init": True,
                    "description": "Time Tracker backup data",
                },
                expected_status=(201,),
            )
        except GitHubApiError as exc:
            if exc.status != 422:
                raise
            # Name already exists. Connect it if this GitHub App can access it.
            try:
                _, payload = self._api_request(
                    "GET", f"/repos/{urllib.parse.quote(login, safe='')}/{urllib.parse.quote(repo_name, safe='')}",
                    client_id=client_id,
                )
            except GitHubApiError as get_exc:
                if get_exc.status == 404:
                    raise GitHubError(
                        f'A repository named "{repo_name}" already exists, but this app cannot access it. '
                        "Choose another name, or install the Time Tracker GitHub App on that repository."
                    ) from get_exc
                raise
        repo = self._extract_repo(payload)
        if not repo.get("private", False):
            raise GitHubError("The backup repository must be private. Choose a new repository name.")
        return repo

    def _extract_repo(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise GitHubError("GitHub returned an unexpected repository response.")
        owner = (payload.get("owner") or {}).get("login") if isinstance(payload.get("owner"), dict) else None
        full_name = payload.get("full_name") or ""
        if not owner and "/" in full_name:
            owner = full_name.split("/", 1)[0]
        name = payload.get("name") or (full_name.split("/", 1)[1] if "/" in full_name else "")
        if not owner or not name:
            raise GitHubError("GitHub returned an incomplete repository response.")
        return {
            "owner": owner,
            "name": name,
            "full_name": f"{owner}/{name}",
            "branch": payload.get("default_branch") or "main",
            "private": bool(payload.get("private", True)),
        }

    # ------------------------------------------------------------------ backup files
    def _contents_url(self, owner: str, repo: str, path: str, branch: str) -> str:
        safe_path = urllib.parse.quote(path.strip("/"), safe="/")
        query = urllib.parse.urlencode({"ref": branch})
        return f"/repos/{urllib.parse.quote(owner, safe='')}/{urllib.parse.quote(repo, safe='')}/contents/{safe_path}?{query}"

    def list_device_files(self, client_id: str, owner: str, repo: str, branch: str) -> list[dict[str, Any]]:
        path = f"/repos/{urllib.parse.quote(owner, safe='')}/{urllib.parse.quote(repo, safe='')}/contents/{BACKUP_PATH_PREFIX}"
        query = urllib.parse.urlencode({"ref": branch})
        try:
            _, payload = self._api_request("GET", f"{path}?{query}", client_id=client_id, expected_status=(200, 404))
        except GitHubApiError as exc:
            if exc.status == 404:
                return []
            raise
        if payload is None:
            return []
        if isinstance(payload, dict):
            # A single file (unexpected for a directory) or an error object.
            return []
        if not isinstance(payload, list):
            return []
        return [
            item for item in payload
            if isinstance(item, dict)
            and item.get("type") == "file"
            and str(item.get("name", "")).endswith(".json")
        ]

    def _get_file_text(self, client_id: str, owner: str, repo: str, entry: dict[str, Any], branch: str) -> str | None:
        path = entry.get("path")
        if not path:
            return None
        _, payload = self._api_request(
            "GET", self._contents_url(owner, repo, str(path), branch), client_id=client_id
        )
        if not isinstance(payload, dict):
            return None
        encoded = payload.get("content")
        if isinstance(encoded, str) and encoded.strip():
            try:
                return base64.b64decode(encoded).decode("utf-8")
            except Exception as exc:
                raise GitHubError(f"Cannot decode backup file {path}: {exc}") from exc
        download_url = payload.get("download_url")
        if isinstance(download_url, str) and download_url:
            token = self.ensure_access_token(client_id)
            headers = {
                "Authorization": f"Bearer {token}",
                "User-Agent": "gnome-time-tracker/0.1",
                "Accept": "application/vnd.github.raw+json",
            }
            try:
                response = self.transport.request("GET", download_url, headers=headers, data=None, timeout=25.0)
            except Exception as exc:
                raise GitHubError(f"Cannot download backup file {path}: {exc}") from exc
            if response.status not in (200,):
                raise GitHubError(f"Cannot download backup file {path} (HTTP {response.status}).")
            return response.body.decode("utf-8", errors="replace")
        return None

    def pull_remote_docs(self, client_id: str, repo: dict[str, Any], skip_device_id: str) -> list[dict[str, Any]]:
        owner, name = repo["owner"], repo["name"]
        branch = repo.get("branch") or "main"
        files = self.list_device_files(client_id, owner, name, branch)
        docs: list[dict[str, Any]] = []
        for entry in files:
            filename = str(entry.get("name") or "")
            dev_id = filename[:-5] if filename.endswith(".json") else filename
            if dev_id == skip_device_id:
                continue
            text = self._get_file_text(client_id, owner, name, entry, branch)
            if text is None:
                continue
            try:
                doc = json.loads(text)
            except ValueError as exc:
                raise GitHubError(f"Backup file {filename} is not valid JSON.") from exc
            if isinstance(doc, dict):
                docs.append(doc)
        return docs

    def _remote_file_sha(self, client_id: str, owner: str, repo: str, path: str, branch: str) -> str | None:
        try:
            _, payload = self._api_request("GET", self._contents_url(owner, repo, path, branch), client_id=client_id, expected_status=(200, 404))
        except GitHubApiError as exc:
            if exc.status == 404:
                return None
            raise
        if isinstance(payload, dict) and isinstance(payload.get("sha"), str):
            return payload["sha"]
        return None

    def push_backup(self, client_id: str, repo: dict[str, Any], device_id: str, doc: dict[str, Any]) -> dict[str, Any]:
        owner, name = repo["owner"], repo["name"]
        branch = repo.get("branch") or "main"
        path = f"{BACKUP_PATH_PREFIX}/{device_id}.json"
        url = (
            f"/repos/{urllib.parse.quote(owner, safe='')}/{urllib.parse.quote(name, safe='')}"
            f"/contents/{urllib.parse.quote(path, safe='/')}"
        )
        body = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        encoded = base64.b64encode(body).decode("ascii")
        message = f"Backup: {time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime())} UTC"
        last_error: Exception | None = None
        for _attempt in range(3):
            sha = self._remote_file_sha(client_id, owner, name, path, branch)
            payload_body: dict[str, Any] = {
                "message": message,
                "content": encoded,
                "branch": branch,
            }
            if sha:
                payload_body["sha"] = sha
            try:
                _, payload = self._api_request(
                    "PUT",
                    url,
                    client_id=client_id,
                    json_body=payload_body,
                    expected_status=(200, 201),
                )
                return payload if isinstance(payload, dict) else {}
            except GitHubApiError as exc:
                last_error = exc
                if exc.status in (409, 422):
                    # Our own device file changed remotely; re-read sha and retry.
                    continue
                raise
        raise GitHubError(str(last_error) if last_error else "Could not upload backup after retries.")
