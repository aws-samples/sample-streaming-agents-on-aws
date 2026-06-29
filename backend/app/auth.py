"""HMAC service-token + JWS principal verification.

Two independent mechanisms layered on every agent call (Design §5.1, §7.1):

1. `X-Service-Token` — HMAC-SHA256 over `f"{ts}.{sha256(body)}"`, which
   binds the token to this exact request body and fails every replay within
   the ±60 s window. Verification is constant-time via `hmac.compare_digest`.

2. `X-Principal` — compact JWS (HS256) carrying the end-user principal
   minted by the BFF. We verify signature and `exp`, and never trust any
   other claim over what the BFF signed.

Failures **never** leak which check failed to the caller — a single generic
401 with no body detail, plus a cardinality-capped `auth.denied{reason}`
CloudWatch EMF metric for ops visibility.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import time
from typing import Any, Final, Literal

from fastapi import HTTPException, Request, status
from shared.types.python.sse import Principal

from . import metrics as metrics_mod
from . import secrets as secrets_mod

# --------------------------------------------------------------------------- #
# Public regex / constants                                                    #
# --------------------------------------------------------------------------- #

SERVICE_TOKEN_RE: Final[re.Pattern[str]] = re.compile(r"^v1\.\d{10}\.[0-9a-f]{64}$")
"""Strict service-token format — version, 10-digit epoch, hex64 HMAC."""

_MAX_CLOCK_SKEW_SECONDS: Final[int] = 60
_ENV_TOKEN_SECRET: Final[str] = "SERVICE_TOKEN_SECRET_ID"  # noqa: S105 — env var name, not a secret
_ENV_PRINCIPAL_SECRET: Final[str] = "PRINCIPAL_SECRET_ID"  # noqa: S105 — env var name, not a secret

DenyReason = Literal["bad_token", "bad_principal", "clock_skew", "expired"]


# --------------------------------------------------------------------------- #
# HMAC service token                                                          #
# --------------------------------------------------------------------------- #


def verify_service_token(token: str, body: bytes, secret: bytes, now_epoch: int) -> bool:
    """Return True iff `token` is a valid v1 HMAC over `body` within the
    replay window. Constant-time comparison against the expected MAC.

    No detail about *which* check failed is returned or logged — the caller
    only gets a boolean so timing channels are flat across the branches.
    """
    if not SERVICE_TOKEN_RE.match(token):
        return False
    try:
        version, ts_str, mac_hex = token.split(".")
    except ValueError:
        return False
    if version != "v1":
        return False
    try:
        ts = int(ts_str)
    except ValueError:
        return False
    if abs(now_epoch - ts) > _MAX_CLOCK_SKEW_SECONDS:
        return False

    body_hash = hashlib.sha256(body).hexdigest()
    to_sign = f"{ts}.{body_hash}".encode()
    expected = hmac.new(secret, to_sign, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, mac_hex)


# --------------------------------------------------------------------------- #
# JWS (HS256, compact serialization)                                          #
# --------------------------------------------------------------------------- #


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_principal_jws(claims: dict[str, Any], secret: bytes) -> str:
    """Produce a compact HS256 JWS for `claims`. Only used by tests; the BFF
    signs in production.
    """
    header = {"alg": "HS256", "typ": "JWT"}
    header_b64 = _b64url_encode(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _b64url_encode(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    sig = hmac.new(secret, signing_input, hashlib.sha256).digest()
    sig_b64 = _b64url_encode(sig)
    return f"{header_b64}.{payload_b64}.{sig_b64}"


def verify_principal_jws(jws: str, secret: bytes, now_epoch: int) -> Principal | None:  # noqa: PLR0911 — each return is a rejection branch, flattening them would be less clear
    """Return `Principal` on a valid, non-expired HS256 JWS; `None` on any
    failure. No exception detail leaks — a single generic `None` for every
    rejection reason.
    """
    try:
        header_b64, payload_b64, sig_b64 = jws.split(".")
    except ValueError:
        return None
    try:
        header_raw = _b64url_decode(header_b64)
        payload_raw = _b64url_decode(payload_b64)
        sig_bytes = _b64url_decode(sig_b64)
    except (ValueError, TypeError, binascii.Error):
        return None

    try:
        header = json.loads(header_raw)
        payload = json.loads(payload_raw)
    except (json.JSONDecodeError, ValueError):
        return None

    if not isinstance(header, dict) or header.get("alg") != "HS256":
        return None
    if not isinstance(payload, dict):
        return None

    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(secret, signing_input, hashlib.sha256).digest()
    if not hmac.compare_digest(expected_sig, sig_bytes):
        return None

    # Enforce exp before construction — pydantic will happily build an expired
    # Principal and we'd forget to check.
    try:
        exp = int(payload.get("exp", 0))
    except (TypeError, ValueError):
        return None
    if exp <= now_epoch:
        return None

    try:
        return Principal.model_validate(payload)
    except (ValueError, TypeError):
        return None


# --------------------------------------------------------------------------- #
# Observability                                                               #
# --------------------------------------------------------------------------- #


def _emit_auth_denied(reason: DenyReason) -> None:
    """Best-effort CloudWatch EMF metric for an auth rejection.

    Thin wrapper over `metrics.record_auth_denied` so this module keeps its
    backwards-compatible shim (unit tests still import `_emit_auth_denied`)
    while the underlying EMF emission lives in one place (R8.3 consolidation).
    """
    metrics_mod.record_auth_denied(reason)


# --------------------------------------------------------------------------- #
# FastAPI dependency                                                          #
# --------------------------------------------------------------------------- #


async def verify_service_request(request: Request) -> Principal:
    """FastAPI dependency — verifies both HMAC and JWS on an inbound agent
    request and returns the authenticated Principal. Raises 401 on any
    failure with a generic message.
    """
    token = request.headers.get("X-Service-Token") or ""
    jws = request.headers.get("X-Principal") or ""

    # Reading the body consumes the stream once; FastAPI caches it so the
    # route handler's `body: StreamRequest` parameter still works.
    body = await request.body()

    now = int(time.time())

    try:
        token_secret_id = os.environ[_ENV_TOKEN_SECRET]
        principal_secret_id = os.environ[_ENV_PRINCIPAL_SECRET]
    except KeyError as exc:  # pragma: no cover — startup sanity
        raise RuntimeError(
            f"missing secret env var {exc.args[0]!r}; refusing to serve requests",
        ) from exc

    token_secret = secrets_mod.get_secret_bytes(token_secret_id)
    principal_secret = secrets_mod.get_secret_bytes(principal_secret_id)

    # Stage 1: HMAC
    if not verify_service_token(token, body, token_secret, now):
        # Distinguish clock-skew for ops visibility — callers still get the
        # same generic 401. We do a cheap parse to set the metric dimension;
        # no additional information leaks.
        reason: DenyReason = "bad_token"
        if SERVICE_TOKEN_RE.match(token):
            parts = token.split(".")
            try:
                ts = int(parts[1])
                if abs(now - ts) > _MAX_CLOCK_SKEW_SECONDS:
                    reason = "clock_skew"
            except (ValueError, IndexError):
                pass
        _emit_auth_denied(reason)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")

    # Stage 2: JWS principal
    principal = verify_principal_jws(jws, principal_secret, now)
    if principal is None:
        # Best-effort: if parsing reveals an exp in the past, log "expired";
        # anything else is "bad_principal". We never let this branch leak.
        reason = "bad_principal"
        try:
            parts = jws.split(".")
            if len(parts) == 3:
                payload = json.loads(_b64url_decode(parts[1]))
                if isinstance(payload, dict) and int(payload.get("exp", 0)) <= now:
                    reason = "expired"
        except (ValueError, TypeError, json.JSONDecodeError, binascii.Error):
            pass
        _emit_auth_denied(reason)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")

    return principal


__all__ = [
    "SERVICE_TOKEN_RE",
    "DenyReason",
    "sign_principal_jws",
    "verify_principal_jws",
    "verify_service_request",
    "verify_service_token",
]
