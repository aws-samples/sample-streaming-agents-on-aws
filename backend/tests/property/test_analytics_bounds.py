"""Property: min ≤ mean ≤ max for `compute_summary_stats` on any finite series.

**Validates: Requirements 7.4, 9.2 (analytics summary consistency)**

The bound comparison uses a small relative tolerance because numpy's running-
sum `mean` can drift by up to ~1 ULP when all values are identical at large
magnitude; that's a floating-point reality, not a correctness failure of the
summary function. We keep the property statement pure-algebraic for
documentation and apply a tiny tolerance at the assertion boundary.
"""

from __future__ import annotations

import math

from hypothesis import given
from hypothesis import strategies as st

from app.analytics import compute_summary_stats

_FINITE_FLOAT = st.floats(
    allow_nan=False,
    allow_infinity=False,
    min_value=-1e6,
    max_value=1e6,
    width=64,
)

# Relative tolerance picked to cover ~few ULP of drift around the input range.
_REL_TOL = 1e-9


def _within(lo: float, x: float, hi: float) -> bool:
    return (lo - _REL_TOL * max(abs(lo), 1.0)) <= x <= (hi + _REL_TOL * max(abs(hi), 1.0))


@given(series=st.lists(_FINITE_FLOAT, min_size=1, max_size=200))
def test_min_mean_max_invariant(series: list[float]) -> None:
    r = compute_summary_stats(series)
    assert r.n == len(series)
    assert _within(r.min, r.mean, r.max)
    assert _within(r.min, r.median, r.max)
    assert r.stdev >= 0
    assert math.isfinite(r.mean)
    assert math.isfinite(r.stdev)
