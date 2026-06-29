"""Property: tokens outside the ±60 s window are always rejected.

**Validates: Requirements 5.4 (Design §10.6)**
"""

from __future__ import annotations

import hashlib
import hmac
import secrets

from hypothesis import given
from hypothesis import strategies as st

from app.auth import verify_service_token


def _mk_token(ts: int, body: bytes, secret: bytes) -> str:
    body_hash = hashlib.sha256(body).hexdigest()
    mac = hmac.new(secret, f"{ts}.{body_hash}".encode(), hashlib.sha256).hexdigest()
    return f"v1.{ts:010d}.{mac}"


@given(
    delta=st.integers(min_value=61, max_value=10_000),
    sign=st.sampled_from([1, -1]),
    body=st.binary(min_size=0, max_size=256),
)
def test_replay_rejected(delta: int, sign: int, body: bytes) -> None:
    now = 1_700_000_000
    secret = secrets.token_bytes(48)
    ts = now + sign * delta
    # Negative timestamps wouldn't match the 10-digit regex; clamp to a sane
    # range. Hypothesis shrinkers can still land on the upper end of the
    # window without hitting that edge.
    ts = max(ts, 0)
    token = _mk_token(ts, body, secret)
    assert verify_service_token(token, body, secret, now) is False


@given(
    delta=st.integers(min_value=0, max_value=60),
    sign=st.sampled_from([1, -1]),
    body=st.binary(min_size=0, max_size=256),
)
def test_within_window_accepted(delta: int, sign: int, body: bytes) -> None:
    """Complement property: inside the window and with the right secret, we
    always accept. Catches off-by-one on the boundary check.
    """
    now = 1_700_000_000
    secret = secrets.token_bytes(48)
    ts = now + sign * delta
    token = _mk_token(ts, body, secret)
    assert verify_service_token(token, body, secret, now) is True
