"""Thin Secrets Manager reader with a 5-minute TTL cache.

We cache in a module-level dict instead of `functools.lru_cache` so we can
invalidate on TTL without evicting the whole cache on a clock read. The cache
is intentionally not thread-safe — FastAPI's default asyncio worker is
single-threaded per process, so concurrent access is serial inside a single
event loop. If you run this under a threaded gunicorn worker class, add a
lock. (We don't; we run `uvicorn` workers.)

Missing secrets raise at call time rather than returning empty strings — the
fail-fast contract in Design §6.12 is that a misconfigured secret is a
startup failure, never a silently-degraded request.
"""

from __future__ import annotations

import time
from typing import Any

import boto3

_DEFAULT_TTL_SECONDS = 300
_cache: dict[str, tuple[str | bytes, float]] = {}


def _client() -> Any:
    """Return a Secrets Manager client. Split out so tests can patch."""
    return boto3.client("secretsmanager")


def _fetch(secret_id: str) -> tuple[str, bytes]:
    """Return (string, bytes) forms of the secret. One round-trip fetches both."""
    resp = _client().get_secret_value(SecretId=secret_id)
    if "SecretString" in resp and resp["SecretString"] is not None:
        s = str(resp["SecretString"])
        return s, s.encode("utf-8")
    if "SecretBinary" in resp and resp["SecretBinary"] is not None:
        b = bytes(resp["SecretBinary"])
        return b.decode("utf-8", errors="strict"), b
    raise RuntimeError(f"secret {secret_id!r} has neither SecretString nor SecretBinary")


def _get_cached(
    secret_id: str,
    ttl_seconds: int,
    want: str,  # "str" or "bytes"
) -> str | bytes:
    now = time.monotonic()
    entry = _cache.get(f"{want}:{secret_id}")
    if entry is not None and (now - entry[1]) < ttl_seconds:
        return entry[0]
    string_form, bytes_form = _fetch(secret_id)
    _cache[f"str:{secret_id}"] = (string_form, now)
    _cache[f"bytes:{secret_id}"] = (bytes_form, now)
    return string_form if want == "str" else bytes_form


def get_secret_string(secret_id: str, ttl_seconds: int = _DEFAULT_TTL_SECONDS) -> str:
    """Return the string value of a secret, cached for `ttl_seconds`."""
    value = _get_cached(secret_id, ttl_seconds, "str")
    assert isinstance(value, str)
    return value


def get_secret_bytes(secret_id: str, ttl_seconds: int = _DEFAULT_TTL_SECONDS) -> bytes:
    """Return the bytes value of a secret. Used for HMAC/JWS verification
    where constant-time byte comparison matters.
    """
    value = _get_cached(secret_id, ttl_seconds, "bytes")
    assert isinstance(value, bytes)
    return value


def clear_cache() -> None:
    """Drop the in-process cache. Intended for tests."""
    _cache.clear()


__all__ = [
    "clear_cache",
    "get_secret_bytes",
    "get_secret_string",
]
