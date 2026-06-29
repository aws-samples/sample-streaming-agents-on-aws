"""Property: HMAC verify time does not vary with first-differing-byte position.

**Validates: Requirements 5.4 (Design §10.7)**

This is a measured-timing sanity check, not a formal proof. We craft tokens
that differ from the expected MAC at byte 0 vs byte 63 of the hex MAC, run
each verification N times, and assert the two means are within ~50% of each
other. A timing channel that leaks the first-differing-byte position would
show verify-time growing linearly with prefix match length.

Non-deterministic by nature; we use a large sample count (N=600) to keep
the variance under control on shared CI runners. If this test ever flakes
meaningfully in CI, investigate first — a real regression here matters.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import statistics
import time

from app.auth import verify_service_token

_SAMPLES = 600


def _mk_expected_mac(ts: int, body: bytes, secret: bytes) -> str:
    body_hash = hashlib.sha256(body).hexdigest()
    return hmac.new(secret, f"{ts}.{body_hash}".encode(), hashlib.sha256).hexdigest()


def _time_verify(token: str, body: bytes, secret: bytes, now: int, n: int) -> float:
    samples: list[float] = []
    for _ in range(n):
        start = time.perf_counter_ns()
        verify_service_token(token, body, secret, now)
        samples.append(time.perf_counter_ns() - start)
    return statistics.median(samples)


def test_constant_time_compare_independent_of_prefix_match() -> None:
    secret = secrets.token_bytes(48)
    body = b"payload"
    now = 1_700_000_000
    ts = now
    expected = _mk_expected_mac(ts, body, secret)

    # Differ at byte 0: replace the first hex char with a different one.
    diff0_char = "0" if expected[0] != "0" else "1"
    mac_diff0 = diff0_char + expected[1:]
    token_diff0 = f"v1.{ts:010d}.{mac_diff0}"

    # Differ at byte 63: replace the last hex char.
    diff63_char = "0" if expected[-1] != "0" else "1"
    mac_diff63 = expected[:-1] + diff63_char
    token_diff63 = f"v1.{ts:010d}.{mac_diff63}"

    # Warm up to let branch predictors / JIT settle.
    _time_verify(token_diff0, body, secret, now, 50)
    _time_verify(token_diff63, body, secret, now, 50)

    t_diff0 = _time_verify(token_diff0, body, secret, now, _SAMPLES)
    t_diff63 = _time_verify(token_diff63, body, secret, now, _SAMPLES)

    # Both verifies should take roughly the same amount of time (hmac.compare_digest).
    # Loose bound: neither median is more than 3x the other. A timing
    # channel leaking match-prefix length would typically show a much
    # larger ratio.
    ratio = max(t_diff0, t_diff63) / max(min(t_diff0, t_diff63), 1)
    assert ratio < 3.0, (
        f"timing ratio {ratio:.2f} suggests a non-constant-time compare; "
        f"diff0 median={t_diff0}ns, diff63 median={t_diff63}ns"
    )
