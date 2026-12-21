"""Token storage backends for GitHub credentials.

Tokens never touch the local data file. Production uses GNOME Keyring through
libsecret. Tests use MemoryTokenStore.
"""

from __future__ import annotations

import json
import threading
from typing import Any

from .constants import KEYRING_KIND, KEYRING_LABEL


class TokenStoreError(RuntimeError):
    """Raised when credentials cannot be read from or written to key storage."""


class MemoryTokenStore:
    """In-memory token store for tests."""

    def __init__(self, initial: dict[str, Any] | None = None):
        self._lock = threading.Lock()
        self._tokens = dict(initial) if initial else None

    def load(self) -> dict[str, Any] | None:
        with self._lock:
            return dict(self._tokens) if self._tokens is not None else None

    def save(self, tokens: dict[str, Any]) -> None:
        with self._lock:
            self._tokens = dict(tokens)

    def clear(self) -> None:
        with self._lock:
            self._tokens = None


class SecretTokenStore:
    """GNOME Keyring storage using libsecret through PyGObject."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._schema = None
        self._Secret = None
        try:
            import gi

            gi.require_version("Secret", "1")
            from gi.repository import Secret  # type: ignore

            self._Secret = Secret
            self._schema = Secret.Schema.new(
                "dev.gnometracker.TimeTracker",
                Secret.SchemaFlags.NONE,
                {"kind": Secret.SchemaAttributeType.STRING},
            )
        except Exception as exc:  # pragma: no cover - depends on desktop libs
            raise TokenStoreError(
                "GNOME Keyring support is not available. Install gir1.2-secret-1."
            ) from exc

    def load(self) -> dict[str, Any] | None:
        attrs = {"kind": KEYRING_KIND}
        try:
            with self._lock:
                raw = self._Secret.password_lookup_sync(
                    self._schema, attrs, None
                )
        except Exception as exc:  # pragma: no cover - keyring daemon errors
            raise TokenStoreError(f"Cannot read GNOME Keyring: {exc}") from exc
        if not raw:
            return None
        try:
            data = json.loads(raw)
        except (TypeError, ValueError) as exc:
            raise TokenStoreError("Stored GitHub credentials are damaged.") from exc
        if not isinstance(data, dict):
            raise TokenStoreError("Stored GitHub credentials are damaged.")
        return data

    def save(self, tokens: dict[str, Any]) -> None:
        attrs = {"kind": KEYRING_KIND}
        try:
            with self._lock:
                result = self._Secret.password_store_sync(
                    self._schema,
                    attrs,
                    self._Secret.COLLECTION_DEFAULT,
                    KEYRING_LABEL,
                    json.dumps(tokens),
                    None,
                )
        except Exception as exc:  # pragma: no cover - keyring daemon errors
            raise TokenStoreError(f"Cannot save to GNOME Keyring: {exc}") from exc
        if result is False:
            raise TokenStoreError("GNOME Keyring refused to save the GitHub sign-in.")

    def clear(self) -> None:
        attrs = {"kind": KEYRING_KIND}
        try:
            with self._lock:
                self._Secret.password_clear_sync(self._schema, attrs, None)
        except Exception as exc:  # pragma: no cover - keyring daemon errors
            raise TokenStoreError(f"Cannot clear GNOME Keyring: {exc}") from exc


class UnavailableTokenStore:
    """Fallback store used when keyring setup fails."""

    def __init__(self, reason: str) -> None:
        self.reason = reason

    def load(self) -> dict[str, Any] | None:
        raise TokenStoreError(self.reason)

    def save(self, tokens: dict[str, Any]) -> None:
        raise TokenStoreError(self.reason)

    def clear(self) -> None:
        raise TokenStoreError(self.reason)


def default_token_store() -> Any:
    """Return the production token store, or an erroring fallback."""
    try:
        return SecretTokenStore()
    except TokenStoreError as exc:
        return UnavailableTokenStore(str(exc))
