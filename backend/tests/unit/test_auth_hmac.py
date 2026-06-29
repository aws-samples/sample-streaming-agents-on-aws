"""HMAC service-token verification — happy paths + failure modes."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time

from app.auth import SERVICE_TOKEN_RE, verify_service_token


def _mk_token(ts: int, body: bytes, secret: bytes) -> str:
    body_hash = hashlib.sha256(body).hexdigest()
    mac = hmac.new(secret, f"{ts}.{body_hash}".encode(), hashlib.sha256).hexdigest()
    return f"v1.{ts:010d}.{mac}"


def test_regex_rejects_obviously_malformed() -> None:
    assert not SERVICE_TOKEN_RE.match("not-a-token")
    assert not SERVICE_TOKEN_RE.match("v2.1234567890." + "0" * 64)
    assert not SERVICE_TOKEN_RE.match("v1.123.aaaa")


def test_happy_path() -> None:
    secret = secrets.token_bytes(48)
    body = b'{"message":"hi"}'
    now = int(time.time())
    token = _mk_token(now, body, secret)
    assert verify_service_token(token, body, secret, now) is True


def test_rejects_wrong_body() -> None:
    secret = secrets.token_bytes(48)
    now = int(time.time())
    token = _mk_token(now, b"A", secret)
    assert verify_service_token(token, b"B", secret, now) is False


def test_rejects_wrong_secret() -> None:
    body = b"payload"
    now = int(time.time())
    token = _mk_token(now, body, secrets.token_bytes(48))
    assert verify_service_token(token, body, secrets.token_bytes(48), now) is False


def test_rejects_clock_skew_future() -> None:
    secret = secrets.token_bytes(48)
    body = b"payload"
    now = 1_700_000_000
    ts = now + 120  # 120 s in the future → outside ±60 s window
    token = _mk_token(ts, body, secret)
    assert verify_service_token(token, body, secret, now) is False


def test_rejects_clock_skew_past() -> None:
    secret = secrets.token_bytes(48)
    body = b"payload"
    now = 1_700_000_000
    ts = now - 120
    token = _mk_token(ts, body, secret)
    assert verify_service_token(token, body, secret, now) is False


def test_accepts_boundary_skew() -> None:
    secret = secrets.token_bytes(48)
    body = b"payload"
    now = 1_700_000_000
    token = _mk_token(now + 60, body, secret)
    assert verify_service_token(token, body, secret, now) is True


def test_rejects_bad_regex() -> None:
    secret = secrets.token_bytes(48)
    body = b"payload"
    now = int(time.time())
    # wrong version prefix
    assert verify_service_token("v2.1700000000." + "0" * 64, body, secret, now) is False
    # non-hex mac
    assert verify_service_token("v1.1700000000." + "g" * 64, body, secret, now) is False
    # short mac
    assert verify_service_token("v1.1700000000." + "0" * 63, body, secret, now) is False


def test_rejects_empty_token() -> None:
    assert verify_service_token("", b"", b"s" * 32, 0) is False
