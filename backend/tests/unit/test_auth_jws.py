"""JWS (HS256) principal verification — round-trip + failure modes."""

from __future__ import annotations

import secrets
import time

from app.auth import sign_principal_jws, verify_principal_jws


def _base_claims(exp_offset: int = 3600) -> dict[str, object]:
    now = int(time.time())
    return {
        "sub": "u-123",
        "email": "u@example.com",
        "roles": ["user"],
        "iat": now,
        "exp": now + exp_offset,
    }


def test_roundtrip() -> None:
    secret = secrets.token_bytes(32)
    claims = _base_claims()
    jws = sign_principal_jws(claims, secret)
    p = verify_principal_jws(jws, secret, int(time.time()))
    assert p is not None
    assert p.sub == "u-123"
    assert p.email == "u@example.com"


def test_rejects_expired() -> None:
    secret = secrets.token_bytes(32)
    claims = _base_claims(exp_offset=-10)
    jws = sign_principal_jws(claims, secret)
    assert verify_principal_jws(jws, secret, int(time.time())) is None


def test_rejects_wrong_secret() -> None:
    signing_secret = secrets.token_bytes(32)
    jws = sign_principal_jws(_base_claims(), signing_secret)
    other = secrets.token_bytes(32)
    assert verify_principal_jws(jws, other, int(time.time())) is None


def test_rejects_tampered_payload() -> None:
    secret = secrets.token_bytes(32)
    jws = sign_principal_jws(_base_claims(), secret)
    header, payload, sig = jws.split(".")
    # Swap one char in payload — signature will no longer match.
    tampered_payload = payload[:-1] + ("A" if payload[-1] != "A" else "B")
    tampered = f"{header}.{tampered_payload}.{sig}"
    assert verify_principal_jws(tampered, secret, int(time.time())) is None


def test_rejects_missing_segments() -> None:
    secret = secrets.token_bytes(32)
    assert verify_principal_jws("not.enough", secret, int(time.time())) is None
    assert verify_principal_jws("", secret, int(time.time())) is None


def test_rejects_non_hs256_alg() -> None:
    # Sign by hand with alg=none to try to bypass the check.
    import base64  # noqa: PLC0415 — deliberate local import: only this test fabricates a JWS manually
    import json  # noqa: PLC0415

    header = {"alg": "none", "typ": "JWT"}
    claims = _base_claims()
    header_b64 = (
        base64.urlsafe_b64encode(
            json.dumps(header, separators=(",", ":")).encode(),
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    payload_b64 = (
        base64.urlsafe_b64encode(
            json.dumps(claims, separators=(",", ":")).encode(),
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    fake = f"{header_b64}.{payload_b64}."
    assert verify_principal_jws(fake, secrets.token_bytes(32), int(time.time())) is None


def test_rejects_missing_exp() -> None:
    secret = secrets.token_bytes(32)
    claims = _base_claims()
    claims.pop("exp")
    # Pydantic validation will reject; also our pre-validate exp check catches
    # it.
    jws = sign_principal_jws(claims, secret)
    assert verify_principal_jws(jws, secret, int(time.time())) is None
